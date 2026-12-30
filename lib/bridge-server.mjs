// Loopback-only HTTP host for the DSH web bridge.
//
// The bridge serves the shared Workbench page and forwards every API request to
// the handlers already registered on the DSH connection. It owns no application
// state, indexes or settings: the bridge application authenticates each request
// (token then HttpOnly cookie), and its route table forwards to DSH.

import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const CONTENT_TYPES = {
  "/": ["text/html; charset=utf-8", "index.html"],
  "/bridge-shell.js": ["text/javascript; charset=utf-8", "bridge-shell.js"],
  "/bridge-boot.js": ["text/javascript; charset=utf-8", "bridge-boot.js"],
  "/focusing-client.js": ["text/javascript; charset=utf-8", "../lib/client.js"],
  "/theme.css": ["text/css; charset=utf-8", "theme.css"],
  "/icon.svg": ["image/svg+xml", "icon.svg"],
  "/vendor/preact.umd.js": ["text/javascript; charset=utf-8", "vendor/preact.umd.js"],
  "/vendor/preact-hooks.umd.js": ["text/javascript; charset=utf-8", "vendor/preact-hooks.umd.js"],
  "/vendor/preact-compat.umd.js": ["text/javascript; charset=utf-8", "vendor/preact-compat.umd.js"],
  "/vendor/PREACT-LICENSE.txt": ["text/plain; charset=utf-8", "vendor/PREACT-LICENSE.txt"],
};
const LOOPBACK = new Set(["127.0.0.1", "::1", "localhost"]);
const LOOPBACK_HOSTNAMES = new Set(["127.0.0.1", "::1", "localhost"]);
const REQUEST_BODY_LIMIT = 65536;

function json(response, status, body) {
  const text = JSON.stringify(body);
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(text),
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  response.end(text);
}

async function sendFetchResponse(response, fetchResponse) {
  const body = Buffer.from(await fetchResponse.arrayBuffer());
  response.writeHead(fetchResponse.status, Object.fromEntries(fetchResponse.headers));
  response.end(body);
}

async function asFetchRequest(request, limit = REQUEST_BODY_LIMIT) {
  const chunks = [];
  let size = 0;
  if (request.method !== "GET" && request.method !== "HEAD") {
    for await (const chunk of request) {
      size += chunk.length;
      if (size > limit) throw new Error("Request body is too large");
      chunks.push(chunk);
    }
  }
  const headers = new Headers();
  for (const [key, value] of Object.entries(request.headers)) {
    if (value !== undefined) headers.set(key, Array.isArray(value) ? value.join(", ") : String(value));
  }
  const controller = new AbortController();
  request.once("aborted", () => controller.abort());
  return new Request(`http://${request.headers.host || "localhost"}${request.url}`, {
    method: request.method,
    headers,
    body: chunks.length ? Buffer.concat(chunks) : undefined,
    signal: controller.signal,
  });
}

function trustedRequest(request, expectedPort) {
  // Binding to loopback is not enough: a malicious domain can re-resolve to
  // 127.0.0.1 and make Origin and Host agree. Both must be independently
  // constrained to the actual loopback listener and its exact port.
  const header = String(request.headers.host ?? "").toLowerCase();
  const match = /^(\[[0-9a-f:.]+\]|[^/\s:]+)(?::(\d+))?$/.exec(header);
  if (!match) return false;
  const hostname = match[1].replace(/^\[|\]$/g, "");
  if (!LOOPBACK_HOSTNAMES.has(hostname) || Number(match[2] ?? 80) !== expectedPort) return false;
  if (request.headers["sec-fetch-site"] === "cross-site") return false;
  const origin = request.headers.origin;
  if (!origin) return true;
  try {
    const parsed = new URL(origin);
    const originHostname = parsed.hostname.replace(/^\[|\]$/g, "");
    return parsed.protocol === "http:"
      && parsed.host.toLowerCase() === header
      && LOOPBACK_HOSTNAMES.has(originHostname)
      && Number(parsed.port || 80) === expectedPort;
  } catch { return false; }
}

/**
 * Start the loopback-only HTTP host for a DSH bridge application. Port 0
 * selects a free port. Returns the exact origin plus a close() that also closes
 * the bridge application.
 */
export async function startBridgeServer({
  app, host = "127.0.0.1", port = 0, onRequest,
} = {}) {
  if (typeof app?.routes?.get !== "function" || typeof app?.capabilities !== "function") {
    throw new Error("The bridge server needs a DSH bridge application");
  }
  if (!LOOPBACK.has(host)) throw new Error("The DSH bridge is loopback-only: use 127.0.0.1, ::1 or localhost");
  const numericPort = Number(port);
  if (!Number.isInteger(numericPort) || numericPort < 0 || numericPort > 65535) throw new Error("Invalid port");
  const webDir = fileURLToPath(new URL("../web/", import.meta.url));

  const server = createServer(async (request, response) => {
    try {
      if (!trustedRequest(request, server.address().port)) return json(response, 403, { ok: false, reason: "untrusted-host-or-origin" });
      const intercepted = await onRequest?.(request);
      if (intercepted) return await sendFetchResponse(response, intercepted);
      const url = new URL(request.url, `http://${request.headers.host || "localhost"}`);

      if (url.pathname === "/api/v1/health" && request.method === "GET") {
        return json(response, 200, { ok: true, service: "dsh-focusing", version: 1 });
      }
      if (url.pathname === "/api/v1/capabilities" && request.method === "GET") {
        return json(response, 200, { ok: true, capabilities: app.capabilities() });
      }
      const route = app.routes.get(url.pathname);
      if (route && (!route.methods || route.methods.includes(request.method))) {
        return await sendFetchResponse(response, await route.fetch(await asFetchRequest(request)));
      }
      if (url.pathname.startsWith("/api/")) return json(response, 404, { ok: false, reason: "not-found" });

      const asset = CONTENT_TYPES[url.pathname];
      if (!asset || (request.method !== "GET" && request.method !== "HEAD")) {
        return json(response, 404, { ok: false, reason: "not-found" });
      }
      const [contentType, filename] = asset;
      const content = readFileSync(`${webDir}${filename}`);
      response.writeHead(200, {
        "content-type": contentType,
        "content-length": content.length,
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
        "content-security-policy": "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'self'",
      });
      if (request.method === "HEAD") response.end();
      else response.end(content);
    } catch (error) {
      const message = String(error?.message ?? error);
      const clientError = error instanceof SyntaxError || error instanceof URIError;
      const status = message === "Request body is too large" ? 413 : clientError ? 400 : 500;
      if (!response.headersSent) json(response, status, { ok: false, reason: status === 500 ? "failed" : "bad-request" });
      else response.end();
    }
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(numericPort, host, resolve);
  });
  const address = server.address();
  const actualHost = typeof address === "object" && address?.address === "::1" ? "[::1]" : host;
  const origin = `http://${actualHost}:${address.port}`;
  let closing;
  return {
    app,
    server,
    origin,
    host,
    port: address.port,
    close: () => closing ??= (async () => {
      await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
      await app.close?.();
    })(),
  };
}
