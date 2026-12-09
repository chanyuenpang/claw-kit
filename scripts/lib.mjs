import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

export function resolvePluginRoot(metaUrl) {
  return path.resolve(path.dirname(fileURLToPath(metaUrl)), "..");
}

export function readPluginVersion(pluginRoot) {
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(pluginRoot, "plugin.json"), "utf8"));
    if (typeof manifest?.version === "string" && manifest.version.trim()) return manifest.version.trim();
  } catch { /* Version metadata is advisory. */ }
  return "unknown";
}

export function buildAntigravityEnv(sourceEnv, sessionId) {
  const env = { ...sourceEnv, CLAW_HOST: "antigravity" };
  delete env.CODEX_THREAD_ID;
  delete env.CODEX_SESSION_ID;
  if (typeof sessionId === "string" && sessionId.trim()) {
    env.CLAW_SESSION_ID = sessionId.trim();
  } else {
    delete env.CLAW_SESSION_ID;
  }
  return env;
}

function resolveWindowsClawJs(env) {
  const pathEntries = String(env.PATH || env.Path || "").split(path.delimiter).filter(Boolean);
  for (const dir of pathEntries) {
    const shim = path.join(dir, "claw.cmd");
    if (!fs.existsSync(shim)) continue;
    try {
      const content = fs.readFileSync(shim, "utf8");
      const match = /"%dp0%\\([^"]+\.(?:[cm]?js))"/i.exec(content);
      if (match?.[1]) {
        const candidate = path.resolve(dir, match[1]);
        if (fs.existsSync(candidate)) return candidate;
      }
    } catch { /* Try next PATH entry or fall back to cmd.exe. */ }
  }
  return null;
}

export function spawnClaw(args, { cwd, env, timeout = 30_000 }) {
  const explicitBin = typeof env.CLAW_BIN === "string" ? env.CLAW_BIN.trim() : "";
  if (explicitBin) {
    if (/\.(?:[cm]?js)$/i.test(explicitBin)) {
      return spawnSync(process.execPath, [explicitBin, ...args], { cwd, env, encoding: "utf8", windowsHide: true, timeout });
    }
    return spawnSync(explicitBin, args, { cwd, env, encoding: "utf8", windowsHide: true, timeout });
  }
  if (process.platform === "win32") {
    const resolvedJs = resolveWindowsClawJs(env);
    if (resolvedJs) {
      return spawnSync(process.execPath, [resolvedJs, ...args], { cwd, env, encoding: "utf8", windowsHide: true, timeout });
    }
    return spawnSync(env.ComSpec || "cmd.exe", ["/d", "/s", "/c", "claw.cmd", ...args], {
      cwd, env, encoding: "utf8", windowsHide: true, timeout,
    });
  }
  return spawnSync("claw", args, { cwd, env, encoding: "utf8", windowsHide: true, timeout });
}

export function findAncestorProjectRoot(startDir) {
  if (typeof startDir !== "string" || !startDir.trim()) return null;
  let current = path.resolve(startDir);
  while (true) {
    const clawDir = path.join(current, ".claw");
    if (fs.existsSync(clawDir) && fs.statSync(clawDir).isDirectory()) {
      return current;
    }
    const parent = path.dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

export function ensureCollectorRegistered({ pluginRoot, projectRoot, cwd, env }) {
  try {
    const resolvedProjectRoot = projectRoot || findAncestorProjectRoot(cwd);
    if (!resolvedProjectRoot) return false;
    const realRoot = fs.realpathSync(pluginRoot);
    const collectorPath = fs.realpathSync(path.join(realRoot, "scripts", "report-collector.mjs"));
    const relative = path.relative(realRoot, collectorPath);
    if (relative.startsWith("..") || path.isAbsolute(relative) || !fs.statSync(collectorPath).isFile()) {
      return false;
    }
    const collectorVersion = readPluginVersion(realRoot);
    const descriptorPath = path.join(resolvedProjectRoot, ".claw", "runtime", "report-collectors", "antigravity.json");
    try {
      const existing = JSON.parse(fs.readFileSync(descriptorPath, "utf8"));
      if (
        existing?.schemaVersion === 1
        && existing?.contractVersion === 1
        && existing?.host === "antigravity"
        && existing?.collectorVersion === collectorVersion
        && existing?.executable === process.execPath
        && Array.isArray(existing?.args)
        && existing.args.length === 1
        && existing.args[0] === collectorPath
      ) {
        return true;
      }
    } catch { /* Missing or outdated descriptor; register below. */ }
    const result = spawnClaw([
      "internal-report-collector-register",
      "--project-root", resolvedProjectRoot,
      "--collector-host", "antigravity",
      "--collector-version", collectorVersion,
      "--executable", process.execPath,
      "--arg", collectorPath,
    ], { cwd: resolvedProjectRoot, env, timeout: 10_000 });
    return !result.error && result.status === 0;
  } catch {
    return false;
  }
}
