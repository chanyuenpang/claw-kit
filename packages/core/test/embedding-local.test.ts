import test from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_LOCAL_EMBEDDING_DIMENSIONS,
  DEFAULT_LOCAL_EMBEDDING_MODEL,
  resolveDefaultLocalEmbeddingDimensions,
} from "../src/embedding-defaults.js";
import {
  buildLocalDeviceAttemptOrder,
  createLocalEmbeddingSession,
  resolveLocalExecutionDevice,
  resolveLocalTokenizerMaxLength,
  runLocalEmbeddingWithFallback,
} from "../src/embedding-local.js";
import type { MemoryEmbeddingConfig } from "../src/types.js";

function createEmbedding(local: MemoryEmbeddingConfig["local"] = {}): MemoryEmbeddingConfig {
  return {
    provider: "local",
    model: "Snowflake/snowflake-arctic-embed-xs",
    local,
  };
}

test("default local embedding uses Bekko a8m at 384 dimensions and preserves Jina and Snowflake dimensions", () => {
  assert.equal(DEFAULT_LOCAL_EMBEDDING_MODEL, "hotchpotch/bekko-embedding-v1-a8m");
  assert.equal(DEFAULT_LOCAL_EMBEDDING_DIMENSIONS, 384);
  assert.equal(resolveDefaultLocalEmbeddingDimensions(DEFAULT_LOCAL_EMBEDDING_MODEL), 384);
  assert.equal(resolveDefaultLocalEmbeddingDimensions("jinaai/jina-embeddings-v2-base-zh"), 768);
  assert.equal(resolveDefaultLocalEmbeddingDimensions("Snowflake/snowflake-arctic-embed-m-v2.0"), 768);
  assert.equal(resolveDefaultLocalEmbeddingDimensions("Snowflake/snowflake-arctic-embed-xs"), 384);
});

test("resolveLocalExecutionDevice prefers environment override over config and platform defaults", () => {
  const fromEnv = resolveLocalExecutionDevice(
    createEmbedding({ device: "dml" }),
    {
      env: {
        CLAW_EMBEDDING_LOCAL_DEVICE: "cpu",
      },
      platform: "win32",
      cudaAvailable: true,
    },
  );
  const fromConfig = resolveLocalExecutionDevice(
    createEmbedding({ device: "wasm" }),
    {
      env: {},
      platform: "win32",
      cudaAvailable: true,
    },
  );
  const fromDefault = resolveLocalExecutionDevice(
    createEmbedding(),
    {
      env: {},
      platform: "linux",
      cudaAvailable: false,
    },
  );
  const linuxIgnoresAutomaticCuda = resolveLocalExecutionDevice(
    createEmbedding(),
    {
      env: {},
      platform: "linux",
      cudaAvailable: true,
    },
  );
  const explicitLinuxCuda = resolveLocalExecutionDevice(
    createEmbedding(),
    {
      env: { CLAW_EMBEDDING_LOCAL_DEVICE: "cuda" },
      platform: "linux",
      cudaAvailable: false,
    },
  );

  assert.equal(fromEnv, "cpu");
  assert.equal(fromConfig, "wasm");
  assert.equal(fromDefault, "cpu");
  assert.equal(linuxIgnoresAutomaticCuda, "cpu");
  assert.equal(explicitLinuxCuda, "cuda");
});

test("buildLocalDeviceAttemptOrder retries cpu after gpu-class devices only", () => {
  assert.deepEqual(buildLocalDeviceAttemptOrder("dml"), ["dml", "cpu"]);
  assert.deepEqual(buildLocalDeviceAttemptOrder("cuda"), ["cuda", "cpu"]);
  assert.deepEqual(buildLocalDeviceAttemptOrder("cpu"), ["cpu"]);
  assert.deepEqual(buildLocalDeviceAttemptOrder("wasm"), ["wasm"]);
});

test("resolveLocalTokenizerMaxLength clamps tokenizer max length to the model limit", () => {
  assert.equal(resolveLocalTokenizerMaxLength(32768, 8192), 8192);
  assert.equal(resolveLocalTokenizerMaxLength(4096, 8192, 2048), 2048);
  assert.equal(resolveLocalTokenizerMaxLength(null, 8192, 2048), 2048);
  assert.equal(resolveLocalTokenizerMaxLength(32768, null, 2048), 2048);
  assert.equal(resolveLocalTokenizerMaxLength(0, 0), null);
});

test("runLocalEmbeddingWithFallback retries cpu after gpu runtime failure", async () => {
  const attempts: string[] = [];
  const result = await runLocalEmbeddingWithFallback({
    texts: ["alpha", "beta"],
    dimensions: 3,
    requestedDevice: "dml",
    createExtractor: async (device) => {
      attempts.push(device);
      if (device === "dml") {
        return async () => {
          throw new Error("DirectML execution failed");
        };
      }
      return async () => ({
        data: [1, 2, 3, 4, 5, 6],
      });
    },
  });

  assert.deepEqual(attempts, ["dml", "cpu"]);
  assert.equal(result.device, "cpu");
  assert.deepEqual(result.vectors, [
    [1, 2, 3],
    [4, 5, 6],
  ]);
});

test("runLocalEmbeddingWithFallback honors explicit cpu selection without gpu attempt", async () => {
  const attempts: string[] = [];
  const result = await runLocalEmbeddingWithFallback({
    texts: ["alpha"],
    dimensions: 2,
    requestedDevice: "cpu",
    createExtractor: async (device) => {
      attempts.push(device);
      return async () => ({
        data: [9, 8],
      });
    },
  });

  assert.deepEqual(attempts, ["cpu"]);
  assert.equal(result.device, "cpu");
  assert.deepEqual(result.vectors, [[9, 8]]);
});

test("GPU batches group similar lengths, bound long inputs and restore vector order", async () => {
  const texts = Array.from({ length: 48 }, (_, index) =>
    String(index).padStart(2, "0") + "中".repeat([1500, 30, 700][index % 3]),
  );
  const sizes = new Map<number, number>();
  const result = await runLocalEmbeddingWithFallback({
    texts,
    dimensions: 2,
    requestedDevice: "dml",
    createExtractor: async () => async (input) => {
      const batch = Array.isArray(input) ? input : [input];
      assert.ok(batch.every((text) => text.length === batch[0].length));
      sizes.set(batch[0].length, batch.length);
      return { data: batch.flatMap((text) => [Number(text.slice(0, 2)), text.length]) };
    },
  });

  assert.equal(result.device, "dml");
  assert.deepEqual([sizes.get(32), sizes.get(702), sizes.get(1502)], [16, 8, 4]);
  assert.deepEqual(result.vectors, texts.map((text, index) => [index, text.length]));
});

test("a later GPU failure re-embeds all inputs in bounded CPU batches", async () => {
  const texts = Array.from({ length: 35 }, (_, index) => "x".repeat((index * 7) % 13 + 1));
  let gpuBatches = 0;
  const cpuBatches: number[] = [];
  const result = await runLocalEmbeddingWithFallback({
    texts,
    dimensions: 1,
    requestedDevice: "cuda",
    createExtractor: async (device) => async (input) => {
      const batch = Array.isArray(input) ? input : [input];
      if (device === "cuda") {
        if (++gpuBatches === 2) throw new Error("GPU out of memory");
        return { data: batch.map(() => -1) };
      }
      cpuBatches.push(batch.length);
      return { data: batch.map((text) => text.length) };
    },
  });

  assert.equal(result.device, "cpu");
  assert.equal(gpuBatches, 2);
  assert.equal(Math.max(...cpuBatches), 4);
  assert.deepEqual(result.vectors, texts.map((text) => [text.length]));
});

test("createLocalEmbeddingSession reuses one extractor across multiple runs", async () => {
  let createCount = 0;
  let disposeCount = 0;
  const session = await createLocalEmbeddingSession({
    dimensions: 2,
    requestedDevice: "cpu",
    createExtractor: async () => {
      createCount += 1;
      const extractor = (async (input: string[] | string) => {
        const texts = Array.isArray(input) ? input : [input];
        return { data: texts.flatMap((text) => [text.length, text.length + 1]) };
      }) as Awaited<ReturnType<Parameters<typeof createLocalEmbeddingSession>[0]["createExtractor"]>>;
      extractor.dispose = async () => {
        disposeCount += 1;
      };
      return extractor;
    },
  });

  const first = await session.run(["a"]);
  const second = await session.run(["bb"]);
  await session.dispose();
  await session.dispose();

  assert.equal(createCount, 1);
  assert.equal(disposeCount, 1);
  assert.deepEqual(first.vectors, [[1, 2]]);
  assert.deepEqual(second.vectors, [[2, 3]]);
});
