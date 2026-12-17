import test from "node:test";
import assert from "node:assert/strict";
import { inject } from "../lib/index.js";
import { mountConnectionRpcChannels } from "../lib/connection-rpc.js";

test("browser services are not hard inject dependencies", () => {
  assert.equal(inject.includes("connection"), false);
  assert.equal(inject.includes("webServer"), false);
  for (const name of ["subprocess", "tools", "systemPrompt", "skills", "goals"]) {
    assert.equal(inject.includes(name), true);
  }
});

test("headless inject does not run the callback or warn when connection never arrives", () => {
  const warnings = [];
  const original = console.warn;
  console.warn = (...args) => warnings.push(args.join(" "));
  try {
    const ctx = { inject() { /* connection service is absent */ } };
    mountConnectionRpcChannels(ctx, [
      { channel: "/claw-project-config", handler: async () => ({ ok: true }) },
    ]);
    assert.deepEqual(warnings, []);
  } finally {
    console.warn = original;
  }
});
