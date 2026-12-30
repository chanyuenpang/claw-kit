import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import { ClawError, withExecutionFailure, serializeFailure, safeFailureCode, type SafeFailure, type ClawErrorCode, type ClawExecutionFailure } from "./errors.js";
import path from "node:path";
import { readJsonFile, withFileLock, writeJsonFile, writeJsonFileAtomic } from "./io.js";
import { isSourceKnowledgeHost, buildKnowledgeWriterAssignments, buildKnowledgeAssignmentTemplate, type KnowledgeWriterAssignment } from "./knowledge-assignments.js";
import type { PlanTemplateDocument } from "./templates/plans/default.js";
import { pickKnowledgeWriterFields } from "./effective-config.js";
import { DEFAULT_ANTIGRAVITY_KNOWLEDGE_WRITER, DEFAULT_CODEX_KNOWLEDGE_WRITER } from "./project-defaults.js";
import { ensureInsideDir } from "./paths.js";
import { listTaskDirectories } from "./context.js";
import { ensureUtf8Bom, hasUtf8BomPrefix } from "./text-encoding.js";
import { resolveHostIntegrationProfile, isIntegrationHost } from "./integration-contract.js";
import type { KnowledgeGovernanceResult } from "./knowledge-governance.js";
import type { KnowledgeWriterConfig, PlanDocument, ProjectConfig, ProjectContext } from "./types.js";
import { tryParseRoleSelection, type RoleSelection } from "./role-preferences.js";

export type KnowledgeDocUpdateSnapshot = {
  externalDocPaths: string[];
};

export type KnowledgeReportTarget = {
  planPath: string;
  reportPath: string;
  finalizeId?: string;
  writer?: KnowledgeWriterConfig;
  docUpdate?: KnowledgeDocUpdateSnapshot;
  startedAt?: string;
  endedAt?: string;
  /** Legacy field retained for registries written before every end.* boundary was eligible. */
  completedAt?: string;
};

/**
 * The host which owns execution of a queued writer job.  Core only persists
 * the lifecycle; each adapter supplies its own runner.
 */
export type KnowledgeFinalizationHost = "codex" | "opencode" | "cindy" | "dsh" | "antigravity" | "standard";

export type KnowledgeSessionRegistry = {
  schemaVersion: 1;
  sessionId: string;
  activePlanPath?: string;
  activeReportPath?: string;
  activeWriter?: KnowledgeWriterConfig;
  activeStartedAt?: string;
  pendingTurnOwner?: KnowledgeReportTarget;
  lastCollectedTurnId?: string;
  updatedAt: string;
};

/** Identity supplied by the trusted command context, never by model arguments. */
export type KnowledgeClaimant = {
  projectRoot: string;
  host: string;
  agentSessionId: string;
};

/** Canonical current workflow supplied by the shared command owner, never model input. */
export type KnowledgeDelegatePlan = { planPath: string; scope: "project" | "session"; projectRoot: string; ownerSessionId: string };

export type KnowledgeClaimReceipt = {
  schemaVersion: 1;
  finalizeId: string;
  projectRoot: string;
  host: KnowledgeFinalizationHost;
  parentSessionId: string;
  agentSessionId: string;
  claimToken: string;
  claimedAt: string;
  version: string;
  assignments: KnowledgeWriterAssignment[];
  template: PlanTemplateDocument;
};

/** One immutable reusable-executor admission; the job remains the only ledger. */
export type DshFinalizerExecution = {
  schemaVersion: 1;
  route: "team" | "native-continuable";
  parentSessionId: string;
  memberSessionId: string;
  teamId?: string;
  provider: string;
  configFingerprint: string;
  /** Requested preference and immutable submitted recipe; absence is legacy-unknown. */
  modelSelection?: RoleSelection;
  deliveryKey: string;
  reservedAt: string;
  delivery: { state: "reserved" | "attempted" | "accepted" | "uncertain"; attemptedAt?: string; receiptId?: string };
  delegatePlanPath?: string;
  /** Durable proof of both terminal states, before delegate retention removes it. */
  releasedAt?: string;
};

export type DshFinalizerExecutionInspection = {
  finalizeId: string;
  status: KnowledgeFinalizationJob["status"];
  expiresAt?: string;
  execution?: DshFinalizerExecution;
  delegatePlanStatus?: string;
  readyForNext: boolean;
  reason?: string;
};

export type KnowledgeFinalizationJob = {
  schemaVersion: 1;
  finalizeId: string;
  sessionId: string;
  projectRoot: string;
  taskName: string;
  /** Optional only for jobs queued by versions released before writer config was snapshotted. */
  writer?: KnowledgeWriterConfig;
  /** Frozen only when automatic external-document governance is effective for this job. */
  docUpdate?: KnowledgeDocUpdateSnapshot;
  /**
   * Host that queued the job, so the finalization worker can pick the correct runner.
   * Legacy jobs without an execution owner are rejected before a new claim.
   */
  host?: KnowledgeFinalizationHost | null;
  planPath: string;
  reportPath: string;
  reportCapture?: {
    mode: "claim";
    status: "pending" | "captured";
    startedAt?: string;
    /** Frozen parent-plan boundary; delayed executor reuse must not widen capture. */
    endedAt?: string;
    capturedAt?: string;
    transcriptPath?: string;
    receipt?: {
      contractVersion: 1;
      captureId: string;
      host: KnowledgeFinalizationHost;
      sessionId: string;
      payloadBytes: number;
      payloadSha256: string;
      collectorVersion: string;
      completedAt: string;
    };
  };
  status: "queued" | "running" | "succeeded" | "failed" | "expired";
  attempts: number;
  queuedAt: string;
  /** Hard freshness deadline for automatic knowledge writes. */
  expiresAt?: string;
  startedAt?: string;
  finishedAt?: string;
  /** Opaque ownership token issued by the exclusive claim operation. */
  claimToken?: string;
  claimedAt?: string;
  /** Immutable first-claim snapshot for every trusted host; never regenerated on recovery. */
  claimReceipt?: KnowledgeClaimReceipt;
  dshExecution?: DshFinalizerExecution;
  opencodeExecution?: import("./opencode-finalizer-execution.js").OpenCodeFinalizerExecution;
  /** Immutable claim-time association for optional, host-neutral delegate closeout. */
  delegateWorkflow?: { ownerSessionId: string; planPath: string; projectRoot: string; scope?: "project" | "session" };
  truthThreadId?: string;
  adrThreadId?: string;
  truthResponse?: string;
  adrResponse?: string;
  /** Legacy aggregate fields retained for job observability and older readers. */
  sdkThreadId?: string;
  sdkThreadIds?: string[];
  finalResponse?: string;
  truthEncoding?: {
    checkedFiles: number;
    updatedFiles: number;
  };
  knowledgeGovernance?: KnowledgeGovernanceResult;
  error?: {
    message: string;
  };
  /** Bounded safe operational alert; canonical status remains authoritative. */
  operationalFailure?: {
    phase: string;
    category?: "capture" | "dispatch" | "writer";
    failure?: SafeFailure;
    code: string;
    correlationId: string;
    firstAt: string;
    lastAt: string;
    count: number;
  };
};

export const KNOWLEDGE_FINALIZATION_TTL_MS = 2 * 60 * 60 * 1000;

export type KnowledgeReportEntry = {
  schemaVersion: 1;
  entryType?: "task_conclusion" | "final_answer" | "conversation_message";
  role?: "user" | "assistant";
  messageId?: string;
  context?: "plan_request";
  sessionId: string;
  turnId: string;
  capturedAt: string;
  /** Timestamp emitted by the host transcript, when the host supplies one. */
  occurredAt?: string;
  message: string;
};

export type KnowledgeTaskConclusion = {
  turnId: string;
  message: string;
  occurredAt?: string;
};

export type KnowledgeFinalizationReportEntry = {
  schemaVersion: 1;
  entryType: "knowledge_finalization";
  finalizeId: string;
  taskName: string;
  recordedAt: string;
  status: "succeeded";
  result: string;
  attempts: number;
  host?: KnowledgeFinalizationHost | null;
  threadId?: string;
  truthEncoding?: {
    checkedFiles: number;
    updatedFiles: number;
  };
  knowledgeGovernance?: KnowledgeGovernanceResult;
};

export type KnowledgeSidecarResult = {
  ok: boolean;
  error?: string;
};

export type KnowledgePlanEndResult = KnowledgeSidecarResult & {
  finalizeId?: string;
  jobPath?: string;
};

export type KnowledgeStopResult = KnowledgeSidecarResult & {
  captured?: boolean;
  duplicate?: boolean;
  reason?: string;
  reportPath?: string;
  jobPath?: string;
  finalizeId?: string;
};

export function deriveKnowledgeReportPath(planPath: string): string {
  return planPath.replace(/\.json$/i, ".report");
}

export function knowledgeSessionRegistryPath(project: ProjectContext, sessionId: string): string {
  const key = createHash("sha256").update(sessionId).digest("hex");
  return path.join(project.clawDir, "runtime", "knowledge-sessions", `${key}.json`);
}

export function knowledgeFinalizationJobPath(project: ProjectContext, taskName: string, finalizeId: string): string {
  const task = listTaskDirectories(project).find((candidate) => candidate.taskName === taskName);
  if (!task) throw new Error(`Knowledge finalization task does not exist: ${taskName}`);
  return path.join(task.taskDir, ".runtime", "knowledge-finalization", `${finalizeId}.json`);
}

export function findKnowledgeFinalizationJobPath(
  project: ProjectContext,
  finalizeId: string,
): string | null {
  const normalizedId = finalizeId.trim();
  if (!/^[a-f0-9]{64}$/i.test(normalizedId)) {
    throw new Error("Knowledge finalization id must be a 64-character hexadecimal value.");
  }
  for (const task of listTaskDirectories(project)) {
    const candidate = path.join(task.taskDir, ".runtime", "knowledge-finalization", `${normalizedId}.json`);
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

export function waitForKnowledgeFinalizationJobReady(input: {
  project: ProjectContext;
  finalizeId: string;
  timeoutMs?: number;
  pollIntervalMs?: number;
}): { jobPath: string; job: KnowledgeFinalizationJob } {
  const timeoutMs = input.timeoutMs ?? 300_000;
  const pollIntervalMs = input.pollIntervalMs ?? 100;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 0) {
    throw new Error("Knowledge finalization wait timeout must be a non-negative integer.");
  }
  const deadline = Date.now() + timeoutMs;
  const signal = new Int32Array(new SharedArrayBuffer(4));
  do {
    const jobPath = findKnowledgeFinalizationJobPath(input.project, input.finalizeId);
    if (jobPath) {
      return { jobPath, job: readKnowledgeFinalizationJob(jobPath) };
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      break;
    }
    Atomics.wait(signal, 0, 0, Math.min(pollIntervalMs, remaining));
  } while (Date.now() <= deadline);
  throw new Error(`Timed out waiting for knowledge finalization ${input.finalizeId}.`);
}

export function deriveKnowledgeFinalizeId(input: {
  sessionId: string;
  planPath: string;
  endedAt: string;
}): string {
  return createHash("sha256")
    .update(`${input.sessionId}\n${input.planPath}\n${input.endedAt}`)
    .digest("hex");
}

export function resolveKnowledgeWriterForHost(
  writer: KnowledgeWriterConfig | undefined,
  host?: string | null,
  byHost?: ProjectConfig["knowledgeWriterByHost"],
): KnowledgeWriterConfig | undefined {
  const base = pickKnowledgeWriterFields(writer);
  if (host === "codex") {
    // Older projects persist null/medium as the shared defaults. Apply explicit
    // host fields last so Codex can still opt into model: null or medium effort.
    base.model ??= DEFAULT_CODEX_KNOWLEDGE_WRITER.model;
    if (!base.reasoningEffort || base.reasoningEffort === "medium") {
      base.reasoningEffort = DEFAULT_CODEX_KNOWLEDGE_WRITER.reasoningEffort;
    }
  } else if (host === "antigravity") {
    // Older projects persist null as the shared model default. Apply explicit
    // host fields last so Antigravity can still override or opt into model: null.
    base.model ??= DEFAULT_ANTIGRAVITY_KNOWLEDGE_WRITER.model;
  }
  return isIntegrationHost(host) && byHost?.[host]
    ? { ...base, ...pickKnowledgeWriterFields(byHost[host]) }
    : base;
}

export function resolveKnowledgeDocUpdateSnapshot(
  project: ProjectContext,
): KnowledgeDocUpdateSnapshot | undefined {
  const memory = project.projectConfig?.memory;
  const externalDocPaths = memory?.externalDocPaths
    ?.map((entry) => entry.trim())
    .filter(Boolean) ?? [];
  if (memory?.enabled === false || memory?.autoUpdate === false || externalDocPaths.length === 0) {
    return undefined;
  }
  return { externalDocPaths };
}

export function tryRegisterKnowledgePlan(input: {
  project: ProjectContext;
  sessionId?: string;
  planPath: string;
  knowledgeCapture?: boolean;
  writer?: KnowledgeWriterConfig;
  host?: KnowledgeFinalizationHost;
}): KnowledgeSidecarResult {
  if (isSourceKnowledgeHost(input.host)) return { ok: true };
  if (input.knowledgeCapture === false || !input.host || input.host === "standard") {
    return { ok: true };
  }
  const sessionId = input.sessionId?.trim();
  if (!sessionId) {
    return { ok: true };
  }
  try {
    const writer = resolveKnowledgeWriterForHost(
      input.writer ?? input.project.projectConfig?.knowledgeWriter,
      input.host,
      input.project.projectConfig?.knowledgeWriterByHost,
    );
    const planPath = toProjectRelativePlanPath(input.project, input.planPath);
    const reportPath = toProjectRelativeReportPath(input.project, deriveKnowledgeReportPath(input.planPath));
    updateKnowledgeRegistry(input.project, sessionId, (registry) => {
      const samePlan = registry.activePlanPath === planPath;
      const continuingSubagentCapture = resolveHostIntegrationProfile(input.host)?.supportsNativeSubagentFinalization === true
        && typeof registry.activePlanPath === "string"
        && path.posix.dirname(registry.activePlanPath) === path.posix.dirname(planPath);
      return {
        ...registry,
        activePlanPath: planPath,
        activeReportPath: reportPath,
        ...(writer ? { activeWriter: writer } : {}),
        activeStartedAt: (samePlan || continuingSubagentCapture) && registry.activeStartedAt
          ? registry.activeStartedAt
          : new Date().toISOString(),
        ...(input.host !== "opencode" ? { pendingTurnOwner: undefined } : {}),
        updatedAt: new Date().toISOString(),
      };
    });
    return { ok: true };
  } catch (error) {
    return { ok: false, error: errorMessage(error) };
  }
}

export function tryEndKnowledgePlan(input: {
  project: ProjectContext;
  sessionId?: string;
  endedPlanPath: string;
  resumedPlanPath?: string;
  endedAt: string;
  knowledgeCapture?: boolean;
  writer?: KnowledgeWriterConfig;
  host?: KnowledgeFinalizationHost;
}): KnowledgePlanEndResult {
  if (isSourceKnowledgeHost(input.host)) {
    // Ordinary plans own completion. This identifier is only a dispatch dedup key.
    return input.knowledgeCapture !== false && input.sessionId
      ? { ok: true, finalizeId: deriveKnowledgeFinalizeId({ sessionId: input.sessionId, planPath: input.endedPlanPath, endedAt: input.endedAt }) }
      : { ok: true };
  }
  if (input.knowledgeCapture === false || !input.host || input.host === "standard") {
    return { ok: true };
  }
  const sessionId = input.sessionId?.trim();
  if (!sessionId) {
    return { ok: true };
  }
  try {
    const writer = resolveKnowledgeWriterForHost(
      input.writer ?? input.project.projectConfig?.knowledgeWriter,
      input.host,
      input.project.projectConfig?.knowledgeWriterByHost,
    );
    const docUpdate = resolveKnowledgeDocUpdateSnapshot(input.project);
    const endedPlanPath = toProjectRelativePlanPath(input.project, input.endedPlanPath);
    const reportPath = toProjectRelativeReportPath(
      input.project,
      deriveKnowledgeReportPath(input.endedPlanPath),
    );
    const resumedPlanPath = input.resumedPlanPath
      ? toProjectRelativePlanPath(input.project, input.resumedPlanPath)
      : undefined;
    const resumedReportPath = input.resumedPlanPath
      ? toProjectRelativeReportPath(input.project, deriveKnowledgeReportPath(input.resumedPlanPath))
      : undefined;
    const finalizeId = deriveKnowledgeFinalizeId({
      sessionId,
      planPath: endedPlanPath,
      endedAt: input.endedAt,
    });
    let jobPath: string | undefined;
    updateKnowledgeRegistry(input.project, sessionId, (registry) => {
      const common = {
        ...registry,
        ...(resumedPlanPath
          ? {
              activePlanPath: resumedPlanPath,
              activeReportPath: resumedReportPath,
              activeWriter: writer,
              activeStartedAt: registry.activeStartedAt,
            }
          : { activePlanPath: undefined, activeReportPath: undefined, activeWriter: undefined, activeStartedAt: undefined }),
        updatedAt: new Date().toISOString(),
      };
      if (input.host === "opencode") {
        return {
          ...common,
          pendingTurnOwner: {
            planPath: endedPlanPath,
            reportPath,
            finalizeId,
            ...(writer ? { writer } : {}),
            ...(docUpdate ? { docUpdate } : {}),
            ...(registry.activeStartedAt ? { startedAt: registry.activeStartedAt } : {}),
            endedAt: input.endedAt,
          },
        };
      }
      const subagentCommon = {
        ...common,
        pendingTurnOwner: undefined,
      };
      const absolutePlanPath = resolveProjectRelativePlanPath(input.project, endedPlanPath);
      const absoluteReportPath = resolveProjectRelativeReportPath(input.project, reportPath);
      jobPath = knowledgeFinalizationJobPathForPlan(input.project, absolutePlanPath, finalizeId);
      if (!fs.existsSync(jobPath)) {
        writeJsonFile(jobPath, {
          schemaVersion: 1,
          finalizeId,
          sessionId,
          projectRoot: input.project.projectRoot,
          taskName: taskNameFromPlanPath(endedPlanPath),
          writer,
          ...(docUpdate ? { docUpdate } : {}),
          host: input.host ?? null,
          planPath: absolutePlanPath,
          reportPath: absoluteReportPath,
          reportCapture: {
            mode: "claim",
            status: "pending",
            endedAt: input.endedAt,
            ...(registry.activeStartedAt ? { startedAt: registry.activeStartedAt } : {}),
          },
          status: "queued",
          attempts: 0,
          queuedAt: new Date().toISOString(),
          expiresAt: knowledgeFinalizationExpiresAt(),
        } satisfies KnowledgeFinalizationJob);
      }
      return subagentCommon;
    });
    return { ok: true, finalizeId, ...(jobPath ? { jobPath } : {}) };
  } catch (error) {
    return { ok: false, error: errorMessage(error) };
  }
}

/**
 * Leave is cancellation, not a deferred completion path.  Clear the session
 * capture state without creating work that can keep an abandoned plan visible
 * or claimable after its owner has detached.
 */
export function tryLeaveKnowledgePlan(input: {
  project: ProjectContext;
  sessionId?: string;
  leftPlanPath?: string;
  knowledgeCapture?: boolean;
}): KnowledgeSidecarResult {
  if (input.knowledgeCapture === false) {
    return { ok: true };
  }
  const sessionId = input.sessionId?.trim();
  if (!sessionId) {
    return { ok: true };
  }
  try {
    const leftPlan = input.leftPlanPath
      ? toProjectRelativePlanPath(input.project, input.leftPlanPath)
      : undefined;
    updateKnowledgeRegistry(input.project, sessionId, (registry) => ({
      ...registry,
      // A switched-out parent must not erase the already registered child (or
      // another workflow). Cancellation only clears the capture it owns.
      ...(!leftPlan || registry.activePlanPath === leftPlan ? {
        activePlanPath: undefined,
        activeReportPath: undefined,
        activeWriter: undefined,
        activeStartedAt: undefined,
      } : {}),
      ...(!leftPlan || registry.pendingTurnOwner?.planPath === leftPlan
        ? { pendingTurnOwner: undefined } : {}),
      updatedAt: new Date().toISOString(),
    }));
    if (input.leftPlanPath) {
      const leftPlanPath = path.resolve(input.leftPlanPath);
      for (const jobPath of listKnowledgeFinalizationJobs(input.project)) {
        withFileLock(jobPath, () => {
          const job = readKnowledgeFinalizationJob(jobPath);
          if (
            job.sessionId !== sessionId
            || path.resolve(job.planPath) !== leftPlanPath
            || (job.status !== "queued" && job.status !== "running")
          ) return;
          const finishedAt = new Date().toISOString();
          writeJsonFile(jobPath, {
            ...job,
            status: "expired",
            expiresAt: finishedAt,
            finishedAt,
            claimToken: undefined,
            claimedAt: undefined,
            error: { message: "Knowledge finalization was cancelled because its plan left." },
          });
          fs.rmSync(path.join(path.dirname(jobPath), `${job.finalizeId}.assignments.json`), { force: true });
        });
      }
    }
    return { ok: true };
  } catch (error) {
    return { ok: false, error: errorMessage(error) };
  }
}

/** @deprecated Use tryEndKnowledgePlan for lifecycle-neutral end.* finalization. */
export function tryCompleteKnowledgePlan(input: {
  project: ProjectContext;
  sessionId?: string;
  completedPlanPath: string;
  resumedPlanPath?: string;
  completedAt?: string;
  host?: KnowledgeFinalizationHost;
}): KnowledgeSidecarResult {
  return tryEndKnowledgePlan({
    project: input.project,
    sessionId: input.sessionId,
    endedPlanPath: input.completedPlanPath,
    resumedPlanPath: input.resumedPlanPath,
    endedAt: input.completedAt ?? new Date().toISOString(),
    host: input.host,
  });
}

export function tryCaptureKnowledgeStop(input: {
  project: ProjectContext;
  sessionId?: string;
  turnId?: string;
  message?: string;
  host?: KnowledgeFinalizationHost;
  taskConclusions?: KnowledgeTaskConclusion[];
  conversationEntries?: { messageId: string; role: "user" | "assistant"; message: string; occurredAt?: string }[];
}): KnowledgeStopResult {
  if (input.project.scope === "session") {
    return { ok: true, captured: false };
  }
  const sessionId = input.sessionId?.trim();
  const turnId = input.turnId?.trim();
  const message = input.message?.trim();
  if (!sessionId || !turnId || (!message && !input.conversationEntries?.length)) {
    return { ok: true, captured: false };
  }
  const registryPath = knowledgeSessionRegistryPath(input.project, sessionId);
  if (!fs.existsSync(registryPath)) {
    return { ok: true, captured: false };
  }
  try {
    return withFileLock(registryPath, () => {
      const registry = readKnowledgeRegistry(registryPath, sessionId);
      const target = registry.pendingTurnOwner ?? (
        registry.activePlanPath && registry.activeReportPath
          ? { planPath: registry.activePlanPath, reportPath: registry.activeReportPath, writer: registry.activeWriter }
          : undefined
      );
      if (!target) {
        return { ok: true, captured: false };
      }
      if (input.host !== "opencode") {
        return { ok: true, captured: false };
      }
      const reportPath = resolveProjectRelativeReportPath(input.project, target.reportPath);
      const capturedAt = new Date().toISOString();
      appendKnowledgeTaskConclusions(
        reportPath,
        sessionId,
        (input.taskConclusions ?? []).filter((conclusion) => conclusion.turnId === turnId),
        capturedAt,
      );
      let duplicate = true;
      if (input.conversationEntries !== undefined) {
        const startedAt = Date.parse(registry.pendingTurnOwner?.startedAt ?? registry.activeStartedAt ?? "");
        const endedAt = Date.parse(registry.pendingTurnOwner?.endedAt ?? "");
        const entries: KnowledgeReportEntry[] = [];
        let request: KnowledgeReportEntry | undefined;
        for (const item of input.conversationEntries) {
          const time = Date.parse(item.occurredAt ?? "");
          if (Number.isFinite(time) && Number.isFinite(endedAt) && time >= endedAt) continue;
          const entry: KnowledgeReportEntry = {
            schemaVersion: 1, entryType: "conversation_message", sessionId, turnId,
            messageId: item.messageId, role: item.role, message: item.message, capturedAt,
            ...(Number.isFinite(time) ? { occurredAt: item.occurredAt } : {}),
          };
          if (Number.isFinite(time) && Number.isFinite(startedAt) && time < startedAt) {
            if (item.role === "user" && (!request || time >= Date.parse(request.occurredAt ?? ""))) {
              request = { ...entry, context: "plan_request" };
            }
          } else entries.push(entry);
        }
        if (request) entries.unshift(request);
        for (const entry of entries) {
          const alreadyPresent = appendKnowledgeReportEntry(reportPath, entry);
          duplicate = duplicate && alreadyPresent;
        }
      } else if (message) {
        duplicate = appendKnowledgeReportEntry(reportPath, {
          schemaVersion: 1, sessionId, turnId, capturedAt, message,
        });
      }
      let jobPath: string | undefined;
      let finalizeId: string | undefined;
      if (registry.pendingTurnOwner) {
        finalizeId = registry.pendingTurnOwner.finalizeId ?? deriveKnowledgeFinalizeId({
          sessionId,
          planPath: registry.pendingTurnOwner.planPath,
          endedAt: registry.pendingTurnOwner.endedAt ?? registry.pendingTurnOwner.completedAt ?? "",
        });
        const planPath = resolveProjectRelativePlanPath(input.project, registry.pendingTurnOwner.planPath);
        jobPath = knowledgeFinalizationJobPathForPlan(input.project, planPath, finalizeId);
        if (!fs.existsSync(jobPath)) {
          const job: KnowledgeFinalizationJob = {
            schemaVersion: 1,
            finalizeId,
            sessionId,
            projectRoot: input.project.projectRoot,
            taskName: taskNameFromPlanPath(registry.pendingTurnOwner.planPath),
            writer: {
              externalSkills:
                registry.pendingTurnOwner.writer?.externalSkills
                ?? input.project.projectConfig?.knowledgeWriter?.externalSkills
                ?? [],
              model:
                registry.pendingTurnOwner.writer?.model
                ?? input.project.projectConfig?.knowledgeWriter?.model
                ?? null,
              reasoningEffort:
                registry.pendingTurnOwner.writer?.reasoningEffort
                ?? input.project.projectConfig?.knowledgeWriter?.reasoningEffort
                ?? "medium",
              datedSectionsToKeep:
                registry.pendingTurnOwner.writer?.datedSectionsToKeep
                ?? input.project.projectConfig?.knowledgeWriter?.datedSectionsToKeep
                ?? 6,
            },
            ...(registry.pendingTurnOwner.docUpdate
              ? { docUpdate: registry.pendingTurnOwner.docUpdate }
              : {}),
            host: input.host ?? null,
            planPath,
            reportPath,
            status: "queued",
            attempts: 0,
            queuedAt: new Date().toISOString(),
            expiresAt: knowledgeFinalizationExpiresAt(),
          };
          writeJsonFile(jobPath, job);
        }
        delete registry.pendingTurnOwner;
      }
      registry.lastCollectedTurnId = turnId;
      registry.updatedAt = new Date().toISOString();
      if (!registry.activePlanPath && !registry.pendingTurnOwner) {
        fs.unlinkSync(registryPath);
      } else {
        writeJsonFile(registryPath, registry);
      }
      return {
        ok: true,
        captured: true,
        duplicate,
        reportPath,
        ...(jobPath ? { jobPath } : {}),
        ...(finalizeId ? { finalizeId } : {}),
      };
    });
  } catch (error) {
    return { ok: false, error: errorMessage(error) };
  }
}

export function readKnowledgeFinalizationJob(jobPath: string): KnowledgeFinalizationJob {
  const job = readJsonFile<KnowledgeFinalizationJob>(jobPath);
  return { ...job, ...(job.writer ? { writer: pickKnowledgeWriterFields(job.writer) } : {}) };
}

/**
 * Reconciles an automatic knowledge job before every state-sensitive operation.
 * A late writer must never turn stale input into current project knowledge.
 */
export function reconcileKnowledgeFinalizationJob(
  jobPath: string,
  now = new Date(),
): KnowledgeFinalizationJob {
  return withFileLock(jobPath, () => reconcileKnowledgeFinalizationJobLocked(jobPath, now));
}

/** Freeze a trusted Host report receipt before writer admission; Core alone owns job state. */
export function captureDshKnowledgeReport(input: {
  jobPath: string;
  parentSessionId: string;
  publish: (job: KnowledgeFinalizationJob) => NonNullable<NonNullable<KnowledgeFinalizationJob["reportCapture"]>["receipt"]>;
}): NonNullable<NonNullable<KnowledgeFinalizationJob["reportCapture"]>["receipt"]> {
  return withFileLock(input.jobPath, () => {
    const job = readKnowledgeFinalizationJob(input.jobPath);
    if (job.host !== "dsh" || job.sessionId !== input.parentSessionId) {
      throw new Error("DSH_REPORT_CAPTURE_DENIED: parent or host mismatch.");
    }
    if (job.reportCapture?.status === "captured" && job.reportCapture.receipt) {
      return job.reportCapture.receipt;
    }
    if (job.status !== "queued" || !job.expiresAt || Date.parse(job.expiresAt) <= Date.now()
      || job.reportCapture?.status !== "pending") {
      throw new Error("DSH_REPORT_CAPTURE_UNAVAILABLE: job is not queued for capture.");
    }
    const receipt = input.publish(job);
    if (receipt.host !== "dsh" || receipt.sessionId !== input.parentSessionId) {
      throw new Error("DSH_REPORT_CAPTURE_INVALID: wrong Host receipt identity.");
    }
    writeJsonFileAtomic(input.jobPath, { ...job, operationalFailure: undefined, reportCapture: {
      ...job.reportCapture, status: "captured", capturedAt: receipt.completedAt, receipt,
    } });
    return receipt;
  });
}

/** Record only preclassified, non-sensitive Host failure facts on the canonical job. */
export function recordDshOperationalFailure(input: {
  jobPath: string;
  parentSessionId: string;
  phase: "capture" | "dispatch" | "writer";
  code: string;
  correlationId: string;
  failure?: unknown;
}): KnowledgeFinalizationJob["operationalFailure"] {
  if (!safeFailureCode(input.code)
    || !/^[a-zA-Z0-9_-]{1,96}$/.test(input.correlationId)) {
    throw new Error("DSH_OPERATIONAL_FAILURE_INVALID: unsafe diagnostic identifier.");
  }
  return withFileLock(input.jobPath, () => {
    const job = readKnowledgeFinalizationJob(input.jobPath);
    if (job.host !== "dsh" || job.sessionId !== input.parentSessionId) {
      throw new Error("DSH_OPERATIONAL_FAILURE_DENIED: parent mismatch.");
    }
    if (job.status !== "queued" && job.status !== "running") return job.operationalFailure;
    const now = new Date().toISOString();
    const last = job.operationalFailure;
    const detail = input.failure !== undefined ? serializeFailure(input.failure, { fallbackCode: input.code, resource: job.finalizeId, correlationId: input.correlationId }) : undefined;
    const same = !!last && (last.category ?? last.phase) === input.phase && last.phase === (detail?.phase ?? input.phase) && last.code === (detail?.code ?? input.code);
    if (same && last!.correlationId === (detail?.correlationId ?? input.correlationId)) return last;
    const failure = {
      phase: detail?.phase ?? input.phase, category: input.phase, code: detail?.code ?? input.code, correlationId: detail?.correlationId ?? input.correlationId,
      ...(detail ? { failure: detail } : {}),
      firstAt: same ? last!.firstAt : now,
      lastAt: now, count: same ? Math.min(100, last!.count + 1) : 1,
    };
    writeJsonFileAtomic(input.jobPath, { ...job, operationalFailure: failure });
    return failure;
  });
}

function assertDshExecutionParent(job: KnowledgeFinalizationJob, project: ProjectContext, parentSessionId: string): void {
  if (project.scope !== "project" || job.host !== "dsh" || !parentSessionId.trim()
    || job.sessionId !== parentSessionId || path.resolve(job.projectRoot) !== path.resolve(project.projectRoot)) {
    throw new Error("DSH_EXECUTION_DENIED: exact project and parent identity required.");
  }
}

function withDshRoleLock<T>(project: ProjectContext, parentSessionId: string, action: () => T): T {
  const key = createHash("sha256").update(parentSessionId).digest("hex");
  // Only an ephemeral mutex; no role DB, queue, or second canonical focus file.
  return withFileLock(path.join(project.clawDir, "runtime", "dsh-finalizer-roles", key), action);
}

function delegateChildrenInactive(directory: string, plan: Pick<PlanDocument, "tasks">, visited: Set<string>): boolean {
  for (const task of plan.tasks ?? []) {
    if (task.status === "done" || task.execution?.type !== "subplan" || !task.execution.subplan) continue;
    const childPath = ensureInsideDir(directory, task.execution.subplan);
    if (!childPath || visited.has(childPath)) return false;
    visited.add(childPath);
    const child = readJsonFile<PlanDocument>(childPath);
    if (!child.status?.startsWith("end.") || !delegateChildrenInactive(directory, child, visited)) return false;
  }
  return true;
}

function inspectDshExecutionJob(job: KnowledgeFinalizationJob): DshFinalizerExecutionInspection {
  const execution = job.dshExecution;
  const row: DshFinalizerExecutionInspection = {
    finalizeId: job.finalizeId, status: job.status, expiresAt: job.expiresAt,
    ...(execution ? { execution } : {}), readyForNext: !execution || Boolean(execution.releasedAt),
  };
  if (!execution || execution.releasedAt) return row;
  const terminal = ["succeeded", "failed", "expired"].includes(job.status);
  if (execution.delegatePlanPath) {
    try {
      const plan = readJsonFile<PlanDocument>(execution.delegatePlanPath);
      row.delegatePlanStatus = plan.status;
      if (terminal && plan.status?.startsWith("end.") && plan.knowledgeCapture === false
        && delegateChildrenInactive(path.dirname(execution.delegatePlanPath), plan, new Set([execution.delegatePlanPath]))) {
        row.readyForNext = true;
        return row;
      }
    } catch { /* Missing proof is not a terminal delegate. */ }
  } else if (job.status === "expired" && execution.delivery.state === "reserved") {
    row.readyForNext = true; // No delivery attempt and no delegate could have claimed.
    return row;
  }
  row.reason = !terminal ? "previous-job-not-terminal" : "delegate-terminal-proof-required";
  return row;
}

/** Read-only parent inventory, including terminal jobs retained for executor reuse. */
export function inspectDshFinalizerExecutions(input: {
  project: ProjectContext; parentSessionId: string; finalizeId?: string;
}): DshFinalizerExecutionInspection[] {
  if (input.project.scope !== "project" || !input.parentSessionId.trim()) throw new Error("DSH_EXECUTION_DENIED: project parent required.");
  return listKnowledgeFinalizationJobs(input.project).map(readKnowledgeFinalizationJob)
    .filter((job) => job.host === "dsh" && job.sessionId === input.parentSessionId
      && path.resolve(job.projectRoot) === path.resolve(input.project.projectRoot)
      && (!input.finalizeId || job.finalizeId === input.finalizeId))
    .map(inspectDshExecutionJob);
}

function releaseDshExecutionLocked(jobPath: string, job: KnowledgeFinalizationJob): DshFinalizerExecutionInspection {
  const row = inspectDshExecutionJob(job);
  if (row.readyForNext && job.dshExecution && !job.dshExecution.releasedAt) {
    job = { ...job, dshExecution: { ...job.dshExecution, releasedAt: new Date().toISOString() } };
    writeJsonFileAtomic(jobPath, { ...job, ...(job.writer ? { writer: pickKnowledgeWriterFields(job.writer) } : {}) });
    return inspectDshExecutionJob(job);
  }
  return row;
}

export function reserveDshFinalizerExecution(input: {
  project: ProjectContext; jobPath: string; parentSessionId: string;
  route: DshFinalizerExecution["route"]; memberSessionId: string; teamId?: string;
  provider: string; configFingerprint: string; modelSelection?: unknown;
}): { admitted: boolean; alreadyReserved?: boolean; execution?: DshFinalizerExecution; reason?: string; blockingFinalizeId?: string } {
  if (!["team", "native-continuable"].includes(input.route) || !input.memberSessionId?.trim()
    || input.memberSessionId === input.parentSessionId || !input.provider?.trim() || !input.configFingerprint?.trim()
    || (input.route === "team" ? !input.teamId?.trim() : input.teamId !== undefined)) {
    throw new Error("DSH_EXECUTION_INVALID: exact reusable executor identity required.");
  }
  const modelSelection = tryParseRoleSelection(input.modelSelection);
  // Selection metadata is advisory. Invalid/future metadata degrades to
  // legacy-unknown; execution identity and fingerprint remain authoritative.
  return withDshRoleLock(input.project, input.parentSessionId, () => {
    const observed = readKnowledgeFinalizationJob(input.jobPath);
    assertDshExecutionParent(observed, input.project, input.parentSessionId);
    for (const priorPath of listKnowledgeFinalizationJobs(input.project)) {
      if (path.resolve(priorPath) === path.resolve(input.jobPath)) continue;
      const prior = readKnowledgeFinalizationJob(priorPath);
      if (prior.host !== "dsh" || prior.sessionId !== input.parentSessionId || !prior.dshExecution) continue;
      const row = withFileLock(priorPath, () => releaseDshExecutionLocked(priorPath, reconcileKnowledgeFinalizationJobLocked(priorPath, new Date())));
      if (!row.readyForNext) return { admitted: false, reason: row.reason, blockingFinalizeId: prior.finalizeId };
    }
    return withFileLock(input.jobPath, () => {
      const job = reconcileKnowledgeFinalizationJobLocked(input.jobPath, new Date());
      assertDshExecutionParent(job, input.project, input.parentSessionId);
      const existing = job.dshExecution;
      if (existing) {
        if (existing.route !== input.route || existing.memberSessionId !== input.memberSessionId
          || existing.teamId !== input.teamId || existing.provider !== input.provider
          || existing.configFingerprint !== input.configFingerprint) throw new Error("DSH_EXECUTION_IMMUTABLE: admitted executor cannot change.");
        return { admitted: !existing.releasedAt && ["queued", "running"].includes(job.status), alreadyReserved: true, execution: existing };
      }
      if (job.status !== "queued" || job.claimReceipt) return { admitted: false, reason: "job-not-queued" };
      const execution: DshFinalizerExecution = {
        schemaVersion: 1, route: input.route, parentSessionId: input.parentSessionId,
        memberSessionId: input.memberSessionId, ...(input.teamId ? { teamId: input.teamId } : {}),
        provider: input.provider, configFingerprint: input.configFingerprint, deliveryKey: job.finalizeId,
        reservedAt: new Date().toISOString(), delivery: { state: "reserved" },
        ...(modelSelection ? { modelSelection } : {}),
      };
      writeJsonFileAtomic(input.jobPath, { ...job, dshExecution: execution });
      return { admitted: true, alreadyReserved: false, execution };
    });
  });
}

/** Commit attempted BEFORE external delivery. A repeated call never authorizes resend. */
export function markDshFinalizerDelivery(input: {
  project: ProjectContext; jobPath: string; parentSessionId: string; deliveryKey: string;
  state: "attempted" | "accepted" | "uncertain"; receiptId?: string;
}): { deliver: boolean; execution: DshFinalizerExecution } {
  return withDshRoleLock(input.project, input.parentSessionId, () => withFileLock(input.jobPath, () => {
    let job = readKnowledgeFinalizationJob(input.jobPath);
    assertDshExecutionParent(job, input.project, input.parentSessionId);
    const execution = job.dshExecution;
    if (!execution || input.deliveryKey !== job.finalizeId || execution.deliveryKey !== input.deliveryKey) throw new Error("DSH_EXECUTION_DENIED: exact admitted delivery key required.");
    if (!["attempted", "accepted", "uncertain"].includes(input.state)) throw new Error("DSH_EXECUTION_INVALID: invalid delivery state.");
    if (input.state !== "accepted" && input.receiptId !== undefined) throw new Error("DSH_EXECUTION_INVALID: only accepted delivery carries a receipt.");
    job = reconcileKnowledgeFinalizationJobLocked(input.jobPath, new Date());
    if (input.state === "attempted") {
      if (execution.delivery.state !== "reserved" || job.status !== "queued" || execution.releasedAt) return { deliver: false, execution };
      const next = { ...execution, delivery: { state: "attempted" as const, attemptedAt: new Date().toISOString() } };
      writeJsonFileAtomic(input.jobPath, { ...job, dshExecution: next });
      return { deliver: true, execution: next };
    }
    if (execution.delivery.state === "reserved") throw new Error("DSH_EXECUTION_INVALID: delivery was not attempted.");
    if (input.state === "accepted" && !input.receiptId?.trim()) throw new Error("DSH_EXECUTION_INVALID: positive delivery receipt required.");
    if (execution.delivery.state === "accepted") {
      if (input.state === "accepted" && execution.delivery.receiptId !== input.receiptId) throw new Error("DSH_EXECUTION_IMMUTABLE: delivery receipt cannot change.");
      return { deliver: false, execution };
    }
    const next: DshFinalizerExecution = { ...execution, delivery: { ...execution.delivery, state: input.state,
      ...(input.state === "accepted" ? { receiptId: input.receiptId } : {}) } };
    writeJsonFileAtomic(input.jobPath, { ...job, dshExecution: next });
    return { deliver: false, execution: next };
  }));
}

/** Only canonical job+delegate completion (or never-attempted expiry) can release a role. */
export function releaseDshFinalizerExecution(input: {
  project: ProjectContext; jobPath: string; actorSessionId: string;
}): { released: boolean; parentSessionId: string; execution?: DshFinalizerExecution; reason?: string } {
  const observed = readKnowledgeFinalizationJob(input.jobPath);
  return withDshRoleLock(input.project, observed.sessionId, () => withFileLock(input.jobPath, () => {
    let job = readKnowledgeFinalizationJob(input.jobPath);
    assertDshExecutionParent(job, input.project, observed.sessionId);
    if (input.actorSessionId !== job.sessionId && input.actorSessionId !== job.dshExecution?.memberSessionId) throw new Error("DSH_EXECUTION_DENIED: release requires admitted child or parent.");
    job = reconcileKnowledgeFinalizationJobLocked(input.jobPath, new Date());
    const row = releaseDshExecutionLocked(input.jobPath, job);
    return { released: Boolean(row.execution?.releasedAt), parentSessionId: job.sessionId,
      ...(row.execution ? { execution: row.execution } : {}), ...(row.reason ? { reason: row.reason } : {}) };
  }));
}

export function claimKnowledgeFinalizationJob(
  jobPath: string,
  options?: {
    prepare?: (job: KnowledgeFinalizationJob, evidence: ClawExecutionFailure) => Partial<KnowledgeFinalizationJob> | void;
    claimant?: KnowledgeClaimant;
    version?: string;
    /** Supplied only by trusted CLI context, never model arguments. */
    resolveDelegatePlan?: () => KnowledgeDelegatePlan | undefined;
  },
): KnowledgeFinalizationJob | null {
  const evidence: ClawExecutionFailure = { operation: "knowledge.claim", phase: "prepare", outcome: "known", effect: "none" };
  const version = options?.version?.trim() || "unspecified"; // receipt metadata, not a permission credential
  try { return withFileLock(jobPath, () => {
    const observed = readKnowledgeFinalizationJob(jobPath);
    if (observed.host === "dsh" || options?.claimant?.host === "dsh") {
      assertDshKnowledgeClaimant(observed, options?.claimant);

    }
    if (options?.claimant?.agentSessionId.trim() && observed.host !== "dsh"
      && ((options.claimant.host || "standard") !== (observed.host ?? "standard") || path.resolve(options.claimant.projectRoot) !== path.resolve(observed.projectRoot))) {
      completionRejection("KNOWLEDGE_CLAIM_OWNER_MISMATCH", "Claim identity must match the canonical host and project.");
    }
    if (observed.dshExecution && (observed.dshExecution.delivery.state === "reserved" || observed.dshExecution.releasedAt)) {
      throw new ClawError("DSH_EXECUTION_NOT_DELIVERED", "The admitted job has no live delivery attempt.");
    }
    if (observed.opencodeExecution && (!options?.claimant || options.claimant.agentSessionId !== observed.opencodeExecution.childSessionId
      || !["send-attempted", "accepted", "unknown"].includes(observed.opencodeExecution.state))) {
      completionRejection("KNOWLEDGE_CLAIM_OWNER_MISMATCH", "Only the durably bound OpenCode child may claim this delivery.");
    }
    if (observed.claimReceipt) return null;
    Object.assign(evidence, { phase: "reconcile", outcome: "unknown", effect: "unknown" });
    const current = reconcileKnowledgeFinalizationJobLocked(jobPath, new Date());
    Object.assign(evidence, { phase: "prepare", outcome: "known", effect: JSON.stringify(current) === JSON.stringify(observed) ? "none" : "committed" });
    if (current.claimReceipt) return null;
    if (current.status !== "queued" && (!current.dshExecution || current.dshExecution.delegatePlanPath
      || current.dshExecution.releasedAt || current.dshExecution.delivery.state === "reserved")) return null;
    let execution = current.dshExecution;
    const delegate = options?.resolveDelegatePlan?.();
    // Auxiliary stage/template/capture are work orchestration, never claim authority.
    if (execution && delegate) {
      if (delegate.ownerSessionId !== execution.memberSessionId || path.resolve(delegate.projectRoot) !== path.resolve(current.projectRoot) || !path.isAbsolute(delegate.planPath)) {
        throw new ClawError("KNOWLEDGE_DELEGATE_OWNER_MISMATCH", "Auxiliary workflow association must match the exact admitted actor and project.");
      }
      if (execution.delegatePlanPath && path.resolve(execution.delegatePlanPath) !== path.resolve(delegate.planPath)) throw new ClawError("DSH_EXECUTION_IMMUTABLE", "Delegate workflow association cannot be rebound.");
      execution = { ...execution, delegatePlanPath: path.resolve(delegate.planPath) };
    }
    if (current.status !== "queued") {
      // An admitted child whose job expired before claim still needs a provable
      // delegate end.leave before its reusable role can be released. No token is issued.
      Object.assign(evidence, { phase: "commit", outcome: "unknown", effect: "unknown" });
      writeJsonFileAtomic(jobPath, { ...current, dshExecution: execution });
      return null;
    }
    const native = resolveHostIntegrationProfile(current.host)?.supportsNativeSubagentFinalization;
    if (!(native && current.reportCapture?.mode === "claim") && current.host !== "opencode") {
      Object.assign(evidence, { phase: "commit", outcome: "unknown", effect: "unknown" });
      writeJsonFileAtomic(jobPath, {
        ...current,
        status: "failed",
        finishedAt: new Date().toISOString(),
        error: { message: "Knowledge executor is unavailable: legacy job has no supported host/capture ownership." },
      });
      return null;
    }
    const now = new Date().toISOString();
    const prepared = options?.prepare?.(structuredClone(current), evidence);
    const running: KnowledgeFinalizationJob = {
      ...current,
      ...(prepared ?? {}),
      ...(execution ? { dshExecution: execution } : {}),
      ...(delegate && options?.claimant && delegate.ownerSessionId === options.claimant.agentSessionId
        && path.resolve(delegate.projectRoot) === path.resolve(current.projectRoot)
        ? { delegateWorkflow: { ownerSessionId: delegate.ownerSessionId, planPath: path.resolve(delegate.planPath), projectRoot: current.projectRoot, scope: delegate.scope } } : {}),
      status: "running",
      attempts: Math.max(1, current.attempts + 1),
      startedAt: now,
      claimedAt: now,
      claimToken: randomUUID(),
      finishedAt: undefined,
      error: undefined,
      operationalFailure: undefined,
    };
    if (options?.claimant?.agentSessionId.trim()) {
      const assignments = buildKnowledgeWriterAssignments(running);
      running.claimReceipt = {
        schemaVersion: 1, finalizeId: current.finalizeId, projectRoot: current.projectRoot,
        host: current.host ?? "standard", parentSessionId: current.sessionId,
        agentSessionId: options!.claimant!.agentSessionId,
        claimToken: running.claimToken!, claimedAt: now, version: version, assignments,
        template: buildKnowledgeAssignmentTemplate({ assignments, finalizeId: current.finalizeId, version: version }),
      };
    }
    // Token, owner and material commit together. A missing projection can be rebuilt;
    // a failed template build must never leave a running job without its receipt.
    Object.assign(evidence, { phase: "commit", outcome: "unknown", effect: "unknown" });
    writeJsonFileAtomic(jobPath, running);
    Object.assign(evidence, { phase: "post-commit", outcome: "known", effect: "committed" });
    return running;
  }); } catch (error) { throw withExecutionFailure(error, evidence); }
}

function assertDshKnowledgeClaimant(job: KnowledgeFinalizationJob, claimant?: KnowledgeClaimant): asserts claimant is KnowledgeClaimant {
  if (job.host !== "dsh" || claimant?.host !== "dsh" || !claimant.agentSessionId.trim()
    || claimant.agentSessionId === job.sessionId
    || path.resolve(claimant.projectRoot) !== path.resolve(job.projectRoot)) {
    throw new ClawError("KNOWLEDGE_CLAIM_OWNER_MISMATCH", "Knowledge claim receipt requires the trusted DSH child identity and exact project.", undefined, { operation: "knowledge.claim", phase: "prepare", outcome: "known", effect: "none" });
  }
  if (job.dshExecution && (job.dshExecution.parentSessionId !== job.sessionId
    || job.dshExecution.memberSessionId !== claimant.agentSessionId
    || job.dshExecution.deliveryKey !== job.finalizeId)) {
    throw new ClawError("DSH_EXECUTION_CLAIM_DENIED", "DSH_EXECUTION_CLAIM_DENIED: only the exact admitted member may claim this job.", undefined, { operation: "knowledge.claim", phase: "prepare", outcome: "known", effect: "none" });
  }
}

/** Read-only reconciliation: no expiry writes, token issuance, attempt changes or collector. */
export function readKnowledgeClaimReceipt(jobPath: string, claimant: KnowledgeClaimant): KnowledgeFinalizationJob | null {
  const job = readKnowledgeFinalizationJob(jobPath);
  if (job.host === "dsh" || claimant.host === "dsh") assertDshKnowledgeClaimant(job, claimant);
  else if ((claimant.host || "standard") !== (job.host ?? "standard") || !claimant.agentSessionId.trim() || path.resolve(claimant.projectRoot) !== path.resolve(job.projectRoot)) {
    completionRejection("KNOWLEDGE_CLAIM_OWNER_MISMATCH", "Claim receipt requires the canonical host and project.");
  }
  const receipt = job.claimReceipt;
  if (job.status !== "running" || !job.expiresAt || !(Date.parse(job.expiresAt) > Date.now())
    || !receipt || receipt.schemaVersion !== 1
    || receipt.host !== (claimant.host || "standard") || receipt.projectRoot !== job.projectRoot
    || receipt.finalizeId !== job.finalizeId || receipt.parentSessionId !== job.sessionId
    || receipt.agentSessionId !== claimant.agentSessionId
    || !job.claimToken || receipt.claimToken !== job.claimToken || receipt.claimedAt !== job.claimedAt) return null;
  return job;
}

export type KnowledgeCompletionCredentials = {
  /** Legacy bearer credential. If supplied in trusted mode, it must still match. */
  claimToken?: string;
  /** Trusted command-owner identity, never model-provided. */
  claimant?: KnowledgeClaimant;
};

function completionRejection(code: ClawErrorCode, message: string): never {
  throw new ClawError(code, message, undefined, { phase: "prepare", outcome: "known", effect: "none" });
}

function authorizeKnowledgeCompletion(job: KnowledgeFinalizationJob, credentials: KnowledgeCompletionCredentials): string {
  const receipt = job.claimReceipt;
  const token = job.claimToken ?? (job.status === "expired" ? receipt?.claimToken : undefined);
  if (credentials.claimant) {
    const actor = credentials.claimant;
    const exactProject = path.resolve(actor.projectRoot) === path.resolve(job.projectRoot);
    const receiptOwner = receipt && receipt.finalizeId === job.finalizeId && receipt.parentSessionId === job.sessionId
      && path.resolve(receipt.projectRoot) === path.resolve(job.projectRoot)
      && receipt.host === (job.host ?? "standard") && receipt.agentSessionId === actor.agentSessionId
      && receipt.claimToken === token
      && (job.status === "expired" || receipt.claimedAt === job.claimedAt);
    // Legacy job association is acceptable only if that exact actor/project was
    // durably recorded. Focus or a template name alone never supplies authority.
    const legacyOwner = !receipt && job.delegateWorkflow
      && job.delegateWorkflow.ownerSessionId === actor.agentSessionId
      && path.resolve(job.delegateWorkflow.projectRoot) === path.resolve(job.projectRoot);
    const admitted = !job.dshExecution || (job.dshExecution.memberSessionId === actor.agentSessionId
      && job.dshExecution.parentSessionId === job.sessionId);
    if (!actor.agentSessionId.trim() || (actor.host || "standard") !== (job.host ?? "standard") || !exactProject || !admitted || !(receiptOwner || legacyOwner)) {
      completionRejection("KNOWLEDGE_CLAIM_OWNER_MISMATCH", "Completion requires the canonical claim owner and exact project.");
    }
  }
  if (credentials.claimToken !== undefined && (!token || credentials.claimToken !== token)) {
    completionRejection("KNOWLEDGE_CLAIM_MISMATCH", "Knowledge finalization completion does not match the active claim.");
  }
  if (!credentials.claimant && credentials.claimToken === undefined) {
    completionRejection("KNOWLEDGE_CLAIM_OWNER_MISMATCH", "Completion requires an explicit claim credential or trusted claim owner.");
  }
  if (!token) completionRejection("KNOWLEDGE_JOB_NOT_CLAIMED", "Knowledge finalization has no authenticated claim.");
  return token;
}

function knowledgeCompletionDeadline(job: KnowledgeFinalizationJob): number {
  const explicit = job.expiresAt ? Date.parse(job.expiresAt) : Number.NaN;
  if (Number.isFinite(explicit)) return explicit;
  const queued = Date.parse(job.queuedAt);
  return Number.isFinite(queued) ? queued + KNOWLEDGE_FINALIZATION_TTL_MS : Date.now();
}

export function doneKnowledgeFinalizationJob(input: KnowledgeCompletionCredentials & {
  jobPath: string; status: "succeeded" | "failed"; result?: string; error?: string;
  finishedAt?: string; patch?: Partial<KnowledgeFinalizationJob>;
}): { job: KnowledgeFinalizationJob; alreadyDone: boolean } {
  let execution: ClawExecutionFailure = { operation: "knowledge.done", phase: "prepare", outcome: "known", effect: "none" };
  try { return withFileLock(input.jobPath, () => {
    // Authentication precedes all reconciliation/expiry/template/report writes.
    const current = readKnowledgeFinalizationJob(input.jobPath);
    authorizeKnowledgeCompletion(current, input);
    if (input.status !== "succeeded" && input.status !== "failed") {
      completionRejection("KNOWLEDGE_COMPLETION_INVALID", "Unsupported knowledge completion status.");
    }
    if (current.status === "succeeded" || current.status === "failed") {
      const same = input.status === "succeeded"
        ? current.status === "succeeded" && current.finalResponse === (input.result ?? "")
        : current.status === "failed" && current.error?.message === (input.error ?? "");
      if (!same) completionRejection("KNOWLEDGE_TERMINAL_RESULT_CONFLICT", "Knowledge finalization already has a different terminal result.");
      return { job: current, alreadyDone: true };
    }
    const deadline = knowledgeCompletionDeadline(current);
    if (current.status === "expired" || (Number.isFinite(deadline) && Date.now() >= deadline)) {
      completionRejection("KNOWLEDGE_CLAIM_EXPIRED", "Knowledge claim expired before completion; this request does not renew or clean up the claim.");
    }
    if (current.status !== "running") completionRejection("KNOWLEDGE_JOB_NOT_CLAIMED", "Knowledge finalization must be claimed before completion.");
    const terminal: KnowledgeFinalizationJob = {
      ...current, ...(input.patch ?? {}),
      // Patches cannot replace canonical claim/admission/identity facts.
      schemaVersion: current.schemaVersion, finalizeId: current.finalizeId, projectRoot: current.projectRoot,
      sessionId: current.sessionId, host: current.host, taskName: current.taskName,
      planPath: current.planPath, reportPath: current.reportPath, attempts: current.attempts,
      claimToken: current.claimToken, claimedAt: current.claimedAt, expiresAt: current.expiresAt,
      claimReceipt: current.claimReceipt, dshExecution: current.dshExecution, opencodeExecution: current.opencodeExecution, delegateWorkflow: current.delegateWorkflow,
      status: input.status, finishedAt: input.finishedAt ?? new Date().toISOString(),
      ...(input.status === "succeeded" ? { finalResponse: input.result ?? "", error: undefined, operationalFailure: undefined }
        : { error: { message: input.error ?? "Knowledge finalization failed." } }),
    };
    execution = { operation: "knowledge.done", phase: "commit", outcome: "unknown", effect: "unknown" };
    writeJsonFileAtomic(input.jobPath, terminal);
    execution = { operation: "knowledge.done", phase: "post-commit", outcome: "known", effect: "committed" };
    return { job: terminal, alreadyDone: false };
  }); } catch (error) { throw withExecutionFailure(error, execution); }
}

/** Canonical, strictly read-only result view. Never returns a credential. */
export function readKnowledgeCompletionReceipt(input: KnowledgeCompletionCredentials & {
  jobPath: string; expectedStatus?: "succeeded" | "failed"; expectedResult?: string;
}) {
  const job = readKnowledgeFinalizationJob(input.jobPath);
  const token = authorizeKnowledgeCompletion(job, input);
  const terminal = job.status === "succeeded" || job.status === "failed";
  const payload = job.status === "succeeded" ? job.finalResponse ?? "" : job.error?.message ?? "";
  const deadline = knowledgeCompletionDeadline(job);
  return { finalizeId: job.finalizeId, claimId: createHash("sha256").update(token).digest("hex"),
    status: !terminal && Number.isFinite(deadline) && Date.now() >= deadline ? "expired" : job.status,
    canonicalStatus: job.status, terminal, finishedAt: job.finishedAt,
    postCommitEffectsVerified: false,
    notes: "This receipt proves canonical terminal state only; report, encoding and delegate effects are not verified by this read.",
    ...(terminal ? { resultDigest: createHash("sha256").update(payload).digest("hex") } : {}),
    ...(input.expectedStatus ? { matches: terminal && job.status === input.expectedStatus
      && (input.expectedResult === undefined || payload === input.expectedResult) } : {}) };
}

export function reconcileKnowledgeFinalizationJobs(
  project: ProjectContext,
): { checked: number; failed: number } {
  if (project.scope === "session") return { checked: 0, failed: 0 };
  let checked = 0;
  let failed = 0;
  for (const jobPath of listKnowledgeFinalizationJobs(project)) {
    try {
      // Old native-host jobs are diagnostic history, never automatic recovery work.
      if (isSourceKnowledgeHost(readKnowledgeFinalizationJob(jobPath).host)) continue;
      checked += 1;
      reconcileKnowledgeFinalizationJob(jobPath);
    } catch {
      // Maintenance is fail-open; an unreadable job remains available for diagnosis.
      failed += 1;
    }
  }
  return { checked, failed };
}

export function appendKnowledgeTaskConclusions(
  reportPath: string,
  sessionId: string,
  conclusions: KnowledgeTaskConclusion[],
  capturedAt = new Date().toISOString(),
): { written: number; duplicates: number } {
  fs.mkdirSync(path.dirname(reportPath), { recursive: true });
  fs.closeSync(fs.openSync(reportPath, "a"));
  let written = 0;
  let duplicates = 0;
  for (const conclusion of conclusions) {
    const entry: KnowledgeReportEntry = {
      schemaVersion: 1,
      entryType: "task_conclusion",
      sessionId,
      turnId: conclusion.turnId,
      capturedAt,
      occurredAt: conclusion.occurredAt,
      message: conclusion.message,
    };
    if (appendKnowledgeReportEntry(reportPath, entry)) duplicates += 1;
    else written += 1;
  }
  return { written, duplicates };
}

export function listKnowledgeFinalizationJobs(project: ProjectContext): string[] {
  if (project.scope === "session") return [];
  const taskJobs = listTaskDirectories(project)
    .flatMap((task) => listKnowledgeJobs(path.join(task.taskDir, ".runtime", "knowledge-finalization")));
  const archivedTaskJobs = listTaskDirectories({ tasksDir: path.join(project.clawDir, "archive", "tasks") } as ProjectContext)
    .flatMap((task) => listKnowledgeJobs(path.join(task.taskDir, ".runtime", "knowledge-finalization")));
  // Read legacy central jobs so an upgrade does not strand retryable work. New jobs are never written there.
  const legacyJobs = listKnowledgeJobs(path.join(project.clawDir, "runtime", "knowledge-finalization", "jobs"));
  return [...taskJobs, ...archivedTaskJobs, ...legacyJobs];
}

/** Existing job/lease facts are the retention authority; no parallel pin ledger. */
export function knowledgeRecoveryPaths(project: ProjectContext): string[] {
  const retained: string[] = [];
  for (const jobPath of listKnowledgeFinalizationJobs(project)) {
    const job = readKnowledgeFinalizationJob(jobPath);
    const delegatePath = job.delegateWorkflow?.planPath ?? job.dshExecution?.delegatePlanPath;
    let pending = ["queued", "running"].includes(job.status)
      || Boolean(job.dshExecution && !job.dshExecution.releasedAt);
    if (!pending && delegatePath && fs.existsSync(delegatePath)) {
      const plan = readJsonFile<PlanDocument>(delegatePath);
      pending = !plan.status?.startsWith("end.")
        || !delegateChildrenInactive(path.dirname(delegatePath), plan, new Set([delegatePath]));
    }
    if (pending) retained.push(jobPath, job.planPath, ...(delegatePath ? [delegatePath] : []));
  }
  return retained;
}

/** Remove obsolete legacy runtime records left by releases before task-local jobs. */
export function pruneLegacyKnowledgeRuntime(project: ProjectContext): { jobsRemoved: number; sessionsRemoved: number } {
  const legacyJobsDir = path.join(project.clawDir, "runtime", "knowledge-finalization", "jobs");
  let jobsRemoved = 0;
  for (const jobPath of listKnowledgeJobs(legacyJobsDir)) {
    try {
      const job = readKnowledgeFinalizationJob(jobPath);
      if (job.status === "succeeded" || !isActiveProjectPlanPath(project, job.planPath)) {
        fs.unlinkSync(jobPath);
        jobsRemoved += 1;
      }
    } catch {
      fs.unlinkSync(jobPath);
      jobsRemoved += 1;
    }
  }
  const sessionsDir = path.join(project.clawDir, "runtime", "knowledge-sessions");
  let sessionsRemoved = 0;
  if (fs.existsSync(sessionsDir)) {
    for (const entry of fs.readdirSync(sessionsDir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
      const sessionPath = path.join(sessionsDir, entry.name);
      try {
        const registry = readJsonFile<Partial<KnowledgeSessionRegistry>>(sessionPath);
        if (!registry.activePlanPath || !isActiveProjectPlanPath(project, registry.activePlanPath)) {
          fs.unlinkSync(sessionPath);
          sessionsRemoved += 1;
        }
      } catch {
        fs.unlinkSync(sessionPath);
        sessionsRemoved += 1;
      }
    }
  }
  return { jobsRemoved, sessionsRemoved };
}

function isActiveProjectPlanPath(project: ProjectContext, planPath: string): boolean {
  const candidate = path.isAbsolute(planPath) ? path.resolve(planPath) : path.resolve(project.clawDir, planPath);
  return candidate.startsWith(`${path.resolve(project.tasksDir)}${path.sep}`) && fs.existsSync(candidate);
}

function listKnowledgeJobs(directory: string): string[] {
  if (!fs.existsSync(directory)) return [];
  return fs.readdirSync(directory)
    .filter((name) => name.endsWith(".json"))
    .map((name) => path.join(directory, name));
}

function knowledgeFinalizationExpiresAt(queuedAt = new Date()): string {
  return new Date(queuedAt.getTime() + KNOWLEDGE_FINALIZATION_TTL_MS).toISOString();
}

function reconcileKnowledgeFinalizationJobLocked(
  jobPath: string,
  now: Date,
): KnowledgeFinalizationJob {
  const current = readKnowledgeFinalizationJob(jobPath);
  if (current.status !== "queued" && current.status !== "running") {
    return current;
  }
  const queuedAt = new Date(current.queuedAt);
  const expiresAt = current.expiresAt && !Number.isNaN(Date.parse(current.expiresAt))
    ? new Date(current.expiresAt)
    : Number.isNaN(queuedAt.getTime()) ? now : new Date(queuedAt.getTime() + KNOWLEDGE_FINALIZATION_TTL_MS);
  if (now.getTime() < expiresAt.getTime()) {
    if (current.expiresAt === expiresAt.toISOString()) return current;
    const normalized = { ...current, expiresAt: expiresAt.toISOString() };
    writeJsonFileAtomic(jobPath, normalized);
    return normalized;
  }
  const expired: KnowledgeFinalizationJob = {
    ...current,
    status: "expired",
    expiresAt: expiresAt.toISOString(),
    finishedAt: now.toISOString(),
    claimToken: undefined,
    claimedAt: undefined,
    error: { message: "Knowledge finalization expired before completion." },
  };
  writeJsonFileAtomic(jobPath, expired);
  fs.rmSync(path.join(path.dirname(jobPath), `${current.finalizeId}.assignments.json`), { force: true });
  return expired;
}

function knowledgeFinalizationJobPathForPlan(project: ProjectContext, planPath: string, finalizeId: string): string {
  const relative = path.relative(project.tasksDir, planPath);
  const segments = relative.split(path.sep).filter(Boolean);
  const taskSegments = /^\d{4}-\d{2}-\d{2}$/.test(segments[0] ?? "") ? segments.slice(0, 2) : segments.slice(0, 1);
  if (taskSegments.length === 0 || taskSegments.some((segment) => !segment)) throw new Error(`Invalid knowledge plan path: ${planPath}`);
  return path.join(project.tasksDir, ...taskSegments, ".runtime", "knowledge-finalization", `${finalizeId}.json`);
}

export function normalizeTruthMarkdownEncoding(project: ProjectContext): {
  checkedFiles: number;
  updatedFiles: number;
} {
  if (!fs.existsSync(project.truthDir)) {
    return { checkedFiles: 0, updatedFiles: 0 };
  }
  let checkedFiles = 0;
  let updatedFiles = 0;
  const queue = [project.truthDir];
  while (queue.length > 0) {
    const current = queue.shift()!;
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const targetPath = path.join(current, entry.name);
      if (entry.isDirectory()) {
        queue.push(targetPath);
        continue;
      }
      if (!entry.isFile() || !/\.md$/i.test(entry.name)) {
        continue;
      }
      checkedFiles += 1;
      const raw = fs.readFileSync(targetPath);
      if (hasUtf8BomPrefix(raw)) {
        continue;
      }
      fs.writeFileSync(targetPath, ensureUtf8Bom(raw.toString("utf-8")), "utf-8");
      updatedFiles += 1;
    }
  }
  return { checkedFiles, updatedFiles };
}

export function recordKnowledgeFinalizationResult(
  project: ProjectContext,
  reportPath: string,
  entry: KnowledgeFinalizationReportEntry,
): { written: boolean; duplicate: boolean } {
  const relative = path.relative(project.tasksDir, path.resolve(reportPath));
  const resolved = ensureInsideDir(project.tasksDir, relative);
  if (!resolved || resolved !== path.resolve(reportPath)) {
    throw new Error(`Knowledge report path must stay inside ${project.tasksDir}: ${reportPath}`);
  }
  return withFileLock(resolved, () => {
    if (fs.existsSync(resolved)) {
      const duplicate = fs.readFileSync(resolved, "utf-8")
        .split(/\r?\n/)
        .filter(Boolean)
        .some((line) => {
          try {
            const existing = JSON.parse(line) as Partial<KnowledgeFinalizationReportEntry>;
            return existing.entryType === "knowledge_finalization"
              && existing.finalizeId === entry.finalizeId;
          } catch {
            return false;
          }
        });
      if (duplicate) {
        return { written: false, duplicate: true };
      }
    }
    fs.mkdirSync(path.dirname(resolved), { recursive: true });
    fs.appendFileSync(resolved, `${JSON.stringify(entry)}\n`, "utf-8");
    return { written: true, duplicate: false };
  });
}

/** Attach orchestration after claim; the immutable receipt, not plan phase, authorizes this write. */
export function attachKnowledgeDelegateWorkflow(jobPath: string, claimant: KnowledgeClaimant, delegate: KnowledgeDelegatePlan): KnowledgeFinalizationJob {
  const evidence: ClawExecutionFailure = { operation: "knowledge.workflow.attach", phase: "prepare", outcome: "known", effect: "none" };
  try { return withFileLock(jobPath, () => {
    const job = readKnowledgeClaimReceipt(jobPath, claimant);
    if (!job) throw new ClawError("KNOWLEDGE_CLAIM_OWNER_MISMATCH", "A live canonical claim is required to attach its workflow.");
    if (delegate.ownerSessionId !== claimant.agentSessionId || path.resolve(delegate.projectRoot) !== path.resolve(job.projectRoot) || !path.isAbsolute(delegate.planPath)) throw new ClawError("KNOWLEDGE_DELEGATE_OWNER_MISMATCH", "Workflow association must match this claim actor and project.");
    if (job.delegateWorkflow && path.resolve(job.delegateWorkflow.planPath) !== path.resolve(delegate.planPath) || job.dshExecution?.delegatePlanPath && path.resolve(job.dshExecution.delegatePlanPath) !== path.resolve(delegate.planPath)) throw new ClawError("DSH_EXECUTION_IMMUTABLE", "An existing exact workflow association cannot be replaced.");
    if (job.delegateWorkflow?.planPath === delegate.planPath) return job;
    const next = { ...job, delegateWorkflow: { ...delegate, projectRoot: job.projectRoot }, ...(job.dshExecution ? { dshExecution: { ...job.dshExecution, delegatePlanPath: path.resolve(delegate.planPath) } } : {}) };
    Object.assign(evidence, { phase: "commit", outcome: "unknown", effect: "unknown" });
    writeJsonFileAtomic(jobPath, next); return next;
  }); } catch (error) { throw withExecutionFailure(error, evidence); }
}

export function writeKnowledgeFinalizationJob(jobPath: string, job: KnowledgeFinalizationJob): void {
  withFileLock(jobPath, () => {
    const current = fs.existsSync(jobPath) ? readKnowledgeFinalizationJob(jobPath) : undefined;
    if (current?.claimReceipt && JSON.stringify(current.claimReceipt) !== JSON.stringify(job.claimReceipt)) {
      throw new Error("Knowledge claim receipt is immutable.");
    }
    if (current?.delegateWorkflow && JSON.stringify(current.delegateWorkflow) !== JSON.stringify(job.delegateWorkflow)) {
      throw new Error("Knowledge delegate workflow association is immutable.");
    }
    if (current?.reportCapture?.endedAt !== undefined && current.reportCapture.endedAt !== job.reportCapture?.endedAt) {
      throw new Error("Knowledge report capture upper bound is immutable.");
    }
    if (current?.opencodeExecution && JSON.stringify(current.opencodeExecution) !== JSON.stringify(job.opencodeExecution)) {
      throw new Error("OpenCode execution association is immutable outside dispatch transitions.");
    }
    if (current?.dshExecution && JSON.stringify(current.dshExecution) !== JSON.stringify(job.dshExecution)) {
      throw new Error("DSH execution association is immutable outside admission/delivery/release.");
    }
    writeJsonFileAtomic(jobPath, job);
  });
}

function updateKnowledgeRegistry(
  project: ProjectContext,
  sessionId: string,
  update: (registry: KnowledgeSessionRegistry) => KnowledgeSessionRegistry,
): void {
  const registryPath = knowledgeSessionRegistryPath(project, sessionId);
  withFileLock(registryPath, () => {
    const registry = readKnowledgeRegistry(registryPath, sessionId);
    writeJsonFile(registryPath, update(registry));
  });
}

function readKnowledgeRegistry(registryPath: string, sessionId: string): KnowledgeSessionRegistry {
  if (!fs.existsSync(registryPath)) {
    return {
      schemaVersion: 1,
      sessionId,
      updatedAt: new Date().toISOString(),
    };
  }
  const registry = readJsonFile<KnowledgeSessionRegistry>(registryPath);
  if (registry.schemaVersion !== 1 || registry.sessionId !== sessionId) {
    throw new Error(`Invalid knowledge session registry: ${registryPath}`);
  }
  return registry;
}

function appendKnowledgeReportEntry(reportPath: string, entry: KnowledgeReportEntry | KnowledgeFinalizationReportEntry): boolean {
  return withFileLock(reportPath, () => {
    const existingLines = fs.existsSync(reportPath)
      ? fs.readFileSync(reportPath, "utf-8").split(/\r?\n/).filter(Boolean)
      : [];
    if (existingLines.length > 0 && "sessionId" in entry && "turnId" in entry) {
      const duplicate = existingLines.some((line) => {
          try {
            const existing = JSON.parse(line) as Partial<KnowledgeReportEntry>;
            if (entry.entryType === "conversation_message") {
              return existing.entryType === entry.entryType && existing.sessionId === entry.sessionId
                && existing.messageId === entry.messageId;
            }
            if (existing.sessionId !== entry.sessionId || existing.turnId !== entry.turnId) {
              return false;
            }
            if (existing.entryType !== entry.entryType) {
              return false;
            }
            if (entry.entryType === "task_conclusion" || entry.entryType === "final_answer") {
              return existing.message === entry.message && existing.occurredAt === entry.occurredAt;
            }
            return true;
          } catch {
            return false;
          }
        });
      if (duplicate) {
        return true;
      }
    }
    fs.mkdirSync(path.dirname(reportPath), { recursive: true });
    const ordered = [...existingLines.map((line, index) => ({ line, index })), {
      line: JSON.stringify(entry),
      index: existingLines.length,
    }].sort((left, right) => reportEntryTime(left.line) - reportEntryTime(right.line) || left.index - right.index);
    fs.writeFileSync(reportPath, `${ordered.map(({ line }) => line).join("\n")}\n`, "utf-8");
    return false;
  });
}

function reportEntryTime(line: string): number {
  try {
    const entry = JSON.parse(line) as { occurredAt?: unknown; capturedAt?: unknown; recordedAt?: unknown };
    for (const candidate of [entry.occurredAt, entry.capturedAt, entry.recordedAt]) {
      if (typeof candidate !== "string") continue;
      const timestamp = Date.parse(candidate);
      if (Number.isFinite(timestamp)) return timestamp;
    }
  } catch {
    // Preserve malformed legacy lines in their relative position.
  }
  return Number.POSITIVE_INFINITY;
}

function toProjectRelativePlanPath(project: ProjectContext, planPath: string): string {
  const absolutePath = path.resolve(planPath);
  const relativePath = path.relative(project.tasksDir, absolutePath);
  const checked = ensureInsideDir(project.tasksDir, relativePath);
  if (!checked || checked !== absolutePath) {
    throw new Error(`Knowledge plan path must stay inside ${project.tasksDir}: ${planPath}`);
  }
  return path.posix.join("tasks", relativePath.replace(/\\/g, "/"));
}

function toProjectRelativeReportPath(project: ProjectContext, reportPath: string): string {
  const absolutePath = path.resolve(reportPath);
  const relativePath = path.relative(project.tasksDir, absolutePath);
  const checked = ensureInsideDir(project.tasksDir, relativePath);
  if (!checked || checked !== absolutePath) {
    throw new Error(`Knowledge report path must stay inside ${project.tasksDir}: ${reportPath}`);
  }
  return path.posix.join("tasks", relativePath.replace(/\\/g, "/"));
}

function resolveProjectRelativePlanPath(project: ProjectContext, planPath: string): string {
  const taskRelativePath = planPath.startsWith("tasks/") ? planPath.slice("tasks/".length) : "";
  const resolved = taskRelativePath ? ensureInsideDir(project.tasksDir, taskRelativePath) : null;
  if (!resolved) {
    throw new Error(`Invalid knowledge plan path: ${planPath}`);
  }
  return resolved;
}

function resolveProjectRelativeReportPath(project: ProjectContext, reportPath: string): string {
  const taskRelativePath = reportPath.startsWith("tasks/") ? reportPath.slice("tasks/".length) : "";
  const resolved = taskRelativePath ? ensureInsideDir(project.tasksDir, taskRelativePath) : null;
  if (!resolved) {
    throw new Error(`Invalid knowledge report path: ${reportPath}`);
  }
  return resolved;
}

function taskNameFromPlanPath(planPath: string): string {
  const taskRelativePath = planPath.startsWith("tasks/") ? planPath.slice("tasks/".length) : "";
  const segments = taskRelativePath.split("/").filter(Boolean);
  const taskName = segments.at(-2);
  if (!taskName) {
    throw new Error(`Invalid knowledge plan path: ${planPath}`);
  }
  return taskName;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
