import fs from "node:fs";
import path from "node:path";
import {
  extractConversationJsonl,
  findTranscript,
  isValidSessionId,
  readStagedConversationSnapshot,
} from "./transcript-capture.mjs";

const request = await readJson();
if (!request || request.host !== "antigravity") {
  fail(2, "ANTIGRAVITY_SOURCE_REQUEST_INVALID", "Expected an Antigravity source-material request.");
}
if (!isValidSessionId(request.sessionId)) {
  fail(3, "ANTIGRAVITY_SOURCE_SESSION_UNAVAILABLE", "The Antigravity source conversation transcript is unavailable.");
}

const transcript = findTranscript(request.sessionId);
const stagedJsonl = transcript
  ? null
  : readStagedConversationSnapshot({
    projectRoot: request.projectRoot,
    sessionId: request.sessionId,
    planPath: request.planPath,
    endedAt: request.endedAt,
  });

if (!transcript && stagedJsonl === null) {
  fail(3, "ANTIGRAVITY_SOURCE_SESSION_UNAVAILABLE", "The Antigravity source conversation transcript is unavailable.");
}

const startedAt = request.startedAt ? Date.parse(request.startedAt) : Number.NaN;
const endedAt = request.endedAt ? Date.parse(request.endedAt) : Number.NaN;
if (!Number.isFinite(endedAt) || (Number.isFinite(startedAt) && endedAt < startedAt)) {
  fail(4, "ANTIGRAVITY_SOURCE_BOUNDARY_UNAVAILABLE", "The source plan has no usable end boundary.");
}

const jsonl = transcript
  ? extractConversationJsonl({ transcriptPath: transcript, planPath: request.planPath, startedAt, endedAt })
  : stagedJsonl;

fs.mkdirSync(path.dirname(request.stagingReportPath), { recursive: true });
fs.writeFileSync(request.stagingReportPath, jsonl, "utf8");

function fail(exitCode, code, message) {
  process.stderr.write(`${JSON.stringify({ error: { code, message } })}\n`);
  process.exit(exitCode);
}

async function readJson() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(String(chunk));
  try { return JSON.parse(chunks.join("")); } catch { return null; }
}
