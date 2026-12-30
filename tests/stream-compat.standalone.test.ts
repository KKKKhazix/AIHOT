import { parse } from "@babel/parser";
import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { createContext, runInContext } from "node:vm";
import { streamsLoaderScript, TEXT_ENCODER_STREAM_BOOT_SCRIPT } from "../apps/web/app/lib/stream-compat.ts";

test("inline stream scripts parse without optional chaining on iOS 12 and Chrome 79", () => {
  // Inline strings bypass the Vite build target, even in branches the browser never runs.
  for (const script of [streamsLoaderScript("/assets/ponyfill.js"), TEXT_ENCODER_STREAM_BOOT_SCRIPT]) {
    const { tokens } = parse(script, { tokens: true });
    assert.ok(!tokens!.some(token => token.type.label === "?."));
  }
});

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

test("Firefox 100 can decode the initial handoff and a native fetch body", async () => {
  // Firefox 100 has native readable streams, but pipeThrough and TransformStream
  // were both added in 102. Keep the response stream native in this regression.
  const ponyfill = readFileSync(new URL(import.meta.resolve("web-streams-polyfill/dist/ponyfill.js")), "utf8");
  const url = "/assets/ponyfill-example.js";
  let loaded = false;
  const context = createContext({ TextEncoder, TextDecoder, NativeReadableStream: ReadableStream, Response });
  runInContext(`
    globalThis.ReadableStream = class extends NativeReadableStream {};
    Object.defineProperty(ReadableStream.prototype, "pipeThrough", { value: undefined, writable: true });
    Object.defineProperty(ReadableStream.prototype, Symbol.asyncIterator, { value: undefined });
  `, context);
  const nativeReadableStream = context.ReadableStream;
  context.window = context;
  context.document = {
    write(html: string) {
      assert.equal(html, `<script id="aihot-streams-ponyfill" src="${url}"></script>`);
      runInContext(ponyfill, context);
      loaded = true;
    },
    getElementById: () => ({ remove() {} }),
  };
  runInContext(streamsLoaderScript(url), context);
  assert.ok(loaded);
  runInContext(TEXT_ENCODER_STREAM_BOOT_SCRIPT, context);
  assert.equal(context.ReadableStream, nativeReadableStream);

  const result = await runInContext(`(async () => {
    const handoff = new ReadableStream({
      start(controller) {
        controller.enqueue("新闻😀");
        controller.close();
      }
    }).pipeThrough(new TextEncoderStream());
    const decode = async stream => {
      const decoder = new TextDecoder();
      const reader = stream.pipeThrough(new TransformStream({
        transform(chunk, controller) {
          controller.enqueue(decoder.decode(chunk, { stream: true }));
        }
      })).getReader();
      let result = "";
      for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) result += chunk.value;
      return result;
    };
    const body = new Response("模型榜").body;
    Object.setPrototypeOf(body, ReadableStream.prototype);
    return [await decode(handoff), await decode(body)];
  })()`, context);
  assert.deepEqual(Array.from(result), ["新闻😀", "模型榜"]);
});

test("browsers with native transform streams do not load the ponyfill", () => {
  const context = createContext({ ReadableStream, TransformStream });
  runInContext(streamsLoaderScript("/assets/ponyfill.js"), context);
});
