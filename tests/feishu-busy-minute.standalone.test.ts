// Failure case: a content card sent in Feishu's busy hour or half hour is refused (11232) and never resent.
import assert from "node:assert/strict";
import { test } from "node:test";
import { feishuBusyUntil } from "@aihot/backend/notify/feishu";

const at = (t: string) => feishuBusyUntil(new Date(`2026-01-05T${t}+08:00`))?.toISOString() ?? null;
const end = (t: string) => new Date(`2026-01-05T${t}+08:00`).toISOString();

test("content pushes wait from half a minute before the hour or half hour to the end of its minute", () => {
  assert.equal(at("08:30:00.190"), end("08:31:00"));
  assert.equal(at("13:59:30"), end("14:01:00"));
  assert.equal(at("14:00:59.999"), end("14:01:00"));
  assert.equal(at("23:59:45"), new Date("2026-01-06T00:01:00+08:00").toISOString());
  for (const t of ["08:29:29.999", "08:31:00", "08:59:29", "08:15:00", "09:01:00"]) assert.equal(at(t), null, t);
});
