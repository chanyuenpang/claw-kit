import path from "node:path";
import { buildAntigravityEnv, ensureCollectorRegistered, resolvePluginRoot, spawnClaw } from "./lib.mjs";

const pluginRoot = resolvePluginRoot(import.meta.url);
const bridgeScript = path.join(pluginRoot, "scripts", "claw-invoke.mjs");

const ANTIGRAVITY_HOST_IDENTITY = [
  "[claw host]",
  "platform: antigravity",
  `pluginRoot: ${pluginRoot}`,
  `bridge: node ${JSON.stringify(bridgeScript)}`,
  "Adapter-owned host identity, independent of model/provider or skill path. Host/session arguments remain adapter-owned.",
].join("\n");

const ANTIGRAVITY_ROUTE_BANNER = [
  `Antigravity route: run claw workflow and knowledge operations through \`run_command\` using \`node ${JSON.stringify(bridgeScript)} <args...>\` without \`--host\`.`,
  "Keep `update_steps` aligned as a one-way progress projection of the active plan, and dispatch `knowledgeDispatch` by reusing the existing `claw-knowledge-writer` via `send_message` (or launching one via `invoke_subagent` passing `Model` from `knowledgeDispatch.model` when supported, defaulting to `\"Gemini Helium (High)\"` and falling back to `\"flash_lite\"`, if none exists).",
].join(" ");

const payload = await readStdin();
const cwd = resolveWorkspaceCwd(payload);
const sessionId = resolveSessionId(payload);
const env = buildAntigravityEnv(process.env, sessionId);
const contextResult = runClawContext(cwd, env);
let context;
if (contextResult.ok && contextResult.stdout.trim()) {
  try {
    context = JSON.parse(contextResult.stdout);
    if (context?.command === "context" && context.output) context = context.output;
  } catch { /* Identity does not depend on CLI recovery. */ }
}

const projectRoot = typeof context?.project?.projectRoot === "string" ? context.project.projectRoot : undefined;
ensureCollectorRegistered({ pluginRoot, projectRoot, cwd, env });

const systemMessage = [
  ANTIGRAVITY_HOST_IDENTITY,
  renderSessionStart(context, contextResult),
].filter(Boolean).join("\n\n");

process.stdout.write(`${JSON.stringify({
  injectSteps: [
    {
      systemMessage: {
        systemMessage,
      },
    },
  ],
})}\n`);

function resolveWorkspaceCwd(hookPayload) {
  if (typeof hookPayload?.cwd === "string" && hookPayload.cwd.trim()) {
    return hookPayload.cwd.trim();
  }
  if (Array.isArray(hookPayload?.workspacePaths)) {
    const first = hookPayload.workspacePaths.find((item) => typeof item === "string" && item.trim());
    if (first) return first.trim();
  }
  return process.cwd();
}

function resolveSessionId(hookPayload) {
  for (const candidate of [
    hookPayload?.conversationId,
    process.env.ANTIGRAVITY_CONVERSATION_ID,
    process.env.CLAW_SESSION_ID,
  ]) {
    if (typeof candidate === "string" && candidate.trim()) return candidate.trim();
  }
  return "";
}

function runClawContext(targetCwd, childEnv) {
  const result = spawnClaw(["context", "--host", "antigravity"], {
    cwd: targetCwd,
    env: childEnv,
    timeout: 10_000,
  });
  return {
    ok: !result.error && result.status === 0,
    stdout: result.stdout ?? "",
    missingCli: result.error?.code === "ENOENT",
  };
}

function renderSessionStart(ctx, result) {
  if (!ctx && result.missingCli) {
    return "Claw CLI (`claw`) was not found on PATH. Continue the user's task normally, or install `@veewo/claw` if claw workflow tracking is needed.";
  }
  const runtimePrompt = typeof ctx?.error?.prompt === "string" ? ctx.error.prompt.trim() : "";
  const versionNote = renderVersionNote(ctx?.startupRecovery?.versionSync);
  const workflow = ctx?.activeWorkflow;
  if (workflow && typeof workflow === "object") {
    return [
      runtimePrompt,
      versionNote,
      "Claw workflow snapshot is recovered. Treat `workflowGuidance` as the only next-step contract.",
      ANTIGRAVITY_ROUTE_BANNER,
      JSON.stringify(workflow),
    ].filter(Boolean).join("\n\n");
  }
  const project = ctx?.project;
  if (!project || typeof project !== "object") {
    return [runtimePrompt, versionNote].filter(Boolean).join("\n\n") || null;
  }
  return [
    runtimePrompt,
    `This session started inside claw project ${project.projectName || project.projectId || "project"}. Load \`using-claw-kit\` as the main workflow skill for this session.`,
    ANTIGRAVITY_ROUTE_BANNER,
    versionNote,
    ctx.searchGuidance,
  ].filter(Boolean).join("\n\n");
}

function renderVersionNote(version) {
  if (!version || typeof version !== "object" || version.cliVersionLagging !== true) return "";
  return typeof version.message === "string" ? `Startup note: ${version.message}` : "";
}

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(String(chunk));
  try { return JSON.parse(chunks.join("")); } catch { return {}; }
}
