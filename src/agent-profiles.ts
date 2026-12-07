import { el } from "./dom.ts";
import { rulesRoom } from "./agent-messaging-rules.ts";
import { openActionMenu } from "./session-menu.ts";
import { t } from "./i18n.ts";
import type { createDialogs } from "./dialogs.ts";
import { agentProfile, copyProfile, deleteProfile, normalizeProfileName, normalizeRole, normalizeRules, numberedName, orderedProjects,
  profileNameTaken, profileUsage, PROFILE_NAME_MAX, PROVIDER_LABEL, ROLE_MAX, RULES_MAX,
  type AgentProfile, type AgentProvider, type PersistedState, type Project, type Provider, type Session } from "./model.ts";

type Dialogs = ReturnType<typeof createDialogs>;

interface Dependencies {
  getState(): PersistedState;
  modal: Dialogs["modal"];
  confirmBox: Dialogs["confirmBox"];
  save(): void;
  /** Also tells agent messaging: a change here can turn a session into an agent or back. */
  renderSidebar(): void;
  /** A profile was saved: its running agents may need to read the new rules. */
  rulesChanged(profileId: string): void;
  toast(message: string, info?: boolean): void;
  providerIcons: Record<Provider, string>;
  isWindows(): boolean;
  /** The session's process runs; a profile assigned now applies after a restart. */
  running(sessionId: string): boolean;
  createAgent(p: Project, profile: AgentProfile, provider: AgentProvider, title: string): void;
}

const AGENT_PROVIDERS: AgentProvider[] = ["claude", "codex"];

/** The project's agent library, the profile editor, "New agent" and a session's "Agent profile…". */
export function createAgentProfiles(deps: Dependencies) {
  const { getState, modal, save, renderSidebar } = deps;
  const icon = (provider: Provider) => deps.providerIcons[provider];
  // Dialogs stack (the editor opens above the library), so their field ids must differ.
  let ids = 0;
  const uniqueId = (name: string) => `agents-${name}-${++ids}`;

  function labelFor(text: string, field: HTMLElement) {
    field.id = uniqueId("field");
    const label = el("label", "", text);
    label.htmlFor = field.id;
    return label;
  }

  function textInput(value: string, maxLength?: number) {
    const input = el("input");
    input.type = "text";
    input.value = value;
    input.spellcheck = false;
    input.autocomplete = "off";
    if (maxLength) input.maxLength = maxLength;
    return input;
  }

  /** A real radio group; `options` in display order, `hint` in small text after the label. */
  function radioGroup(options: { value: string; text: string; hint?: string }[], checked: string, legend?: string) {
    const fieldset = el("fieldset", "agent-radios");
    if (legend) fieldset.append(el("legend", "", legend));
    const list = el("div", "agent-radio-options");
    const name = uniqueId("radio");
    const inputs = options.map((option) => {
      const label = el("label", "agent-radio");
      const input = el("input");
      input.type = "radio";
      input.name = name;
      input.value = option.value;
      input.checked = option.value === checked;
      label.append(input, el("span", "", option.text));
      if (option.hint) {
        const hint = el("small", "", option.hint);
        hint.title = option.hint;
        label.append(hint);
      }
      list.append(label);
      return input;
    });
    fieldset.append(list);
    return {
      fieldset, inputs,
      value: () => inputs.find((input) => input.checked)?.value ?? checked,
      set(value: string) { for (const input of inputs) input.checked = input.value === value; },
    };
  }

  function providerChoice(legend: string, checked: AgentProvider) {
    const group = radioGroup(AGENT_PROVIDERS.map((p) => ({ value: p, text: `${icon(p)} ${PROVIDER_LABEL[p]}` })), checked, legend);
    return { ...group, provider: (): AgentProvider => AGENT_PROVIDERS.find((p) => p === group.value()) ?? checked };
  }

  function linkButton(text: string, run: () => void, cls = "") {
    const button = el("button", `link${cls ? ` ${cls}` : ""}`, text);
    button.onclick = run;
    return button;
  }

  function openLibrary(p: Project) {
    let closeMenu: ((restoreFocus?: boolean) => void) | undefined;
    modal((box, close) => {
      box.classList.add("agents-modal", "agents-library");
      const list = el("div", "agent-cards");

      const duplicate = (profile: AgentProfile) => {
        const profiles = (p.agentProfiles ??= []);
        const copy = copyProfile(profile, profiles, crypto.randomUUID());
        const at = profiles.findIndex((x) => x.id === profile.id);
        profiles.splice(at < 0 ? profiles.length : at + 1, 0, copy);
        save();
        draw(copy.id);
      };
      const remove = async (profile: AgentProfile) => {
        const n = profileUsage(getState(), p.id, profile.id);
        const ok = await deps.confirmBox(t("agents.deleteTitle", { name: profile.name }), t("agents.deleteText", { n }), t("agents.delete"), "", { stack: true });
        if (!ok) return;
        deleteProfile(getState(), p.id, profile.id);
        save();
        renderSidebar();
        draw();
        (list.querySelector("button") ?? add).focus();
      };
      const openMore = (anchor: HTMLButtonElement, profile: AgentProfile) => {
        const wasOpen = anchor.getAttribute("aria-expanded") === "true";
        closeMenu?.();
        if (wasOpen) return;
        const keys = new AbortController();
        // The dialog closes on Escape (document, capture); an open menu takes it first and closes alone.
        window.addEventListener("keydown", (e) => {
          if (e.key !== "Escape") return;
          e.preventDefault();
          e.stopPropagation();
          closeMenu?.(true);
        }, { capture: true, signal: keys.signal });
        closeMenu = openActionMenu(anchor, [
          { label: t("agents.duplicate"), run: () => duplicate(profile) },
          { label: t("agents.delete"), danger: true, separator: true, run: () => void remove(profile) },
        ], () => { keys.abort(); closeMenu = undefined; });
      };

      const card = (profile: AgentProfile) => {
        const n = profileUsage(getState(), p.id, profile.id);
        const provider = PROVIDER_LABEL[profile.provider];
        const item = el("div", "agent-card");
        item.dataset.id = profile.id;
        const head = el("div", "agent-card-head");
        const actions = el("span", "agent-card-actions");
        const button = (text: string, run: () => void) => {
          const b = el("button", "small", text);
          b.onclick = run;
          return b;
        };
        const more = button("⋯", () => openMore(more, profile));
        more.title = t("agents.more");
        more.setAttribute("aria-label", t("agents.more"));
        more.setAttribute("aria-haspopup", "menu");
        more.setAttribute("aria-expanded", "false");
        actions.append(button(t("agents.create"), () => newAgent(p, profile.id)), button(t("agents.edit"), () => editProfile(p, profile, (saved) => draw(saved.id))), more);
        head.append(el("strong", "", `${icon(profile.provider)}  ${profile.name}`),
          el("span", "agent-meta", n ? t("agents.used", { provider, n }) : t("agents.unused", { provider })), actions);
        item.append(head, el("div", "agent-role", profile.role));
        return item;
      };
      /** `focus`: the profile whose card takes the focus (the one just saved, copied or duplicated). */
      const draw = (focus?: string) => {
        const profiles = p.agentProfiles ?? [];
        list.replaceChildren(...(profiles.length ? profiles.map(card) : [el("p", "note", t("agents.libraryEmpty"))]));
        if (focus) list.querySelector<HTMLElement>(`[data-id="${CSS.escape(focus)}"] button`)?.focus();
      };

      const add = linkButton(t("agents.newProfile"), () => editProfile(p, undefined, (saved) => draw(saved.id)));
      const links = el("div", "agent-links");
      links.append(add, linkButton(t("agents.copyFrom"), () => copyFromProject(p, (copy) => draw(copy.id)), "muted"));
      const done = el("button", "", t("common.close"));
      done.onclick = close;
      const actions = el("div", "actions");
      actions.append(done);
      box.append(el("h3", "", t("agents.libraryTitle", { name: p.name })), el("p", "", t("agents.libraryNote")), list, links, actions);
      draw();
      (list.querySelector("button") ?? add).focus();
    }, () => closeMenu?.());
  }

  function copyFromProject(p: Project, done: (copy: AgentProfile) => void) {
    modal((box, close) => {
      box.classList.add("agents-modal");
      const list = el("div", "agent-copy-list");
      for (const other of orderedProjects(getState().projects)) {
        if (other.id === p.id || !other.agentProfiles?.length) continue;
        list.append(el("h4", "", other.name));
        for (const source of other.agentProfiles) {
          const option = el("button", "agent-copy-option");
          option.title = source.role;
          option.append(el("span", "", `${icon(source.provider)}  ${source.name}`), el("small", "", source.role));
          option.onclick = () => {
            const profiles = (p.agentProfiles ??= []);
            const copy = copyProfile(source, profiles, crypto.randomUUID());
            profiles.push(copy);
            save();
            close();
            done(copy);
            deps.toast(t("agents.copied", { name: copy.name }), true);
          };
          list.append(option);
        }
      }
      if (!list.childElementCount) list.append(el("p", "note", t("agents.copyEmpty")));
      const cancel = el("button", "", t("common.close"));
      cancel.onclick = close;
      const actions = el("div", "actions");
      actions.append(cancel);
      box.append(el("h3", "", t("agents.copyTitle", { name: p.name })), list, actions);
      (list.querySelector("button") ?? cancel).focus();
    }, () => {}, { stack: true });
  }

  function editProfile(p: Project, profile: AgentProfile | undefined, done?: (saved: AgentProfile) => void) {
    modal((box, close) => {
      box.classList.add("agents-modal");
      const name = textInput(profile?.name ?? "", PROFILE_NAME_MAX);
      const nameLabel = labelFor(t("agents.name"), name);
      const taken = el("p", "note agent-error", t("agents.nameTaken"));
      taken.id = uniqueId("taken");
      name.setAttribute("aria-describedby", taken.id);
      const role = textInput(profile?.role ?? "", ROLE_MAX);
      const roleLabel = labelFor(t("agents.role"), role);
      const rules = el("textarea");
      rules.rows = 8;
      rules.maxLength = RULES_MAX;
      rules.spellcheck = false;
      rules.value = profile?.rules ?? "";
      const rulesLabel = labelFor(t("agents.rules"), rules);
      // Any profile can start a Claude agent, whatever its default provider.
      const long = el("p", "note agent-warning", "");
      long.setAttribute("role", "status");
      const fallback: AgentProvider = getState().settings.defaultProvider === "codex" ? "codex" : "claude";
      const provider = providerChoice(t("agents.defaultProvider"), profile?.provider ?? fallback);
      const cancel = el("button", "", t("common.cancel"));
      cancel.onclick = close;
      const ok = el("button", "primary", t("agents.saveProfile"));
      const actions = el("div", "actions");
      actions.append(cancel, ok);

      const values = () => {
        const n = normalizeProfileName(name.value);
        return { name: n, role: normalizeRole(role.value), clash: !!n && profileNameTaken(p.agentProfiles ?? [], n, profile?.id) };
      };
      const check = () => {
        const v = values();
        taken.hidden = !v.clash;
        name.setAttribute("aria-invalid", String(v.clash));
        ok.disabled = !v.name || !v.role || v.clash;
        const room = rulesRoom("claude", { title: v.name ?? "", role: v.role ?? "" });
        // The live region stays in the tree; only its text changes, and only when it does.
        const warning = normalizeRules(rules.value).length > room ? t("agents.rulesLong", { n: Math.floor(room / 100) * 100 }) : "";
        if (long.textContent !== warning) long.textContent = warning;
      };
      const submit = () => {
        const v = values();
        if (!v.name || !v.role || v.clash) return;
        const next = { name: v.name, role: v.role, rules: normalizeRules(rules.value), provider: provider.provider() };
        const profiles = (p.agentProfiles ??= []);
        let saved = profile && profiles.find((x) => x.id === profile.id);
        if (saved) Object.assign(saved, next);
        else {
          saved = { id: crypto.randomUUID(), ...next };
          profiles.push(saved);
        }
        save();
        deps.rulesChanged(saved.id);
        renderSidebar();
        close();
        done?.(saved);
      };
      name.oninput = check;
      role.oninput = check;
      rules.oninput = check;
      for (const input of [name, role]) input.onkeydown = (e) => {
        if (e.key === "Enter") { e.preventDefault(); submit(); }
      };
      ok.onclick = submit;
      box.append(el("h3", "", t(profile ? "agents.profileEdit" : "agents.profileNew", { name: p.name })), el("p", "", t("agents.profileNote")),
        nameLabel, name, taken, roleLabel, role, el("p", "note", t("agents.roleHint")),
        rulesLabel, rules, el("p", "note", t("agents.rulesHint")), long, provider.fieldset, actions);
      check();
      name.focus();
    }, () => {}, { stack: true });
  }

  function newAgent(p: Project, profileId?: string) {
    modal((box, close) => {
      box.classList.add("agents-modal");
      let selected: AgentProfile | undefined;
      let suggested = "";

      const listLabel = el("span", "agent-label", t("agents.profile"));
      listLabel.id = uniqueId("profiles");
      const listbox = el("div", "agent-listbox");
      listbox.setAttribute("role", "listbox");
      listbox.setAttribute("aria-labelledby", listLabel.id);
      listbox.tabIndex = 0;
      const optionId = uniqueId("option");
      const separator = el("div", "agent-separator");
      const edited = (saved: AgentProfile) => { choose(saved.id, true); listbox.focus(); };
      const addProfile = linkButton(t("agents.newProfileOption"), () => editProfile(p, undefined, edited));
      const picker = el("div", "agent-picker");
      picker.append(listbox, separator, addProfile);

      const preview = el("div", "agent-preview");
      const previewHead = el("div", "agent-preview-head");
      previewHead.append(el("span", "agent-label", t("agents.roleSeen")),
        linkButton(t("agents.editProfile"), () => { if (selected) editProfile(p, selected, edited); }));
      const roleText = el("div", "agent-role");
      const rulesLabel = el("span", "agent-label", t("agents.rulesOwn"));
      const rulesText = el("pre", "agent-rules");
      preview.append(previewHead, roleText, rulesLabel, rulesText);

      const provider = providerChoice(t("agents.provider"), "claude");
      const title = textInput("");
      const titleBox = el("div");
      titleBox.append(labelFor(t("agents.sessionName"), title), title);
      const row = el("div", "agent-row");
      row.append(provider.fieldset, titleBox);
      const foreground = el("p", "note", t("agents.foreground"));
      const updateNote = () => {
        foreground.hidden = !(provider.provider() === "claude" && getState().settings.claudeBackground && deps.isWindows());
      };
      for (const input of provider.inputs) input.onchange = updateNote;

      const cancel = el("button", "", t("common.cancel"));
      cancel.onclick = close;
      const create = el("button", "primary", t("agents.create"));
      const actions = el("div", "actions");
      actions.append(cancel, create);

      const titleTaken = (name: string) => getState().sessions.some((s) => s.projectId === p.id && s.title.toLowerCase() === name.toLowerCase());
      const drawList = () => {
        const profiles = p.agentProfiles ?? [];
        listbox.hidden = separator.hidden = !profiles.length;
        listbox.replaceChildren(...profiles.map((profile, i) => {
          const option = el("div", "agent-option");
          option.id = `${optionId}-${i}`;
          option.setAttribute("role", "option");
          option.setAttribute("aria-selected", String(profile.id === selected?.id));
          option.title = profile.role;
          option.append(el("span", "", `${icon(profile.provider)}  ${profile.name}`), el("small", "", profile.role));
          option.onclick = () => { choose(profile.id); listbox.focus(); };
          return option;
        }));
        const current = listbox.querySelector<HTMLElement>('[aria-selected="true"]');
        if (current) listbox.setAttribute("aria-activedescendant", current.id);
        else listbox.removeAttribute("aria-activedescendant");
        current?.scrollIntoView({ block: "nearest" });
      };
      /** `edited`: the profile was just saved in the editor, so its default provider applies again. */
      const choose = (id: string | undefined, edited = false) => {
        const profiles = p.agentProfiles ?? [];
        const next = profiles.find((x) => x.id === id) ?? profiles[0];
        const changed = next?.id !== selected?.id;
        selected = next;
        drawList();
        preview.hidden = row.hidden = !selected;
        create.disabled = !selected;
        if (!selected) { foreground.hidden = true; return; }
        roleText.textContent = selected.role;
        rulesText.textContent = selected.rules;
        rulesLabel.hidden = rulesText.hidden = !selected.rules;
        if (changed || edited) provider.set(selected.provider);
        // A name the user typed stays; only our own suggestion follows the profile.
        const suggestion = numberedName(titleTaken, selected.name);
        if (!title.value.trim() || title.value === suggested) title.value = suggestion;
        suggested = suggestion;
        updateNote();
      };
      listbox.onkeydown = (e) => {
        const profiles = p.agentProfiles ?? [];
        const at = profiles.findIndex((x) => x.id === selected?.id);
        const moves: Partial<Record<string, number>> = { ArrowDown: Math.min(at + 1, profiles.length - 1), ArrowUp: Math.max(at - 1, 0), Home: 0, End: profiles.length - 1 };
        const next = moves[e.key];
        if (next === undefined || !profiles[next]) return;
        e.preventDefault();
        choose(profiles[next].id);
      };
      const submit = () => {
        if (!selected) return;
        const profile = selected, chosen = provider.provider(), name = title.value.trim() || suggested;
        close();
        deps.createAgent(p, profile, chosen, name);
      };
      create.onclick = submit;
      title.onkeydown = (e) => {
        if (e.key === "Enter") { e.preventDefault(); submit(); }
      };

      box.append(el("h3", "", t("agents.newTitle", { name: p.name })), el("p", "", t("agents.newNote")),
        listLabel, picker, preview, row, foreground, actions);
      choose(profileId);
      (selected ? listbox : addProfile).focus();
    }, () => {});
  }

  function assignProfile(s: Session) {
    const p = getState().projects.find((x) => x.id === s.projectId);
    if (!p || (s.provider !== "claude" && s.provider !== "codex")) return;
    modal((box, close) => {
      box.classList.add("agents-modal");
      const heading = el("h3", "", t("agents.assignTitle", { name: s.title }));
      heading.id = uniqueId("assign");
      const actions = el("div", "actions");
      if (s.background) {
        const ok = el("button", "primary", t("common.close"));
        ok.onclick = close;
        actions.append(ok);
        box.append(heading, el("p", "", t("agents.assignBackground")), actions);
        ok.focus();
        return;
      }
      const profiles = p.agentProfiles ?? [];
      const group = radioGroup([...profiles.map((x) => ({ value: x.id, text: x.name, hint: x.role })), { value: "", text: t("agents.assignNone") }],
        agentProfile(getState(), s)?.id ?? "");
      group.fieldset.classList.add("agent-assign");
      group.fieldset.setAttribute("aria-labelledby", heading.id);
      box.append(heading);
      if (!profiles.length) box.append(el("p", "note", t("agents.libraryEmpty")));
      box.append(group.fieldset);
      if (deps.running(s.id)) box.append(el("p", "note", t("agents.assignRestart")));
      const cancel = el("button", "", t("common.cancel"));
      cancel.onclick = close;
      const ok = el("button", "primary", t("common.save"));
      ok.onclick = () => {
        const id = group.value();
        if (id && profiles.some((x) => x.id === id)) s.agentProfileId = id;
        else delete s.agentProfileId;
        save();
        renderSidebar();
        close();
      };
      actions.append(cancel, ok);
      box.append(actions);
      (group.inputs.find((input) => input.checked) ?? group.inputs[0]).focus();
    }, () => {});
  }

  return { openLibrary, newAgent, editProfile, assignProfile };
}
