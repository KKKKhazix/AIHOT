import assert from "node:assert/strict";
import { test } from "node:test";
import { posterLines } from "@aihot/contracts/poster-text";

const glyphs = new Intl.Segmenter("zh", { granularity: "grapheme" });
const width = (text: string) => Array.from(glyphs.segment(text)).length;

test("mixed-language headlines keep versions, brackets and units together", () => {
  const text = "发布 GPT-5.2（预览版），支持 32GB 内存";
  const rows = posterLines(text, 10, 4, width, true);
  assert.equal(rows.join("").replaceAll(" ", ""), text.replaceAll(" ", ""));
  assert.ok(rows.some(row => row.includes("GPT-5.2")));
  assert.ok(rows.some(row => row.includes("32GB")));
  for (const row of rows) {
    assert.doesNotMatch(row, /^[），]|（$/);
    assert.ok(width(row) <= 10);
  }
});

test("a balanced headline avoids a one-word last line and a clipped one ends on a word", () => {
  const text = "Get the latest news on AI";
  assert.deepEqual(posterLines(text, 22, 2, width, true), ["Get the latest", "news on AI"]);
  assert.deepEqual(posterLines(text, 19, 1, width), ["Get the latest…"]);
  assert.deepEqual(posterLines(text, 19, 0, width), []);
});

test("long unbroken names wrap without splitting a visible character", () => {
  const text = "a\u0301👩🏽\u200d🚀b\u0301👨\u200d👧";
  const lines = posterLines(text, 2, 2, width);
  assert.deepEqual(lines, ["a\u0301👩🏽\u200d🚀", "b\u0301👨\u200d👧"]);
  assert.deepEqual(posterLines(text, 2, 1, width), ["a\u0301…"]);
});
