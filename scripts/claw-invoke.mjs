import { buildAntigravityEnv, ensureCollectorRegistered, resolvePluginRoot, spawnClaw } from "./lib.mjs";
import { stageParentConversationSnapshot } from "./transcript-capture.mjs";

const pluginRoot = resolvePluginRoot(import.meta.url);
const args = process.argv.slice(2);

if (args.length === 0) {
  fail(2, "ANTIGRAVITY_BRIDGE_USAGE", "Usage: node claw-invoke.mjs <claw-subcommand> [args...]");
}

if (args.some((arg) => arg === "--host" || arg.startsWith("--host="))) {
  fail(2, "ANTIGRAVITY_HOST_OVERRIDE_DENIED", "Do not pass --host to the Antigravity bridge; host identity is adapter-owned.");
}

const sessionId = resolveTrustedSessionId();
const cwd = process.cwd();
const env = buildAntigravityEnv(process.env, sessionId);

const projectRootFlag = readOptionalFlagValue(args, "--project-root");
if (args[0] === "knowledge" && args[1] === "materials") {
  ensureCollectorRegistered({ pluginRoot, projectRoot: projectRootFlag, cwd, env });
}

const result = spawnClaw([...args, "--host", "antigravity"], {
  cwd,
  env,
  timeout: 120_000,
});

if (result.stdout) process.stdout.write(result.stdout);
if (result.stderr) process.stderr.write(result.stderr);

if (result.error) {
  const code = result.error.code === "ENOENT" ? "CLAW_CLI_NOT_FOUND" : "ANTIGRAVITY_BRIDGE_EXEC_FAILED";
  fail(1, code, result.error.message || "Failed to execute claw CLI.");
}

if (result.status === 0) {
  ensureCollectorRegistered({ pluginRoot, projectRoot: projectRootFlag, cwd, env });
  stageKnowledgeDispatchTranscript({ stdout: result.stdout, sessionId, env });
}

process.exit(result.status ?? 1);

function stageKnowledgeDispatchTranscript({ stdout, sessionId, env }) {
  if (!sessionId || typeof stdout !== "string" || !stdout.includes("knowledgeDispatch")) return;
  try {
    const parsed = JSON.parse(stdout);
    const dispatch = parsed?.knowledgeDispatch ?? parsed?.output?.knowledgeDispatch;
    if (
      dispatch?.host !== "antigravity"
      || typeof dispatch?.sourceSessionKey !== "string"
      || dispatch.sourceSessionKey.trim() !== sessionId
      || typeof dispatch?.sourcePlan !== "string"
      || !dispatch.sourcePlan.trim()
      || typeof dispatch?.projectRoot !== "string"
      || !dispatch.projectRoot.trim()
    ) {
      return;
    }
    stageParentConversationSnapshot({
      projectRoot: dispatch.projectRoot,
      sessionId,
      planPath: dispatch.sourcePlan,
      env,
    });
  } catch { /* Staging is best-effort and must never alter the CLI result. */ }
}

function resolveTrustedSessionId() {
  for (const candidate of [
    process.env.ANTIGRAVITY_CONVERSATION_ID,
    process.env.CLAW_SESSION_ID,
  ]) {
    if (typeof candidate === "string" && candidate.trim()) return candidate.trim();
  }
  return "";
}

function readOptionalFlagValue(argv, flag) {
  const index = argv.indexOf(flag);
  if (index >= 0 && argv[index + 1] && !argv[index + 1].startsWith("--")) {
    return argv[index + 1];
  }
  const prefix = `${flag}=`;
  const inline = argv.find((item) => item.startsWith(prefix));
  return inline ? inline.slice(prefix.length) : undefined;
}

function fail(exitCode, code, message) {
  process.stderr.write(`${JSON.stringify({ ok: false, error: { code, message } })}\n`);
  process.exit(exitCode);
}
