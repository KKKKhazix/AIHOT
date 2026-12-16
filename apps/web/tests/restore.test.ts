import assert from "node:assert/strict";
import { test } from "node:test";
import { readSnapshot, saveSnapshot } from "../app/lib/restore.ts";

test("an older browser saves the visible reading position while a date closes", () => {
  const exiting = { closest: (selector: string) => selector === ".fx-collapse.fx-exit" ? {} : null };
  const departingCard = {
    dataset: { cardKey: "closing" },
    parentElement: exiting,
    getBoundingClientRect() { assert.fail("a card in a closing date cannot anchor the list"); },
  };
  const visibleCard = {
    dataset: { cardKey: "visible" },
    parentElement: { closest: () => null },
    getBoundingClientRect: () => ({ top: 52, bottom: 132 }),
  };
  Object.assign(globalThis, {
    document: Object.assign(new EventTarget(), {
      querySelectorAll(selector: string) {
        // Chrome 86 rejects a complex selector inside :not().
        if (/:not\([^)]*\s/.test(selector)) throw new DOMException("Invalid selector", "SyntaxError");
        return [departingCard, visibleCard];
      },
    }),
    window: Object.assign(new EventTarget(), { scrollY: 240 }),
  });

  saveSnapshot("article-return", { collapsed: ["earlier"] }, true);
  const snapshot = readSnapshot("article-return");
  assert.deepEqual(snapshot?.anchor, { key: "visible", offset: 52 });
  assert.deepEqual(snapshot?.data, { collapsed: ["earlier"] });
  assert.equal(snapshot?.scrollY, 240);
});
