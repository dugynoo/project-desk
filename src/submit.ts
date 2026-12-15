import { pasteSequence, shouldRetrySubmit, submitDelayMs, SUBMIT_RETRY_DELAYS_MS, type Session, type Status } from "./model.ts";

interface Dependencies {
  session(id: string): Session | undefined;
  statusOf(id: string): Status;
  running(id: string): boolean;
  /** When the user last pressed a key in the session's terminal, Backspace and arrows too (ms, `Date.now()`), 0 if never. */
  typedAt(id: string): number;
  /** Whether Desk sees this agent start a turn (Codex: hooks or a known conversation). */
  observable(s: Session): boolean;
  write(id: string, data: string): Promise<void>;
  sleep?(ms: number): Promise<void>;
  now?(): number;
}

/**
 * Sends text to an agent as one prompt: paste, Enter after the agent's delay, and further Enters
 * while a slow-paste agent has not started its turn (see `shouldRetrySubmit`).
 * `typed`: write the text as keystrokes instead of a paste, so a slash command is recognised.
 * `onEntered`: called once the first Enter is written, before any retry; a missing session never calls it.
 * `keepRetrying`: further Enters for any agent, not only slow-paste ones, and only while it returns
 * true (agent-message notices: "Stop agents" ends them). Templates and phone prompts leave it out:
 * a typed slash command may open a picker, where another Enter would choose something.
 */
export function createSubmitter(deps: Dependencies) {
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>(r => setTimeout(r, ms)));
  const now = deps.now ?? Date.now;

  return async function submit(id: string, text: string, typed = false, onEntered?: () => void, keepRetrying?: () => boolean): Promise<void> {
    const s = deps.session(id);
    if (!s) return;
    const started = now();
    const before = { status: deps.statusOf(id), agentSessionId: s.agentSessionId };
    if (text) {
      await deps.write(id, typed ? text : pasteSequence(text));
      await sleep(submitDelayMs(s.provider, text));
    }
    await deps.write(id, "\r");
    onEntered?.();
    // A slash command starts no turn, so the retries would always fire, and it may open a picker
    // (Codex /model), where another Enter would choose for the user.
    if (!text || text.trimStart().startsWith("/")) return;
    for (const wait of SUBMIT_RETRY_DELAYS_MS) {
      await sleep(wait);
      if (keepRetrying && !keepRetrying()) return;
      const current = deps.session(id);
      if (!current || !deps.running(id)) return;
      const after = { status: deps.statusOf(id), agentSessionId: current.agentSessionId };
      const o = { typed: deps.typedAt(id) > started, observable: deps.observable(current), anyProvider: keepRetrying !== undefined };
      if (!shouldRetrySubmit(current.provider, before, after, o)) return;
      await deps.write(id, "\r").catch(() => {});
    }
  };
}
