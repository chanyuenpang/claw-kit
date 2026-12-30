import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export function isValidSessionId(sessionId) {
  if (typeof sessionId !== "string" || !sessionId.trim()) return false;
  const id = sessionId.trim();
  return path.basename(id) === id && id !== "." && id !== ".." && !id.includes("/") && !id.includes("\\");
}

function normalizePath(filePath) {
  const resolved = path.resolve(filePath);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

export function findTranscript(sessionId, env = process.env) {
  if (!isValidSessionId(sessionId)) return null;
  const id = sessionId.trim();
  const home = os.homedir();
  const appDataRoots = [
    env.ANTIGRAVITY_APP_DATA_DIR,
    path.join(home, ".gemini", "antigravity"),
    path.join(home, ".gemini", "antigravity-cli"),
    path.join(home, ".gemini", "antigravity-ide"),
  ].filter((value, index, list) => typeof value === "string" && value.trim() && list.indexOf(value) === index);

  for (const root of appDataRoots) {
    const logsDir = path.join(root, "brain", id, ".system_generated", "logs");
    for (const fileName of ["transcript_full.jsonl", "transcript.jsonl"]) {
      const candidate = path.join(logsDir, fileName);
      try {
        if (fs.statSync(candidate).isFile()) {
          fs.accessSync(candidate, fs.constants.R_OK);
          return candidate;
        }
      } catch { /* Missing or blocked by cross-session sandbox permissions. */ }
    }
  }
  return null;
}

export function extractConversationJsonl({ transcriptPath, planPath, startedAt, endedAt }) {
  const events = [];
  let precedingConversation = [];

  for (const [sequence, line] of fs.readFileSync(transcriptPath, "utf8").split(/\r?\n/).entries()) {
    if (!line.trim()) continue;
    let record;
    try { record = JSON.parse(line); } catch { continue; }
    const timestamp = typeof record?.created_at === "string" ? record.created_at : undefined;
    const time = Date.parse(timestamp ?? "");
    if (!Number.isFinite(time) || time >= endedAt) continue;

    const entry = extractOrdinaryEntry(record, timestamp, sequence);
    if (time < startedAt) {
      if (entry?.role === "user") precedingConversation = [entry];
      else if (entry && precedingConversation.length > 0) precedingConversation.push(entry);
      continue;
    }
    if (Number.isFinite(startedAt) && isNewPlan(record, planPath)) break;
    if (entry) events.push(entry);
  }

  events.push(...precedingConversation);
  events.sort((a, b) => Date.parse(a.occurredAt) - Date.parse(b.occurredAt) || a.sequence - b.sequence);
  return events.length ? `${events.map(({ sequence, ...entry }) => JSON.stringify(entry)).join("\n")}\n` : "";
}

export function stagedSnapshotPath({ projectRoot, sessionId, planPath }) {
  const normalizedPlan = normalizePath(path.resolve(projectRoot, planPath));
  const digest = crypto.createHash("sha256").update(`${sessionId.trim()}\0${normalizedPlan}`).digest("hex");
  return path.join(projectRoot, ".claw", "runtime", "antigravity-source-reports", `${digest}.json`);
}

export function stageParentConversationSnapshot({ projectRoot, sessionId, planPath, env = process.env }) {
  if (!projectRoot || !planPath || !isValidSessionId(sessionId)) return false;
  const resolvedPlan = path.resolve(projectRoot, planPath);
  const sourcePlan = JSON.parse(fs.readFileSync(resolvedPlan, "utf8"));
  const rootPath = path.join(path.dirname(resolvedPlan), "plan.json");
  const rootPlan = normalizePath(rootPath) === normalizePath(resolvedPlan)
    ? sourcePlan
    : JSON.parse(fs.readFileSync(rootPath, "utf8"));
  const startedAtRaw = rootPlan?.createdAt ?? sourcePlan?.createdAt;
  const endedAtRaw = sourcePlan?.completedAt ?? sourcePlan?.updatedAt;
  const startedAt = startedAtRaw ? Date.parse(startedAtRaw) : Number.NaN;
  const endedAt = endedAtRaw ? Date.parse(endedAtRaw) : Number.NaN;
  if (!Number.isFinite(endedAt) || (Number.isFinite(startedAt) && endedAt < startedAt)) {
    return false;
  }

  const transcriptPath = findTranscript(sessionId, env);
  if (!transcriptPath) return false;

  const jsonl = extractConversationJsonl({ transcriptPath, planPath: resolvedPlan, startedAt, endedAt });
  const destination = stagedSnapshotPath({ projectRoot, sessionId, planPath: resolvedPlan });
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  const tempPath = `${destination}.${crypto.randomUUID()}.tmp`;
  const payload = {
    schemaVersion: 1,
    sessionId: sessionId.trim(),
    planPath: normalizePath(resolvedPlan),
    startedAt: startedAtRaw ?? null,
    endedAt: endedAtRaw ?? null,
    jsonl,
  };
  try {
    fs.writeFileSync(tempPath, JSON.stringify(payload), "utf8");
    fs.renameSync(tempPath, destination);
    return true;
  } finally {
    try { fs.rmSync(tempPath, { force: true }); } catch { /* Best-effort temp cleanup. */ }
  }
}

export function readStagedConversationSnapshot({ projectRoot, sessionId, planPath, endedAt }) {
  if (!projectRoot || !planPath || !isValidSessionId(sessionId)) return null;
  try {
    const resolvedPlan = path.resolve(projectRoot, planPath);
    const snapshotFile = stagedSnapshotPath({ projectRoot, sessionId, planPath: resolvedPlan });
    const data = JSON.parse(fs.readFileSync(snapshotFile, "utf8"));
    if (
      data?.schemaVersion !== 1
      || data.sessionId !== sessionId.trim()
      || data.planPath !== normalizePath(resolvedPlan)
      || typeof data.jsonl !== "string"
    ) {
      return null;
    }
    if (endedAt && data.endedAt && data.endedAt !== endedAt) {
      return null;
    }
    return data.jsonl;
  } catch {
    return null;
  }
}

function extractOrdinaryEntry(record, timestamp, sequence) {
  if (!record || typeof record !== "object") return undefined;
  const stepIndex = Number.isInteger(record.step_index) ? record.step_index : sequence;
  if (record.type === "USER_INPUT" && typeof record.content === "string") {
    const message = normalizeUserContent(record.content);
    if (!message) return undefined;
    return { occurredAt: timestamp, sequence, role: "user", turnId: `step:${stepIndex}`, message };
  }
  if (record.type === "PLANNER_RESPONSE" && record.source === "MODEL" && typeof record.content === "string") {
    const message = record.content.trim();
    if (!message) return undefined;
    return { occurredAt: timestamp, sequence, role: "assistant", turnId: `step:${stepIndex}`, message };
  }
  return undefined;
}

function normalizeUserContent(raw) {
  const match = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i.exec(raw);
  if (match && typeof match[1] === "string") {
    return match[1].trim();
  }
  return raw.trim();
}

function isNewPlan(record, planPath) {
  if (record?.type !== "GENERIC" || typeof record?.content !== "string") return false;
  for (const line of record.content.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    try {
      const receipt = JSON.parse(trimmed);
      if (
        receipt?.ok === true
        && receipt.command === "plan.create"
        && (!planPath || (typeof receipt.planPath === "string" && path.resolve(receipt.planPath) !== path.resolve(planPath)))
      ) {
        return true;
      }
    } catch { /* Quoted examples and diagnostics are not receipts. */ }
  }
  return false;
}
