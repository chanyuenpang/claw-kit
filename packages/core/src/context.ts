import fs from "node:fs";
import path from "node:path";
import { ClawError } from "./errors.js";
import { readJsonFile, withFileLock, writeJsonFileAtomic } from "./io.js";
import { ensureInsideDir, findProjectRoot, isValidTaskName, normalizePlanFile, normalizeTaskName } from "./paths.js";
import {
  DEFAULT_KNOWLEDGE_DATED_SECTIONS_TO_KEEP,
  DEFAULT_MAX_TASKS_TO_KEEP,
} from "./project-defaults.js";
import {
  DEFAULT_LOCAL_EMBEDDING_MODEL,
  DEFAULT_REMOTE_EMBEDDING_DIMENSIONS,
  resolveDefaultLocalEmbeddingDimensions,
} from "./embedding-defaults.js";
import { pickKnowledgeWriterFields } from "./effective-config.js";
import { resolveSessionBoundPlan } from "./session-bindings.js";
import type { KnowledgeWriterReasoningEffort, MemoryEmbeddingConfig, ProjectConfig, ProjectContext, ResolvedContext, TaskContext, TaskMeta } from "./types.js";

const CORE_VERSION = readCoreVersion();
const CONFIG_CACHE_LIMIT = 64;
type FileStamp = { exists: boolean; mtimeMs?: number; size?: number };
type ConfigCacheEntry = { stamps: [FileStamp, FileStamp]; config: ProjectConfig };
const configCache = new Map<string, ConfigCacheEntry>();

export function resolveProjectContext(cwd: string): ProjectContext {
  const projectRoot = findProjectRoot(cwd);
  if (!projectRoot) {
    throw new ClawError("CLAW_DIR_NOT_FOUND", `No .claw directory was found from ${cwd}.`, { cwd });
  }

  const clawDir = path.join(projectRoot, ".claw");
  const projectJsonPath = path.join(clawDir, "project.json");
  const projectConfig = fs.existsSync(projectJsonPath) ? readProjectConfig(projectJsonPath) : null;
  const projectId = deriveProjectId(projectRoot, projectConfig);

  return {
    scope: "project",
    projectRoot,
    clawDir,
    projectJsonPath,
    truthDir: path.join(clawDir, "truth"),
    tasksDir: path.join(clawDir, "tasks"),
    projectId,
    ...(projectConfig?.name ? { projectName: projectConfig.name } : {}),
    projectConfig,
  };
}

export function resolveTaskContext(project: ProjectContext, taskName: string, ownerSessionKey?: string, taskPath?: string): TaskContext {
  const resolvedTaskName = resolveTaskName(taskName);
  const boundPlanPath = resolveSessionBoundPlan(project, ownerSessionKey);
  // A session binding is already an exact locator; never reduce it to a
  // display name and accidentally select a newer same-named task directory.
  const boundTaskDir = boundPlanPath ? path.dirname(boundPlanPath) : undefined;
  const explicitDir = taskPath === undefined ? undefined : ensureInsideDir(project.tasksDir, taskPath);
  if (taskPath !== undefined && (!explicitDir || path.basename(explicitDir) !== resolvedTaskName)) {
    throw new ClawError("PLAN_TRANSITION_CONFLICT", "Exact task path is outside its canonical container.");
  }
  const taskDir = explicitDir ?? (boundTaskDir && path.basename(boundTaskDir) === resolvedTaskName
    ? boundTaskDir : findTaskDirectory(project, resolvedTaskName));
  if (!taskDir) {
    throw new ClawError("TASK_NOT_FOUND", `Task "${resolvedTaskName}" does not exist.`, { taskName: resolvedTaskName });
  }
  const metaPath = path.join(taskDir, "meta.json");
  const rootPlanPath = path.join(taskDir, "plan.json");
  const legacyMeta = fs.existsSync(metaPath) ? readJsonFile<TaskMeta>(metaPath) : undefined;
  if (!fs.existsSync(rootPlanPath) && !legacyMeta) throw new ClawError("TASK_NOT_FOUND", `Task "${resolvedTaskName}" does not exist.`, { taskName: resolvedTaskName });

  const boundPlanInsideTask = boundPlanPath ? path.relative(taskDir, boundPlanPath) : undefined;
  const activePlan = normalizePlanFile(
    boundPlanInsideTask && !boundPlanInsideTask.startsWith("..") && !path.isAbsolute(boundPlanInsideTask)
      ? boundPlanInsideTask
      : typeof legacyMeta?.activePlan === "string"
        ? legacyMeta.activePlan
        : "plan.json",
  );
  const activePlanPath = ensureInsideDir(taskDir, activePlan);
  if (!activePlanPath) {
    throw new ClawError("ACTIVE_PLAN_INVALID", `Task "${resolvedTaskName}" has an invalid activePlan.`, {
      taskName: resolvedTaskName,
      activePlan,
    });
  }
  if (!fs.existsSync(activePlanPath)) {
    throw new ClawError("ACTIVE_PLAN_MISSING", `Task "${resolvedTaskName}" points to a missing active plan file.`, {
      taskName: resolvedTaskName,
      activePlan,
    });
  }

  return {
    project,
    taskName: resolvedTaskName,
    taskDir,
    activePlan,
    activePlanPath,
    ...(legacyMeta ? { legacyMetaPath: metaPath, legacyMeta } : {}),
  };
}

export function resolveContext(cwd: string, taskName?: string): ResolvedContext {
  const project = resolveProjectContext(cwd);
  return {
    project,
    ...(taskName ? { task: resolveTaskContext(project, taskName) } : {}),
  };
}

/** Allocate a fresh container for public root creation, including auxiliary
 * delegates. Identical display titles across actors must not overwrite work. */
export function allocateTaskContext(project: ProjectContext, taskName: string): TaskContext {
  const base = resolveTaskName(taskName);
  return withFileLock(path.join(project.tasksDir, ".root-create"), () => {
    let name = base, ordinal = 2;
    while (findTaskDirectory(project, name)) name = base + "-" + ordinal++;
    const taskDir = path.join(project.tasksDir, currentTaskDate(), name);
    fs.mkdirSync(taskDir, { recursive: true });
    return { project, taskName: name, taskDir, activePlan: "plan.json", activePlanPath: path.join(taskDir, "plan.json") };
  });
}

export function ensureTaskContext(
  project: ProjectContext,
  taskName: string,
  ownerSessionKey?: string,
): TaskContext {
  const bound = resolveSessionBoundPlan(project, ownerSessionKey);
  if (bound && path.basename(path.dirname(bound)) === resolveTaskName(taskName)) {
    return resolveTaskContext(project, taskName, ownerSessionKey);
  }
  const resolvedTaskName = resolveTaskName(taskName);
  const taskDir = findTaskDirectory(project, resolvedTaskName) ?? path.join(project.tasksDir, currentTaskDate(), resolvedTaskName);
  const metaPath = path.join(taskDir, "meta.json");
  fs.mkdirSync(taskDir, { recursive: true });
  const legacyMeta = fs.existsSync(metaPath) ? readJsonFile<TaskMeta>(metaPath) : undefined;
  const activePlan = normalizePlanFile(typeof legacyMeta?.activePlan === "string" ? legacyMeta.activePlan : "plan.json");
  return {
    project,
    taskName: resolvedTaskName,
    taskDir,
    activePlan,
    activePlanPath: path.join(taskDir, activePlan),
    ...(legacyMeta ? { legacyMetaPath: metaPath, legacyMeta } : {}),
  };
}

/** Returns legacy flat task paths first, then date-grouped task paths. */
export function findTaskDirectory(project: ProjectContext, taskName: string): string | null {
  const legacy = path.join(project.tasksDir, taskName);
  if (fs.existsSync(legacy) && fs.statSync(legacy).isDirectory()) return legacy;
  if (!fs.existsSync(project.tasksDir)) return null;
  const matches = fs.readdirSync(project.tasksDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && /^\d{4}-\d{2}-\d{2}$/.test(entry.name))
    .map((entry) => path.join(project.tasksDir, entry.name, taskName))
    .filter((candidate) => fs.existsSync(candidate) && fs.statSync(candidate).isDirectory());
  if (matches.length === 0) return null;
  return matches.sort().at(-1) ?? null;
}

/** Lists only task directories, supporting both legacy and YYYY-MM-DD layouts. */
export function listTaskDirectories(project: ProjectContext): Array<{ taskName: string; taskDir: string; relativePath: string }> {
  if (!fs.existsSync(project.tasksDir)) return [];
  const result: Array<{ taskName: string; taskDir: string; relativePath: string }> = [];
  for (const entry of fs.readdirSync(project.tasksDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const root = path.join(project.tasksDir, entry.name);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(entry.name)) {
      result.push({ taskName: entry.name, taskDir: root, relativePath: entry.name });
      continue;
    }
    for (const child of fs.readdirSync(root, { withFileTypes: true })) {
      if (child.isDirectory()) result.push({ taskName: child.name, taskDir: path.join(root, child.name), relativePath: path.join(entry.name, child.name) });
    }
  }
  return result;
}

function currentTaskDate(now = new Date()): string {
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, "0");
  const day = String(now.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

export function removeLegacyTaskMeta(task: TaskContext): void {
  if (task.legacyMetaPath && fs.existsSync(task.legacyMetaPath)) {
    fs.unlinkSync(task.legacyMetaPath);
  }
}

export function resolveTaskName(taskName: string): string {
  const normalized = normalizeTaskName(taskName);
  if (!normalized || !isValidTaskName(normalized)) {
    throw new ClawError("TASK_NAME_INVALID", `Invalid task name "${taskName}".`, { taskName });
  }
  return normalized;
}

/** Read effective defaults plus an existing personal override without writing. */
export function previewProjectConfig(projectRoot: string, defaults: ProjectConfig): ProjectConfig {
  return readProjectConfig(path.join(projectRoot, ".claw", "project.json"), defaults);
}

function readProjectConfig(projectJsonPath: string, defaults?: ProjectConfig): ProjectConfig {
  try {
    const projectOverridePath = path.join(path.dirname(projectJsonPath), "project-override.json");
    const stamps: [FileStamp, FileStamp] = [fileStamp(projectJsonPath), fileStamp(projectOverridePath)];
    const cacheKey = path.resolve(projectJsonPath);
    const cached = configCache.get(cacheKey);
    const useDefaults = !stamps[0].exists && defaults !== undefined;
    if (!useDefaults && cached && sameStamps(cached.stamps, stamps)) return cached.config;
    const projectConfig = useDefaults ? defaults : readJsonFile<ProjectConfig>(projectJsonPath);
    const projectOverride = stamps[1].exists ? readJsonFile<ProjectConfig>(projectOverridePath) : undefined;
    const config = normalizeProjectConfig(mergeProjectConfig(
      migrateLegacyWriterConfigLayer(projectConfig),
      migrateLegacyWriterConfigLayer(projectOverride),
    ));
    if (useDefaults) return config;
    configCache.delete(cacheKey);
    configCache.set(cacheKey, { stamps, config });
    if (configCache.size > CONFIG_CACHE_LIMIT) configCache.delete(configCache.keys().next().value!);
    return config;
  } catch (error) {
    throw new ClawError("PROJECT_CONFIG_INVALID", "Failed to parse .claw/project.json.", {
      path: projectJsonPath,
      cause: error instanceof Error ? error.message : String(error),
    });
  }
}

function fileStamp(filePath: string): FileStamp {
  try {
    const stat = fs.statSync(filePath);
    return { exists: stat.isFile(), ...(stat.isFile() ? { mtimeMs: stat.mtimeMs, size: stat.size } : {}) };
  } catch {
    return { exists: false };
  }
}

function sameStamps(left: FileStamp[], right: FileStamp[]): boolean {
  return left.length === right.length && left.every((stamp, index) => stamp.exists === right[index].exists && stamp.mtimeMs === right[index].mtimeMs && stamp.size === right[index].size);
}

function migrateLegacyWriterConfigLayer(config: ProjectConfig | undefined): ProjectConfig | undefined {
  if (!config) {
    return undefined;
  }
  const source = config as ProjectConfig & {
    externalTruthSkill?: string | null;
    externalAdrSkill?: string | null;
  };
  const hasLegacy = Object.prototype.hasOwnProperty.call(source, "externalTruthSkill")
    || Object.prototype.hasOwnProperty.call(source, "externalAdrSkill");
  const hasCanonical = source.knowledgeWriter
    && Object.prototype.hasOwnProperty.call(source.knowledgeWriter, "externalSkills");
  if (!hasLegacy || hasCanonical) {
    return config;
  }
  const { externalTruthSkill: _truth, externalAdrSkill: _adr, ...rest } = source;
  return {
    ...rest,
    knowledgeWriter: {
      ...(source.knowledgeWriter ?? {}),
      externalSkills: resolveExternalWriterSkills(source),
    },
  };
}

function normalizeProjectConfig(projectConfig: ProjectConfig): ProjectConfig {
  const legacyConfig = projectConfig as ProjectConfig & {
    externalTruthSkill?: string | null;
    externalAdrSkill?: string | null;
    truthDispatch?: unknown;
  };
  return {
    version: normalizeVersion(projectConfig.version),
    id: projectConfig.id,
    name: projectConfig.name,
    maxTasksToKeep:
      Number.isInteger(projectConfig.maxTasksToKeep) && (projectConfig.maxTasksToKeep as number) >= 1
        ? projectConfig.maxTasksToKeep
        : DEFAULT_MAX_TASKS_TO_KEEP,
    planning: projectConfig.planning !== false,
    autoUpdate: projectConfig.autoUpdate === true,
    goalMode: typeof projectConfig.goalMode === "boolean" ? projectConfig.goalMode : true,
    knowledgeWriter: {
      externalSkills: resolveExternalWriterSkills(legacyConfig),
      model: normalizeOptionalSkill(projectConfig.knowledgeWriter?.model),
      reasoningEffort: normalizeKnowledgeWriterReasoningEffort(
        projectConfig.knowledgeWriter?.reasoningEffort,
      ),
      datedSectionsToKeep: normalizeNonNegativeInteger(
        projectConfig.knowledgeWriter?.datedSectionsToKeep,
        DEFAULT_KNOWLEDGE_DATED_SECTIONS_TO_KEEP,
      ),
    },
    ...(projectConfig.knowledgeWriterByHost && Object.keys(projectConfig.knowledgeWriterByHost).length > 0
      ? { knowledgeWriterByHost: Object.fromEntries(Object.entries(projectConfig.knowledgeWriterByHost).map(([host, writer]) => [host, pickKnowledgeWriterFields(writer)]).filter(([, writer]) => Object.keys(writer as object).length > 0)) }
      : {}),
    externalPlanningSkill: normalizeOptionalSkill(projectConfig.externalPlanningSkill),
    defaultPlanTemplate: normalizeOptionalTemplateName(projectConfig.defaultPlanTemplate),
    contextPaths: [...(projectConfig.contextPaths ?? [])],
    memory: {
      enabled: projectConfig.memory?.enabled !== false,
      autoUpdate: projectConfig.memory?.autoUpdate !== false,
      externalDocPaths: [...(projectConfig.memory?.externalDocPaths ?? [])],
      embedding: normalizeMemoryEmbeddingConfig(projectConfig.memory?.embedding),
    },
    gitnexus: projectConfig.gitnexus === true,
    ...(projectConfig.var && typeof projectConfig.var === "object" && !Array.isArray(projectConfig.var)
      ? { var: projectConfig.var }
      : {}),
  };
}

function normalizeNonNegativeInteger(value: unknown, fallback: number): number {
  return Number.isInteger(value) && (value as number) >= 0 ? value as number : fallback;
}

function resolveExternalWriterSkills(
  projectConfig: ProjectConfig & {
    externalTruthSkill?: string | null;
    externalAdrSkill?: string | null;
  },
): string[] {
  if (
    projectConfig.knowledgeWriter
    && Object.prototype.hasOwnProperty.call(projectConfig.knowledgeWriter, "externalSkills")
  ) {
    return normalizeSkillArray(projectConfig.knowledgeWriter.externalSkills);
  }
  const truthSkill = normalizeOptionalSkill(projectConfig.externalTruthSkill);
  const adrSkill = normalizeOptionalSkill(projectConfig.externalAdrSkill);
  if (truthSkill && adrSkill) {
    return truthSkill === adrSkill ? [truthSkill] : [truthSkill, adrSkill];
  }
  const legacySkill = truthSkill ?? adrSkill;
  return legacySkill ? [legacySkill] : [];
}

function normalizeSkillArray(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value
    .map((skill) => normalizeOptionalSkill(skill))
    .filter((skill): skill is string => skill !== null);
}

function normalizeKnowledgeWriterReasoningEffort(value: unknown): KnowledgeWriterReasoningEffort {
  return value === "minimal" || value === "low" || value === "high" || value === "xhigh"
    ? value
    : "medium";
}

function deriveProjectId(projectRoot: string, projectConfig: ProjectConfig | null): string {
  const candidates = [projectConfig?.id, projectConfig?.name, path.basename(projectRoot)];
  for (const candidate of candidates) {
    if (!candidate) {
      continue;
    }
    const normalized = normalizeTaskName(candidate);
    if (normalized) {
      return normalized;
    }
  }
  throw new ClawError("PROJECT_ROOT_NOT_FOUND", "Unable to derive a project id.", { projectRoot });
}

function normalizeOptionalSkill(value: string | null | undefined): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

function normalizeOptionalTemplateName(value: string | null | undefined): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

function asObject(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  return value as Record<string, unknown>;
}

function mergeProjectConfig(base: unknown, override: unknown): ProjectConfig {
  return deepMerge(base, override) as ProjectConfig;
}

function deepMerge(base: unknown, override: unknown): unknown {
  if (override === undefined) {
    return cloneValue(base);
  }
  if (override === null || typeof override !== "object" || Array.isArray(override)) {
    return cloneValue(override);
  }
  if (!base || typeof base !== "object" || Array.isArray(base)) {
    return cloneValue(override);
  }

  const result: Record<string, unknown> = { ...(base as Record<string, unknown>) };
  for (const [key, value] of Object.entries(override as Record<string, unknown>)) {
    result[key] = deepMerge((base as Record<string, unknown>)[key], value);
  }
  return result;
}

function cloneValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => cloneValue(item));
  }
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([key, entryValue]) => [key, cloneValue(entryValue)]),
    );
  }
  return value;
}

function normalizeMemoryEmbeddingConfig(value: MemoryEmbeddingConfig | null | undefined): MemoryEmbeddingConfig | null {
  if (value === null) return null;
  if (!value || typeof value !== "object") {
    return defaultLocalEmbeddingConfig();
  }

  const provider = value.provider === "local" ? "local" : "openai";
  const model = typeof value.model === "string" ? value.model.trim() : "";
  if (!model) {
    return defaultLocalEmbeddingConfig();
  }

  return {
    enabled: value.enabled === true,
    provider,
    model,
    ...(value.remote
      ? {
          remote: {
            ...(typeof value.remote.apiKeyEnvVar === "string" && value.remote.apiKeyEnvVar.trim()
              ? { apiKeyEnvVar: value.remote.apiKeyEnvVar.trim() }
              : {}),
            ...(typeof value.remote.baseUrl === "string" && value.remote.baseUrl.trim()
              ? { baseUrl: value.remote.baseUrl.trim() }
              : {}),
          },
        }
      : {}),
    ...(value.local
      ? {
          local: {
            ...(typeof value.local.modelPath === "string" && value.local.modelPath.trim()
              ? { modelPath: value.local.modelPath.trim() }
              : {}),
            ...(typeof value.local.modelCacheDir === "string" && value.local.modelCacheDir.trim()
              ? { modelCacheDir: value.local.modelCacheDir.trim() }
              : {}),
            ...((value.local.device === "dml" ||
              value.local.device === "cuda" ||
              value.local.device === "cpu" ||
              value.local.device === "wasm")
              ? { device: value.local.device }
              : {}),
          },
        }
      : {}),
    outputDimensionality: Number.isInteger(value.outputDimensionality) && (value.outputDimensionality as number) > 0
      ? value.outputDimensionality as number
      : provider === "local"
        ? resolveDefaultLocalEmbeddingDimensions(model)
        : DEFAULT_REMOTE_EMBEDDING_DIMENSIONS,
  };
}

function defaultLocalEmbeddingConfig(): MemoryEmbeddingConfig {
  return {
    enabled: false,
    provider: "local",
    model: DEFAULT_LOCAL_EMBEDDING_MODEL,
    outputDimensionality: resolveDefaultLocalEmbeddingDimensions(DEFAULT_LOCAL_EMBEDDING_MODEL),
  };
}

function normalizeVersion(value: string | undefined): string {
  if (typeof value !== "string") {
    return CORE_VERSION;
  }
  const trimmed = value.trim();
  return trimmed || CORE_VERSION;
}

function readCoreVersion(): string {
  const packageJsonPath = new URL("../../package.json", import.meta.url);
  const raw = fs.readFileSync(packageJsonPath, "utf-8");
  const parsed = JSON.parse(raw) as { version?: unknown };
  if (typeof parsed.version !== "string" || parsed.version.trim().length === 0) {
    throw new Error("packages/core/package.json is missing a valid version string.");
  }
  return parsed.version.trim();
}
