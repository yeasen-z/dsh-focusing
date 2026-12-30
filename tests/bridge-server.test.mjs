import test from "node:test";
import assert from "node:assert/strict";
import { startBridgeServer } from "../lib/bridge-server.mjs";

function fakeBridge() {
  const calls = [];
  let closed = 0;
  const app = {
    capabilities: () => ({ nativeDsh: true, canAsk: true, canOpenSession: false }),
    routes: {
      get: path => path.startsWith("/api/dsh-focusing.") ? {
        methods: ["GET", "POST"],
        fetch: async request => {
          const url = new URL(request.url);
          const body = request.method === "POST" ? await request.text() : undefined;
          calls.push({ method: request.method, path: url.pathname, query: url.searchParams, body });
          return Response.json({ ok: true, path: url.pathname });
        },
      } : undefined,
    },
    onRequest(request) {
      const url = new URL(request.url, "http://127.0.0.1");
      if (url.searchParams.get("token") === "test-token") {
        return new Response(null, {
          status: 302,
          headers: { location: "/", "set-cookie": "focusing_bridge=test-token; HttpOnly; SameSite=Strict" },
        });
      }
      if (String(request.headers.cookie ?? "").includes("focusing_bridge=test-token")) return undefined;
      return Response.json({ ok: false, reason: "unauthorized" }, { status: 401 });
    },
    async close() { closed += 1; },
  };
  return { app, calls, closedCount: () => closed };
}

test("loopback host serves the bridge shell and its assets, then closes the bridge app once", async () => {
  const { app, closedCount } = fakeBridge();
  await assert.rejects(startBridgeServer({ app, host: "0.0.0.0", port: 0 }), /loopback/);
  await assert.rejects(startBridgeServer({ app, port: 70000 }), /Invalid port/);
  await assert.rejects(startBridgeServer({ port: 0 }), /bridge application/);

  const running = await startBridgeServer({ app, port: 0, onRequest: app.onRequest });
  try {
    assert.match(running.origin, /^http:\/\/127\.0\.0\.1:\d+$/);
    const bootstrap = await fetch(`${running.origin}/?token=test-token`, { redirect: "manual" });
    const cookie = bootstrap.headers.get("set-cookie").split(";")[0];
    const authenticated = (path, init = {}) => fetch(`${running.origin}${path}`, { ...init, headers: { cookie, ...init.headers } });
    assert.equal((await fetch(`${running.origin}/api/v1/health`)).status, 401);
    const health = await authenticated("/api/v1/health");
    assert.equal(health.status, 200);
    assert.equal((await health.json()).ok, true);
    const capabilities = await authenticated("/api/v1/capabilities").then(response => response.json());
    assert.equal(capabilities.capabilities.nativeDsh, true);
    const html = await authenticated("/");
    assert.equal(html.status, 200);
    const text = await html.text();
    assert.match(text, /bridge-shell\.js[\s\S]*bridge-boot\.js/);
    assert.match(text, /\/focusing-client\.js/);
    assert.doesNotMatch(text, /standalone/);
    for (const asset of ["/bridge-shell.js", "/bridge-boot.js", "/focusing-client.js", "/theme.css", "/icon.svg", "/vendor/preact.umd.js", "/vendor/preact-hooks.umd.js", "/vendor/preact-compat.umd.js", "/vendor/PREACT-LICENSE.txt"]) {
      assert.equal((await authenticated(asset)).status, 200, asset);
    }
  } finally {
    await running.close();
    await running.close();
  }
  assert.equal(closedCount(), 1);
});

test("every request needs the bridge cookie; API calls forward to the bridge route table", async () => {
  const { app, calls } = fakeBridge();
  const running = await startBridgeServer({ app, port: 0, onRequest: app.onRequest });
  try {
    const unauthorized = await fetch(`${running.origin}/`);
    assert.equal(unauthorized.status, 401);
    assert.equal((await unauthorized.json()).reason, "unauthorized");
    const bootstrap = await fetch(`${running.origin}/?token=test-token`, { redirect: "manual" });
    assert.equal(bootstrap.status, 302);
    assert.equal(bootstrap.headers.get("location"), "/");
    const cookie = bootstrap.headers.get("set-cookie").split(";")[0];

    const post = await fetch(`${running.origin}/api/dsh-focusing.rooms?tag=project%3Aapp&tag=source%3Adsh`, {
      method: "POST",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({ action: "speak", room: "r1" }),
    });
    assert.equal(post.status, 200);
    assert.deepEqual(await post.json(), { ok: true, path: "/api/dsh-focusing.rooms" });
    const forwarded = calls.at(-1);
    assert.equal(forwarded.method, "POST");
    assert.equal(forwarded.path, "/api/dsh-focusing.rooms");
    assert.deepEqual(forwarded.query.getAll("tag"), ["project:app", "source:dsh"]);
    assert.deepEqual(JSON.parse(forwarded.body), { action: "speak", room: "r1" });

    const get = await fetch(`${running.origin}/api/dsh-focusing.records?range=all`, { headers: { cookie } });
    assert.equal(get.status, 200);
    assert.equal(calls.at(-1).method, "GET");
    assert.equal(calls.at(-1).query.get("range"), "all");

    for (const removed of ["/api/v1/sessions?range=all", "/api/v1/settings", "/api/v1/tags", "/api/v1/sources", "/api/v1/activity", "/api/other"]) {
      const response = await fetch(`${running.origin}${removed}`, { headers: { cookie } });
      assert.equal(response.status, 404, removed);
      assert.equal((await response.json()).reason, "not-found", removed);
    }
  } finally {
    await running.close();
  }
});

test("cross-origin requests are refused and oversized route bodies return 413", async () => {
  const { app, calls } = fakeBridge();
  const running = await startBridgeServer({ app, port: 0, onRequest: app.onRequest });
  const cookie = "focusing_bridge=test-token";
  try {
    const rebinding = await fetch(`${running.origin}/api/v1/health`, {
      headers: { host: `evil.example:${running.port}`, origin: `http://evil.example:${running.port}` },
    });
    assert.equal(rebinding.status, 403, "matching malicious Host and Origin cannot bypass the loopback allowlist");
    const crossSite = await fetch(`${running.origin}/api/dsh-focusing.records?range=all`, {
      headers: { cookie, "sec-fetch-site": "cross-site" },
    });
    assert.equal(crossSite.status, 403);
    const foreignOrigin = await fetch(`${running.origin}/api/dsh-focusing.rooms`, {
      method: "POST",
      headers: { cookie, origin: "https://evil.example", "content-type": "application/json" },
      body: JSON.stringify({ action: "speak" }),
    });
    assert.equal(foreignOrigin.status, 403);
    assert.equal(calls.length, 0, "refused requests never reach the bridge routes");

    const oversized = await fetch(`${running.origin}/api/dsh-focusing.rooms`, {
      method: "POST",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({ request: "x".repeat(70000) }),
    });
    assert.equal(oversized.status, 413);
    assert.deepEqual(await oversized.json(), { ok: false, reason: "bad-request" });
    assert.equal(calls.length, 0, "oversized requests never reach the bridge routes");
  } finally {
    await running.close();
  }
});
