import { test } from "node:test";
import assert from "node:assert/strict";
import { createTemplates } from "./templates.ts";
import { emptyState } from "./model.ts";

test("a template sent or only pasted counts as the user's input", async () => {
  const state = emptyState();
  state.ui.activeSessionId = "a";
  const inputs: string[] = [];
  const submits: string[] = [];
  const toasts: string[] = [];
  const runtimes = new Map([["a", { running: true, term: { focus: () => {} } }]]);
  const { insertTemplate } = createTemplates({
    getState: () => state, runtimes, modal: () => {}, save: () => {}, toast: text => { toasts.push(text); },
    submit: async id => { submits.push(id); }, userInput: id => { inputs.push(id); },
  });
  insertTemplate({ id: "t1", name: "Review", text: "Skontroluj zmeny", send: true });
  assert.deepEqual(submits, ["a"]);
  // Pasted without Enter: a half-written prompt that a notice must not send.
  insertTemplate({ id: "t2", name: "Draft", text: "Napíš", send: false });
  assert.deepEqual(inputs, ["a", "a"]);
  // Outside the app the paste write fails; it only shows a toast.
  await new Promise(resolve => setImmediate(resolve));
  runtimes.get("a")!.running = false;
  insertTemplate({ id: "t1", name: "Review", text: "Skontroluj zmeny", send: true });
  assert.deepEqual(inputs, ["a", "a"], "nothing goes into a stopped session");
  assert.ok(toasts.length >= 1);
});
