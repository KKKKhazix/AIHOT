import "./setup.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import Fastify, { type InjectOptions } from "fastify";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { McpServer } from "@modelcontextprotocol/server";
import { MCP_TOOLS, mcpToolName } from "@aihot/contracts/mcp";
import { installModules } from "@aihot/backend/modules";
import { z } from "zod";
import { registerMcp } from "../apps/api/src/routes/mcp.ts";

// The SDK advertises tools.listChanged unless told otherwise, and a 2026-07-28 client that handles list
// changes then keeps a listen stream open for its whole session: an idle connection per agent. A client
// that listens anyway gets the protocol's answer for a method the server does not implement, at once.
test("an MCP client opens no listen stream, and one that asks is refused at once", { timeout: 5000 }, async () => {
  const app = Fastify();
  const methods: string[] = [];
  app.addHook("onRequest", async (req) => { methods.push(String(req.headers["mcp-method"] ?? req.method)); });
  registerMcp(app);
  const address = await app.listen({ host: "127.0.0.1", port: 0 });
  const client = new Client({ name: "listen-check", version: "1.0.0" }, {
    listChanged: { tools: { onChanged: () => {} } },
    versionNegotiation: { mode: { pin: "2026-07-28" } },
  });
  try {
    await client.connect(new StreamableHTTPClientTransport(new URL(`${address}/api/mcp`)));
    assert.equal((await client.listTools()).tools.length, MCP_TOOLS.length);
    assert.equal(client.getServerCapabilities()?.tools?.listChanged, false);
    assert.equal(client.autoOpenedSubscription, undefined);
    assert.ok(!methods.includes("subscriptions/listen"), methods.join(","));

    await assert.rejects(client.listen({ toolsListChanged: true }));
    const response = await fetch(`${address}/api/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2026-07-28", "mcp-method": "subscriptions/listen" },
      body: JSON.stringify({ jsonrpc: "2.0", id: "listen-1", method: "subscriptions/listen", params: {
        _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {} },
        notifications: { toolsListChanged: true },
      } }),
    });
    assert.equal(response.status, 404);
    assert.deepEqual(await response.json(), { jsonrpc: "2.0", id: "listen-1", error: { code: -32601, message: "Method not found" } });
    assert.equal((await client.listTools()).tools.length, MCP_TOOLS.length, "ordinary calls are unaffected");
  } finally {
    await client.close();
    app.server.closeAllConnections();
    await app.close();
  }
});

test("MCP handles concurrent legacy and modern initialize, discover and tools/list via pre-encoded static responses while preserving protocol rejections", async () => {
  const app = Fastify();
  registerMcp(app);
  try {
    const modernMeta = { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {} };
    const reqs = Array.from({ length: 16 }, (_, i) => {
      if (i % 4 === 0) {
        return app.inject({
          method: "POST", url: "/api/mcp",
          headers: { host: "localhost", "content-type": "application/json", accept: "application/json, text/event-stream" },
          payload: { jsonrpc: "2.0", id: `init-${i}`, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "burst", version: "1.0.0" } } },
        });
      }
      if (i % 4 === 1) {
        return app.inject({
          method: "POST", url: "/api/mcp",
          headers: { host: "localhost", "content-type": "application/json", accept: "application/json, text/event-stream" },
          payload: { jsonrpc: "2.0", id: `legacy-list-${i}`, method: "tools/list", params: {} },
        });
      }
      if (i % 4 === 2) {
        return app.inject({
          method: "POST", url: "/api/mcp",
          headers: { host: "localhost", "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2026-07-28", "mcp-method": "tools/list" },
          payload: { jsonrpc: "2.0", id: `modern-list-${i}`, method: "tools/list", params: { _meta: modernMeta } },
        });
      }
      return app.inject({
        method: "POST", url: "/api/mcp",
        headers: { host: "localhost", "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2026-07-28", "mcp-method": "server/discover" },
        payload: { jsonrpc: "2.0", id: `discover-${i}`, method: "server/discover", params: { _meta: modernMeta } },
      });
    });
    const responses = await Promise.all(reqs);
    for (const [i, res] of responses.entries()) {
      assert.equal(res.statusCode, 200, res.body);
      assert.equal(res.headers["cache-control"], "no-store");
      const json = res.json();
      if (i % 4 === 0) {
        assert.equal(json.id, `init-${i}`);
        assert.equal(json.result.protocolVersion, "2025-03-26");
        assert.equal(json.result.capabilities.tools.listChanged, false);
      } else if (i % 4 === 1) {
        assert.equal(json.id, `legacy-list-${i}`);
        assert.equal(json.result.tools.length, MCP_TOOLS.length);
      } else if (i % 4 === 2) {
        assert.equal(json.id, `modern-list-${i}`);
        assert.equal(json.result.tools.length, MCP_TOOLS.length);
        assert.ok(json.result._meta?.["io.modelcontextprotocol/serverInfo"]);
      } else {
        assert.equal(json.id, `discover-${i}`);
        assert.equal(json.result.capabilities.tools.listChanged, false);
        assert.ok(json.result._meta?.["io.modelcontextprotocol/serverInfo"]);
      }
    }
    // Missing Accept header on legacy initialize still falls through to SDK 406 rejection.
    const badAccept = await app.inject({
      method: "POST", url: "/api/mcp",
      headers: { host: "localhost", "content-type": "application/json", accept: "application/json" },
      payload: { jsonrpc: "2.0", id: 99, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "bad", version: "1.0.0" } } },
    });
    assert.equal(badAccept.statusCode, 406);

    // Malformed envelope claims, invalid optional envelope keys and modern headers on initialize
    // must still hit the SDK's validation ladder instead of returning 200 via the static fast path.
    const invalidClaim = await app.inject({
      method: "POST", url: "/api/mcp",
      headers: { host: "localhost", "content-type": "application/json", accept: "application/json, text/event-stream" },
      payload: { jsonrpc: "2.0", id: "bad-claim", method: "tools/list", params: { _meta: { "io.modelcontextprotocol/protocolVersion": 123 } } },
    });
    assert.equal(invalidClaim.statusCode, 400, invalidClaim.body);
    assert.equal(invalidClaim.json().error.code, -32602);

    for (const method of ["tools/list", "server/discover"] as const) {
      const badMeta = await app.inject({
        method: "POST", url: "/api/mcp",
        headers: { host: "localhost", "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2026-07-28", "mcp-method": method },
        payload: {
          jsonrpc: "2.0", id: `bad-meta-${method}`, method,
          params: { _meta: { ...modernMeta, "io.modelcontextprotocol/logLevel": "not-a-level", "io.modelcontextprotocol/clientInfo": 123 } },
        },
      });
      assert.equal(badMeta.statusCode, 400, `${method}: ${badMeta.body}`);
      assert.equal(badMeta.json().error.code, -32602);
    }

    const modernInitHeader = await app.inject({
      method: "POST", url: "/api/mcp",
      headers: { host: "localhost", "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2026-09-01" },
      payload: { jsonrpc: "2.0", id: "modern-init", method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "bad", version: "1.0.0" } } },
    });
    assert.equal(modernInitHeader.statusCode, 400, modernInitHeader.body);
    assert.equal(modernInitHeader.json().error.code, -32020);

    // Malformed initialize params must fall through to the SDK schema check instead of returning cached 200 results.
    for (const [label, params] of [
      ["bad-capabilities", { protocolVersion: "2025-03-26", capabilities: { roots: "bad" }, clientInfo: { name: "bad", version: "1.0.0" } }],
      ["bad-client-info", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "bad", version: "1.0.0", websiteUrl: 123 } }],
    ] as const) {
      const res = await app.inject({
        method: "POST", url: "/api/mcp",
        headers: { host: "localhost", "content-type": "application/json", accept: "application/json, text/event-stream" },
        payload: { jsonrpc: "2.0", id: label, method: "initialize", params },
      });
      const body = res.headers["content-type"]?.startsWith("text/event-stream")
        ? JSON.parse(res.body.split("\n").find((line) => line.startsWith("data: "))!.slice(6))
        : res.json();
      assert.equal(body.id, label);
      assert.ok(body.error && !body.result, `${label}: ${res.body}`);
    }
  } finally {
    await app.close();
  }
});

test("stateless MCP rejects unsupported HTTP methods with Allow: POST, OPTIONS before body parsing or exit accounting", async () => {
  const served: string[] = [];
  installModules([{ name: "mcp-method-check", on: { exitServed: (exit) => { served.push(exit); } } }]);
  const app = Fastify();
  registerMcp(app);
  try {
    const preflight = await app.inject({
      method: "OPTIONS", url: "/api/mcp",
      headers: { host: "localhost", origin: "http://localhost:3000" },
    });
    assert.equal(preflight.statusCode, 204);
    assert.equal(preflight.headers.allow, "POST, OPTIONS");
    assert.equal(preflight.headers["access-control-allow-methods"], "POST, GET, DELETE, OPTIONS");

    for (const method of ["GET", "HEAD", "DELETE", "PUT", "PATCH", "TRACE"] as const) {
      const injectMethod = method as InjectOptions["method"];
      const res = await app.inject({
        method: injectMethod, url: "/api/mcp",
        headers: {
          host: "localhost",
          origin: "http://localhost:3000",
          ...(method === "PUT" || method === "PATCH" ? { "content-type": "text/plain" } : {}),
        },
        ...(method === "PUT" || method === "PATCH" ? { payload: "{" } : {}),
      });
      assert.equal(res.statusCode, 405, `${method}: ${res.body}`);
      assert.equal(res.headers.allow, "POST, OPTIONS", method);
      assert.equal(res.headers["cache-control"], "no-store", method);
      assert.equal(res.headers["access-control-allow-origin"], "http://localhost:3000", method);
      if (method === "HEAD") {
        assert.equal(res.body, "");
      } else {
        assert.deepEqual(res.json(), { jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed." }, id: null });
      }

      const badHost = await app.inject({ method: injectMethod, url: "/api/mcp", headers: { host: "evil.invalid" } });
      assert.equal(badHost.statusCode, 421, `${method} bad host`);
      const badOrigin = await app.inject({ method: injectMethod, url: "/api/mcp", headers: { host: "localhost", origin: "https://evil.invalid" } });
      assert.equal(badOrigin.statusCode, 403, `${method} bad origin`);
    }
    const malformedPut = await app.inject({
      method: "PUT", url: "/api/mcp",
      headers: { host: "localhost", origin: "http://localhost:3000", "content-type": "application/json" },
      payload: "{",
    });
    assert.equal(malformedPut.statusCode, 405, malformedPut.body);
    assert.equal(malformedPut.headers.allow, "POST, OPTIONS");
    assert.deepEqual(served, [], "405 responses must not be counted as served MCP traffic");
  } finally {
    installModules([]);
    await app.close();
  }
});

test("legacy pooled McpServer survives a prior 202 notification whose response closes while a slow tools/call runs", { timeout: 5000 }, async () => {
  let releaseTool = () => {};
  let toolStarted = () => {};
  let releaseNotifyFlush = () => {};
  let notifyInOnSend = () => {};
  let notifyClosed = () => {};
  let gate: Promise<void> = Promise.resolve();
  let notifyFlush: Promise<void> = Promise.resolve();
  const tool = "slow_echo";
  const name = mcpToolName(tool);
  installModules([{
    name: "slow-mcp-fixture",
    agent: {
      abilities: [{
        path: "/slow-echo", title: "Slow", ask: "Echo", answer: async () => "ok", etagPrefix: "slow", cacheControl: "no-store",
        mcp: {
          tool, use: "for race check", description: "Wait on gate then reply", input: z.object({ n: z.number().int() }),
          run: async () => {
            toolStarted();
            await gate;
            return { text: "echo-complete", structured: { ok: true } };
          },
        },
      }],
    },
  }]);
  let notifyIndex = 0;
  const app = Fastify();
  // Hold Request A's 202 response flush right after handler.fetch() returned the McpServer to the pool,
  // so Request B deterministically borrows that exact McpServer BEFORE Request A's reply.raw "close" fires.
  app.addHook("onSend", async (_req, reply, payload) => {
    if (reply.statusCode === 202) {
      notifyIndex++;
      if (reply.raw.closed) notifyClosed();
      else reply.raw.once("close", () => notifyClosed());
      notifyInOnSend();
      await notifyFlush;
    }
    return payload;
  });
  registerMcp(app);
  const address = await app.listen({ host: "127.0.0.1", port: 0 });
  const headers = { "content-type": "application/json", accept: "application/json, text/event-stream" };
  let serverBuilds = 0;
  const origRegisterTool = McpServer.prototype.registerTool;
  McpServer.prototype.registerTool = function (...args: Parameters<typeof origRegisterTool>) {
    if (args[0] === name) serverBuilds++;
    return origRegisterTool.apply(this, args);
  };
  try {
    for (const disconnectEarly of [false, true]) {
      const runStartedP = new Promise<void>((resolve) => { toolStarted = resolve; });
      gate = new Promise<void>((resolve) => { releaseTool = resolve; });
      const runNotifyReadyP = new Promise<void>((resolve) => { notifyInOnSend = resolve; });
      const notifyClosedP = new Promise<void>((resolve) => { notifyClosed = resolve; });
      notifyFlush = new Promise<void>((resolve) => { releaseNotifyFlush = resolve; });

      const abortA = new AbortController();
      // Request A: legacy notification finishes handler.fetch (returning McpServer to pools.legacy), paused in onSend.
      const notifyPromise = fetch(`${address}/api/mcp`, {
        method: "POST", headers, signal: abortA.signal,
        body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
      });
      await runNotifyReadyP;
      const buildsAfterA = serverBuilds;
      assert.equal(buildsAfterA, 1, "Request A builds one pooled legacy McpServer for the fixture");

      // Request B: borrows Request A's pooled legacy McpServer and blocks inside slow_echo.
      const callPromise = fetch(`${address}/api/mcp`, {
        method: "POST", headers,
        body: JSON.stringify({ jsonrpc: "2.0", id: `slow-${notifyIndex}`, method: "tools/call", params: { name, arguments: { n: notifyIndex } } }),
      });
      await runStartedP;
      assert.equal(serverBuilds, buildsAfterA, "Request B must reuse Request A's pooled legacy McpServer instead of building a new one");

      // Trigger Request A's reply.raw "close" (either via premature client abort or normal flush) WHILE Request B owns the pooled McpServer.
      if (disconnectEarly) {
        abortA.abort();
        await notifyPromise.catch(() => {});
        releaseNotifyFlush();
      } else {
        releaseNotifyFlush();
        const notifyRes = await notifyPromise;
        assert.equal(notifyRes.status, 202);
        await notifyRes.text();
      }
      await notifyClosedP;
      await new Promise<void>((resolve) => setImmediate(resolve));

      // Release Request B and verify its transport was never closed by Request A's response close/abort.
      releaseTool();
      const callRes = await callPromise;
      assert.equal(callRes.status, 200);
      const raw = await callRes.text();
      assert.ok(raw.length > 0, `disconnectEarly=${disconnectEarly}: pooled legacy tools/call must not return an empty body`);
      const json = callRes.headers.get("content-type")?.startsWith("text/event-stream")
        ? JSON.parse(raw.split("\n").find((line) => line.startsWith("data: "))!.slice(6))
        : JSON.parse(raw);
      assert.equal(json.id, `slow-${notifyIndex}`);
      assert.equal(json.result.content[0].text, "echo-complete");
    }
  } finally {
    McpServer.prototype.registerTool = origRegisterTool;
    releaseNotifyFlush();
    releaseTool();
    installModules([]);
    app.server.closeAllConnections();
    await app.close();
  }
});
