import assert from "node:assert/strict";
import { test } from "node:test";
import { createContext, runInContext } from "node:vm";
import { TEXT_ENCODER_STREAM_BOOT_SCRIPT } from "../apps/web/app/lib/stream-compat.ts";

test("server handoff works when WebKit provides streams but lacks TextEncoderStream", async () => {
  const context = createContext({ TextEncoder, TransformStream, ReadableStream });
  context.window = context;
  runInContext(TEXT_ENCODER_STREAM_BOOT_SCRIPT, context);
  const result = runInContext(`new ReadableStream({
    start(controller) {
      for (const chunk of ["新闻", "\\ud83d", "", "\\ude00", "末尾", "\\ud800"]) controller.enqueue(chunk);
      controller.close();
    }
  }).pipeThrough(new TextEncoderStream())`, context);
  assert.equal(await new Response(result).text(), "新闻😀末尾�");
});

test("the native encoder stream is kept", () => {
  const context = createContext({ TextEncoder, TextEncoderStream, TransformStream });
  context.window = context;
  runInContext(TEXT_ENCODER_STREAM_BOOT_SCRIPT, context);
  assert.equal(context.TextEncoderStream, TextEncoderStream);
});
