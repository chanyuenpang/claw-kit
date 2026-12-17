// Run with the installed DSH Node runtime and DSH_INSTALL_DIR. Does not bind a port.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import path from "node:path";
import { PassThrough, Readable } from "node:stream";
import { pathToFileURL } from "node:url";
import adapter from "../lib/index.js";

const require = createRequire(path.join(process.env.DSH_INSTALL_DIR, "package.json"));
const load = (name) => import(pathToFileURL(require.resolve(name)));
const { Context, Service } = await load("@deepseek-ai/cordis");
const connection = await load("@deepseek-ai/dsh-client-connection");
const { workspaceRecord } = await load("@deepseek-ai/dsh-workspace");
const root = new Context();
const routes = new Map(), tools = new Set();
const record = { id: "registered", ...workspaceRecord.parse({
  path: process.cwd(), title: "Registered project", sessionIds: [],
  createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z",
}) };

const provide = (key, methods) => root.plugin((ctx) => {
  Object.assign(new Service(ctx, key), methods);
});

try {
  await provide("subprocess", {});
  await provide("tools", { register(tool) { tools.add(tool.name); } });
  await provide("systemPrompt", { section() {}, context() {} });
  await provide("skills", {});
  await provide("goals", {});
  await provide("workspaceRegistry", { list: () => [record], get: (id) => id === record.id ? record : undefined });
  const fiber = root.plugin(adapter);
  await fiber;
  assert.equal(tools.has("claw_run"), true, "tool must load even without a WebServer");

  await root.plugin(connection);
  await provide("webServer", { register(route) {
    routes.set(route.path, route);
    return () => routes.delete(route.path);
  } });

  const channel = "/claw-project-config";
  const route = routes.get(channel);
  assert.ok(route, "settings RPC must register after both Host services arrive");
  assert.equal(route.auth, "required");
  assert.ok(routes.has("/claw-session-lifecycle"));

  const req = Object.assign(Readable.from([Buffer.from(JSON.stringify({
    type: "client-request", rpcId: "settings-read", method: "list", payload: {},
  }))]), { url: `${channel}/list`, method: "POST", headers: { "content-type": "application/json" } });
  const res = Object.assign(new PassThrough(), { writeHead(code) { this.statusCode = code; } });
  const chunks = [];
  res.on("data", (chunk) => chunks.push(chunk));
  await route.handler(req, res, root.get("connection").browserPeer);
  assert.equal(res.statusCode, 200);
  assert.deepEqual(JSON.parse(Buffer.concat(chunks)), {
    type: "server-response", rpcId: "settings-read",
    result: { ok: true, value: { items: [{ workspaceId: record.id, title: record.title }] } },
  });

  await fiber.dispose();
  assert.ok(!routes.has(channel) && !routes.has("/claw-session-lifecycle"), "adapter disposal removes both RPC routes");
} finally {
  await root.fiber.dispose();
}
console.log("DSH settings Host integration passed");
