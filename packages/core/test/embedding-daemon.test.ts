import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import Module, { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  EMBEDDING_DAEMON_PROTOCOL_VERSION,
  PersistentEmbeddingRequestTimeoutError,
  readEmbeddingDaemonState,
  requestPersistentEmbedding,
  sendEmbeddingDaemonRequest,
  type EmbeddingDaemonState,
} from "../src/embedding-daemon-protocol.js";
import { resolveLocalExecutionDevice } from "../src/embedding-local.js";
import { createConfiguredLocalEmbeddingSession } from "../src/embedding-local-runtime.js";
import type { MemoryEmbeddingConfig } from "../src/types.js";

const workerPath = fileURLToPath(new URL("../src/embedding-worker.js", import.meta.url));

test("device sessions serialize cold loads per cache and release the next load after failure", async (t) => {
  const require = createRequire(import.meta.url);
  const modulePath = require.resolve("@huggingface/transformers");
  const original = require.cache[modulePath];
  t.after(() => {
    if (original) require.cache[modulePath] = original;
    else delete require.cache[modulePath];
  });
  const loads: string[] = [];
  const stub = new Module(modulePath);
  stub.loaded = true;
  stub.exports = {
    env: {},
    pipeline: async (_task: string, _model: string, options: { cache_dir: string }) => {
      loads.push(options.cache_dir);
      if (loads.length === 1) {
        await new Promise(resolve => setImmediate(resolve));
        throw new Error("first load failed");
      }
      return async () => ({ data: [1] });
    },
  };
  require.cache[modulePath] = stub;
  const session = (modelCacheDir: string, device: "cpu" | "dml") => createConfiguredLocalEmbeddingSession({
    provider: "local", model: "test-model", outputDimensionality: 1, local: { modelCacheDir },
  }, process.cwd(), device);
  const local = process.cwd();
  const other = path.resolve(os.tmpdir());
  const cpu = await session(local, "cpu");
  const gpu = await session(local, "dml");
  const independent = await session(other, "cpu");
  await Promise.all([
    assert.rejects(cpu.run(["first"]), /first load failed/),
    gpu.run(["second"]),
    independent.run(["third"]),
  ]);
  assert.deepEqual(loads, [local, other, local]);
});

test("automatic search uses CPU while indexing retains platform defaults and explicit choices win", () => {
  const embedding: MemoryEmbeddingConfig = { provider: "local", model: "test-model" };
  const windows = { platform: "win32" as const, env: {} };
  const query = { ...windows, query: true };
  assert.equal(resolveLocalExecutionDevice(embedding, windows), "dml");
  assert.equal(resolveLocalExecutionDevice(embedding, query), "cpu");
  assert.equal(resolveLocalExecutionDevice({ ...embedding, local: { device: "dml" } }, query), "dml");
  assert.equal(resolveLocalExecutionDevice(embedding, { ...query, env: { CLAW_EMBEDDING_DEVICE: "cuda" } }), "cuda");
});

test("query and index devices reuse distinct sessions even if the daemon started under an override", async () => {
  const runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), "claw-embedding-routing-"));
  const eventLog = path.join(runtimeDir, "events.jsonl");
  const env = {
    ...process.env,
    CLAW_EMBEDDING_DAEMON_RUNTIME_DIR: runtimeDir,
    CLAW_EMBEDDING_DAEMON_TEST_MOCK: "1",
    CLAW_EMBEDDING_DAEMON_EVENT_LOG: eventLog,
    CLAW_EMBEDDING_DAEMON_IDLE_TTL_MS: "2000",
    CLAW_EMBEDDING_DAEMON_SESSION_LIMIT: "2",
    CLAW_EMBEDDING_PERSISTENT_WORKER: "1",
    CLAW_EMBEDDING_MOCK: "0",
    CLAW_EMBEDDING_LOCAL_DEVICE: "",
    CLAW_EMBEDDING_DEVICE: "",
  };
  const embedding: MemoryEmbeddingConfig = { provider: "local", model: "test-model", outputDimensionality: 4 };
  const input = { embedding, texts: ["中文查询"] };
  const pinned = { ...env, CLAW_EMBEDDING_LOCAL_DEVICE: "dml" };
  runWorker({ ...input, splitIntoTokenWindows: true }, pinned, runtimeDir, "index");
  await requestPersistentEmbedding({ ...input, projectCwd: process.cwd() }, env);
  runWorker(input, env, runtimeDir, "query");
  runWorker({ ...input, splitIntoTokenWindows: true }, env, runtimeDir, "index-again");
  const events = readEvents(eventLog);
  assert.deepEqual(events.filter(e => e.event === "session.created").map(e => e.requestedDevice), ["dml", "cpu"]);
  assert.equal(events.filter(e => e.event === "request.completed").length, 4);
});

test("an in-flight daemon timeout is terminal and cannot fall back onto a partially written cache", async () => {
  const server = net.createServer((socket) => {
    socket.resume();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const state: EmbeddingDaemonState = {
    protocolVersion: EMBEDDING_DAEMON_PROTOCOL_VERSION,
    instanceId: "timeout-test",
    pid: process.pid,
    port: address.port,
    token: "timeout-token",
    startedAt: new Date().toISOString(),
  };

  try {
    await assert.rejects(
      sendEmbeddingDaemonRequest(
        state,
        {
          embedding: {
            provider: "local",
            model: "jinaai/jina-embeddings-v2-base-zh",
            outputDimensionality: 768,
          },
          texts: ["first model download"],
          projectCwd: process.cwd(),
        },
        { CLAW_EMBEDDING_DAEMON_REQUEST_TIMEOUT_MS: "20" },
      ),
      PersistentEmbeddingRequestTimeoutError,
    );
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});

test("persistent embedding daemon reuses one session across independent workers", { concurrency: false }, async () => {
  const runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), "claw-embedding-daemon-test-"));
  const eventLog = path.join(runtimeDir, "events.jsonl");
  const embedding: MemoryEmbeddingConfig = {
    provider: "local",
    model: "Snowflake/snowflake-arctic-embed-xs",
    local: { device: "cpu" },
  };
  const env = {
    ...process.env,
    CLAW_EMBEDDING_DAEMON_RUNTIME_DIR: runtimeDir,
    CLAW_EMBEDDING_DAEMON_TEST_MOCK: "1",
    CLAW_EMBEDDING_DAEMON_IDLE_TTL_MS: "1000",
    CLAW_EMBEDDING_DAEMON_EVENT_LOG: eventLog,
  };

  const first = runWorker({ embedding, texts: ["first uncached query"] }, env, runtimeDir, "first");
  const second = runWorker({ embedding, texts: ["second uncached query"] }, env, runtimeDir, "second");
  assert.equal(first.vectors.length, 1);
  assert.equal(second.vectors.length, 1);
  assert.notDeepEqual(first.vectors[0], second.vectors[0]);

  const state = readEmbeddingDaemonState(runtimeDir);
  assert.ok(state);
  await waitFor(() => readEvents(eventLog).some((event) => event.event === "daemon.stopped"), 3000);
  const events = readEvents(eventLog);
  const started = events.filter((event) => event.event === "daemon.started");
  const sessions = events.filter((event) => event.event === "session.created");
  const requests = events.filter((event) => event.event === "request.completed");
  assert.equal(started.length, 1);
  assert.equal(sessions.length, 1);
  assert.equal(requests.length, 2);
  assert.ok(events.every((event) => event.pid === state.pid));
  assert.equal(readEmbeddingDaemonState(runtimeDir), null);
});

test("persistent embedding worker kill switch preserves one-shot behavior", { concurrency: false }, () => {
  const runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), "claw-embedding-disabled-test-"));
  const eventLog = path.join(runtimeDir, "events.jsonl");
  const output = runWorker(
    {
      embedding: {
        provider: "local",
        model: "Snowflake/snowflake-arctic-embed-xs",
        local: { device: "cpu" },
      },
      texts: ["disabled query"],
    },
    {
      ...process.env,
      CLAW_EMBEDDING_MOCK: "1",
      CLAW_EMBEDDING_PERSISTENT_WORKER: "0",
      CLAW_EMBEDDING_DAEMON_RUNTIME_DIR: runtimeDir,
      CLAW_EMBEDDING_DAEMON_EVENT_LOG: eventLog,
    },
    runtimeDir,
    "disabled",
  );
  assert.equal(output.vectors.length, 1);
  assert.equal(fs.existsSync(eventLog), false);
  assert.equal(readEmbeddingDaemonState(runtimeDir), null);
});

function runWorker(
  input: { embedding: MemoryEmbeddingConfig; texts: string[]; splitIntoTokenWindows?: boolean },
  env: NodeJS.ProcessEnv,
  runtimeDir: string,
  name: string,
): { dimensions: number; vectors: number[][] } {
  const outputPath = path.join(runtimeDir, `${name}.json`);
  const result = spawnSync(process.execPath, [workerPath], {
    cwd: process.cwd(),
    env,
    input: JSON.stringify({ ...input, outputPath }),
    encoding: "utf-8",
    timeout: 10000,
    windowsHide: true,
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  return JSON.parse(fs.readFileSync(outputPath, "utf-8")) as { dimensions: number; vectors: number[][] };
}

function readEvents(target: string): Array<{ event: string; pid: number; requestedDevice?: string }> {
  if (!fs.existsSync(target)) {
    return [];
  }
  return fs.readFileSync(target, "utf-8")
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line) as { event: string; pid: number });
}

async function waitFor(predicate: () => boolean, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.fail(`Timed out after ${timeoutMs}ms.`);
}
