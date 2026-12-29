import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { builtInSkillName } from "./skill-names.js";
import { buildCompletionHooks } from "./completion-hooks.js";
import { allocateTaskContext, ensureTaskContext, findTaskDirectory, listTaskDirectories, previewProjectConfig, removeLegacyTaskMeta, resolveProjectContext, resolveTaskContext, resolveTaskName } from "./context.js";
import { resolvePlanEffectiveConfig } from "./effective-config.js";
import { ClawError, withExecutionFailure, type ClawExecutionFailure } from "./errors.js";
import { commitSubplanCreation, completeSubplanAndRestoreParent, createPlanRef, ProjectFocusSessionStore, readFocusedPlan } from "./focus-transitions.js";
import { buildDefaultProjectConfig, ensureProjectEnvironment } from "./init.js";
import { assertSingleTaskActivation, currentPlanTask } from "./task-focus.js";
import { isIntegrationHost, resolveHostIntegrationProfile } from "./integration-contract.js";
import { readWorkflowJson as readJsonFile, withFileLock, withSerializedAccess, writeWorkflowJson as writeJsonFile } from "./io.js";
import { tryEndKnowledgePlan, tryLeaveKnowledgePlan, tryRegisterKnowledgePlan } from "./knowledge-sidecar.js";
import { isSourceKnowledgeHost } from "./knowledge-assignments.js";
import { buildPlanEvent } from "./plan-events.js";
import {
  isProcessStatus,
} from "./requirements-gate.js";
import { buildPlanViewModel, buildSimplePlanView } from "./plan-view.js";
import { assertCurrentTemplateCreation, getTemplateTaskDoneChoices, getTemplateTaskDoneGuidanceRoute, getTemplateTaskPlanStartGuidance, renderSeedTemplateText, resolveSeedPlanTemplate, resolvePlanWorkflowTemplate } from "./plan-templates.js";
import { ensureInsideDir, findProjectRoot, normalizePlanFile, slugFromFilePath } from "./paths.js";
import { bindSessionToPlan, readSessionBoundPlanPath, resolveSessionBoundPlan, unbindSession } from "./session-bindings.js";
import { resolveSessionWorkflowContext, resolveWorkflowProjectContext } from "./session-workflows.js";
import type {
  LegacyPlanStatus,
  PlanCreateIntent,
  PlanDocument,
  PlanEditInput,
  PlanEditResult,
  PlanRequirements,
  PlanShowInput,
  PlanShowResult,
  PlanStatus,
  PlanMutationOperation,
  PlanMutationChainResult,
  PlanTask,
  PlanTaskStatus,
  SubplanWriteInput,
  PlanWriteInput,
  PlanWriteResult,
  TaskContext,
} from "./types.js";
import type { PlanEvent } from "./plan-events.js";
import { appendSubplanReturnGuidance, buildGoalModeObjective, buildPlanWorkflowGuidance } from "./workflow-guidance.js";

const PLAN_STATUSES: PlanStatus[] = [
  "prepare.requirements",
  "prepare.review",
  "process.active",
  "process.wait",
  "process.discussing",
  "end.completed",
  "end.closed",
  "end.leave",
];

const LEGACY_PLAN_STATUS_MAP: Record<LegacyPlanStatus, PlanStatus> = {
  requirements: "prepare.requirements",
  review: "prepare.review",
  active: "process.active",
  wait: "process.wait",
  discussing: "process.discussing",
  completed: "end.completed",
  closed: "end.closed",
  leave: "end.leave",
};

const PLAN_TASK_STATUSES: PlanTaskStatus[] = ["pending", "in_progress", "subagent_running", "done", "blocked"];

/**
 * Resolve the plan that owns the thread Goal on supported hosts. A session may focus
 * a descendant subplan, but its Progress projection must not change the root
 * task objective. This is deliberately derived from canonical storage rather
 * than copied into a child plan or the session registry.
 */
export function resolveThreadGoalPlan(input: {
  cwd: string;
  taskName: string;
  taskPath?: string;
  focusedPlan: PlanDocument;
  ownerSessionKey?: string;
  scope?: "project" | "session";
}): PlanDocument {
  if (!input.focusedPlan.parentPlan) return input.focusedPlan;

  const project = resolveWorkflowProjectContext(input.cwd, input.ownerSessionKey, input.scope);
  const task = resolveTaskContext(project, input.taskName, input.ownerSessionKey, input.taskPath);
  const rootPath = requireInsideTask(task, "plan.json");
  if (!fs.existsSync(rootPath)) {
    throw new ClawError("PROJECT_CONFIG_INVALID", "The root plan.json that owns this subplan's goal is missing.", {
      taskName: input.taskName,
      rootPath,
    });
  }
  const rootPlan = normalizePlanDocument(readJsonFile<PlanDocument>(rootPath));
  if (rootPlan.parentPlan) {
    throw new ClawError("PROJECT_CONFIG_INVALID", "The root plan.json must not itself be a subplan.", {
      taskName: input.taskName,
      rootPath,
      parentPlan: rootPlan.parentPlan,
    });
  }
  if (!rootPlan.goal.text.trim()) {
    throw new ClawError("PROJECT_CONFIG_INVALID", "The root plan.json must contain a non-empty goal before its subplan can continue.", {
      taskName: input.taskName,
      rootPath,
    });
  }
  return rootPlan;
}

async function resolveTemplateCreationScope(
  projectRoot: string | undefined,
  templateName: string | undefined,
  templateFile: string | undefined,
): Promise<"session" | undefined> {
  if (!templateName?.trim() && !templateFile?.trim()) return undefined;
  const template = await resolveSeedPlanTemplate({
    projectRoot,
    templateName,
    templateFile,
  });
  return template.scope;
}

/** Shared public creation owner. Capture intent never selects a storage root. */
export async function createProjectPlan(
  intent: PlanCreateIntent,
  context: Pick<PlanWriteInput, "cwd" | "ownerSessionKey" | "host"> & { checkFocus?: () => void },
): Promise<PlanWriteResult & { events: PlanEvent[] }> {
  const execution: ClawExecutionFailure = { operation: "plan.create", phase: "prepare", outcome: "known", effect: "none" };
  try {
    if (Object.prototype.hasOwnProperty.call(intent, "scope")) {
      throw new ClawError("PLAN_SCOPE_REMOVED", "scope is no longer a plan creation parameter. Use knowledgeCapture to control knowledge accumulation.");
    }
    if (intent.knowledgeCapture !== undefined && typeof intent.knowledgeCapture !== "boolean") {
      throw new ClawError("PROJECT_CONFIG_INVALID", "knowledgeCapture must be a boolean.");
    }
    if (intent.forcePlanning !== undefined && typeof intent.forcePlanning !== "boolean") {
      throw new ClawError("PROJECT_CONFIG_INVALID", "forcePlanning must be a boolean.");
    }
    if (intent.templateName?.trim() && intent.templateFile?.trim()) {
      throw new ClawError("PROJECT_CONFIG_INVALID", "templateName and templateFile are mutually exclusive.");
    }
    const taskName = deriveTaskName({ ...intent, cwd: context.cwd });
    const existingRoot = findProjectRoot(context.cwd);
    const projectRoot = existingRoot ?? path.resolve(context.cwd);
    const legacy = resolveSessionWorkflowContext(context.ownerSessionKey, { readOnly: true, cwd: context.cwd });
    const config = previewProjectConfig(projectRoot, buildDefaultProjectConfig({ cwd: projectRoot }));
    const templateFile = intent.templateFile ? path.resolve(context.cwd, intent.templateFile) : undefined;
    const status = intent.planStatus === undefined
      ? (intent.tasks?.length ? "process.active" : "prepare.requirements")
      : normalizePlanStatus(intent.planStatus);
    if (!status) throw new ClawError("PLAN_STATUS_INVALID", "Invalid initial plan status.");
    const plan = normalizePlanDocument(await createSeedPlan(projectRoot, config, intent.templateName, templateFile,
      taskName, intent.title, intent.goalText, status, intent.forcePlanning, context.host, existingRoot ?? undefined, true, intent.tasks), status);
    const delegate = plan.tasks.some((task) => task.execution?.lifecycle === "knowledge.result");
    if (delegate && (intent.knowledgeCapture ?? plan.knowledgeCapture) !== false) {
      throw new ClawError("PROJECT_CONFIG_INVALID", "A knowledge-result workflow must not recursively capture itself.");
    }
    plan.knowledgeCapture = intent.knowledgeCapture ?? plan.knowledgeCapture;
    const initialized = ensureProjectEnvironment(projectRoot);
    if (initialized.createdPaths.length) Object.assign(execution, { phase: "initialize", outcome: "known", effect: "committed" });
    Object.assign(execution, { phase: "commit", outcome: "unknown", effect: "unknown" });
    const allocated = allocateTaskContext(resolveProjectContext(projectRoot), taskName);
    const result = await writePlan({ ...intent, ...context, cwd: projectRoot, taskName: allocated.taskName, scope: "project", content: plan });
    result.createdTask = true;
    Object.assign(execution, { phase: "post-commit", outcome: "known", effect: "committed" });
    if (legacy && context.ownerSessionKey) unbindSession(legacy, context.ownerSessionKey);
    return result;
  } catch (error) { throw withExecutionFailure(error, execution); }
}

export async function writePlan(input: PlanWriteInput): Promise<PlanWriteResult & { events: PlanEvent[] }> {
  const execution: ClawExecutionFailure = { operation: "plan.write", phase: "prepare", outcome: "known", effect: "none" };
  try { return await writePlanWithOutcome(input, execution); }
  catch (error) { throw withExecutionFailure(error, execution); }
}

async function writePlanWithOutcome(input: PlanWriteInput, execution: ClawExecutionFailure): Promise<PlanWriteResult & { events: PlanEvent[] }> {
  if (input.templateName?.trim() && input.templateFile?.trim()) {
    throw new ClawError("PROJECT_CONFIG_INVALID", "templateName and templateFile are mutually exclusive.", {
      templateName: input.templateName,
      templateFile: input.templateFile,
    });
  }
  const templateProjectRoot = findProjectRoot(input.cwd) ?? undefined;
  const templateFile = input.templateFile ? path.resolve(input.cwd, input.templateFile) : undefined;
  const scope = input.scope ?? await resolveTemplateCreationScope(templateProjectRoot, input.templateName, templateFile);
  if (scope === "session" && input.knowledgeCapture === true) {
    throw new ClawError("KNOWLEDGE_CAPTURE_TARGET_REQUIRED", "Knowledge capture is enabled by default, but session storage has no project task capture target. Use project storage or add --no-knowledge-capture.", { scope, knowledgeCapture: true });
  }
  let project: TaskContext["project"];
  try {
    // A new plan is project-scoped unless session storage was explicitly
    // selected by the caller or its resolved template. An old session manifest
    // may keep an existing session plan resumable, but must not silently turn a
    // new plan in an initialized project into session work.
    project = resolveWorkflowProjectContext(input.cwd, input.ownerSessionKey, scope ?? "project");
  } catch (error) {
    if (!(error instanceof ClawError) || error.code !== "CLAW_DIR_NOT_FOUND") {
      throw error;
    }
    throw buildPlanCreateScopeGuidance(input.cwd, error);
  }
  const taskName = deriveTaskName(input);
  const createdTask = !findTaskDirectory(project, taskName);
  const task = ensureTaskContext(project, taskName, input.ownerSessionKey);
  const planFile = derivePlanFile(task, input.filePath, input.parentTaskId);
  const planPath = requireInsideTask(task, planFile);
  const createdPlan = !fs.existsSync(planPath);
  if (input.parentTaskId !== undefined && !createdPlan) {
    throw new ClawError("PLAN_ALREADY_EXISTS", `Subplan "${planFile}" already exists for task "${taskName}".`, {
      taskName,
      planFile,
      planPath,
    });
  }
  const existing = createdPlan ? undefined : readJsonFile<PlanDocument>(planPath);
  const existingStatus = existing ? normalizePlanDocument(existing).status : undefined;
  const effectiveStatus = normalizePlanStatus(input.planStatus) ?? input.content?.status
    ?? (input.tasks?.length ? "process.active" : undefined) ?? existingStatus ?? "prepare.requirements";

  let plan = normalizePlanDocument(
    input.content ?? await createSeedPlan(
      project.projectRoot,
      project.projectConfig,
      input.templateName,
      templateFile,
      taskName,
      input.title,
      input.goalText,
      effectiveStatus,
      input.forcePlanning,
      input.host,
      templateProjectRoot,
      false,
      input.tasks,
    ),
    effectiveStatus,
  );
  const knowledgeCapture = input.knowledgeCapture ?? input.content?.knowledgeCapture ?? plan.knowledgeCapture ?? true;
  if (project.scope === "session" && knowledgeCapture) {
    throw new ClawError("KNOWLEDGE_CAPTURE_TARGET_REQUIRED", "Knowledge capture is enabled by default, but session storage has no project task capture target. Use project storage or add --no-knowledge-capture.", { scope: project.scope, knowledgeCapture });
  }
  plan.knowledgeCapture = knowledgeCapture;
  if (knowledgeCapture && plan.tasks.some((task) => task.execution?.lifecycle === "knowledge.result")) {
    throw new ClawError("PROJECT_CONFIG_INVALID", "A knowledge-result workflow must not recursively capture itself.");
  }
  assertSingleTaskActivation(existing, plan);

  let parentPlanPath: string | undefined;
  const subplanContext = input.parentTaskId !== undefined
    ? resolveSubplanContext(task, input.parentTaskId, input.parentPlanFile)
    : undefined;
  if (subplanContext) {
    parentPlanPath = subplanContext.parentPlanPath;
    plan = normalizePlanDocument({
      ...plan,
      parentPlan: subplanContext.parentPlanFile,
      parentTaskId: input.parentTaskId,
      rules: mergeStringLists(subplanContext.parentPlan.rules, plan.rules),
      references: mergeReferences(subplanContext.parentPlan.references, plan.references),
    });
  }
  // Root ownership must be validated in the resolved storage scope before
  // linking the parent, writing the child, or changing the session binding.
  const goalPlan = resolveThreadGoalPlan({
    cwd: input.cwd,
    taskName,
    taskPath: path.relative(project.tasksDir, task.taskDir),
    focusedPlan: plan,
    ownerSessionKey: input.ownerSessionKey,
    scope: project.scope,
  });
  plan.createdAt = existing ? existing.createdAt : new Date().toISOString();
  plan.updatedAt = new Date().toISOString();
  Object.assign(execution, { phase: "commit", outcome: "unknown", effect: "unknown" });
  if (input.commitSubplan) {
    if (!subplanContext) throw new ClawError("PROJECT_CONFIG_INVALID", "A prepared subplan commit requires a parent.");
    await input.commitSubplan({ task, plan, planFile, planPath, parentBefore: structuredClone(subplanContext.parentPlan) });
  } else {
    if (subplanContext && !input.deferParentMutation) {
      subplanContext.parentTask.execution = { ...subplanContext.parentTask.execution,
        type: "subplan", subplan: planFile, planPath: planFile };
      if (subplanContext.parentTask.status === "pending") subplanContext.parentTask.status = "in_progress";
      subplanContext.parentPlan.updatedAt = new Date().toISOString();
      withFileLock(subplanContext.parentPlanPath, () => writeJsonFile(subplanContext.parentPlanPath, subplanContext.parentPlan));
    }
    fs.mkdirSync(path.dirname(planPath), { recursive: true });
    withFileLock(planPath, () => writeJsonFile(planPath, plan));
    bindSessionToPlan(project, input.ownerSessionKey, planPath);
  }
  Object.assign(execution, { phase: "post-commit", outcome: "known", effect: "committed" });
  if (plan.knowledgeCapture) {
    const effectiveConfig = resolvePlanEffectiveConfig(project.projectConfig, plan);
    tryRegisterKnowledgePlan({
      project,
      sessionId: input.ownerSessionKey,
      planPath,
      knowledgeCapture: plan.knowledgeCapture,
      ...(effectiveConfig?.knowledgeWriter ? { writer: effectiveConfig.knowledgeWriter } : {}),
      ...(isIntegrationHost(input.host) && resolveHostIntegrationProfile(input.host)?.registersKnowledgePlanOnCreation === true
        ? { host: input.host }
        : {}),
    });
  }
  if (input.ownerSessionKey) {
    removeLegacyTaskMeta(task);
  }

  const eventType = createdPlan ? "plan_created" : "plan_changed";
  const mutationId = randomUUID();
  const event = buildPlanEvent(eventType, {
    mutationId,
    commandSource: input.parentTaskId !== undefined ? "subplan.create" : "plan.create",
    planPath,
    planTitle: plan.title,
    planStatus: plan.status,
    ...(existingStatus ? { previousStatus: existingStatus } : {}),
  });

  return {
    scope: project.scope ?? "project",
    taskName,
    taskDir: task.taskDir,
    planPath,
    planFile,
    planStatus: plan.status,
    createdTask,
    createdPlan,
    eventType,
    ...(plan.parentPlan ? { parentPlan: plan.parentPlan } : {}),
    ...(plan.parentTaskId !== undefined ? { parentTaskId: plan.parentTaskId } : {}),
    workflowGuidance: await buildPlanWorkflowGuidance({
      taskName,
      planFile,
      plan,
      commandSource: input.parentTaskId !== undefined ? "subplan.create" : "plan.create",
      projectRoot: project.projectRoot,
      projectConfig: resolvePlanEffectiveConfig(project.projectConfig, plan),
      goalPlan,
      goalProjectConfig: resolvePlanEffectiveConfig(project.projectConfig, goalPlan),
      scope: project.scope,
      host: input.host,
    }),
    plan,
    planView: buildPlanViewModel({
      taskName,
      planFile,
      plan,
    }),
    events: [event],
  };
}

function buildPlanCreateScopeGuidance(cwd: string, cause: ClawError): ClawError {
  const workdir = path.resolve(cwd);
  return new ClawError(
    "PLAN_CREATE_SCOPE_DECISION_REQUIRED",
    "plan create found no .claw project. Choose project or session scope from the user's intent and current workspace context before continuing.",
    {
      cwd: workdir,
      prompt: [
        "No .claw project is available in this workdir.",
        "Decide the route from the user's intent and the workspace context; do not infer it from the directory path alone.",
        "Choose project scope only when this is the intended project root and claw state should persist there. Run `claw init`, then repeat `claw plan create <title>`.",
        "Choose session scope when this is isolated or scratch work, or when project state must not be created here. Repeat `claw plan create <title> --scope session --no-knowledge-capture`.",
        "If the available evidence does not establish the intent, ask the user before running `claw init`.",
      ].join(" "),
      routeOptions: [
        {
          scope: "project",
          when: "The workdir is the intended project root and should retain claw project state.",
          nextCommands: ["claw init", "claw plan create <title>"],
        },
        {
          scope: "session",
          when: "The workdir is isolated or scratch work, or must not receive claw project state.",
          nextCommands: ["claw plan create <title> --scope session --no-knowledge-capture"],
        },
      ],
      cause: cause.message,
    },
  );
}

export async function editPlan(input: PlanEditInput): Promise<PlanEditResult & { events: PlanEvent[] }> {
  const execution: ClawExecutionFailure = { operation: "plan.edit", phase: "prepare", outcome: "known", effect: "none" };
  try { return await editPlanWithOutcome(input, execution); }
  catch (error) { throw withExecutionFailure(error, execution); }
}

async function editPlanWithOutcome(input: PlanEditInput, execution: ClawExecutionFailure): Promise<PlanEditResult & { events: PlanEvent[] }> {
  const task = resolveTaskContext(
    resolveWorkflowProjectContext(input.cwd, input.ownerSessionKey, input.scope),
    input.taskName,
    input.ownerSessionKey,
    input.taskPath,
  );
  const planFile = normalizePlanFile(input.planFile ?? task.activePlan);
  const planPath = requireInsideTask(task, planFile);
  if (!fs.existsSync(planPath)) {
    throw new ClawError("PLAN_NOT_FOUND", `Plan "${planFile}" does not exist for task "${task.taskName}".`, {
      taskName: task.taskName,
      planFile,
    });
  }

  return withSerializedAccess(planPath, async () => {
    const previous = normalizePlanDocument(readJsonFile<PlanDocument>(planPath));
    const previousStatus = previous.status;
    const events: PlanEvent[] = [];
    const mutationId = randomUUID();
    const commandSource = input.commandSource ?? "plan.edit";
    const changedTaskIds: number[] = [];
    const appendedTaskIds: number[] = [];
    const completedTaskIds: number[] = [];
    let next = structuredClone(previous);
    const requestedStatus = input.planStatus ? normalizePlanStatus(input.planStatus) : undefined;
    let operationChain: PlanMutationChainResult | undefined;

    if (input.operations) {
      const chain = await applyPlanMutationOperations({
        projectRoot: task.project.projectRoot,
        scope: task.project.scope,
        initialPlan: previous,
        operations: input.operations,
      });
      next = chain.plan;
      operationChain = chain.result;
      const previousTasks = new Map(previous.tasks.map((item) => [item.id, item]));
      const nextTasks = new Map(next.tasks.map((item) => [item.id, item]));
      for (const [id, taskItem] of nextTasks) {
        const prior = previousTasks.get(id);
        if (!prior) {
          appendedTaskIds.push(id);
          changedTaskIds.push(id);
        } else if (JSON.stringify(prior) !== JSON.stringify(taskItem)) {
          changedTaskIds.push(id);
          if (prior.status !== "done" && taskItem.status === "done") {
            completedTaskIds.push(id);
          }
        }
      }
      for (const id of previousTasks.keys()) {
        if (!nextTasks.has(id)) {
          changedTaskIds.push(id);
        }
      }
      for (const taskId of completedTaskIds) {
        events.push(
          buildPlanEvent("plan_task_completed", {
            mutationId,
            commandSource,
            planPath,
            planTitle: next.title,
            planStatus: next.status,
            taskId,
            affectedPlanTaskIds: [taskId],
          }),
        );
      }
    } else {
    if (requestedStatus) {
      const validation = canSetPlanStatus(previousStatus, requestedStatus);
      if (!validation.ok) {
        throw new ClawError(validation.code, validation.error);
      }
      next.status = requestedStatus;
    }

    if (input.updates) {
      applyPlanFieldUpdates(next, input.updates);
    }

    applyPlanStatusMetadata(next, previousStatus, next.status);

    if (input.appendTasks?.length) {
      if (isEnd(previous.status) && !requestedStatus) {
        const currentStatus = next.status;
        next.status = "prepare.requirements";
        applyPlanStatusMetadata(next, currentStatus, next.status);
      }
      const currentIds = new Set(next.tasks.map((taskItem) => taskItem.id));
      const appendedTasks = normalizePlanTasks(input.appendTasks, nextAvailableTaskId(next.tasks));
      for (const taskItem of appendedTasks) {
        if (currentIds.has(taskItem.id)) {
          throw new ClawError("PROJECT_CONFIG_INVALID", `Task id ${taskItem.id} already exists in plan.`);
        }
        validatePlanTask(taskItem);
        next.tasks.push(taskItem);
        currentIds.add(taskItem.id);
        appendedTaskIds.push(taskItem.id);
      }
    }

    if (input.removeTaskIds?.length) {
      const removeIds = new Set(input.removeTaskIds);
      for (const taskId of removeIds) {
        if (!next.tasks.some((taskItem) => taskItem.id === taskId)) {
          throw new ClawError("PROJECT_CONFIG_INVALID", `Task id ${taskId} was not found in this plan.`);
        }
        if (input.taskId === taskId) {
          throw new ClawError("PROJECT_CONFIG_INVALID", `Task id ${taskId} cannot be updated and removed in the same plan edit.`);
        }
        changedTaskIds.push(taskId);
      }
      next.tasks = next.tasks.filter((taskItem) => !removeIds.has(taskItem.id));
    }

    next.requirements = normalizePlanRequirements(next.requirements);
    next.tasks = normalizePlanTasks(Array.isArray(next.tasks) ? next.tasks : []);

    const hasTaskMutation = input.taskId !== undefined
      || input.taskStatus !== undefined
      || input.taskChoiceId !== undefined
      || input.taskTitle !== undefined
      || input.taskDetail !== undefined;
    if (hasTaskMutation) {
      if (input.taskId === undefined) {
        throw new ClawError(
          "PROJECT_CONFIG_INVALID",
          "taskId is required when updating a plan task.",
        );
      }
      if (input.taskStatus !== undefined && !isProcess(next.status)) {
        throw new ClawError(
          "TASK_STATUS_FORBIDDEN_IN_NON_ACTIVE_PLAN",
          "Task progress can only be updated while plan.status is process.*. If requirements are already confirmed, move the plan to process.active first.",
          {
            planStatus: next.status,
            suggestedCommand: "claw plan resume",
          },
        );
      }
      const planTask = next.tasks.find((item) => item.id === input.taskId);
      if (!planTask) {
        throw new ClawError("PROJECT_CONFIG_INVALID", `Task id ${input.taskId} was not found in this plan.`);
      }
      const previousTaskStatus = planTask.status;
      if (input.taskTitle !== undefined) {
        planTask.title = input.taskTitle;
      }
      if (input.taskDetail !== undefined) {
        planTask.detail = input.taskDetail;
      }
      if (input.taskStatus !== undefined) {
        validatePlanTaskStatus(input.taskStatus);
        planTask.status = input.taskStatus;
        if (input.taskChoiceId !== undefined) {
          planTask.choiceId = input.taskChoiceId;
        } else if (input.taskStatus !== "done") {
          delete planTask.choiceId;
        }
      } else if (input.taskChoiceId !== undefined) {
        throw new ClawError("PROJECT_CONFIG_INVALID", "taskChoiceId requires taskStatus=done in the same plan edit.");
      }
      validatePlanTask(planTask);
      changedTaskIds.push(planTask.id);
      if (previousTaskStatus !== "done" && planTask.status === "done") {
        completedTaskIds.push(planTask.id);
        events.push(
          buildPlanEvent("plan_task_completed", {
            mutationId,
            commandSource,
            planPath,
            planTitle: next.title,
            planStatus: next.status,
            taskId: planTask.id,
            affectedPlanTaskIds: [planTask.id],
          }),
        );
      }
    }

    if (input.applyPlanStartGuidance) {
      const currentTask = currentPlanTask(previous);
      const startGuidance = currentTask && previous.templateId
        ? getTemplateTaskPlanStartGuidance(
            await resolvePlanWorkflowTemplate(task.project.projectRoot, previous),
            currentTask.id,
          )
        : undefined;
      const taskToComplete = startGuidance?.completeTask
        ? next.tasks.find((taskItem) => taskItem.id === currentTask?.id)
        : undefined;
      if (taskToComplete && taskToComplete.status !== "done") {
        taskToComplete.status = "done";
        changedTaskIds.push(taskToComplete.id);
        completedTaskIds.push(taskToComplete.id);
        events.push(
          buildPlanEvent("plan_task_completed", {
            mutationId,
            commandSource,
            planPath,
            planTitle: next.title,
            planStatus: next.status,
            taskId: taskToComplete.id,
            affectedPlanTaskIds: [taskToComplete.id],
          }),
        );
      }
      if (startGuidance?.status) {
        const validation = canSetPlanStatus(previousStatus, startGuidance.status);
        if (!validation.ok) {
          throw new ClawError(validation.code, validation.error);
        }
        next.status = startGuidance.status;
      }
    }
    }

    await validateDoneTransitions({
      projectRoot: task.project.projectRoot,
      previousPlan: previous,
      nextPlan: next,
    });

    assertSingleTaskActivation(previous, next);
    validatePlanDocument(next);
    // Child response guidance resolves root ownership in every status, not
    // just active. Validate it before committing, in the canonical task scope.
    if (next.parentPlan) {
      resolveThreadGoalPlan({
        cwd: input.cwd,
        taskName: task.taskName,
        taskPath: path.relative(task.project.tasksDir, task.taskDir),
        focusedPlan: next,
        ownerSessionKey: input.ownerSessionKey,
        scope: task.project.scope,
      });
    }
    if (task.project.scope !== "session" && next.knowledgeCapture !== false && next.status === "end.completed" && !next.retrospective?.summary?.trim()) {
      throw new ClawError(
        "RETROSPECTIVE_REQUIRED",
        "end.completed requires retrospective.summary before the plan can be completed.",
      );
    }
    next.updatedAt = new Date().toISOString();

    withFileLock(planPath, () => {
      const current = normalizePlanDocument(readJsonFile<PlanDocument>(planPath));
      if (!plansMatch(current, previous)) {
        throw new ClawError(
          "PLAN_STALE_EDIT",
          `Plan "${planFile}" changed after this edit command read it. Re-run the edit after inspecting the latest plan state.`,
          {
            taskName: task.taskName,
            planFile,
            planPath,
            suggestedCommand: `claw plan show --task-name ${task.taskName}${planFile === "plan.json" ? "" : ` --plan-file ${planFile}`}`,
          },
        );
      }
      Object.assign(execution, { phase: "commit", outcome: "unknown", effect: "unknown" });
      writeJsonFile(planPath, next);
      Object.assign(execution, { phase: "post-commit", outcome: "known", effect: "committed" });
    });
    if (previousStatus !== next.status || input.updates || changedTaskIds.length > 0 || input.appendTasks?.length || input.removeTaskIds?.length || (operationChain?.completedOperations ?? 0) > 0) {
      events.unshift(
        buildPlanEvent("plan_changed", {
          mutationId,
          commandSource,
          planPath,
          planTitle: next.title,
          planStatus: next.status,
          previousStatus,
          ...(changedTaskIds.length > 0 ? { affectedPlanTaskIds: changedTaskIds } : {}),
        }),
      );
    }
    if (previousStatus !== "process.active" && next.status === "process.active") {
      events.push(
        buildPlanEvent("plan_activated", {
          mutationId,
          commandSource,
          planPath,
          planTitle: next.title,
          planStatus: next.status,
          previousStatus,
          ...(changedTaskIds.length > 0 ? { affectedPlanTaskIds: changedTaskIds } : {}),
        }),
      );
    }

    const enteredEndTerminal =
      !isEndTerminal(previousStatus) && isEndTerminal(next.status);
    const endedAt = enteredEndTerminal ? next.completedAt ?? new Date().toISOString() : undefined;
    const completionHooks =
      previousStatus !== "end.completed" && next.status === "end.completed"
        ? buildCompletionHooks({ task, planPath, plan: next })
        : undefined;
    if (completionHooks) {
      events.push(
        buildPlanEvent("plan_completed", {
          mutationId,
          commandSource,
          planPath,
          planTitle: next.title,
          planStatus: next.status,
          previousStatus,
        }),
      );
    }

    let resultPlanFile = planFile;
    let resultPlanPath = planPath;
    let resultPlan = next;

    if (completionHooks?.subplanClosureCandidate && !input.deferSubplanClosure) {
      const resumedParent = await completeSubplanAndResumeParent({
        task,
        ownerSessionKey: input.ownerSessionKey, childPlanFile: planFile, completedChild: next,
        closure: completionHooks.subplanClosureCandidate,
      });
      resultPlanFile = resumedParent.planFile;
      resultPlanPath = resumedParent.planPath;
      resultPlan = resumedParent.plan;
    }

    if (resultPlan.status.startsWith("end.")) {
      unbindSession(task.project, input.ownerSessionKey);
    } else {
      bindSessionToPlan(task.project, input.ownerSessionKey, resultPlanPath);
    }
    let knowledgeFinalizeId: string | undefined;
    if (enteredEndTerminal && isCompletionTerminal(next.status) && endedAt && next.knowledgeCapture) {
      const effectiveConfig = resolvePlanEffectiveConfig(task.project.projectConfig, next);
      const knowledgeEnd = tryEndKnowledgePlan({
        project: task.project,
        sessionId: input.ownerSessionKey,
        endedPlanPath: planPath,
        ...(completionHooks?.subplanClosureCandidate ? { resumedPlanPath: resultPlanPath } : {}),
        endedAt,
        knowledgeCapture: next.knowledgeCapture,
        ...(effectiveConfig?.knowledgeWriter ? { writer: effectiveConfig.knowledgeWriter } : {}),
        ...(isIntegrationHost(input.host) && resolveHostIntegrationProfile(input.host)?.tracksKnowledgeFinalization === true
          ? { host: input.host }
          : {}),
      });
      knowledgeFinalizeId = knowledgeEnd.finalizeId;
    } else if (enteredEndTerminal && next.status === "end.leave" && resultPlan.knowledgeCapture && !isSourceKnowledgeHost(input.host)) {
      // Leaving is best-effort detachment, never a prerequisite for a knowledge write.
      tryLeaveKnowledgePlan({ project: task.project, sessionId: input.ownerSessionKey, leftPlanPath: planPath });
    } else if (!resultPlan.status.startsWith("end.") && resultPlan.knowledgeCapture) {
      const effectiveConfig = resolvePlanEffectiveConfig(task.project.projectConfig, resultPlan);
      tryRegisterKnowledgePlan({
        project: task.project,
        sessionId: input.ownerSessionKey,
        planPath: resultPlanPath,
        knowledgeCapture: resultPlan.knowledgeCapture,
        ...(effectiveConfig?.knowledgeWriter ? { writer: effectiveConfig.knowledgeWriter } : {}),
        ...(isIntegrationHost(input.host) && resolveHostIntegrationProfile(input.host)?.registersKnowledgePlanOnCreation === true
          ? { host: input.host }
          : {}),
      });
    }
    if (input.ownerSessionKey) {
      removeLegacyTaskMeta(task);
    }
    const goalPlan = resolveThreadGoalPlan({
      cwd: input.cwd,
      taskName: task.taskName,
      taskPath: path.relative(task.project.tasksDir, task.taskDir),
      focusedPlan: resultPlan,
      ownerSessionKey: input.ownerSessionKey,
      scope: task.project.scope,
    });
    const focusedProjectConfig = resolvePlanEffectiveConfig(task.project.projectConfig, resultPlan);
    const goalProjectConfig = resolvePlanEffectiveConfig(task.project.projectConfig, goalPlan);

    return {
      taskName: task.taskName,
      planPath: resultPlanPath,
      planFile: resultPlanFile,
      planStatus: resultPlan.status,
      previousPlanStatus: previousStatus,
      emittedEvents: events.map((event) => event.type),
      changedTaskIds,
      appendedTaskIds,
      completedTaskIds,
      ...(completionHooks ? { completionHooks } : {}),
      ...(knowledgeFinalizeId ? { knowledgeFinalizeId } : {}),
      workflowGuidance: completionHooks?.subplanClosureCandidate
        ? appendSubplanReturnGuidance({
            guidance: await buildPlanWorkflowGuidance({
              taskName: task.taskName,
              planFile: resultPlanFile,
              plan: resultPlan,
              commandSource,
              projectRoot: task.project.projectRoot,
              projectConfig: focusedProjectConfig,
              goalPlan,
              goalProjectConfig,
              host: input.host,
            }),
            completedPlanFile: planFile,
            completedPlanTitle: next.title,
            parentTaskId: completionHooks.subplanClosureCandidate.parentTaskId,
            host: input.host,
          })
        : await buildPlanWorkflowGuidance({
        taskName: task.taskName,
        planFile: resultPlanFile,
        plan: resultPlan,
        commandSource,
        projectRoot: task.project.projectRoot,
        projectConfig: focusedProjectConfig,
        goalPlan,
        goalProjectConfig,
        scope: task.project.scope,
        host: input.host,
        ...(completionHooks?.subplanClosureCandidate
          ? {}
          : {
              previousStatus,
              completionHooks,
              changedTaskIds,
              appendedTaskIds,
              completedTaskIds,
            }),
      }),
      previousPlan: previous,
      plan: resultPlan,
      planView: buildPlanViewModel({
        taskName: task.taskName,
        planFile: resultPlanFile,
        plan: resultPlan,
      }),
      events,
      ...(operationChain ? { operationChain } : {}),
    };
  });
}

export function showPlan(input: PlanShowInput): PlanShowResult {
  const resolved = resolveShowPlanTarget(input);
  const plan = normalizePlanDocument(readJsonFile<PlanDocument>(resolved.planPath));
  return {
    taskName: resolved.taskName,
    planPath: resolved.planPath,
    planFile: resolved.planFile,
    ...(resolved.archived ? { archived: true as const } : {}),
    plan,
    planView: buildPlanViewModel({
      taskName: resolved.taskName,
      planFile: resolved.planFile,
      plan,
    }),
    simplePlanView: buildSimplePlanView(plan),
  };
}

function resolveSubplanProject(input: SubplanWriteInput): TaskContext["project"] {
  if (input.scope || !input.ownerSessionKey) {
    return resolveWorkflowProjectContext(input.cwd, input.ownerSessionKey, input.scope);
  }
  const candidates: TaskContext["project"][] = [];
  try { candidates.push(resolveProjectContext(input.cwd)); }
  catch (error) { if (!(error instanceof ClawError) || error.code !== "CLAW_DIR_NOT_FOUND") throw error; }
  const session = resolveSessionWorkflowContext(input.ownerSessionKey, { cwd: input.cwd });
  if (session) candidates.push(session);
  const bound = candidates.filter((project) => resolveSessionBoundPlan(project, input.ownerSessionKey));
  if (bound.length > 1) throw new ClawError("PLAN_TRANSITION_CONFLICT", "Session has bindings in more than one storage scope.");
  if (bound[0]) return bound[0];
  throw new ClawError("CURRENT_PLAN_REQUIRED", "Create or resume a plan before creating a subplan.");
}

export async function createSubplan(input: SubplanWriteInput): Promise<PlanWriteResult & { events: PlanEvent[] }> {
  try { return await createSubplanFromFocus(input); }
  catch (error) { throw withExecutionFailure(error, { operation: "subplan.create", phase: "prepare", outcome: "known", effect: "none" }); }
}

async function createSubplanFromFocus(input: SubplanWriteInput): Promise<PlanWriteResult & { events: PlanEvent[] }> {
  const project = resolveSubplanProject(input);
  const boundPath = resolveSessionBoundPlan(project, input.ownerSessionKey);
  const boundTaskName = boundPath ? path.basename(path.dirname(boundPath)) : undefined;
  if (boundTaskName && input.parentTaskName && input.parentTaskName !== boundTaskName) {
    throw new ClawError("PLAN_FOCUS_CHANGED", "The supplied parent does not match the session's current plan.");
  }
  const parentName = boundTaskName ?? input.parentTaskName;
  if (!parentName || (input.ownerSessionKey && !boundPath)) {
    throw new ClawError("CURRENT_PLAN_REQUIRED", "Create or resume a plan before creating a subplan.");
  }
  const parentTask = resolveTaskContext(project, parentName, input.ownerSessionKey);
  const parentPlanFile = parentTask.activePlan;
  const parentPlanPath = requireInsideTask(parentTask, parentPlanFile);
  const parentPlan = normalizePlanDocument(readJsonFile<PlanDocument>(parentPlanPath));
  const focusedTask = currentPlanTask(parentPlan);
  const parentTaskId = input.parentTaskId ?? focusedTask?.id;
  if (boundPath && input.parentTaskId !== undefined && focusedTask?.id !== input.parentTaskId) {
    throw new ClawError("PLAN_FOCUS_CHANGED", "The supplied task is not the session's current task.");
  }
  const parentPlanTask = parentPlan.tasks.find((task) => task.id === parentTaskId);
  if (!parentPlanTask) {
    throw new ClawError(
      "PROJECT_CONFIG_INVALID",
      parentTaskId === undefined ? "The current plan has no unfinished task to expand."
        : `Parent task id ${parentTaskId} does not exist in ${parentPlanFile}.`,
      {
        taskName: parentTask.taskName,
        planFile: parentPlanFile,
        parentTaskId: input.parentTaskId,
      },
    );
  }

  const subplanTitle = parentPlanTask.title;
  const derivedPlanFile = normalizePlanFile(`${slugFromFilePath(subplanTitle)}.json`);
  const derivedGoalText = parentPlanTask.detail?.trim()
    ? `${parentPlanTask.title}: ${parentPlanTask.detail}`
    : parentPlanTask.title;

  return writePlan({
    cwd: input.cwd,
    taskName: parentTask.taskName,
    filePath: derivedPlanFile,
    title: subplanTitle,
    goalText: derivedGoalText,
    templateName: input.templateName,
    templateFile: input.templateFile,
    forcePlanning: true,
    parentTaskId: parentPlanTask.id,
    parentPlanFile,
    deferParentMutation: input.deferParentMutation,
    commitSubplan: input.commitSubplan ?? (input.ownerSessionKey ? async (prepared) => {
      await commitSubplanCreation({ project: prepared.task.project, sessionKey: input.ownerSessionKey!,
        bindingSessionKey: input.ownerSessionKey!,
        parentPlan: createPlanRef(prepared.task.project, prepared.task.taskName, parentPlanFile, prepared.task.taskDir),
        parentBefore: prepared.parentBefore,
        childPlan: createPlanRef(prepared.task.project, prepared.task.taskName, prepared.planFile, prepared.task.taskDir),
        childContent: prepared.plan,
      });
    } : undefined),
    ownerSessionKey: input.ownerSessionKey,
    scope: parentTask.project.scope,
    knowledgeCapture: parentPlan.knowledgeCapture,
    host: input.host,
  });
}

export function normalizePlanStatus(status: unknown): PlanStatus | null {
  if (typeof status !== "string") {
    return null;
  }
  if ((PLAN_STATUSES as string[]).includes(status)) {
    return status as PlanStatus;
  }
  if (Object.prototype.hasOwnProperty.call(LEGACY_PLAN_STATUS_MAP, status)) {
    return LEGACY_PLAN_STATUS_MAP[status as LegacyPlanStatus];
  }
  return null;
}

function normalizePlanDocument(plan: PlanDocument, fallbackStatus?: PlanStatus): PlanDocument {
  const effectiveStatus = normalizePlanStatus(plan.status) ?? fallbackStatus;
  if (!effectiveStatus) {
    throw new ClawError("PLAN_STATUS_INVALID", `Unsupported plan status "${String(plan.status)}".`);
  }
  const rawTasks = Array.isArray(plan.tasks) ? plan.tasks : [];
  const normalized: PlanDocument = {
    ...plan,
    status: effectiveStatus,
    goal: { text: plan.goal?.text ?? "" },
    knowledgeCapture: plan.knowledgeCapture !== false,
    requirements: normalizePlanRequirements(plan.requirements),
    tasks: normalizePlanTasks(rawTasks),
  };
  validatePlanDocument(normalized);
  return normalized;
}

function normalizePlanRequirements(requirements: PlanDocument["requirements"]): PlanRequirements {
  return {
    summary: requirements?.summary ?? "",
    openQuestions: Array.isArray(requirements?.openQuestions) ? requirements.openQuestions : [],
    acceptanceCriteria: Array.isArray(requirements?.acceptanceCriteria) ? requirements.acceptanceCriteria : [],
  };
}

function plansMatch(left: PlanDocument, right: PlanDocument): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

function normalizePlanTasks(tasks: PlanTask[], startId = 1): PlanTask[] {
  const explicitIds = tasks
    .map((task) => task.id)
    .filter((id): id is number => Number.isInteger(id));
  const usedIds = new Set<number>(explicitIds);
  let nextId = explicitIds.length > 0 ? Math.max(startId, Math.max(...explicitIds) + 1) : startId;

  return tasks.map((task) => {
    const normalizedId = Number.isInteger(task.id) ? task.id : reserveNextTaskId(usedIds, nextId);
    usedIds.add(normalizedId);
    nextId = normalizedId + 1;
    return normalizePlanTask(task, normalizedId);
  });
}

function reserveNextTaskId(usedIds: Set<number>, candidate: number): number {
  let next = candidate;
  while (usedIds.has(next)) {
    next += 1;
  }
  return next;
}

function nextAvailableTaskId(tasks: PlanTask[]): number {
  const explicitIds = tasks
    .map((task) => task.id)
    .filter((id): id is number => Number.isInteger(id));
  return explicitIds.length > 0 ? Math.max(...explicitIds) + 1 : 1;
}

function normalizePlanTask(task: PlanTask, fallbackId?: number): PlanTask {
  const normalizedTask: PlanTask = {
    ...task,
    id: Number.isInteger(task.id) ? task.id : fallbackId ?? task.id,
    status: task.status ?? "pending",
  };
  validatePlanTask(normalizedTask);
  return normalizedTask;
}

function validatePlanDocument(plan: PlanDocument): void {
  if (!plan.title?.trim()) {
    throw new ClawError("PROJECT_CONFIG_INVALID", "Plan title is required.");
  }
  const goalText = typeof plan.goal?.text === "string" ? plan.goal.text.trim() : "";
  if (!goalText && plan.status !== "prepare.requirements") {
    throw new ClawError("PROJECT_CONFIG_INVALID", "Plan goal.text is required before the plan can leave prepare.requirements.");
  }
  if (plan.requirements) {
    if (!Array.isArray(plan.requirements.openQuestions) || !Array.isArray(plan.requirements.acceptanceCriteria)) {
      throw new ClawError("PROJECT_CONFIG_INVALID", "Plan requirements must use string arrays for openQuestions and acceptanceCriteria.");
    }
  }
  for (const task of plan.tasks) {
    validatePlanTask(task);
  }
}

function validatePlanTask(task: PlanTask): void {
  if (!Number.isInteger(task.id)) {
    throw new ClawError("PROJECT_CONFIG_INVALID", "Plan task id must be an integer.");
  }
  if (!task.title?.trim()) {
    throw new ClawError("PROJECT_CONFIG_INVALID", `Plan task ${task.id} is missing title.`);
  }
  validatePlanTaskStatus(task.status);
  if (task.choiceId !== undefined) {
    if (typeof task.choiceId !== "string" || !task.choiceId.trim()) {
      throw new ClawError("PROJECT_CONFIG_INVALID", `Plan task ${task.id} has an invalid choiceId.`);
    }
    if (task.status !== "done") {
      throw new ClawError("PROJECT_CONFIG_INVALID", `Plan task ${task.id} can only use choiceId when status is done.`);
    }
  }
}

function validatePlanTaskStatus(status: string): void {
  if (!(PLAN_TASK_STATUSES as string[]).includes(status)) {
    throw new ClawError(
      "PROJECT_CONFIG_INVALID",
      `Unsupported plan task status "${status}". Canonical values are pending, in_progress, subagent_running, done, blocked.`,
    );
  }
}

async function applyPlanMutationOperations(input: {
  projectRoot: string;
  scope?: "project" | "session";
  initialPlan: PlanDocument;
  operations: PlanMutationOperation[];
}): Promise<{ plan: PlanDocument; result: PlanMutationChainResult }> {
  let current = structuredClone(input.initialPlan);
  let completedOperations = 0;
  let failedOperation: PlanMutationChainResult["failedOperation"];

  for (let index = 0; index < input.operations.length; index += 1) {
    const operation = input.operations[index]!;
    const candidate = structuredClone(current);
    try {
      switch (operation.type) {
        case "plan.update":
          applyPlanFieldUpdates(candidate, operation.updates);
          break;
        case "plan.status": {
          const status = normalizePlanStatus(operation.status);
          if (!status) {
            throw new ClawError("PROJECT_CONFIG_INVALID", `Unsupported plan status "${operation.status}".`);
          }
          const validation = canSetPlanStatus(current.status, status);
          if (!validation.ok) {
            throw new ClawError(validation.code, validation.error);
          }
          candidate.status = status;
          applyPlanStatusMetadata(candidate, current.status, status);
          break;
        }
        case "task.add": {
          if (isEnd(current.status)) {
            candidate.status = "prepare.requirements";
            applyPlanStatusMetadata(candidate, current.status, candidate.status);
          }
          const [task] = normalizePlanTasks([{
            title: operation.title,
            ...(operation.detail !== undefined ? { detail: operation.detail } : {}),
            status: "pending",
          } as PlanTask], nextAvailableTaskId(candidate.tasks));
          validatePlanTask(task!);
          candidate.tasks.push(task!);
          break;
        }
        case "task.edit": {
          if (operation.status !== undefined && !isProcess(candidate.status)) {
            throw new ClawError(
              "TASK_STATUS_FORBIDDEN_IN_NON_ACTIVE_PLAN",
              "Task progress can only be updated while plan.status is process.*. If requirements are already confirmed, move the plan to process.active first.",
              { planStatus: candidate.status, suggestedCommand: "claw plan resume" },
            );
          }
          const task = candidate.tasks.find((item) => item.id === operation.id);
          if (!task) {
            throw new ClawError("PROJECT_CONFIG_INVALID", `Task id ${operation.id} was not found in this plan.`);
          }
          if (operation.title !== undefined) task.title = operation.title;
          if (operation.detail !== undefined) task.detail = operation.detail;
          if (operation.status !== undefined) {
            validatePlanTaskStatus(operation.status);
            task.status = operation.status;
            if (operation.choiceId !== undefined) {
              task.choiceId = operation.choiceId;
            } else if (operation.status !== "done") {
              delete task.choiceId;
            }
          } else if (operation.choiceId !== undefined) {
            throw new ClawError("PROJECT_CONFIG_INVALID", "taskChoiceId requires taskStatus=done in the same task edit group.");
          }
          validatePlanTask(task);
          break;
        }
        case "task.remove": {
          const taskIndex = candidate.tasks.findIndex((item) => item.id === operation.id);
          if (taskIndex < 0) {
            throw new ClawError("PROJECT_CONFIG_INVALID", `Task id ${operation.id} was not found in this plan.`);
          }
          candidate.tasks.splice(taskIndex, 1);
          break;
        }
      }
      candidate.requirements = normalizePlanRequirements(candidate.requirements);
      candidate.tasks = normalizePlanTasks(candidate.tasks);
      await validateDoneTransitions({
        projectRoot: input.projectRoot,
        previousPlan: current,
        nextPlan: candidate,
      });
      assertSingleTaskActivation(current, candidate);
      validatePlanDocument(candidate);
      if (input.scope !== "session" && candidate.knowledgeCapture !== false && candidate.status === "end.completed" && !candidate.retrospective?.summary?.trim()) {
        throw new ClawError("RETROSPECTIVE_REQUIRED", "end.completed requires retrospective.summary before the plan can be completed.");
      }
      current = candidate;
      completedOperations += 1;
    } catch (error) {
      const clawError = error instanceof ClawError
        ? error
        : new ClawError("PROJECT_CONFIG_INVALID", error instanceof Error ? error.message : String(error));
      failedOperation = {
        index,
        type: operation.type,
        error: {
          code: clawError.code,
          message: clawError.message,
          ...(clawError.details ? { details: clawError.details } : {}),
        },
      };
      break;
    }
  }

  return {
    plan: current,
    result: {
      status: failedOperation ? "partial" : "completed",
      completedOperations,
      remainingOperations: input.operations.length - completedOperations - (failedOperation ? 1 : 0),
      ...(failedOperation ? { failedOperation } : {}),
    },
  };
}

function applyPlanFieldUpdates(target: PlanDocument, updates: NonNullable<PlanEditInput["updates"]>): void {
  if (updates.goalText !== undefined) {
    target.goal.text = updates.goalText;
  }
  if (
    updates.requirementsSummary !== undefined
    || updates.openQuestions?.length
    || updates.removeOpenQuestions?.length
    || updates.acceptanceCriteria?.length
    || updates.removeAcceptanceCriteria?.length
  ) {
    target.requirements = normalizePlanRequirements(target.requirements);
    if (updates.requirementsSummary !== undefined) {
      target.requirements.summary = updates.requirementsSummary;
    }
    if (updates.openQuestions?.length) {
      target.requirements.openQuestions.push(...updates.openQuestions);
    }
    if (updates.removeOpenQuestions?.length) {
      target.requirements.openQuestions = removeRequiredStrings(
        target.requirements.openQuestions,
        updates.removeOpenQuestions,
        "open question",
      );
    }
    if (updates.acceptanceCriteria?.length) {
      target.requirements.acceptanceCriteria.push(...updates.acceptanceCriteria);
    }
    if (updates.removeAcceptanceCriteria?.length) {
      target.requirements.acceptanceCriteria = removeRequiredStrings(
        target.requirements.acceptanceCriteria,
        updates.removeAcceptanceCriteria,
        "acceptance criterion",
      );
    }
  }
  if (updates.planSummary !== undefined) {
    target.summary = updates.planSummary;
  }
  if (updates.rules?.length) {
    target.rules = [...(target.rules ?? []), ...updates.rules];
  }
  if (updates.removeRules?.length) {
    target.rules = removeRequiredStrings(target.rules ?? [], updates.removeRules, "rule");
  }
  if (updates.keyDecisions?.length) {
    target.keyDecisions = [...(target.keyDecisions ?? []), ...updates.keyDecisions];
  }
  if (updates.removeKeyDecisions?.length) {
    target.keyDecisions = removeRequiredStrings(target.keyDecisions ?? [], updates.removeKeyDecisions, "key decision");
  }
  if (updates.references?.length) {
    target.references = [...(target.references ?? []), ...updates.references];
  }
  if (updates.removeReferencePaths?.length) {
    const currentReferences = target.references ?? [];
    const retainedPaths = removeRequiredStrings(
      currentReferences.map((item) => item.path),
      updates.removeReferencePaths,
      "reference path",
    );
    const retained = new Set(retainedPaths);
    target.references = currentReferences.filter((item) => retained.has(item.path));
  }
  if (
    updates.retrospectiveSummary !== undefined
    || updates.whatWorked?.length
    || updates.issues?.length
    || updates.followUps?.length
  ) {
    target.retrospective = target.retrospective ?? { summary: "" };
    if (updates.retrospectiveSummary !== undefined) {
      target.retrospective.summary = updates.retrospectiveSummary;
    }
    if (updates.whatWorked?.length) {
      target.retrospective.whatWorked = [...(target.retrospective.whatWorked ?? []), ...updates.whatWorked];
    }
    if (updates.issues?.length) {
      target.retrospective.issues = [...(target.retrospective.issues ?? []), ...updates.issues];
    }
    if (updates.followUps?.length) {
      target.retrospective.followUps = [...(target.retrospective.followUps ?? []), ...updates.followUps];
    }
  }
}

function removeRequiredStrings(current: string[], requested: string[], label: string): string[] {
  const requestedValues = [...new Set(requested)];
  // Removing an already absent prose value is an idempotent success, not a permission failure.
  const removed = new Set(requestedValues);
  return current.filter((value) => !removed.has(value));
}

async function createSeedPlan(
  projectRoot: string,
  projectConfig: TaskContext["project"]["projectConfig"] | null,
  templateName: string | undefined,
  templateFile: string | undefined,
  taskName: string,
  title?: string,
  goalText?: string,
  status: PlanStatus = "prepare.requirements",
  forcePlanning = false,
  host?: string,
  templateProjectRoot?: string,
  publicCreation = false,
  explicitTasks?: Array<{ title: string; detail?: string }>,
): Promise<PlanDocument> {
  const effectiveTemplateName = templateFile
    ? undefined
    : templateName?.trim() || projectConfig?.defaultPlanTemplate?.trim() || defaultPlanTemplateName();
  const configFallback = resolvePlanEffectiveConfig(projectConfig, { configOverride: undefined });
  const template = await resolveSeedPlanTemplate({
    projectRoot: templateProjectRoot ?? projectRoot,
    templateName: effectiveTemplateName,
    templateFile,
    moduleOptions: {
      ...(configFallback?.knowledgeWriter ? { knowledgeWriter: configFallback.knowledgeWriter } : {}),
    },
  });
  if (publicCreation) assertCurrentTemplateCreation(template);
  const effectiveConfig = resolvePlanEffectiveConfig(projectConfig, {
    configOverride: template.configOverride,
  });
  const planningEnabled = forcePlanning || template.source === "project" || template.id !== "default" || effectiveConfig?.planning !== false; // Explicit workflow tasks are never erased by a global planning preference.
  const planningSkill = effectiveConfig?.externalPlanningSkill?.trim() || builtInSkillName("planning", host);
  if (explicitTasks?.length) {
    // An explicit action request owns its tasks; no planning meta task is injected.
    return {
      title: title ?? taskName,
      knowledgeCapture: template.knowledgeCapture ?? true,
      templateId: template.id,
      templateGuidance: {},
      ...(template.templatePath ? { templateFile: template.templatePath } : {}),
      ...(template.configOverride ? { configOverride: template.configOverride } : {}),
      status,
      goal: { text: goalText ?? title ?? taskName },
      requirements: { summary: "", openQuestions: [], acceptanceCriteria: [] },
      tasks: explicitTasks.map((taskItem, index) => ({ id: index + 1, title: taskItem.title,
        ...(taskItem.detail ? { detail: taskItem.detail } : {}), status: "pending" as const })),
      references: [],
      rules: [],
      keyDecisions: [],
      retrospective: { summary: "" },
    };
  }
  // Lightweight defaults may omit planning; an explicitly selected workflow
  // owns its tasks and lifecycle contract, including internal finalizers.
  if (!planningEnabled && !templateName?.trim() && !templateFile?.trim()
    && template.source === "builtin" && template.id === defaultPlanTemplateName()) {
    return {
      title: title ?? taskName,
      knowledgeCapture: template.knowledgeCapture ?? true,
      templateId: template.id,
      templateGuidance: {},
      ...(template.templatePath ? { templateFile: template.templatePath } : {}),
      ...(template.configOverride ? { configOverride: template.configOverride } : {}),
      status: "process.active",
      goal: {
        text: goalText ?? title ?? taskName,
      },
      requirements: {
        summary: "",
        openQuestions: [],
        acceptanceCriteria: [],
      },
      tasks: [
        {
          id: 1,
          title: goalText ?? title ?? taskName,
          status: "pending",
        },
      ],
      references: [],
      rules: [],
      keyDecisions: [],
      retrospective: {
        summary: "",
      },
    };
  }

  const effectiveTitle = title ?? template.title ?? taskName;
  const effectiveGoalText = goalText ?? (template.goal?.text?.trim() || effectiveTitle);
  const compiledTasks = template.tasks.map((taskItem) => ({
    id: taskItem.id,
    title: renderSeedTemplateText(taskItem.title, { planningSkill }),
    ...(taskItem.detail || taskItem.goalModeDetail
      ? {
          detail: buildCompiledTaskDetail({
            baseDetail: taskItem.detail,
            goalModeDetail: taskItem.goalModeDetail,
            host,
            goalModeEnabled: effectiveConfig?.goalMode !== false,
            planGoal: effectiveGoalText,
            planningSkill,
          }),
        }
      : {}),
    status: taskItem.status,
    ...(taskItem.execution ? { execution: taskItem.execution } : {}),
    ...(taskItem.sessionKey ? { sessionKey: taskItem.sessionKey } : {}),
  }));

  return {
    title: effectiveTitle,
    knowledgeCapture: template.knowledgeCapture ?? true,
    templateId: template.id,
    templateGuidance: Object.fromEntries(template.tasks.filter(task => task.guidance).map(task => [String(task.id), structuredClone(task.guidance!)])),
    ...(template.templatePath ? { templateFile: template.templatePath } : {}),
    ...(template.configOverride ? { configOverride: template.configOverride } : {}),
    status: template.status ?? status,
    goal: {
      text: effectiveGoalText,
    },
    requirements: template.requirements ?? {
      summary: "",
      openQuestions: [],
      acceptanceCriteria: [],
    },
    tasks: compiledTasks,
    references: template.references ?? [],
    rules: template.rules ?? [],
    keyDecisions: template.keyDecisions ?? [],
    retrospective: template.retrospective ?? {
      summary: "",
    },
  };
}

async function validateDoneTransitions(params: {
  projectRoot: string;
  previousPlan: PlanDocument;
  nextPlan: PlanDocument;
}): Promise<void> {
  const { projectRoot, previousPlan, nextPlan } = params;
  const previousTasks = new Map(previousPlan.tasks.map((task) => [task.id, task]));
  const doneTransitions = nextPlan.tasks.filter((task) => task.status === "done" && previousTasks.get(task.id)?.status !== "done");
  // Text/reference corrections must not depend on the continued availability of a source template.
  if (!doneTransitions.length || !nextPlan.templateId?.trim()) {
    return;
  }

  const template = await resolvePlanWorkflowTemplate(projectRoot, nextPlan);
  let routedTaskId: number | undefined;

  for (const task of doneTransitions) {
    const previousTask = previousTasks.get(task.id);
    const choices = getTemplateTaskDoneChoices(template, task.id);
    const availableChoices = choices ? Object.keys(choices) : [];
    const isDoneTransition = previousTask?.status !== "done" && task.status === "done";
    if (isDoneTransition) {
      routedTaskId = getTemplateTaskDoneGuidanceRoute(template, task.id, task.choiceId)?.nextTaskId;
    }

    if (isDoneTransition && choices && !task.choiceId) {
      throw new ClawError(
        "PROJECT_CONFIG_INVALID",
        `Task ${task.id} requires --choice because this template defines onDone choices. Run claw task done --id ${task.id} --choice <choice>, using one of: ${availableChoices.join(", ")}.`,
        {
          taskId: task.id,
          availableChoices,
        },
      );
    }
    if (task.choiceId && !choices) {
      throw new ClawError("PROJECT_CONFIG_INVALID", `Task ${task.id} does not define onDone choices, so --choice is not allowed.`, {
        taskId: task.id,
      });
    }
    if (task.choiceId && choices && !Object.prototype.hasOwnProperty.call(choices, task.choiceId)) {
      throw new ClawError(
        "PROJECT_CONFIG_INVALID",
        `Task ${task.id} received invalid --choice "${task.choiceId}". Expected one of: ${availableChoices.join(", ")}.`,
        {
          taskId: task.id,
          choiceId: task.choiceId,
          availableChoices,
        },
      );
    }
  }

  // A template route is workflow state, not a one-response UI hint. Persist
  // the selected task using the existing status field so recovery and implicit
  // subplan creation see the same focus without another task registry.
  if (routedTaskId !== undefined) {
    const target = nextPlan.tasks.find((task) => task.id === routedTaskId);
    if (!target) throw new ClawError("PROJECT_CONFIG_INVALID", `Template route task ${routedTaskId} does not exist.`);
    if (target.status === "done") {
      if (previousTasks.get(target.id)?.status === "done") {
        throw new ClawError("PROJECT_CONFIG_INVALID", `Template route task ${routedTaskId} is already done.`);
      }
      return; // A batch already completed this intermediate route.
    }
    const current = currentPlanTask(nextPlan);
    if (!current || current.id === target.id || current.status === "pending" || current.status === "blocked") {
      if (target.status === "pending") target.status = "in_progress";
    }
  }
}

function defaultPlanTemplateName(): string {
  return "default";
}

function buildActivationTaskDetail(params: {
  baseDetail: string;
  goalModeDetail: string;
  host?: string;
  goalModeEnabled: boolean;
  planGoal: string;
}): string {
  const { baseDetail, goalModeDetail, host, goalModeEnabled, planGoal } = params;
  if (!goalModeEnabled || host === "codex") {
    return baseDetail;
  }
  if (resolveHostIntegrationProfile(host)?.usesGoalObjectiveInTaskDetail === false) {
    return `${baseDetail} ${goalModeDetail}`;
  }
  const normalizedGoalModeDetail = goalModeDetail.endsWith(".")
    ? goalModeDetail.slice(0, -1)
    : goalModeDetail;
  return `${baseDetail} ${normalizedGoalModeDetail} and use \`${buildGoalModeObjective(planGoal)}\` as the goal objective.`;
}

function buildCompiledTaskDetail(params: {
  baseDetail?: string;
  goalModeDetail?: string;
  host?: string;
  goalModeEnabled: boolean;
  planGoal: string;
  planningSkill: string;
}): string | undefined {
  const renderedBase = params.baseDetail ? renderSeedTemplateText(params.baseDetail, { planningSkill: params.planningSkill }) : "";
  if (!params.goalModeDetail) {
    return renderedBase || undefined;
  }
  return buildActivationTaskDetail({
    baseDetail: renderedBase,
    goalModeDetail: params.goalModeDetail,
    host: params.host,
    goalModeEnabled: params.goalModeEnabled,
    planGoal: params.planGoal,
  });
}

function deriveTaskName(input: PlanWriteInput): string {
  if (input.taskName?.trim()) {
    return resolveTaskName(input.taskName);
  }
  if (input.title?.trim()) {
    return resolveTaskName(input.title);
  }
  if (input.filePath?.trim()) {
    const derived = slugFromFilePath(input.filePath);
    if (derived) {
      return derived;
    }
  }
  throw new ClawError("TASK_NAME_INVALID", "plan create requires a title or a filePath that can derive a task name.");
}

function derivePlanFile(task: TaskContext, filePath?: string, parentTaskId?: number): string {
  const normalized = normalizePlanFile(filePath);
  if (parentTaskId !== undefined) {
    const baseName = path.posix.basename(normalized);
    return normalizePlanFile(baseName);
  }
  if (normalized === "plan.json") {
    return normalized;
  }
  const inside = ensureInsideDir(task.taskDir, normalized);
  if (!inside) {
    throw new ClawError("ACTIVE_PLAN_INVALID", `Plan file "${normalized}" escapes the task directory.`);
  }
  return normalized;
}

function requireInsideTask(task: TaskContext, relativePlan: string): string {
  const resolved = ensureInsideDir(task.taskDir, relativePlan);
  if (!resolved) {
    throw new ClawError("ACTIVE_PLAN_INVALID", `Plan file "${relativePlan}" escapes the task directory.`);
  }
  return resolved;
}

function resolveShowPlanTarget(input: PlanShowInput): {
  taskName: string;
  planFile: string;
  planPath: string;
  archived: boolean;
} {
  const project = resolveWorkflowProjectContext(input.cwd, input.ownerSessionKey, input.scope);
  try {
    const task = resolveTaskContext(project, input.taskName, input.ownerSessionKey, input.taskPath);
    // An explicit named show retains its root-plan default; the session owner
    // supplies planFile when showing its current child. Binding only selects
    // the exact container here, not a different public show target.
    const planFile = normalizePlanFile(input.planFile ?? task.legacyMeta?.activePlan ?? "plan.json");
    const planPath = requireInsideTask(task, planFile);
    if (!fs.existsSync(planPath)) {
      throw new ClawError("PLAN_NOT_FOUND", `Plan "${planFile}" does not exist for task "${task.taskName}".`, {
        taskName: task.taskName,
        planFile,
      });
    }
    return {
      taskName: task.taskName,
      planFile,
      planPath,
      archived: false,
    };
  } catch (error) {
    if (!(error instanceof ClawError) || error.code !== "TASK_NOT_FOUND") {
      throw error;
    }
  }

  if (project.scope === "session") {
    throw new ClawError("TASK_NOT_FOUND", `Task "${input.taskName}" does not exist.`, { taskName: input.taskName });
  }
  const archiveRoot = path.join(project.clawDir, "archive", "tasks");
  const archivedTaskDir = listTaskDirectories({ tasksDir: archiveRoot } as typeof project)
    .filter((task) => task.taskName === input.taskName)
    .sort((left, right) => left.relativePath.localeCompare(right.relativePath))
    .at(-1)?.taskDir;
  if (!archivedTaskDir) {
    throw new ClawError("TASK_NOT_FOUND", `Task "${input.taskName}" does not exist.`, { taskName: input.taskName });
  }
  const archivedMetaPath = path.join(archivedTaskDir, "meta.json");
  const archivedRootPlanPath = path.join(archivedTaskDir, "plan.json");
  if (!fs.existsSync(archivedRootPlanPath) && !fs.existsSync(archivedMetaPath)) {
    throw new ClawError("TASK_NOT_FOUND", `Task "${input.taskName}" does not exist.`, { taskName: input.taskName });
  }

  const archivedMeta = fs.existsSync(archivedMetaPath) ? readJsonFile<{ activePlan?: string }>(archivedMetaPath) : undefined;
  const planFile = normalizePlanFile(input.planFile ?? archivedMeta?.activePlan ?? "plan.json");
  const planPath = ensureInsideDir(archivedTaskDir, planFile);
  if (!planPath) {
    throw new ClawError("ACTIVE_PLAN_INVALID", `Plan file "${planFile}" escapes the archived task directory.`, {
      taskName: input.taskName,
      planFile,
    });
  }
  if (!fs.existsSync(planPath)) {
    throw new ClawError("PLAN_NOT_FOUND", `Plan "${planFile}" does not exist for archived task "${input.taskName}".`, {
      taskName: input.taskName,
      planFile,
    });
  }

  return {
    taskName: input.taskName,
    planFile,
    planPath,
    archived: true,
  };
}

function canSetPlanStatus(
  from: PlanStatus | undefined,
  to: PlanStatus,
): { ok: true } | { ok: false; code: "PLAN_STATUS_NOT_SETTABLE" | "PLAN_STATUS_TRANSITION_FORBIDDEN"; error: string } {
  if (to === "prepare.review") {
    return {
      ok: false,
      code: "PLAN_STATUS_NOT_SETTABLE",
      error:
        "planStatus=prepare.review is an internal review gate and cannot be set directly. Revise the plan content, then set process.active/process.wait/process.discussing, or set process.active to reopen an ended plan.",
    };
  }
  if (!from) {
    return { ok: true };
  }
  if (isPrepare(from) && isEnd(to)) {
    return { ok: true };
  }
  if (isPrepare(from) && isProcess(to)) {
    return { ok: true };
  }
  if (isPrepare(from) && isPrepare(to)) {
    return { ok: true };
  }
  if (isProcess(from) && isProcess(to)) {
    return { ok: true };
  }
  if (isProcess(from) && isEnd(to)) {
    return { ok: true };
  }
  if (isProcess(from) && isPrepare(to)) {
    return {
      ok: false,
      code: "PLAN_STATUS_TRANSITION_FORBIDDEN",
      error:
        "Cannot move from process.* back to prepare.* with plan_edit. Keep editing the plan content or move to an end.* status if execution should stop.",
    };
  }
  if (isEnd(from) && to === "prepare.requirements") {
    return { ok: true };
  }
  if (from === "end.leave" && to === "process.active") {
    return { ok: true };
  }
  if (isEnd(from) && isProcess(to)) {
    // Setting a process status on a canonical ended plan is the reopen intent.
    // The former intermediate prepare.requirements step added no validation.
    return { ok: true };
  }
  if (isEnd(from) && isEnd(to)) {
    return { ok: true };
  }
  return { ok: true };
}

function isPrepare(status: PlanStatus): boolean {
  return status.startsWith("prepare.");
}

function isProcess(status: PlanStatus): boolean {
  return isProcessStatus(status);
}

function isEnd(status: PlanStatus): boolean {
  return status.startsWith("end.");
}

export function isFocusLeave(status: PlanStatus): boolean {
  return status === "end.leave";
}

export function isEndTerminal(status: PlanStatus): boolean {
  return status.startsWith("end.");
}

export function isCompletionTerminal(status: PlanStatus): boolean {
  return status === "end.completed" || status === "end.closed";
}

function applyPlanStatusMetadata(
  target: PlanDocument,
  previousStatus: PlanStatus,
  nextStatus: PlanStatus,
): void {
  if (previousStatus !== "end.completed" && nextStatus === "end.completed") {
    target.completedAt = new Date().toISOString();
  } else if (isCompletionTerminal(previousStatus) && !isCompletionTerminal(nextStatus)) {
    delete target.completedAt;
  }

  if (nextStatus === "end.leave") {
    delete target.completedAt;
    target.leaveReason ??= "manual_leave";
    return;
  }

  if (nextStatus === "process.active" || isCompletionTerminal(nextStatus) || isPrepare(nextStatus)) {
    delete target.leaveReason;
  }
}

function taskMetaStatusForPlanStatus(status: PlanStatus): "active" | "completed" | "paused" {
  if (status === "end.completed") {
    return "completed";
  }
  if (status === "process.wait" || status === "process.discussing" || status === "end.closed" || status === "end.leave") {
    return "paused";
  }
  return "active";
}

function mergeStringLists(parentItems?: string[], childItems?: string[]): string[] | undefined {
  if (!parentItems?.length && !childItems?.length) {
    return undefined;
  }
  return [...new Set([...(parentItems ?? []), ...(childItems ?? [])])];
}

function mergeReferences(parentReferences?: PlanDocument["references"], childReferences?: PlanDocument["references"]) {
  if (!parentReferences?.length && !childReferences?.length) {
    return undefined;
  }
  const merged = new Map<string, { why: string; path: string }>();
  for (const reference of [...(parentReferences ?? []), ...(childReferences ?? [])]) {
    merged.set(`${reference.path}::${reference.why}`, reference);
  }
  return [...merged.values()];
}

function resolveSubplanContext(task: TaskContext, parentTaskId: number, parentPlanFile?: string): {
  parentPlanFile: string;
  parentPlanPath: string;
  parentPlan: PlanDocument;
  parentTask: PlanTask;
} {
  const resolvedParentPlanFile = normalizePlanFile(parentPlanFile ?? task.activePlan);
  const parentPlanPath = requireInsideTask(task, resolvedParentPlanFile);
  const parentPlan = normalizePlanDocument(readJsonFile<PlanDocument>(parentPlanPath));
  const parentTask = parentPlan.tasks.find((item) => item.id === parentTaskId);
  if (!parentTask) {
    throw new ClawError(
      "PROJECT_CONFIG_INVALID",
      `subplan_parent_task_not_found: parent PlanTask ${parentTaskId} does not exist in the active plan.`,
    );
  }
  return {
    parentPlanFile: resolvedParentPlanFile,
    parentPlanPath,
    parentPlan,
    parentTask,
  };
}

async function completeSubplanAndResumeParent(params: {
  task: TaskContext;
  ownerSessionKey?: string;
  childPlanFile: string;
  completedChild: PlanDocument;
  closure: {
    parentPlan: string;
    parentTaskId: number;
  };
}): Promise<{
  planFile: string;
  planPath: string;
  plan: PlanDocument;
}> {
  const parentPlanFile = normalizePlanFile(params.closure.parentPlan);
  const parentPlanPath = requireInsideTask(params.task, parentPlanFile);
  const parentPlan = normalizePlanDocument(readJsonFile<PlanDocument>(parentPlanPath));
  const parentTask = parentPlan.tasks.find((item) => item.id === params.closure.parentTaskId);
  if (!parentTask) {
    throw new ClawError(
      "PROJECT_CONFIG_INVALID",
      `subplan_parent_task_not_found: parent PlanTask ${params.closure.parentTaskId} does not exist in ${parentPlanFile}.`,
    );
  }

  if (params.ownerSessionKey) {
    const project = params.task.project;
    const store = new ProjectFocusSessionStore(project);
    const focused = readFocusedPlan(project, params.ownerSessionKey, store);
    if (focused) {
      if (focused.planFile !== params.childPlanFile) throw new ClawError("PLAN_FOCUS_CHANGED", "Focus changed before parent restoration.");
      await completeSubplanAndRestoreParent({ project, sessionKey: params.ownerSessionKey,
        bindingSessionKey: params.ownerSessionKey,
        childPlan: createPlanRef(project, params.task.taskName, params.childPlanFile, params.task.taskDir),
        completedChild: params.completedChild,
        parentPlan: createPlanRef(project, params.task.taskName, parentPlanFile, params.task.taskDir),
        parentTaskId: params.closure.parentTaskId, sessionStore: store,
      });
      return { planFile: parentPlanFile, planPath: parentPlanPath, plan: readJsonFile<PlanDocument>(parentPlanPath) };
    }
  }
  parentPlan.status = "process.active";
  delete parentPlan.leaveReason;
  parentTask.status = "done";
  if (parentTask.execution?.type === "subplan" && parentTask.execution?.subplan) {
    parentTask.execution = {
      ...parentTask.execution,
      planPath: parentTask.execution.planPath ?? parentTask.execution.subplan,
    };
  }

  withFileLock(parentPlanPath, () => {
    writeJsonFile(parentPlanPath, parentPlan);
  });

  return {
    planFile: parentPlanFile,
    planPath: parentPlanPath,
    plan: parentPlan,
  };
}
