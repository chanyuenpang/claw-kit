import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

let bufferedHookInput: string | null = null;

export async function shouldLoadCliForInvocation(
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
): Promise<boolean> {
  if (!isKnowledgeHookInvocation(args)) {
    return true;
  }
  // Machine callers require a JSON result even when there is nothing to capture.
  // Let the hook owner handle skips and failures; legacy silent hooks keep the fast path.
  if (env.CLAW_KNOWLEDGE_CAPTURE_RESULT === "1") return true;
  const hostIndex = args.indexOf("--host");
  if ((hostIndex >= 0 ? args[hostIndex + 1] : env.CLAW_HOST) !== "opencode") return false;
  if (env.CLAW_KNOWLEDGE_FINALIZER === "1") {
    return false;
  }
  if (!resolveAncestorClawDir(cwd)) {
    return false;
  }

  const rawInput = await readStdin();
  if (!shouldRunKnowledgeHook(rawInput, cwd, { ...env, CLAW_HOST: "opencode" })) {
    return false;
  }

  bufferedHookInput = rawInput;
  return true;
}

export function shouldRunKnowledgeHook(
  rawInput: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
): boolean {
  if (env.CLAW_HOST !== "opencode") return false;
  const payload = parseHookPayload(rawInput);
  const hookCwd = readHookString(payload, "cwd") ?? cwd.trim();
  const sessionId = resolveSessionId(payload, env);
  if (!hookCwd || !sessionId) {
    return false;
  }

  const clawDir = resolveAncestorClawDir(hookCwd);
  if (!clawDir || !hasKnowledgeContext(clawDir, sessionId)) {
    return false;
  }
  return true;
}

export function consumeBufferedHookInput(): string | null {
  const input = bufferedHookInput;
  bufferedHookInput = null;
  return input;
}

function isKnowledgeHookInvocation(args: string[]): boolean {
  const positional: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === "--host") {
      index += 1;
      continue;
    }
    positional.push(args[index] as string);
  }
  return positional[0] === "hook" && (positional[1] === "auto-doc" || positional[1] === "Stop");
}

async function readStdin(): Promise<string> {
  const chunks: string[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === "string" ? chunk : chunk.toString("utf8"));
  }
  return chunks.join("");
}

function parseHookPayload(rawInput: string): Record<string, unknown> | null {
  const raw = rawInput.trim();
  if (!raw) {
    return null;
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : null;
  } catch {
    return null;
  }
}

function resolveSessionId(payload: Record<string, unknown> | null, env: NodeJS.ProcessEnv): string | null {
  for (const candidate of [
    env.CODEX_THREAD_ID,
    env.CODEX_SESSION_ID,
    env.ANTIGRAVITY_CONVERSATION_ID,
    readHookString(payload, "session_id"),
    readHookString(payload, "conversationId"),
  ]) {
    if (candidate?.trim()) {
      return candidate.trim();
    }
  }
  return null;
}

function readHookString(payload: Record<string, unknown> | null, key: string): string | null {
  const value = payload?.[key];
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function resolveAncestorClawDir(cwd: string): string | null {
  try {
    const startDir = path.resolve(cwd);
    const tempDir = safeResolveTempDir();
    let current = startDir;
    while (true) {
      const candidate = path.join(current, ".claw");
      if (
        fs.existsSync(candidate)
        && fs.statSync(candidate).isDirectory()
        && shouldTreatAsProjectRoot(current, startDir, tempDir)
      ) {
        return candidate;
      }
      const parent = path.dirname(current);
      if (parent === current) {
        return null;
      }
      current = parent;
    }
  } catch {
    return null;
  }
}

function shouldTreatAsProjectRoot(candidateRoot: string, startDir: string, tempDir: string | null): boolean {
  if (tempDir && isWithinDir(startDir, tempDir) && candidateRoot !== tempDir && isWithinDir(tempDir, candidateRoot)) {
    return false;
  }
  return true;
}

function isWithinDir(target: string, root: string): boolean {
  return target === root || target.startsWith(`${root}${path.sep}`);
}

function safeResolveTempDir(): string | null {
  try {
    return path.resolve(os.tmpdir());
  } catch {
    return null;
  }
}

function hasKnowledgeContext(clawDir: string, sessionId: string): boolean {
  const knowledgeKey = createHash("sha256").update(sessionId).digest("hex");
  const knowledgeRegistryPath = path.join(
    clawDir,
    "runtime",
    "knowledge-sessions",
    `${knowledgeKey}.json`,
  );
  return registryHasKnowledgeTarget(knowledgeRegistryPath, sessionId);
}

function registryHasKnowledgeTarget(registryPath: string, sessionId: string): boolean {
  try {
    const registry = JSON.parse(fs.readFileSync(registryPath, "utf8")) as {
      sessionId?: unknown;
      activePlanPath?: unknown;
      activeReportPath?: unknown;

      pendingTurnOwner?: unknown;
    };
    if (registry.sessionId !== sessionId) {
      return false;
    }
    const pendingEligible = Boolean(
      registry.pendingTurnOwner,
    );
    const activeEligible = Boolean(
      typeof registry.activePlanPath === "string"
      && typeof registry.activeReportPath === "string",
    );
    return pendingEligible || activeEligible;
  } catch {
    return false;
  }
}
