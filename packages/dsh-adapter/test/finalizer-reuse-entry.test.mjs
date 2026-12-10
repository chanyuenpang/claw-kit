import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import { initProject, listKnowledgeFinalizationJobs, resolveProjectContext } from "../../core/dist/src/index.js";
import { ClawCommandService } from "../../cli/dist/command-service.js";
import { SessionRegistryV2, sessionFocusKey } from "../../cli/dist/session-registry-v2.js";
import { apply } from "../lib/index.js";
import { compactClawOutput } from "../lib/host-actions.js";

// Actual adapter tool -> actual CLI/Core plan/material owners. Only the Host
// transport and subagent service are fixtures, using the real rc.2+ catalog shape.
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "claw-finalizer-entry-"));
  const oldCwd = process.cwd(), prior = process.env.CLAW_SESSION_RUNTIME_DIR;
  process.env.CLAW_SESSION_RUNTIME_DIR = path.join(root, "sessions");
  initProject({ cwd: root, planning: false });
  const registry = new SessionRegistryV2(), service = new ClawCommandService(registry, () => {});
  const calls = [], children = [], messages = [], actors = new Map(), histories = new Map(), disposers = [];
  const callOwner = async (id, request) => {
    const opened = await registry.open(id, root, { kind: "adapter", host: "dsh" });
    return service.execute({ cwd: root, agentSessionId: id, host: "dsh", sessionKey: sessionFocusKey(opened.identity), mode: "session" }, request);
  };
  let tool, starts = 0, disposals = 0;
  const parent = { id: "parent", session: { header: { cwd: root }, append() {} } };
  actors.set(parent.id, parent);
  const native = {
    getProvider: () => ({ name: "spawn", prepareContinuable() {}, capabilities: { agentOptions: true } }),
    listDescendants: async id => children.filter(row => row.parentId === id),
    async startActivation(spec) {
      starts++;
      assert.equal(spec.parent, parent);
      assert.equal(spec.delivery, "caller");
      assert.equal(spec.request, undefined);
      const id = spec.childId ?? randomUUID();
      children.push({ kind: "child", id, label: spec.label, mode: "continuable", parentId: parent.id, depth: 1, activity: "inactive", hasChildren: false });
      actors.set(id, { id, session: { header: { cwd: root, parentSession: parent.id }, append() {} } });
      const messageId = randomUUID();
      messages.push({ id, messageId, text: spec.prompt[0].text });
      // Host result/liveness is deliberately not completion proof for a plan.
      return { childId: id, name: spec.name, messageId, result: Promise.resolve({ stopReason: "completed" }), dispose() { disposals++; } };
    },
    async sendMessage(sender, id, content) {
      assert.equal(sender, parent);
      assert.ok(actors.has(id));
      messages.push({ id, text: content[0].text });
      return randomUUID();
    },
  };
  const subprocess = { spawn(spec) {
    const id = spec.env.CLAW_SESSION_ID;
    if (spec.argv.includes("context")) return { done: Promise.resolve({ exitCode: 0 }), collected: {
      stdout: { readFrom: () => ({ text: JSON.stringify({ project: { projectRoot: root } }), lossy: false }) },
    } };
    let finish;
    const stdout = new Readable({ read() {} });
    const handle = { stdout, collected: {}, done: new Promise(resolve => { finish = resolve; }), terminate() { finish({ code: 0 }); },
      stdin: { write(line) {
        if (line === "session close\n") { finish({ code: 0 }); stdout.push(null); return true; }
        const request = JSON.parse(line);
        calls.push({ id, ...request });
        void callOwner(id, request).then(
          response => stdout.push(JSON.stringify({ ok: true, ...response }) + "\n"), error => stdout.destroy(error));
        return true;
      } } };
    queueMicrotask(() => stdout.push(JSON.stringify({ ok: true, command: "session.open" }) + "\n"));
    return handle;
  } };
  const services = { subagents: native, subprocess, agents: { get: id => actors.get(id) },
    sessionQuery: { readSession: async id => histories.get(id) ?? { events: [] } },
    tools: { register(def) { if (def.name === "claw_run") tool = def; } },
    systemPrompt: { context() {}, section() {} } };
  const mount = () => apply({ get: name => services[name], on(name, callback) { if (name === "dispose") disposers.push(callback); } });
  mount();
  t.after(async () => {
    disposers.forEach(dispose => dispose());
    process.chdir(oldCwd);
    if (prior === undefined) delete process.env.CLAW_SESSION_RUNTIME_DIR; else process.env.CLAW_SESSION_RUNTIME_DIR = prior;
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  });
  const invoke = (operation, args = {}, actor = parent) => tool.execute({ operation, args }, { agent: actor, callId: randomUUID() });
  const source = async title => {
    const created = await invoke("plan.create", { title, tasks: [{ title: "Source work" }] });
    await invoke("task.done", { id: 1 });
    const closed = await invoke("plan.done", { retrospective: title + " implemented" });
    assert.equal(closed.dispatch.ok, true, JSON.stringify(closed));
    return { path: created.planPath, closed };
  };
  const prepare = async (sourcePlan, actor) => {
    const material = await invoke("knowledge.materials", { source_session_key: parent.id, source_plan: sourcePlan }, actor);
    const auxiliary = await invoke("plan.create", { title: "Knowledge " + material.sourcePlan.title,
      knowledge_capture: false, template_file: material.templatePath }, actor);
    const child = await invoke("subplan.create", { parent_task_id: 1, template_file: material.assignmentsPath }, actor);
    return { material, auxiliary, child };
  };
  const finishSubplan = async (work, actor) => {
    const plan = JSON.parse(fs.readFileSync(work.child.planPath, "utf8"));
    await invoke("task.done", { tasks: plan.tasks.map(task => ({ id: task.id })) }, actor);
    return invoke("plan.done", { retrospective: "Supported no-edit" }, actor);
  };
  return { root, native, children, messages, calls, actors, histories, invoke, callOwner, source, prepare, finishSubplan,
    reload() { disposers.pop()(); mount(); }, get starts() { return starts; }, get disposals() { return disposals; } };
}

test("two real source plans reuse one Host child; only ordinary auxiliary completion advances FIFO", async t => {
  const f = fixture(t);
  const a = await f.source("A"), worker = f.actors.get(f.children[0].id);
  const workA = await f.prepare(a.path, worker);
  const b = await f.source("B");
  assert.equal(f.starts, 1, "a different source plan must not create another member");
  assert.equal(f.messages.length, 1, "inactive Host catalog is not completion of A's active plan");
  assert.equal(b.closed.dispatch.delivery, "queued");
  await f.finishSubplan(workA, worker);
  assert.equal(f.messages.length, 1, "ending only the governance subplan does not finish auxiliary A");
  await f.invoke("plan.done", { retrospective: "A knowledge complete" }, worker);
  assert.equal(f.starts, 1);
  assert.equal(f.messages.length, 2, "root auxiliary completion wakes B without another parent turn");
  assert.equal(f.messages[0].id, f.messages[1].id);
  assert.ok(f.messages[1].text.includes(JSON.stringify(b.path)));
  const workB = await f.prepare(b.path, worker);
  assert.equal(workA.material.sourcePlan.title, "A");
  assert.equal(workB.material.sourcePlan.title, "B");
  assert.notEqual(workA.material.reportPath, workB.material.reportPath);
  assert.notEqual(workA.auxiliary.planPath, workB.auxiliary.planPath);
  await f.finishSubplan(workB, worker);
  await f.invoke("plan.done", { retrospective: "B knowledge complete" }, worker);
  assert.deepEqual(listKnowledgeFinalizationJobs(resolveProjectContext(f.root)), [], "new route never falls back to legacy jobs");
  assert.equal(f.calls.filter(call => /knowledge\.(claim|done)/.test(call.operation)).length, 0);
  assert.equal(f.disposals, 0, "settled activation must not dispose a member that owns future assignments");
});

test("adapter reload rediscovers the durable member and queued source, without resending A", async t => {
  const f = fixture(t);
  const a = await f.source("Reload A"), worker = f.actors.get(f.children[0].id);
  const work = await f.prepare(a.path, worker);
  const b = await f.source("Reload B");
  f.reload();
  await f.finishSubplan(work, worker);
  assert.equal(f.messages.length, 1);
  await f.invoke("plan.done", { retrospective: "A complete after reload" }, worker);
  assert.equal(f.starts, 1);
  assert.equal(f.messages.length, 2);
  assert.ok(f.messages[1].text.includes(JSON.stringify(b.path)));
  const workB = await f.prepare(b.path, worker);
  await f.finishSubplan(workB, worker);
  await f.invoke("plan.done", { retrospective: "B complete after reload" }, worker);
  f.reload();
  f.native.getProvider = () => { throw new Error("optional provider metadata unavailable"); };
  f.native.listDescendants = () => { throw new Error("unneeded catalog unavailable"); };
  const c = await f.source("Reload C");
  assert.equal(c.closed.dispatch.delivery, "accepted");
  assert.equal(f.messages.length, 3);
  assert.equal(f.starts, 1, "a known Host identity can be continued even after optional metadata disappears");
});

test("lost continuation acknowledgment never resends B or manufactures a replacement", async t => {
  const f = fixture(t);
  const a = await f.source("Unknown A"), worker = f.actors.get(f.children[0].id);
  const work = await f.prepare(a.path, worker);
  await f.source("Unknown B");
  const send = f.native.sendMessage;
  f.native.sendMessage = async (...args) => {
    await send(...args);
    throw Object.assign(new Error("lost ack"), { code: "NATIVE_ACK_LOST", outcome: "unknown" });
  };
  await f.finishSubplan(work, worker);
  const finished = await f.invoke("plan.done", { retrospective: "A done; B admission unknown" }, worker);
  assert.equal(finished.finalizerDispatch.delivery, "unknown");
  assert.equal(finished.finalizerDispatch.code, "NATIVE_ACK_LOST");
  f.reload();
  const c = await f.source("Unknown C");
  assert.equal(c.closed.dispatch.delivery, "queued");
  assert.equal(f.messages.length, 2);
  assert.equal(f.starts, 1);
});

test("an old successful PTC closeout with an unbound, pruned root advances FIFO once", async t => {
  const f = fixture(t);
  const a = await f.source("Legacy A"), first = f.messages[0], worker = f.actors.get(first.id);
  const materialArgs = { source_session_key: "parent", source_plan: a.path };
  const material = await f.invoke("knowledge.materials", materialArgs, worker);
  const createArgs = { title: "Knowledge: Legacy A", knowledge_capture: false };
  // The pre-fix adapter sent this ordinary create to the CLI without a template.
  // Use the same Core response, and replay only Host-owned events, not calls.
  const oldCreate = await f.callOwner(worker.id, { operation: "plan.create", input: { title: createArgs.title, knowledgeCapture: false } });
  const created = compactClawOutput(oldCreate.output, "plan.create");
  await f.invoke("plan.start", { requirements: "Review source knowledge" }, worker);
  const b = await f.source("Legacy B");
  assert.equal(b.closed.dispatch.diagnostic.code, "FINALIZER_RECOVERY_UNPROVEN");
  const doneArgs = { retrospective: "Ordinary knowledge root completed" };
  const done = await f.invoke("plan.done", doneArgs, worker);
  assert.equal(done.planPath, created.planPath);
  assert.equal(done.planStatus, "end.completed");
  assert.equal(f.messages.length, 1);
  fs.unlinkSync(created.planPath); // retention removed only the temporary fixture's ordinary root
  f.reload();

  // Raw rc.5 PTC event shape from the incident (no transcript or real user data).
  const events = [];
  const append = (type, data) => events.push({ seq: events.length, type, data });
  const call = (operation, args, output) => {
    const data = { rootCallId: randomUUID(), subCallId: randomUUID(), name: "claw_run", arguments: { operation, args } };
    append("tool/ptc-dispatch-start", data);
    append("tool/ptc-dispatch", { ...data, isError: false, content: [{ type: "text", text: JSON.stringify(output) }] });
  };
  append("user/message", { id: first.messageId, role: "user", source: { kind: "user" } });
  append("user/message", { id: randomUUID(), role: "user", source: { kind: "runtime-context" } });
  call("knowledge.materials", materialArgs, material);
  call("plan.create", createArgs, created);
  append("user/message", { id: randomUUID(), role: "user", source: { kind: "goal" } });
  const snapshot = { session: { id: worker.id, parentSession: "parent", cwd: f.root }, inheritedEventCount: 0, events };
  f.histories.set(worker.id, { ...snapshot, inheritedEventCount: 1 }); // same IDs from an inherited fork are not proof
  call("plan.done", doneArgs, done);
  assert.equal((await f.invoke("context")).finalizerDispatch.diagnostic.ordinal, 1);
  assert.equal(f.messages.length, 1);
  f.histories.set(worker.id, { ...snapshot, events: events.map((event, index) => index === 6
    ? { ...event, data: { id: randomUUID(), role: "user", source: { kind: "user" } } } : event) });
  assert.equal((await f.invoke("context")).finalizerDispatch.diagnostic.code, "FINALIZER_RECOVERY_UNPROVEN");
  assert.equal(f.messages.length, 1, "cannot use a completion after a different assignment starts");

  f.histories.set(worker.id, snapshot);
  assert.equal((await f.invoke("context")).finalizerDispatch.delivery, "accepted");
  assert.equal(f.starts, 1);
  assert.equal(f.messages.length, 2);
  assert.ok(f.messages[1].text.includes(JSON.stringify(b.path)));
  await f.invoke("context");
  assert.equal(f.messages.length, 2);
});

test("the adapter fills only the assigned writer's omitted template before one real create", async t => {
  const f = fixture(t);
  const a = await f.source("Implicit A"), worker = f.actors.get(f.children[0].id);
  const material = await f.invoke("knowledge.materials", { source_session_key: "parent", source_plan: a.path }, worker);
  assert.equal(material.planCreate.operation, "plan.create");
  assert.equal(material.planCreate.args.template_file, material.templatePath);
  const ordinary = await f.invoke("plan.create", { title: "Unrelated", knowledge_capture: false });
  assert.equal(ordinary.ok, true);
  assert.equal(f.calls.at(-1).input.templateFile, undefined);
  const created = await f.invoke("plan.create", { title: "Knowledge: Implicit A", knowledge_capture: false }, worker);
  assert.equal(JSON.parse(fs.readFileSync(created.planPath, "utf8")).tasks[0].title, "Maintain knowledge from the source plan");
  assert.equal(f.calls.at(-1).input.templateFile, material.templatePath);
  assert.equal(f.calls.filter(call => call.id === worker.id && call.operation === "plan.create").length, 1);
  await f.invoke("plan.done", {}, worker);
  assert.equal((await f.source("Implicit B")).closed.dispatch.delivery, "accepted");
  assert.equal(f.starts, 1);
  assert.equal(f.messages.length, 2);
});

test("explicit auxiliary cancellation advances the lane, unlike a child focus transfer", async t => {
  const f = fixture(t);
  const a = await f.source("Cancel A"), worker = f.actors.get(f.children[0].id);
  const work = await f.prepare(a.path, worker);
  await f.source("Cancel B");
  assert.equal(f.messages.length, 1);
  await f.finishSubplan(work, worker);
  await f.invoke("plan.edit", { status: "end.leave" }, worker);
  assert.equal(f.messages.length, 2);
  assert.equal(f.starts, 1);
});
