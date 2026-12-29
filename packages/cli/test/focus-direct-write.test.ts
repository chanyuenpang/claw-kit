import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { editPlan, initProject, showPlan, writeJsonFile, resolveProjectContext, focusOwnersPath, readPlanFocusOwner } from "@veewo/claw-core";
import { diagnoseWorkflowStorage } from "../dist/storage-doctor.js";
import { SessionCommandExecutor } from "../dist/session-command.js";
import { SessionRegistryV2 } from "../dist/session-registry-v2.js";

function fixture() {
  // Like session-focus fixtures, leave OS-temp cleanup to the environment:
  // completion refresh can still own project handles after the response.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "claw-direct-focus-"));
  const cwd = path.join(root, "project");
  fs.mkdirSync(cwd);
  initProject({ cwd, projectName: "Direct focus", planning: false });
  const registry = new SessionRegistryV2(path.join(root, "runtime"));
  const executor = new SessionCommandExecutor(registry);
  const identity = { agentSessionId: "direct-focus", workdir: cwd,
    client: { kind: "adapter" as const, host: "dsh" } };
  return { root, cwd, registry, executor, identity };
}

test("DSH completion survives a zeroed owner index, malformed journal and unrelated damaged plan", async () => {
  const f = fixture();
  const other = { ...f.identity, agentSessionId: "other" };
  await f.executor.execute(other, { operation: "plan.create", input: {
    taskName: "other", title: "Other", goalText: "Unrelated", knowledgeCapture: false,
  } });
  const retained = (await f.executor.open(other)).session.currentPlan!;
  const otherFile = showPlan({ cwd: f.cwd, taskName: "other" }).planPath;
  await f.executor.execute(f.identity, { operation: "plan.create", input: {
    taskName: "direct", title: "Direct", goalText: "Complete normally", knowledgeCapture: false,
  } });
  const plan = showPlan({ cwd: f.cwd, taskName: "direct" }).plan;
  const project = resolveProjectContext(f.cwd);
  const index = focusOwnersPath(project);
  for (const file of [index, otherFile]) {
    fs.unlinkSync(file + ".bak"); // pre-upgrade files have no mirror
    fs.writeFileSync(file, Buffer.alloc(100));
  }
  fs.writeFileSync(path.join(path.dirname(index), "bad.json"), "{");
  assert.equal((await diagnoseWorkflowStorage(f.cwd)).issues.length, 3);
  assert.deepEqual(fs.readFileSync(index), Buffer.alloc(100));
  await f.executor.execute(f.identity, { operation: "task.done", input: {
    tasks: plan.tasks.map(task => ({ id: task.id })),
  } });
  const result = await f.executor.execute(f.identity, { operation: "plan.done", input: {
    retrospectiveSummary: "Completed after recovery",
  } });
  assert.equal(showPlan({ cwd: f.cwd, taskName: "direct" }).plan.status, "end.completed");
  assert.ok(result.hostActions?.some(action => action.tool === "update_goal" && action.input.status === "complete"));
  const opened = await f.executor.open(f.identity);
  assert.equal(opened.currentPlan, undefined);
  assert.ok(readPlanFocusOwner(project, retained));
  assert.deepEqual(fs.readFileSync(otherFile), Buffer.alloc(100));
  assert.equal((await diagnoseWorkflowStorage(f.cwd)).issues.length, 1);
  assert.equal(fs.readdirSync(path.join(path.dirname(index), "quarantine")).length, 1);
});

test("a zeroed empty index does not block the next session's first plan", async () => {
  const f = fixture();
  const index = focusOwnersPath(resolveProjectContext(f.cwd));
  fs.mkdirSync(path.dirname(index), { recursive: true });
  fs.writeFileSync(index, Buffer.alloc(42));
  const result = await f.executor.execute(f.identity, { operation: "plan.create", input: {
    taskName: "fresh", title: "Fresh", goalText: "New work", knowledgeCapture: false,
  } });
  assert.ok(result.output);
  assert.equal(Object.keys(JSON.parse(fs.readFileSync(index, "utf8")).owners).length, 1);
});

test("doctor repairs a torn primary from a mirror and is idempotent", async () => {
  const f = fixture();
  await f.executor.execute(f.identity, { operation: "plan.create", input: {
    taskName: "recover", title: "Recover", goalText: "Recover plan", knowledgeCapture: false,
  } });
  const file = showPlan({ cwd: f.cwd, taskName: "recover" }).planPath;
  const before = fs.readFileSync(file);
  fs.writeFileSync(file, "{");
  assert.equal((await diagnoseWorkflowStorage(f.cwd, true, f.registry)).issues[0]?.status, "restored");
  assert.deepEqual(fs.readFileSync(file), before);
  assert.deepEqual((await diagnoseWorkflowStorage(f.cwd, true, f.registry)).issues, []);
  fs.writeFileSync(file, Buffer.alloc(20));
  assert.ok((await f.executor.open(f.identity)).currentPlan);
  assert.deepEqual(fs.readFileSync(file), before);
});

test("a real session write denial is propagated once rather than retried or hidden", async t => {
  const f = fixture();
  const opened = await f.registry.open(f.identity.agentSessionId, f.cwd, f.identity.client);
  const target = f.registry.recordPath(opened.identity.sessionKeyHash);
  const originalRename = fs.renameSync;
  let attempts = 0;
  t.mock.method(fs, "renameSync", (...args: Parameters<typeof fs.renameSync>) => {
    if (args[1] === target) {
      attempts++;
      throw Object.assign(new Error("write denied"), { code: "EPERM" });
    }
    return originalRename(...args);
  });
  await assert.rejects(f.registry.touch(opened.identity.sessionKeyHash), { code: "EPERM" });
  assert.equal(attempts, 1);
  assert.deepEqual(f.registry.read(opened.identity.sessionKeyHash), opened.record);
  assert.deepEqual(JSON.parse(fs.readFileSync(target + ".bak", "utf8")), opened.record);
});

async function readyToComplete() {
  const f = fixture();
  await f.executor.execute(f.identity, { operation: "plan.create", input: {
    taskName: "finish", title: "Finish", goalText: "Finish", knowledgeCapture: false,
  } });
  const plan = showPlan({ cwd: f.cwd, taskName: "finish" }).plan;
  await f.executor.execute(f.identity, { operation: "task.done", input: { tasks: plan.tasks.map(({ id }) => ({ id })) } });
  return f;
}

test("reopening after a terminal commit compensates the Goal without replaying completion", async () => {
  const f = await readyToComplete();
  const ended = await editPlan({ cwd: f.cwd, taskName: "finish", scope: "project", planStatus: "end.completed",
    ownerSessionKey: f.identity.agentSessionId });
  const before = fs.readFileSync(ended.planPath);
  const index = focusOwnersPath(resolveProjectContext(f.cwd));
  fs.writeFileSync(index, Buffer.alloc(100));
  const opened = await f.executor.open(f.identity);
  assert.equal(opened.currentPlan, undefined);
  const synced = await f.executor.execute(f.identity, { operation: "plan.show", input: {} });
  assert.ok(synced.hostActions?.some(a => a.tool === "update_goal" && a.input.status === "complete"));
  assert.equal(synced.knowledgeDispatch, undefined);
  assert.equal(synced.postCommitEffects, undefined);
  assert.deepEqual(fs.readFileSync(ended.planPath), before);
  await assert.rejects(f.executor.execute(f.identity, { operation: "plan.show", input: {} }), { code: "CURRENT_PLAN_REQUIRED" });
});

test("a post-commit focus write failure does not suppress the root Goal action", async t => {
  const f = await readyToComplete();
  const index = focusOwnersPath(resolveProjectContext(f.cwd));
  const rename = fs.renameSync;
  const fault = t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
    if (to === index) throw Object.assign(new Error("owner write interrupted"), { code: "EPERM" });
    rename(from, to);
  });
  const result = await f.executor.execute(f.identity, { operation: "plan.done", input: {} });
  fault.mock.restore();
  assert.equal((result.output as { focusReleaseDeferred?: boolean }).focusReleaseDeferred, true);
  assert.ok(result.hostActions?.some(a => a.tool === "update_goal" && a.input.status === "complete"));
  assert.equal((await f.executor.open(f.identity)).currentPlan, undefined);
});

test("direct JSON serialization fails before touching the existing file", t => {
  const f = fixture();
  const target = path.join(f.root, "state.json");
  writeJsonFile(target, { retained: true });
  const before = fs.readFileSync(target, "utf8");
  const circular: { self?: unknown } = {};
  circular.self = circular;
  assert.throws(() => writeJsonFile(target, circular), TypeError);
  assert.equal(fs.readFileSync(target, "utf8"), before);
});
