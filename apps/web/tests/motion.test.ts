import assert from "node:assert/strict";
import test from "node:test";
import { easeOutBack } from "../app/lib/motion.ts";

test("report dots have a positive scale as soon as they start to grow", () => {
  assert.equal(easeOutBack(0), 0);
  assert.ok(easeOutBack(Number.EPSILON / 8) > 0);
  assert.ok(easeOutBack(0.8) > 1);
  assert.equal(easeOutBack(1), 1);
});
