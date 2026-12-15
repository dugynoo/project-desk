import { test } from "node:test";
import assert from "node:assert/strict";
import { keepScroll } from "./chat-scroll.ts";

const box = (text: string, top: number, height = 100) => ({ text, top, bottom: top + height });
const before = [box("a", 0), box("b", 100), box("c", 200), box("d", 300)];

test("keepScroll keeps the first visible message where it was", () => {
  // „b“ bola prvá viditeľná, 30 px pod horným okrajom; po resete sú správy o 100 px nižšie.
  const after = [box("x", 0), box("a", 100), box("b", 200), box("c", 300), box("d", 400), box("e", 500)];
  assert.equal(keepScroll(before, 170, after), 270);
});

test("keepScroll picks the copy of a repeated message nearest its old place", () => {
  // Pôvodná „b“ bola na 100: kópia na 150 je bližšie ako tá na 0.
  const after = [box("b", 0, 50), box("a", 50), box("b", 150), box("c", 250)];
  assert.equal(keepScroll(before, 150, after), 200);
});

test("keepScroll gives up when the visible message is gone", () => {
  assert.equal(keepScroll(before, 150, [box("new", 0), box("chat", 100)]), null);
  assert.equal(keepScroll([], 0, [box("a", 0)]), null);
});
