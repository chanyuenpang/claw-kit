import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createSourceFinalizerDispatcher } from "../lib/source-finalizer.js";
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "claw-source-delivery-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { agent: { id: "parent" }, root, task: { schemaVersion: 2, dispatchId: "a".repeat(64), projectRoot: root, sourceSessionKey: "parent", sourcePlan: path.join(root, "plan.json"), prompt: "write knowledge" } };
}
test("new handoffs need no catalog, capture, claim or terminal job and deduplicate across reload", async t => {
  const f = fixture(t); let starts = 0;
  const options = { getService: name => { assert.equal(name, "subagents"); return { startActivation: async () => ({ childId: "child-" + ++starts }) }; }, selectModel: async () => { throw new Error("advisory metadata unavailable"); } };
  const dispatch = createSourceFinalizerDispatcher(options);
  const results = await Promise.all([dispatch(f.agent, f.root, f.task), dispatch(f.agent, f.root, f.task)]);
  assert.ok(results.every(r => r.ok)); assert.equal(starts, 1);
  assert.equal((await createSourceFinalizerDispatcher(options)(f.agent, f.root, f.task)).delivery, "accepted");
  assert.equal(starts, 1);
  assert.equal((await dispatch(f.agent, f.root, { ...f.task, dispatchId: "b".repeat(64) })).ok, true);
  assert.equal(starts, 1, "a different plan queues until the ordinary auxiliary root ends, not until Host idle");
  assert.equal((await dispatch(f.agent, f.root, { ...f.task, dispatchId: "b".repeat(64) })).delivery, "queued");
});
test("unknown native admission is reported and never resent", async t => {
  const f = fixture(t); let starts = 0;
  const options = { getService: () => ({ startActivation: async () => { starts++; throw Object.assign(new Error("lost ack"), { code: "NATIVE_ACK_LOST", outcome: "unknown" }); } }), selectModel: async () => undefined };
  const first = await createSourceFinalizerDispatcher(options)(f.agent, f.root, f.task);
  assert.equal(first.code, "NATIVE_ACK_LOST"); assert.equal(first.delivery, "unknown");
  await createSourceFinalizerDispatcher(options)(f.agent, f.root, f.task);
  assert.equal(starts, 1);
});
test("old jobs are not resumed and failed enqueue never claims durable acceptance", async t => {
  const f = fixture(t); let starts = 0;
  const dispatch = createSourceFinalizerDispatcher({ getService: () => ({ startActivation: async () => { starts++; return { childId: "child" }; } }), selectModel: async () => undefined });
  assert.equal((await dispatch(f.agent, f.root, { finalizeId: "old", schemaVersion: 1 })).code, "LEGACY_FINALIZER_NOT_RESUMED");
  const file = path.join(f.root, "not-a-directory"); fs.writeFileSync(file, "fixture");
  const result = await dispatch(f.agent, f.root, { ...f.task, projectRoot: file });
  assert.equal(result.ok, false); assert.equal(result.delivery, "rejected");
  assert.equal(result.effect, "none"); assert.equal(result.operation, "finalizer.enqueue"); assert.equal(starts, 0);
});
test("a proven no-effect rejection permits a later explicit delivery", async t => {
  const f = fixture(t); let calls = 0;
  const dispatch = createSourceFinalizerDispatcher({ selectModel: async () => undefined, getService: () => ({ startActivation: async () => {
    if (++calls === 1) throw Object.assign(new Error("temporarily unavailable"), { code: "NATIVE_UNAVAILABLE", outcome: "known", effect: "none", phase: "before-call" });
    return { childId: "writer" };
  } }) });
  assert.equal((await dispatch(f.agent, f.root, f.task)).delivery, "rejected");
  assert.equal((await dispatch(f.agent, f.root, f.task)).delivery, "accepted");
  assert.equal(calls, 2);
});

// DSH 0.2.2-rc.2 requires a flat activation request with explicit delivery.
test("knowledge dispatch sends the rc.2 flat request shape exactly once", async t => {
  const f = fixture(t); const specs = [];
  const dispatch = createSourceFinalizerDispatcher({
    selectModel: async () => ({ requested: { intent: "low-cost" }, applied: { mode: "inherit", options: { model: "cheap" } } }),
    getService: () => ({ startActivation: async spec => { specs.push(spec); return { childId: "writer-flat" }; } }),
  });
  assert.equal((await dispatch(f.agent, f.root, f.task)).delivery, "accepted");
  assert.equal(specs.length, 1);
  const [spec] = specs;
  assert.equal(spec.request, undefined, "rc.2 rejects a nested request");
  assert.equal(spec.parent, f.agent);
  assert.equal(spec.prompt[0].type, "text");
  assert.ok(spec.prompt[0].text.endsWith("write knowledge"));
  assert.equal(spec.provider, "spawn");
  assert.equal(spec.delivery, "caller", "a background writer must not notify the parent model");
  assert.ok(spec.signal instanceof AbortSignal);
  assert.ok(spec.label.startsWith("claw-kit:source-finalizer:"));
  assert.deepEqual(spec.agentOptions, { model: "cheap" });
});

async function completeRoot(dispatch, f, id, task = f.task) {
  const actor = { id, session: { header: { parentSession: f.agent.id } } };
  const template = path.join(f.root, task.dispatchId + "-template.json");
  const plan = path.join(f.root, task.dispatchId + "-auxiliary.json");
  await dispatch.observe(actor, f.root, "knowledge.materials", { sourcePlan: task.sourcePlan, sourceSessionKey: task.sourceSessionKey }, { templatePath: template });
  fs.writeFileSync(plan, JSON.stringify({ status: "process.active" }));
  await dispatch.observe(actor, f.root, "plan.create", { templateFile: template }, { planPath: plan });
  fs.writeFileSync(plan, JSON.stringify({ status: "end.completed" }));
  await dispatch.observe(actor, f.root, "plan.done", {}, { planPath: plan });
}

test("genuine one-shot backend creates a new execution only after ordinary root completion", async t => {
  const f = fixture(t); let starts = 0;
  const dispatch = createSourceFinalizerDispatcher({ selectModel: async () => undefined,
    getService: () => ({ startActivation: async () => ({ childId: "external-" + ++starts }) }) });
  await dispatch(f.agent, f.root, f.task);
  assert.equal((await dispatch(f.agent, f.root, { ...f.task, dispatchId: "b".repeat(64) })).delivery, "queued");
  await completeRoot(dispatch, f, "external-1");
  assert.equal(starts, 2);
});

test("stable-role catalog discovery reuses the first existing member without optional kind/activity", async t => {
  const f = fixture(t); let label, starts = 0, sends = 0;
  const first = createSourceFinalizerDispatcher({ selectModel: async () => undefined,
    getService: () => ({ getProvider: () => ({ prepareContinuable() {} }),
      startActivation: async spec => { starts++; label = spec.label; return { childId: spec.childId, messageId: "first" }; } }) });
  const admitted = await first(f.agent, f.root, f.task);
  await completeRoot(first, f, admitted.runId);
  // Use a second temporary project path with the same canonical workspace as an
  // empty delivery store: discovery must be Host-owned, not dependent on receipts.
  const freshRoot = path.join(f.root, "fresh-storage"); fs.mkdirSync(freshRoot);
  const native = { listDescendants: async () => [
    { id: "first-catalog-child", parentId: f.agent.id, label, mode: "continuable" },
    { id: "duplicate-old-child", parentId: f.agent.id, label, mode: "continuable" },
  ], sendMessage: async (parent, id) => { sends++; assert.equal(id, "first-catalog-child"); return "second"; },
  startActivation: async () => { starts++; assert.fail("existing role must not be duplicated"); } };
  const second = createSourceFinalizerDispatcher({ getService: () => native, selectModel: async () => { throw new Error("optional preferences unavailable"); } });
  const result = await second(f.agent, f.root, { ...f.task, projectRoot: freshRoot, dispatchId: "c".repeat(64) });
  assert.equal(result.delivery, "accepted"); assert.equal(sends, 1); assert.equal(starts, 1);
});

test("unknown delivery blocks only its parent/workspace; legacy flat accepted receipts are never replayed", async t => {
  const f = fixture(t); let calls = 0;
  const dispatch = createSourceFinalizerDispatcher({ selectModel: async () => undefined, getService: () => ({ startActivation: async () => {
    if (++calls === 1) throw Object.assign(new Error("lost ack"), { code: "NATIVE_ACK_LOST", outcome: "unknown" });
    return { childId: "other-parent-child" };
  } }) });
  assert.equal((await dispatch(f.agent, f.root, f.task)).delivery, "unknown");
  assert.equal((await dispatch({ id: "other-parent" }, f.root, f.task)).delivery, "accepted");
  assert.equal(calls, 2);
  const { createHash } = await import("node:crypto");
  const task = { ...f.task, dispatchId: "d".repeat(64) };
  const key = createHash("sha256").update(f.agent.id + "\0" + task.dispatchId).digest("hex");
  const receipt = path.join(f.root, ".claw/runtime/finalizer-deliveries", key + ".json");
  const bytes = JSON.stringify({ dispatchId: task.dispatchId, delivery: "accepted", runId: "old-native-child" });
  fs.writeFileSync(receipt, bytes);
  const result = await dispatch(f.agent, f.root, task);
  assert.equal(result.runId, "old-native-child"); assert.equal(result.deduplicated, true);
  assert.equal(fs.readFileSync(receipt, "utf8"), bytes); assert.equal(calls, 2);
});
