import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { serializeFailure } from "../lib/errors.js";
import { nativeActivationSpec, nativeChildName, type NativeActivation, type NativeActivationSpec } from "./native-start.js";
import type { ModelSelectionAgent } from "./model-selection.js";
import { reuseExistingRoleSelection, type RoleSelection } from "../lib/role-preferences.js";
import { recoverFinalizerRoot, samePath, type FinalizerHistory } from "./source-finalizer-history.js";

export type SourceDispatch = {
  schemaVersion?: number; dispatchId?: string; sourceSessionKey?: string; sourcePlan?: string;
  projectRoot?: string; prompt?: string; model?: string; reasoningEffort?: string;
};
type Actor = { id: string; session?: { header?: { parentSession?: string } } };
type Delivery = "queued" | "attempted" | "accepted" | "rejected" | "unknown";
type Entry = {
  schemaVersion: 2; dispatchId: string; parentId: string; workdir: string; projectRoot: string;
  task: SourceDispatch; ordinal: number; delivery: Delivery;
  runId?: string; messageId?: string; executor?: "native-continuable" | "native-one-shot";
  templatePath?: string; auxiliaryPlanPath?: string;
  /** Scheduling projection of an observed ordinary root terminal, not a knowledge result. */
  released?: boolean; failure?: Record<string, unknown>; modelSelection?: RoleSelection;
};
type Native = {
  startActivation?(spec: NativeActivationSpec): Promise<NativeActivation>;
  getProvider?(name: string): { prepareContinuable?: unknown } | undefined;
  listDescendants?(id: string): Promise<Array<{ id: string; parentId: string; label?: string; mode?: string }>>;
  listChildren?(id: string): Promise<Array<{ id: string; label?: string; mode?: string }>>;
  sendMessage?(parent: Actor, id: string, content: Array<{ type: string; text: string }>, options: { signal: AbortSignal }): Promise<string>;
};
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const canonical = (value: string) => {
  const resolved = fs.realpathSync(value);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
};
const normalized = (value: string) => process.platform === "win32" ? path.resolve(value).toLowerCase() : path.resolve(value);
const directory = (root: string) => path.join(root, ".claw", "runtime", "finalizer-deliveries");
const laneDirectory = (root: string, parentId: string, workdir: string) => path.join(directory(root), hash(parentId + "\0" + workdir));
const entryPath = (entry: Entry) => path.join(laneDirectory(entry.projectRoot, entry.parentId, entry.workdir), hash(entry.parentId + "\0" + entry.dispatchId) + ".json");

/** DSH owns members; Core owns ordinary plans; this adapter owns only delivery FIFO. */
export function createSourceFinalizerDispatcher(input: {
  getService(name: string): unknown;
  selectModel(agent: ModelSelectionAgent, task: SourceDispatch): Promise<RoleSelection | undefined>;
}) {
  const tails = new Map<string, Promise<unknown>>();
  const parents = new Map<string, Actor>();
  const records = new Map<string, Entry>();
  const signal = new AbortController().signal;
  let disposed = false;
  const scope = (parent: string, workdir: string) => parent + "\0" + workdir;
  const serialize = <T>(key: string, action: () => Promise<T>): Promise<T> => {
    const prior = tails.get(key) ?? Promise.resolve();
    const run = prior.then(action, action);
    tails.set(key, run);
    void run.finally(() => { if (tails.get(key) === run) tails.delete(key); }).catch(() => undefined);
    return run;
  };
  const persist = (entry: Entry) => {
    fs.mkdirSync(path.dirname(entryPath(entry)), { recursive: true });
    fs.writeFileSync(entryPath(entry), JSON.stringify(entry));
    records.set(normalized(entryPath(entry)), entry);
  };
  const load = (root: string, parentId: string, workdir: string): Entry[] => {
    const folder = laneDirectory(root, parentId, workdir);
    let files: string[];
    try { files = fs.readdirSync(folder); }
    catch (error: any) { if (error?.code === "ENOENT") return []; throw error; }
    for (const file of files.filter(name => /^[a-f0-9]{64}\.json$/.test(name))) {
      const filename = path.join(folder, file);
      const value = JSON.parse(fs.readFileSync(filename, "utf8"));
      // Old delivery receipts stay immutable; they are never replayed/migrated.
      if (value.schemaVersion === 2 && value.parentId && value.task) records.set(normalized(filename), value);
    }
    return [...records.values()].filter(row => samePath(row.projectRoot, root) && row.parentId === parentId && row.workdir === workdir);
  };
  const rootAt = (workdir: string): string | undefined => {
    for (let current = workdir;; current = path.dirname(current)) {
      if (fs.existsSync(path.join(current, ".claw"))) return current;
      if (path.dirname(current) === current) return undefined;
    }
  };
  const terminal = (planPath: string): boolean | undefined => {
    let plan;
    try { plan = JSON.parse(fs.readFileSync(planPath, "utf8")); }
    catch (error: any) { if (error?.code === "ENOENT") return; throw error; }
    return typeof plan.status === "string" && plan.status.startsWith("end.")
      && !(plan.status === "end.leave" && plan.leaveReason === "switch_to_new_plan");
  };
  const recoverRoot = async (entry: Entry): Promise<string | undefined> => {
    const { runId, messageId, task } = entry;
    // No history-based inference for unknown sends, old flat receipts, or backends
    // without the exact native message receipt. The sender is never called here.
    if (entry.delivery !== "accepted" || !runId || !messageId || !task.sourceSessionKey || !task.sourcePlan) return;
    const query = input.getService("sessionQuery") as { readSession?(id: string): Promise<FinalizerHistory> } | undefined;
    if (!query?.readSession) return;
    const snapshot = await query.readSession(runId);
    return recoverFinalizerRoot(snapshot, { ...entry, runId, messageId, sourceSessionKey: task.sourceSessionKey, sourcePlan: task.sourcePlan });
  };
  const view = (entry: Entry): Record<string, unknown> => ({
    ok: ["accepted", "queued"].includes(entry.delivery), delivery: entry.delivery,
    ...(entry.runId ? { runId: entry.runId } : {}), ...(entry.executor ? { executor: entry.executor } : {}),
    ...(entry.modelSelection ? { modelSelection: entry.modelSelection } : {}), ...(entry.failure ?? {}),
  });
  const failure = (error: unknown, operation: string, beforeCall = false) => serializeFailure(error, {
    fallbackCode: beforeCall ? "FINALIZER_QUEUE_UNAVAILABLE" : "NATIVE_ADMISSION_UNKNOWN", operation, origin: "dsh",
    ...(beforeCall ? { execution: { operation, phase: "prepare", outcome: "known", effect: "none" } } : { fallbackOutcome: "unknown" }),
  });
  const deliver = async (parent: Actor, entry: Entry, previous: Entry[]) => {
    const label = "claw-kit:source-finalizer:" + hash(scope(entry.parentId, entry.workdir));
    let phase = "finalizer.prepare";
    let attempted = false;
    try {
      const native = input.getService("subagents") as Native | undefined;
      // A previously admitted exact member needs no catalog/price/schema gate.
      let memberId = previous.find(row => row.executor === "native-continuable" && row.runId)?.runId;
      if (!memberId) {
        const read = native?.listDescendants
          ? async () => (await native.listDescendants!(parent.id)).filter(row => row.parentId === parent.id)
          : native?.listChildren ? () => native.listChildren!(parent.id) : undefined;
        if (read) {
          const rows = await read().catch(() => read()); // One immediate read-only retry, never a send retry.
          memberId = rows.find(row => row.label === label && row.mode === "continuable")?.id;
        }
      }
      const selection = await input.selectModel(parent, entry.task).catch(() => undefined);
      let continuable = Boolean(memberId);
      if (!continuable) {
        try { continuable = typeof native?.getProvider?.("spawn")?.prepareContinuable === "function"; }
        catch { /* Optional metadata selects reuse, not authorization. Host owns admission. */ }
      }
      entry.executor = continuable ? "native-continuable" : "native-one-shot";
      if (selection) entry.modelSelection = memberId ? reuseExistingRoleSelection(selection) : selection;
      const prompt = [{ type: "text", text: [
        "This is a new, independent source-plan assignment. Re-read its materials; never reuse an earlier assignment's evidence, template, plan or result.",
        "After knowledge.materials succeeds, use the returned planCreate call (including args.template_file and knowledge_capture: false) to create its ordinary auxiliary root, then follow ordinary plan guidance through root completion.",
        entry.task.prompt ?? "",
      ].join("\n") }];
      const service = input.getService("subagents") as Native | undefined;
      // Acquire the actual owner method BEFORE attempted; one send only after it.
      const send = memberId ? service?.sendMessage?.bind(service) : undefined;
      if (memberId && !send) throw Object.assign(new Error("NATIVE_SEND_UNAVAILABLE"), { code: "NATIVE_SEND_UNAVAILABLE", outcome: "known", effect: "none" });
      const start = service?.startActivation?.bind(service);
      if (!memberId && !start) {
        throw Object.assign(new Error("NATIVE_START_UNAVAILABLE"), { code: "NATIVE_START_UNAVAILABLE", outcome: "known", effect: "none" });
      }
      if (disposed) return view(entry); // A replacement adapter will recover the still-queued item.
      if (memberId) entry.runId = memberId;
      else if (continuable) entry.runId = randomUUID(); // Fresh reserved identity, never derived/recreated from a released id.
      entry.delivery = "attempted";
      persist(entry);
      attempted = true;
      if (memberId) {
        phase = "finalizer.send";
        entry.messageId = await send!(parent, memberId, prompt, { signal });
      } else {
        phase = "finalizer.start";
        const spec = { ...nativeActivationSpec({ parent, prompt, ...(entry.runId ? { childId: entry.runId } : {}),
          name: nativeChildName(undefined, "knowledge-finalizer-" + hash(entry.workdir).slice(0, 8)),
          ...(selection?.applied?.options && Object.keys(selection.applied.options).length ? { agentOptions: selection.applied.options } : {}) },
        { provider: "spawn", label, signal, delivery: "caller" }), cwd: entry.workdir };
        const child = await start!(spec);
        entry.runId = child.childId;
        if (child.messageId) {
          entry.messageId = child.messageId;
          continuable = true; // Host receipt: accepted messageId is supplied only for local continuable children.
          entry.executor = "native-continuable";
        }
        // result is a Host residency lifetime, not this assignment's result.
        // Never dispose a continuable member just because a turn has settled.
        if (child.result) void Promise.resolve(child.result).catch(() => undefined)
          .finally(() => { if (!continuable) return child.dispose?.(); }).catch(() => undefined);
      }
      entry.delivery = "accepted";
      delete entry.failure;
      try { persist(entry); }
      catch (error) { return { ...view(entry), logWarning: failure(error, "finalizer.ack.persist", true).code }; }
      return view(entry);
    } catch (error) {
      const detail = failure(error, phase, !attempted);
      entry.delivery = !attempted || detail.outcome === "known" && detail.effect === "none" ? "rejected" : "unknown";
      entry.failure = detail;
      try { persist(entry); } catch { /* keep the exact failure, never resend an uncertain call */ }
      return view(entry);
    }
  };
  const advance = async (parent: Actor, root: string, workdir: string): Promise<Record<string, unknown> | undefined> => {
    if (disposed) return;
    const rows = load(root, parent.id, workdir).sort((a, b) => a.ordinal - b.ordinal);
    const next = rows.find(row => row.delivery === "queued");
    for (const row of rows.filter(row => ["accepted", "attempted", "unknown"].includes(row.delivery) && !row.released)) {
      const status = row.auxiliaryPlanPath ? terminal(row.auxiliaryPlanPath) : undefined;
      if (status === false || (!next && status !== true)) return;
      if (status !== true) {
        const waiting = { ...view(next!), diagnostic: { code: "FINALIZER_RECOVERY_UNPROVEN",
          operation: "finalizer.recover", dispatchId: row.dispatchId, ordinal: row.ordinal } };
        let recovered;
        try { recovered = await recoverRoot(row); }
        catch (error) { return { ...waiting, diagnostic: { ...failure(error, "finalizer.recover", true), dispatchId: row.dispatchId, ordinal: row.ordinal } }; }
        if (!recovered || terminal(recovered) === false || disposed) return waiting;
        row.auxiliaryPlanPath = recovered;
      }
      row.released = true;
      persist(row);
    }
    if (next) return deliver(parent, next, rows.filter(row => row.released));
  };
  const dispatch = async (agent: Actor, workdir: string, task: SourceDispatch): Promise<Record<string, unknown>> => {
    if (task.schemaVersion !== 2) return { ok: false, code: "LEGACY_FINALIZER_NOT_RESUMED", reason: "Old knowledge jobs are not automatically dispatched." };
    const root = task.projectRoot ?? workdir;
    const cwd = canonical(workdir), key = scope(agent.id, cwd);
    parents.set(key, agent);
    return serialize(key, async () => {
      let recorded: Entry | undefined;
      try {
        const basename = hash(agent.id + "\0" + String(task.dispatchId)) + ".json";
        const filename = path.join(laneDirectory(root, agent.id, cwd), basename);
        let old: any;
        for (const candidate of [filename, path.join(directory(root), basename)]) {
          try { old = JSON.parse(fs.readFileSync(candidate, "utf8")); break; }
          catch (error: any) { if (error?.code !== "ENOENT") throw error; }
        }
        if (old && old.delivery !== "rejected") {
          if (old.schemaVersion === 2) {
            recorded = old;
            const advanced = await advance(agent, root, cwd);
            const current = records.get(normalized(filename)) ?? old;
            return { ...view(current), ...(current.delivery === "queued" && advanced?.diagnostic ? { diagnostic: advanced.diagnostic } : {}), deduplicated: true };
          }
          return { ok: old.delivery === "accepted", delivery: old.delivery ?? "unknown", deduplicated: true, ...(old.runId ? { runId: old.runId } : {}) };
        }
        const rows = load(root, agent.id, cwd);
        const entry: Entry = { schemaVersion: 2, dispatchId: String(task.dispatchId), parentId: agent.id, workdir: cwd, projectRoot: root, task,
          ordinal: old?.ordinal ?? rows.reduce((maximum, row) => Math.max(maximum, row.ordinal), 0) + 1, delivery: "queued" };
        persist(entry); // Actual enqueue, not a capability/preflight write probe.
        recorded = entry;
        const advanced = await advance(agent, root, cwd);
        const current = records.get(normalized(filename)) ?? entry;
        return { ...view(current), ...(current.delivery === "queued" && advanced?.diagnostic ? { diagnostic: advanced.diagnostic } : {}) };
      } catch (error) {
        if (recorded) return { ...view(records.get(normalized(entryPath(recorded))) ?? recorded), diagnostic: failure(error, "finalizer.advance", true) };
        return { ok: false, delivery: "rejected", ...failure(error, "finalizer.enqueue", true) };
      }
    });
  };
  const workerEntry = <T>(actor: Actor, workdir: string, action: (entry: Entry, root: string) => Promise<T>) => {
    const parentId = actor.session?.header?.parentSession ?? [...records.values()].find(row => row.runId === actor.id)?.parentId;
    if (!parentId) return;
    const root = rootAt(workdir);
    if (!root) return;
    const cwd = canonical(workdir);
    return serialize(scope(parentId, cwd), async () => {
      const current = load(root, parentId, cwd).find(row => row.runId === actor.id && !row.released && ["accepted", "attempted", "unknown"].includes(row.delivery));
      if (current) return action(current, root);
    });
  };
  // Resolve the omitted template before the single ordinary owner call. This
  // is assignment-scoped guidance, not a new create or completion protocol.
  dispatch.templateForCreate = (actor: Actor, workdir: string) => workerEntry(actor, workdir, async current =>
    current.delivery === "accepted" && !current.auxiliaryPlanPath ? current.templatePath : undefined);
  /** Observe successful real claw operations. No worker-facing completion API. */
  dispatch.observe = (actor: Actor, workdir: string, operation: string, args: Record<string, unknown>, output: Record<string, unknown> = {}) =>
    workerEntry(actor, workdir, async (current, root) => {
      if (operation === "knowledge.materials" && !current.auxiliaryPlanPath && typeof args.sourcePlan === "string" && current.task.sourcePlan
        && args.sourceSessionKey === current.task.sourceSessionKey && samePath(args.sourcePlan, current.task.sourcePlan)
        && typeof output.templatePath === "string") {
        current.templatePath = output.templatePath;
        persist(current);
      }
      if (operation === "plan.create" && !current.auxiliaryPlanPath && current.templatePath && typeof args.templateFile === "string"
        && samePath(current.templatePath, args.templateFile) && typeof output.planPath === "string") {
        current.auxiliaryPlanPath = output.planPath;
        persist(current);
      }
      const planPath = current.auxiliaryPlanPath;
      if (!planPath) return;
      const status = terminal(planPath);
      const completed = status === undefined && operation === "plan.done" && output.planStatus === "end.completed"
        && typeof output.planPath === "string" && samePath(output.planPath, planPath);
      if (!status && !completed) return;
      current.released = true;
      persist(current);
      const parent = (input.getService("agents") as { get?(id: string): Actor | undefined } | undefined)?.get?.(current.parentId)
        ?? parents.get(scope(current.parentId, current.workdir));
      if (parent) return advance(parent, root, current.workdir);
    });
  dispatch.recover = async (actor: Actor, workdir: string) => {
    const root = rootAt(workdir);
    if (!root) return;
    const cwd = canonical(workdir);
    parents.set(scope(actor.id, cwd), actor);
    return serialize(scope(actor.id, cwd), () => advance(actor, root, cwd));
  };
  // Stop only this adapter's scheduling. Do not cancel Host-owned continuable work.
  dispatch.dispose = () => { disposed = true; };
  return dispatch;
}
