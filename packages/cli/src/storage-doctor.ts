import fs from "node:fs";
import path from "node:path";
import {
  focusOwnersPath, focusTransitionsDirectory, hasWorkflowBackup, listTaskDirectories, readJsonFile, readWorkflowJson,
  recoverProjectFocusTransitions, resolveProjectContext, sessionBindingRegistryPath,
} from "@veewo/claw-core";
import { RegistryFocusSessionStore, SessionRegistryV2, resolveSessionDaemonRuntimeRoot } from "./session-registry-v2.js";

export async function diagnoseWorkflowStorage(cwd: string, repair = false, registry?: SessionRegistryV2) {
  const project = resolveProjectContext(cwd);
  const ownerPath = focusOwnersPath(project);
  const journalDir = focusTransitionsDirectory(project);
  const files = [ownerPath, sessionBindingRegistryPath(project)];
  if (fs.existsSync(journalDir)) {
    for (const name of fs.readdirSync(journalDir)) if (/^[\da-f-]+\.json$/i.test(name)) files.push(path.join(journalDir, name));
  }
  for (const { taskDir } of listTaskDirectories(project)) {
    for (const entry of fs.readdirSync(taskDir, { withFileTypes: true })) {
      if (entry.isFile() && entry.name.endsWith(".json") && entry.name !== "meta.json") files.push(path.join(taskDir, entry.name));
    }
  }
  function damaged(file: string): boolean {
    try { readJsonFile(file); return false; }
    catch (error) {
      if (error instanceof SyntaxError) return true;
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw error;
    }
  }
  const broken = files.filter(damaged);
  const transitions = repair ? await recoverProjectFocusTransitions({ project,
    sessionStore: new RegistryFocusSessionStore(registry ?? new SessionRegistryV2(resolveSessionDaemonRuntimeRoot(process.env, cwd))),
  }) : undefined;
  const issues = broken.map(file => {
    const relative = path.relative(project.clawDir, file);
    const backup = hasWorkflowBackup(file);
    if (repair && backup && damaged(file)) readWorkflowJson(file);
    const status = !fs.existsSync(file) ? "quarantined" : !damaged(file) ? "restored" : "damaged";
    return { file: relative, status, backup, recovery: backup ? "mirror" : file === ownerPath ? "retained-sessions" : "manual" };
  });
  return { command: "doctor", ok: !issues.some(i => i.status !== "restored") && !transitions?.quarantined.length,
    projectRoot: project.projectRoot, repair, issues, transitions };
}
