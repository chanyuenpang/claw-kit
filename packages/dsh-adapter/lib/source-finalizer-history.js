import path from "node:path";
export const samePath = (a, b) => {
    const normalize = (file) => process.platform === "win32" ? path.resolve(file).toLowerCase() : path.resolve(file);
    return normalize(a) === normalize(b);
};
const record = (value) => value && typeof value === "object"
    ? value : {};
const pathMatches = (value, expected) => typeof value === "string" && path.isAbsolute(value) && samePath(value, expected);
const isTaskRoot = (value, root) => {
    if (typeof value !== "string" || !path.isAbsolute(value) || path.basename(value) !== "plan.json")
        return false;
    const rel = path.relative(path.join(root, ".claw", "tasks"), value);
    return !path.isAbsolute(rel) && !rel.startsWith(".." + path.sep) && rel.split(path.sep).length >= 2;
};
// These are Host-generated reminders, not new assignments. In particular,
// a Goal round is still part of the same writer assignment in persisted logs.
const reminders = new Set(["agent-instructions", "runtime-context", "skill-catalog", "time-context", "goal"]);
const evidenceOperations = new Set(["knowledge.materials", "plan.create", "plan.done", "plan.resume", "plan.edit", "plan.wait", "plan.start"]);
/** Recover a past Core commit, not a claim or a completion inferred from the worker's prose/idle state. */
export function recoverFinalizerRoot(snapshot, target) {
    const { session, inheritedEventCount, events } = snapshot;
    if (session?.id !== target.runId || session.parentSession !== target.parentId || !pathMatches(session.cwd, target.workdir)
        || !Number.isSafeInteger(inheritedEventCount) || !Array.isArray(events))
        return;
    const starts = new Map();
    let messages = 0;
    let material;
    let root;
    let terminal = false;
    for (const event of events) {
        if (event.seq < inheritedEventCount)
            continue;
        const data = record(event.data);
        if (event.type === "user/message") {
            const kind = record(data.source).kind;
            if (data.id === target.messageId) {
                if (++messages !== 1)
                    return;
            }
            else if (messages && !reminders.has(String(kind))) {
                // A different instruction cuts the assignment window. Do not read any
                // later writer's material or plan into this dispatch.
                break;
            }
        }
        if (!messages || data.name !== "claw_run" || typeof data.subCallId !== "string")
            continue;
        if (event.type === "tool/ptc-dispatch-start") {
            const input = record(data.arguments);
            if (typeof input.operation !== "string" || !evidenceOperations.has(input.operation))
                continue;
            // Do not infer causality from settlement order of concurrent tool calls.
            if (starts.size)
                return;
            starts.set(data.subCallId, { operation: input.operation, args: record(input.args) });
        }
        else if (event.type === "tool/ptc-dispatch") {
            const call = starts.get(data.subCallId);
            if (!call)
                continue;
            starts.delete(data.subCallId);
            if (data.isError === true)
                continue;
            const blocks = data.content;
            const block = Array.isArray(blocks) && blocks.length === 1 ? record(blocks[0]) : {};
            if (data.isError !== false || block.type !== "text" || typeof block.text !== "string")
                return;
            let output;
            try {
                output = record(JSON.parse(block.text));
            }
            catch {
                return;
            }
            if (output.ok === false)
                continue;
            if (output.ok !== true || output.command !== call.operation)
                return;
            const args = call.args;
            if (call.operation === "knowledge.materials") {
                if (material || root || args.source_session_key !== target.sourceSessionKey || !pathMatches(args.source_plan, target.sourcePlan)
                    || output.sourceSessionKey !== target.sourceSessionKey || !pathMatches(output.sourcePlanPath, target.sourcePlan)
                    || typeof output.templatePath !== "string" || !path.isAbsolute(output.templatePath)
                    || (target.templatePath && !pathMatches(output.templatePath, target.templatePath)))
                    return;
                material = { templatePath: output.templatePath };
            }
            else if (call.operation === "plan.create") {
                if (!material || root || !isTaskRoot(output.planPath, target.projectRoot)
                    || (target.auxiliaryPlanPath && !pathMatches(output.planPath, target.auxiliaryPlanPath)))
                    return;
                const implicitLegacy = args.knowledge_capture === false && args.template_file === undefined
                    && args.template === undefined && args.template_name === undefined;
                if (!implicitLegacy && !pathMatches(args.template_file, material.templatePath))
                    return;
                root = output.planPath;
            }
            else if (root && pathMatches(output.planPath, root)) {
                // Some tool receipts for a closed subplan project its parent's path,
                // but never project the child terminal status as that parent's status.
                terminal = call.operation === "plan.done" && output.planStatus === "end.completed";
            }
            else if (root && terminal && call.operation === "plan.resume") {
                // Resume projections may not include a plan path. Do not infer that a
                // root closed earlier is still closed if a subsequent resume is opaque.
                return;
            }
        }
    }
    return messages === 1 && !starts.size && terminal ? root : undefined;
}
//# sourceMappingURL=source-finalizer-history.js.map