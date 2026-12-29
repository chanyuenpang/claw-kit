import fs from "node:fs";
import path from "node:path";
import { ClawError } from "./errors.js";
import { readWorkflowJson as readJsonFile, withFileLock, writeWorkflowJson as writeJsonFile } from "./io.js";
import { ensureInsideDir } from "./paths.js";
import type { ProjectContext } from "./types.js";

type SessionBindingRegistry = {
  version: 1;
  bindings: Record<string, string>;
};

const SESSION_SCOPE_BINDING_KEY = "$session";
export const SESSION_BINDING_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export function sessionBindingRegistryPath(project: ProjectContext): string {
  return path.join(project.clawDir, "runtime", "session-bindings.json");
}

export function bindSessionToPlan(project: ProjectContext, sessionKey: string | undefined, planPath: string): void {
  const normalizedKey = bindingKey(project, sessionKey);
  if (!normalizedKey) {
    return;
  }
  const relativePath = toBoundPlanPath(project, planPath);
  updateRegistry(project, (registry) => {
    registry.bindings[normalizedKey] = relativePath;
  });
}

export function unbindSession(project: ProjectContext, sessionKey: string | undefined): void {
  const normalizedKey = bindingKey(project, sessionKey);
  if (!normalizedKey) {
    return;
  }
  updateRegistry(project, (registry) => {
    delete registry.bindings[normalizedKey];
  });
}

/** Remove registry entries whose bound plan is no longer present under active tasks. */
export function pruneStaleSessionBindings(project: ProjectContext, nowMs = Date.now()): string[] {
  const removed: string[] = [];
  const registryPath = sessionBindingRegistryPath(project);
  if (fs.existsSync(registryPath)) {
    try {
      if (nowMs - fs.statSync(registryPath).mtimeMs >= SESSION_BINDING_TTL_MS) {
        const registry = readRegistry(project);
        removed.push(...Object.keys(registry.bindings));
        fs.unlinkSync(registryPath);
        fs.rmSync(registryPath + ".bak", { force: true });
        return removed;
      }
    } catch {
      return removed;
    }
  }
  updateRegistry(project, (registry) => {
    for (const [key, relativePath] of Object.entries(registry.bindings)) {
      const normalizedRelative = typeof relativePath === "string" ? relativePath.replace(/\\/g, "/") : "";
      const taskRelativePath = normalizedRelative.startsWith("tasks/") ? normalizedRelative.slice("tasks/".length) : "";
      const planPath = taskRelativePath ? ensureInsideDir(project.tasksDir, taskRelativePath) : null;
      if (!planPath || !fs.existsSync(planPath)) {
        delete registry.bindings[key];
        removed.push(key);
      }
    }
  });
  return removed;
}

/** Read the canonical locator without existence repair or freshness writes. */
export function readSessionBoundPlanPath(project: ProjectContext, sessionKey: string | undefined): string | null {
  const normalizedKey = bindingKey(project, sessionKey);
  if (!normalizedKey) return null;
  const relative = readRegistry(project).bindings[normalizedKey];
  if (!relative) return null;
  const normalized = relative.replace(/\\/g, "/");
  const taskRelative = normalized.startsWith("tasks/") ? normalized.slice(6) : "";
  const checked = taskRelative ? ensureInsideDir(project.tasksDir, taskRelative) : null;
  if (!checked) throw new Error("Canonical session binding escapes active task storage.");
  return checked;
}

/** Apply one journaled binding entry without overwriting unrelated sessions. */
export function applySessionBindingTransition(project: ProjectContext, sessionKey: string, before: string | null, after: string | null): void {
  const key = bindingKey(project, sessionKey);
  if (!key) throw new Error("Session binding transition requires an owner.");
  const expected = before ? toBoundPlanPath(project, before) : undefined;
  const desired = after ? toBoundPlanPath(project, after) : undefined;
  updateRegistry(project, (registry) => {
    const current = registry.bindings[key];
    if (current === desired) return;
    if (current !== expected) throw new ClawError("FOCUS_RECOVERY_CONFLICT", "Session binding changed outside the prepared transition.");
    if (desired) registry.bindings[key] = desired;
    else delete registry.bindings[key];
  });
}

export function resolveSessionBoundPlan(project: ProjectContext, sessionKey: string | undefined): string | null {
  const normalizedKey = bindingKey(project, sessionKey);
  if (!normalizedKey) {
    return null;
  }
  const registry = readRegistry(project);
  const relativePath = registry.bindings[normalizedKey];
  if (!relativePath) {
    return null;
  }
  const normalizedRelative = relativePath.replace(/\\/g, "/");
  const taskRelativePath = normalizedRelative.startsWith("tasks/") ? normalizedRelative.slice("tasks/".length) : "";
  const planPath = taskRelativePath ? ensureInsideDir(project.tasksDir, taskRelativePath) : null;
  if (!planPath || !fs.existsSync(planPath)) {
    unbindSession(project, normalizedKey);
    return null;
  }
  try {
    fs.utimesSync(sessionBindingRegistryPath(project), new Date(), new Date());
  } catch {
    // Binding freshness is advisory; resolution remains valid.
  }
  return planPath;
}

function bindingKey(project: ProjectContext, sessionKey: string | undefined): string | undefined {
  if (project.scope === "session") {
    return sessionKey?.trim() ? SESSION_SCOPE_BINDING_KEY : undefined;
  }
  return sessionKey?.trim() || undefined;
}

function toBoundPlanPath(project: ProjectContext, planPath: string): string {
  const absolutePlanPath = path.resolve(planPath);
  const relativeToTasks = path.relative(project.tasksDir, absolutePlanPath);
  const checkedPath = ensureInsideDir(project.tasksDir, relativeToTasks);
  if (!checkedPath || checkedPath !== absolutePlanPath || relativeToTasks.startsWith("..") || path.isAbsolute(relativeToTasks)) {
    throw new Error(`Session binding plan path must stay inside ${project.tasksDir}: ${planPath}`);
  }
  return path.posix.join("tasks", relativeToTasks.replace(/\\/g, "/"));
}

function updateRegistry(project: ProjectContext, update: (registry: SessionBindingRegistry) => void): void {
  const registryPath = sessionBindingRegistryPath(project);
  withFileLock(registryPath, () => {
    const registry = readRegistry(project);
    update(registry);
    if (Object.keys(registry.bindings).length === 0) {
      if (fs.existsSync(registryPath)) {
        fs.unlinkSync(registryPath);
        fs.rmSync(registryPath + ".bak", { force: true });
      }
      return;
    }
    writeJsonFile(registryPath, registry);
  });
}

function readRegistry(project: ProjectContext): SessionBindingRegistry {
  const registryPath = sessionBindingRegistryPath(project);
  if (!fs.existsSync(registryPath)) {
    return { version: 1, bindings: {} };
  }
  try {
    const registry = readJsonFile<Partial<SessionBindingRegistry>>(registryPath);
    return {
      version: 1,
      bindings: registry.bindings && typeof registry.bindings === "object" ? registry.bindings : {},
    };
  } catch {
    return { version: 1, bindings: {} };
  }
}
