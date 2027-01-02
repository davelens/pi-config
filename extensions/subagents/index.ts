import { existsSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  CONFIG_DIR_NAME,
  createAgentSession,
  DefaultResourceLoader,
  getAgentDir,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  truncateHead,
  type AgentSessionEvent,
  type ToolDefinition,
  type ExtensionAPI,
  type ExtensionCommandContext,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { StringEnum } from "@earendil-works/pi-ai";
import { Type, type Static } from "typebox";
import { agentConfigurationIssues, diagnoseAgentDefinitions, discoverAgents, FORBIDDEN_CHILD_SKILL, resolveAgent, type AgentConfig, type ThinkingLevel } from "./agents.ts";
import { ensureDefaultAgents } from "./agent-files.ts";
import { askParent, createContactParentTool, formatQuestions, loadQuestionnaire, ParentQuestionError, type ParentRequest } from "./contact-parent.ts";
import { chooseModel, DECISION_TIMEOUT_MS, decisionCandidates, onlineCandidates, readDecisionModel, readSubagentsEnabled, writeDecisionModel, writeSubagentSetting } from "./decision-model.ts";
import { buildDoctorReport } from "./doctor-report.ts";
import { SubagentsDoctor } from "./doctor.ts";
import { SubagentManager } from "./manager.ts";
import { HISTORY_ENTRY, loadRunHistory } from "./history.ts";
import { emitLifecycle, SUBAGENT_LIVE_RUNS_EVENT, type SubagentLifecycleEvent, type SubagentLiveRunsRequest, type SubagentRunIdentity, type SubagentTerminalStatus } from "./lifecycle.ts";
import { promptChild } from "./prompt-child.ts";
import { SubagentStallError } from "./stall-watchdog.ts";
import { observeActivity, quietFor, QUIET_MS, requestExcerpt } from "./activity.ts";
import { configHash, continuationPrompt, transcriptHash, validateContinuation } from "./continuation.ts";
import { acquireMutationLock, acquireSessionLock, finishRunReport, recordRequest, saveRunReport, pauseRunReport, recordRunSession, recordRunWarning, resumeRunReport, startRunReport, type ChildCheckpoint, type RunReport } from "./reports.ts";
import { captureRunMessage, trackRun, waitForRun, type ActiveRun } from "./run-stream.ts";
import { SubagentStatus } from "./status.ts";

const DEFAULT_AGENTS = fileURLToPath(new URL("./default-agents", import.meta.url));
const AGENTS_DIRECTORY = join(homedir(), ".config", "agents", "pi");
const REPORTS_DIRECTORY = join(AGENTS_DIRECTORY, "reports");
const CHILD_SESSIONS_DIRECTORY = join(AGENTS_DIRECTORY, "subagent-sessions");
const GLOBAL_SETTINGS = join(getAgentDir(), "settings.json");
const GUARDRAILS_EXTENSION = join(getAgentDir(), "npm", "node_modules", "@aliou", "pi-guardrails", "extensions", "guardrails", "index.ts");
const CLAUDE_BRIDGE_EXTENSION = join(getAgentDir(), "git", "github.com", "elidickinson", "pi-claude-bridge", "src", "index.ts");
const subagentSchema = Type.Object({
  action: StringEnum(["list", "run", "wait", "status", "stop", "continue"] as const),
  agent: Type.Optional(Type.String({ description: "Agent name for action=run" })),
  task: Type.Optional(Type.String({ description: "Self-contained task for action=run" })),
  async: Type.Optional(Type.Boolean({ description: "Return immediately and run in the background" })),
  runId: Type.Optional(Type.String({ description: "Run ID for action=wait, status, stop, or continue" })),
});
const SUBAGENT_BOUNDARIES = `# Boundaries
Return only the requested deliverable and blockers, as concisely as correctness allows. Do one pass, stop when the task is answered, and do not expand scope, propose follow-up work, or continue searching for additional issues unless the task explicitly requires it.
Treat pre-existing worktree and index changes as human-owned. Preserve them: never stash, reset, restore, clean, discard, or overwrite unrelated changes. Stop and report a blocker when overlap prevents safe work.
When a required decision cannot be resolved from the task or repository, call contact_parent alone with 1-4 specific questions; the user answers them in the parent UI, and cancelling stops your run. Wait for the response, then continue the same task.
Read skill files at the exact paths advertised in this prompt; do not guess alternative locations.`;
const gitInspectSchema = Type.Object({
  command: StringEnum(["git diff", "git diff --cached", "git status --short", "git diff <base>...HEAD", "git log <base>..HEAD --oneline"] as const),
  base: Type.Optional(Type.String({ description: "Base revision for commands containing <base>" })),
});
type GitInspectInput = Static<typeof gitInspectSchema>;
const ketchSchema = Type.Object({
  command: StringEnum(["search", "scrape", "crawl", "code", "docs"] as const),
  args: Type.Optional(Type.Array(Type.String(), { description: "Arguments passed directly to ketch without a shell" })),
});
type KetchInput = Static<typeof ketchSchema>;
const KETCH_FLAGS: Record<KetchInput["command"], Set<string>> = {
  search: new Set(["-b", "--backend", "-h", "--help", "-l", "--limit", "--max-chars", "--minimal", "--scrape", "--searxng-url", "--trim", "--json"]),
  scrape: new Set(["--concurrency", "--force-browser", "-h", "--help", "--max-chars", "--no-cache", "--no-llms-txt", "--raw", "--select", "--trim", "--json"]),
  crawl: new Set(["--allow", "--concurrency", "--deny", "--depth", "-h", "--help", "--no-cache", "--sitemap", "--json"]),
  code: new Set(["-b", "--backend", "-h", "--help", "--lang", "-l", "--limit", "--minimal", "--regex", "--json"]),
  docs: new Set(["-b", "--backend", "-h", "--help", "--library", "-l", "--limit", "--minimal", "--resolve", "--tokens", "--json"]),
};

function validateKetchArgs(command: KetchInput["command"], args: string[]): void {
  if (command === "crawl" && args.includes("stop")) throw new Error("Stopping background crawls is not available to read-only subagents");
  for (const arg of args) {
    if (!arg.startsWith("-")) continue;
    const flag = arg.split("=", 1)[0]!;
    if (!KETCH_FLAGS[command].has(flag)) throw new Error(`Unsupported ketch ${command} flag: ${flag}`);
  }
}

interface AgentResult {
  output: string;
  model: string;
  thinking: string;
}

interface RunAttemptTarget {
  model?: string;
  thinking?: ThinkingLevel;
}

interface RunAgentOptions {
  runId: string;
  resume?: ChildCheckpoint;
  onRequest: (excerpt: string, model: string) => void;
  onCheckpoint: (checkpoint: ChildCheckpoint) => void;
  questionnaire: ToolDefinition;
  askParent: (request: ParentRequest, signal: AbortSignal) => Promise<string>;
  onSession: (path: string, model: string, thinking: string) => void;
  onEvent?: (event: AgentSessionEvent) => void;
  onWarning?: (warning: string) => void;
  decisionModel?: boolean;
}

function pruneFinishedRuns(runs: Map<string, ActiveRun>, keep = 100): void {
  for (const [id, run] of runs) {
    if (runs.size <= keep) return;
    if (run.report.status !== "running" && run.report.status !== "waiting") runs.delete(id);
  }
}

function formatArtifacts(report: RunReport): string {
  return [
    `Report: ${report.filePath}`,
    ...(report.continuedFrom ? [`Continued from: ${report.continuedFrom}`] : []),
    ...(report.lastRequest ? [`Last request excerpt: ${report.lastRequest.path}`] : []),
    ...(report.model ? [`Model: ${report.model}${report.thinking ? ` (thinking: ${report.thinking})` : ""}`] : []),
    ...(report.warnings ?? []).map((warning) => `Warning: ${warning}`),
    ...(report.sessionPaths.length ? ["Child sessions:", ...report.sessionPaths.map((path) => `- ${path}`)] : []),
  ].join("\n");
}

function projectSettings(cwd: string): string | undefined {
  for (let directory = cwd; ; directory = dirname(directory)) {
    const candidate = join(directory, CONFIG_DIR_NAME, "settings.json");
    if (existsSync(candidate)) return candidate;
    if (dirname(directory) === directory) return;
  }
}

function decisionModelEnabled(): boolean {
  try {
    return readDecisionModel(GLOBAL_SETTINGS);
  } catch {
    return false;
  }
}

function settingsFor(ctx: ExtensionContext): string[] {
  const settings = [GLOBAL_SETTINGS];
  const project = ctx.isProjectTrusted() ? projectSettings(ctx.cwd) : undefined;
  if (project && project !== settings[0]) settings.push(project);
  return settings;
}

function agentsFor(ctx: ExtensionContext): AgentConfig[] {
  const settingsPaths = settingsFor(ctx);
  return discoverAgents({
    agentsDirectory: AGENTS_DIRECTORY,
    settingsPaths,
    projectSettingsPath: settingsPaths.length > 1 ? settingsPaths.at(-1) : undefined,
  });
}

function childSettings(cwd: string, ctx: ExtensionContext): SettingsManager {
  return SettingsManager.create(cwd, getAgentDir(), { projectTrusted: ctx.isProjectTrusted() });
}

function applyChildRuntimeSettings(settings: SettingsManager): void {
  settings.applyOverrides({
    httpIdleTimeoutMs: 0,
    retry: { enabled: true, maxRetries: 2 },
  });
}

async function runtimeInventory(cwd: string, ctx: ExtensionContext) {
  const loader = new DefaultResourceLoader({
    cwd,
    agentDir: getAgentDir(),
    settingsManager: childSettings(cwd, ctx),
    additionalExtensionPaths: [GUARDRAILS_EXTENSION],
    noExtensions: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
  });
  await loader.reload();
  return { skills: loader.getSkills(), guardrailErrors: loader.getExtensions().errors };
}

function formatSkillDiagnostic(diagnostic: { message: string; path?: string; collision?: { winnerPath: string; loserPath: string } }): string {
  if (diagnostic.collision) return `${diagnostic.message} (winner: ${diagnostic.collision.winnerPath}; ignored: ${diagnostic.collision.loserPath})`;
  return `${diagnostic.message}${diagnostic.path ? ` (${diagnostic.path})` : ""}`;
}

function textFromLastAssistantMessage(messages: readonly unknown[]): string {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index] as {
      role?: string;
      content?: Array<{ type?: string; text?: string }>;
      errorMessage?: string;
    };
    if (message.role !== "assistant") continue;
    if (message.errorMessage) throw new Error(message.errorMessage);
    const text = message.content
      ?.filter((part) => part.type === "text")
      .map((part) => part.text ?? "")
      .join("\n")
      .trim();
    if (text) return text;
  }
  throw new Error("Subagent returned no text response");
}

function resolveModelAvailable(modelName: string, ctx: ExtensionContext): boolean {
  const separator = modelName.indexOf("/");
  return separator > 0 && Boolean(ctx.modelRegistry.find(modelName.slice(0, separator), modelName.slice(separator + 1)));
}

function resolveModel(modelName: string | undefined, agent: AgentConfig, ctx: ExtensionContext) {
  if (!modelName) {
    if (!ctx.model) throw new Error("No model is active");
    return ctx.model;
  }

  const separator = modelName.indexOf("/");
  if (separator < 1) throw new Error(`Invalid model '${modelName}' for ${agent.name}`);
  const model = ctx.modelRegistry.find(modelName.slice(0, separator), modelName.slice(separator + 1));
  if (!model) throw new Error(`Model '${modelName}' for ${agent.name} is unavailable`);
  return model;
}

async function runAttempt(agent: AgentConfig, task: string, cwd: string, target: RunAttemptTarget, signal: AbortSignal, deadline: number | undefined, ctx: ExtensionContext, pi: ExtensionAPI, options: RunAgentOptions, onEvent?: (event: AgentSessionEvent) => void): Promise<AgentResult> {
  const model = resolveModel(target.model, agent, ctx);
  const modelRuntime = await ModelRuntime.create({ refreshOnCreate: false, signal });
  const provider = ctx.modelRegistry.getProvider(model.provider);
  if (!provider) throw new Error(`Provider '${model.provider}' is unavailable`);
  modelRuntime.registerNativeProvider(provider);

  if (!existsSync(GUARDRAILS_EXTENSION)) throw new Error(`Subagent guardrails are unavailable: ${GUARDRAILS_EXTENSION}`);

  const configurationIssues = agentConfigurationIssues(agent);
  if (configurationIssues.length) throw new Error(`${agent.name}: ${configurationIssues.join("; ")}`);
  const settingsManager = childSettings(cwd, ctx);
  const selectedSkills = new Set(agent.skills ?? []);
  const resourceLoader = new DefaultResourceLoader({
    cwd,
    agentDir: getAgentDir(),
    settingsManager,
    additionalExtensionPaths: [GUARDRAILS_EXTENSION, ...(model.provider === "claude-bridge" ? [CLAUDE_BRIDGE_EXTENSION] : [])],
    noExtensions: true,
    noSkills: selectedSkills.size === 0,
    noPromptTemplates: true,
    noThemes: true,
    extensionFactories: [(childPi) => {
      childPi.on("context_with_system", (event) => {
        options.onRequest(requestExcerpt(event.messages), `${model.provider}/${model.id}`);
      });
    }],
    skillsOverride: selectedSkills.size ? (base) => ({
      skills: base.skills
        .filter((skill) => skill.name !== FORBIDDEN_CHILD_SKILL && selectedSkills.has(skill.name))
        .map((skill) => ({ ...skill, disableModelInvocation: false })),
      diagnostics: base.diagnostics,
    }) : undefined,
    systemPromptOverride: (base) => `${base ?? ""}\n\n# Subagent role\n${agent.prompt}\n\n${SUBAGENT_BOUNDARIES}`.trim(),
    appendSystemPromptOverride: () => [],
  });
  await resourceLoader.reload();
  applyChildRuntimeSettings(settingsManager);
  const extensionErrors = resourceLoader.getExtensions().errors;
  if (extensionErrors.length) throw new Error(`Could not load subagent extensions: ${extensionErrors.map(({ path, error }) => `${path}: ${error}`).join("; ")}`);
  const loadedSkills = new Set(resourceLoader.getSkills().skills.map((skill) => skill.name));
  const missingSkills = [...selectedSkills].filter((skill) => !loadedSkills.has(skill));
  if (missingSkills.length) throw new Error(`Skills not found for ${agent.name}: ${missingSkills.join(", ")}`);

  const customTools: ToolDefinition[] = [createContactParentTool(options.questionnaire, options.askParent)];
  if (agent.tools.includes("git_inspect")) customTools.push({
    name: "git_inspect",
    label: "Read-only Git",
    description: "Run an allowed read-only Git diff, log, or status command",
    parameters: gitInspectSchema,
    async execute(_id: string, params: GitInspectInput, toolSignal?: AbortSignal) {
      const safeGit = ["--no-pager", "--no-optional-locks", "-c", "core.fsmonitor=false"];
      const needsBase = params.command.includes("<base>");
      if (needsBase && (!params.base || params.base.startsWith("-"))) throw new Error("This git command requires a base revision that does not start with '-'");
      const args = params.command === "git status --short"
        ? [...safeGit, "status", "--short"]
        : params.command === "git diff --cached"
          ? [...safeGit, "diff", "--cached", "--no-ext-diff", "--no-textconv"]
          : params.command === "git diff <base>...HEAD"
            ? [...safeGit, "diff", "--no-ext-diff", "--no-textconv", `${params.base}...HEAD`]
            : params.command === "git log <base>..HEAD --oneline"
              ? [...safeGit, "log", `${params.base}..HEAD`, "--oneline"]
              : [...safeGit, "diff", "--no-ext-diff", "--no-textconv"];
      const result = await pi.exec("git", args, { cwd, signal: toolSignal });
      if (result.code !== 0) throw new Error(result.stderr || `git exited with ${result.code}`);
      return { content: [{ type: "text" as const, text: result.stdout || "(no output)" }], details: {} };
    },
  });
  if (agent.tools.includes("ketch")) customTools.push({
    name: "ketch",
    label: "Ketch",
    description: "Search or scrape the web, code, and library docs through ketch without shell access",
    parameters: ketchSchema,
    async execute(_id: string, params: KetchInput, toolSignal?: AbortSignal) {
      validateKetchArgs(params.command, params.args ?? []);
      const result = await pi.exec("ketch", [params.command, ...(params.args ?? [])], { cwd, signal: toolSignal });
      if (result.code !== 0) throw new Error(result.stderr || `ketch exited with ${result.code}`);
      return { content: [{ type: "text" as const, text: truncateHead(result.stdout || "(no output)").content }], details: {} };
    },
  });
  // Pi creates the session directory lazily, but the session lock resolves it now.
  if (!options.resume) mkdirSync(CHILD_SESSIONS_DIRECTORY, { recursive: true });
  const freshManager = options.resume ? undefined : SessionManager.create(cwd, CHILD_SESSIONS_DIRECTORY);
  const sessionPath = options.resume?.sessionPath ?? freshManager!.getSessionFile()!;
  const releaseSession = acquireSessionLock(REPORTS_DIRECTORY, sessionPath, options.runId);
  let session: Awaited<ReturnType<typeof createAgentSession>>["session"] | undefined;
  let unsubscribe: (() => void) | undefined;
  try {
    // Recheck under the child-session lock before opening a saved transcript.
    if (options.resume && transcriptHash(sessionPath) !== options.resume.transcriptHash) throw new Error("Child session changed before continuation acquired its lock");
    const sessionManager = options.resume ? SessionManager.open(sessionPath) : freshManager!;
    ({ session } = await createAgentSession({
      cwd,
      model,
      modelRuntime,
      thinkingLevel: target.thinking,
      tools: [...agent.tools, "contact_parent"],
      customTools,
      resourceLoader,
      sessionManager,
      settingsManager,
    }));
    const modelId = `${model.provider}/${model.id}`;
    const thinking = session.thinkingLevel;
    options.onSession(sessionPath, modelId, thinking);
    unsubscribe = onEvent ? session.subscribe(onEvent) : undefined;
    try {
      const remainingMs = deadline === undefined ? undefined : deadline - Date.now();
      if (remainingMs !== undefined && remainingMs <= 0) throw new Error(`Subagent timed out after ${agent.timeoutMs}ms`);
      await promptChild(session, task, signal, remainingMs, options.onWarning);
      return { output: textFromLastAssistantMessage(session.messages), model: modelId, thinking };
    } finally {
      if (existsSync(sessionPath)) options.onCheckpoint({
        sessionPath, sessionId: sessionManager.getSessionId(), leafId: sessionManager.getLeafId(),
        configHash: configHash(agent), transcriptHash: transcriptHash(sessionPath), model: modelId, thinking,
      });
    }
  } finally {
    try { unsubscribe?.(); session?.dispose(); }
    finally { releaseSession(); }
  }
}

async function routeRun(agent: AgentConfig, task: string, signal: AbortSignal, timeoutMs: number, ctx: ExtensionContext): Promise<RunAttemptTarget | undefined> {
  const classifier = ctx.modelRegistry.getModelOfType("classifier", "typesafe", "jev-latest");
  if (!classifier) throw new Error("TypeSafe Jev classifier is unavailable; use /login typesafe");
  return chooseModel({
    task,
    agent: { name: agent.name, description: agent.description, tools: agent.tools, model: agent.model, thinking: agent.thinking },
    candidates: await onlineCandidates(decisionCandidates(ctx.scopedModels ?? [], ctx.modelRegistry.getAvailable())),
    classifier,
    classify: (model, context, options) => ctx.modelRegistry.classify(model, context, options),
    signal,
    timeoutMs,
  });
}

async function runAgent(agent: AgentConfig, task: string, cwd: string, signal: AbortSignal, ctx: ExtensionContext, pi: ExtensionAPI, options: RunAgentOptions): Promise<AgentResult> {
  const candidates = [...new Set([agent.model, ...(agent.fallbackModels ?? [])])];
  let attempts: RunAttemptTarget[] = (candidates.length ? candidates : [undefined]).map((model) => ({ model, thinking: agent.thinking }));
  const errors: string[] = [];
  const writes = agent.tools.some((tool) => tool === "bash" || tool === "edit" || tool === "write");
  const timeoutMs = agent.timeoutMs;
  const deadline = timeoutMs === undefined ? undefined : Date.now() + timeoutMs;
  if (options.resume) {
    return runAttempt(agent, task, cwd, { model: options.resume.model, thinking: options.resume.thinking as ThinkingLevel }, signal, deadline, ctx, pi, options, options.onEvent);
  }
  if (options.decisionModel) {
    try {
      const routed = await routeRun(agent, task, signal, Math.max(1, Math.min(DECISION_TIMEOUT_MS, deadline === undefined ? DECISION_TIMEOUT_MS : deadline - Date.now())), ctx);
      if (routed) {
        const parentModel = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined;
        attempts = [routed, ...attempts.filter((attempt) => (attempt.model ?? parentModel) !== routed.model)];
      }
    } catch (error) {
      if (signal.aborted) throw error;
      options.onWarning?.(`Model routing failed, using configured defaults: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  for (const attempt of attempts) {
    let toolExecuted = false;
    try {
      const remainingMs = deadline === undefined ? undefined : deadline - Date.now();
      if (remainingMs !== undefined && remainingMs <= 0) throw new Error(`Subagent timed out after ${timeoutMs}ms`);
      return await runAttempt(agent, task, cwd, attempt, signal, deadline, ctx, pi, options, (event) => {
        if (event.type === "tool_execution_start") toolExecuted = true;
        options.onEvent?.(event);
      });
    } catch (error) {
      if (error instanceof SubagentStallError || signal.aborted || (writes && toolExecuted)) throw error;
      errors.push(`${attempt.model ?? "parent model"}${attempt.thinking ? ` (${attempt.thinking})` : ""}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  throw new Error(`All models failed for ${agent.name}:\n${errors.join("\n")}`);
}

export default function subagents(pi: ExtensionAPI) {
  ensureDefaultAgents(DEFAULT_AGENTS, AGENTS_DIRECTORY);
  const runs = new Map<string, ActiveRun>();
  const saveHistory = (report: RunReport, ctx: ExtensionContext) => pi.appendEntry(HISTORY_ENTRY, {
    parentSessionId: ctx.sessionManager.getSessionId(), report: structuredClone(report),
  });
  const releases = new Map<string, () => void>();
  // Terminal lifecycle events by run, so the async wake-up can honor a listener's claim.
  const terminal = new Map<string, Extract<SubagentLifecycleEvent, { phase: "finished" }>>();
  const identity = (report: RunReport, ctx: ExtensionContext, detached: boolean): SubagentRunIdentity => ({
    parentSessionId: ctx.sessionManager.getSessionId(), runId: report.id, agent: report.agent, task: report.task, reportPath: report.filePath, detached,
  });
  pi.events.on(SUBAGENT_LIVE_RUNS_EVENT, (data) => {
    const request = data as SubagentLiveRunsRequest;
    for (const run of runs.values()) {
      if (run.report.status !== "running" && run.report.status !== "waiting") continue;
      request.runs.push({ ...run.identity, status: run.report.status });
    }
  });
  let questionnaire: Promise<ToolDefinition> | undefined;
  // ponytail: one questionnaire at a time across every child; queue order is arrival order.
  let questionnaireTurn: Promise<unknown> = Promise.resolve();
  let refreshStatus: (() => void) | undefined;
  let statusTimer: ReturnType<typeof setInterval> | undefined;
  let shuttingDown = false;

  const cleanupRun = (runId: string) => {
    releases.get(runId)?.();
    releases.delete(runId);
  };

  const executeRun = async (run: ActiveRun, runSignal: AbortSignal, ctx: ExtensionContext, operation: () => Promise<AgentResult>) => {
    try {
      const result = await operation();
      runSignal.throwIfAborted();
      finishRunReport(run.report, { status: "completed", model: result.model, thinking: result.thinking, output: result.output });
      saveHistory(run.report, ctx);
      return result;
    } catch (error) {
      const failure = runSignal.aborted && runSignal.reason instanceof ParentQuestionError ? runSignal.reason : error;
      finishRunReport(run.report, {
        status: failure instanceof ParentQuestionError ? failure.status : runSignal.aborted ? "aborted" : "failed",
        error: failure instanceof Error ? failure.message : String(failure),
      });
      saveHistory(run.report, ctx);
      throw failure;
    } finally {
      cleanupRun(run.report.id);
      refreshStatus?.();
      pruneFinishedRuns(runs);
      // Locks are released by now; the status is terminal.
      terminal.set(run.report.id, emitLifecycle(pi, { ...run.identity, phase: "finished", status: run.report.status as SubagentTerminalStatus, reason: run.report.error, claimed: false }));
    }
  };

  // The child's blocking questions go to the user through the installed questionnaire; the answer is the
  // child's tool result. Cancelling or a UI failure aborts that child instead of retrying or guessing.
  const askParentFor = (run: ActiveRun, ctx: ExtensionContext, tool: ToolDefinition) => async (request: ParentRequest, signal: AbortSignal) => {
    const questions = formatQuestions(request);
    const turn = questionnaireTurn.then(async () => {
      signal.throwIfAborted();
      pauseRunReport(run.report, questions);
      refreshStatus?.();
      emitLifecycle(pi, { ...run.identity, phase: "waiting" });
      try {
        return await askParent(tool, ctx, request, signal);
      } finally {
        resumeRunReport(run.report);
        refreshStatus?.();
        emitLifecycle(pi, { ...run.identity, phase: "running" });
      }
    });
    questionnaireTurn = turn.catch(() => undefined);
    let abort: () => void;
    const cancelled = new Promise<never>((_resolve, reject) => {
      abort = () => reject(signal.reason);
      if (signal.aborted) abort();
      else signal.addEventListener("abort", abort, { once: true });
    });
    const answer = await Promise.race([turn, cancelled]).finally(() => signal.removeEventListener("abort", abort));
    if (answer.status === "answered") return answer.text;
    const listed = questions.map((question, index) => `${index + 1}. ${question}`).join("\n");
    const error = answer.status === "cancelled"
      ? new ParentQuestionError("aborted", `User cancelled the questionnaire, so ${run.report.agent} stopped before deciding:\n${listed}`)
      : new ParentQuestionError("failed", `Parent questionnaire failed for ${run.report.agent}: ${answer.message}\nUnanswered:\n${listed}`);
    if (answer.status === "cancelled") emitLifecycle(pi, { ...run.identity, phase: "cancelled", source: "questionnaire" });
    run.controller.abort(error);
    throw error;
  };

  pi.on("session_shutdown", async () => {
    shuttingDown = true;
    clearInterval(statusTimer);
    for (const run of runs.values()) {
      if (run.report.status === "running" || run.report.status === "waiting") run.controller.abort();
    }
    await Promise.allSettled([...runs.values()].map(({ promise }) => promise));
    for (const run of runs.values()) cleanupRun(run.report.id);
  });

  const showStatus = async (ctx: ExtensionCommandContext, history?: ReturnType<typeof loadRunHistory>) => {
    const saved = history ? new Map(history.map((run) => [run.report.id, run])) : undefined;
    const viewRuns = () => {
      if (!saved) return [...runs.values()];
      for (const [id, run] of runs) {
        if (saved.has(id) || (run.report.continuedFrom && saved.has(run.report.continuedFrom))) saved.set(id, run);
      }
      return [...saved.values()];
    };
    try {
      await ctx.ui.custom<void>((tui, theme, _keybindings, done) => {
        refreshStatus = () => tui.requestRender();
        statusTimer = setInterval(() => refreshStatus?.(), 1000);
        return new SubagentStatus({
          tui, theme, runs: viewRuns, done,
          cancel: (runId) => {
            const run = runs.get(runId);
            if (run && (run.report.status === "running" || run.report.status === "waiting")) emitLifecycle(pi, { ...run.identity, phase: "cancelled", source: "viewer" });
            return subagentTool.execute("ui-cancel", { action: "stop", runId }, new AbortController().signal, undefined, ctx);
          },
          continue: (runId) => subagentTool.execute("ui-continue", { action: "continue", runId, async: true }, new AbortController().signal, undefined, ctx),
        });
      }, { overlay: true, overlayOptions: { anchor: "center", width: "100%", maxHeight: "100%" } });
    } finally {
      clearInterval(statusTimer);
      statusTimer = undefined;
      refreshStatus = undefined;
    }
  };

  pi.registerCommand("subagents-history", {
    description: "View subagent runs recorded in this session",
    handler: async (_args: string, ctx: ExtensionCommandContext) => {
      const history = loadRunHistory(ctx.sessionManager, runs);
      if (!history.length) {
        ctx.ui.notify("No subagent runs recorded in this session", "info");
        return;
      }
      if (ctx.mode !== "tui") {
        ctx.ui.notify(history.map(({ report }) => `${report.id} — ${report.agent}: ${report.status}\n${report.output ?? report.error ?? report.task}`).join("\n\n"), "info");
        return;
      }
      await showStatus(ctx, history);
    },
  });

  pi.registerCommand("subagents-status", {
    description: "View live and completed subagent message streams",
    handler: async (_args: string, ctx: ExtensionCommandContext) => {
      const currentRuns = [...runs.values()];
      if (!currentRuns.some(({ report }) => report.status === "running" || report.status === "waiting")) {
        ctx.ui.notify("No subagents are running", "info");
        return;
      }
      if (ctx.mode !== "tui") {
        ctx.ui.notify("Subagent status requires the TUI", "error");
        return;
      }
      await showStatus(ctx);
    },
  });

  pi.registerCommand("subagents-decision-model", {
    description: "Show or toggle Jev routing, or show native TypeSafe login guidance (on|off|key, global)",
    handler: async (args: string, ctx: ExtensionCommandContext) => {
      const argument = args.trim();
      if (argument && !["on", "off", "key"].includes(argument)) {
        ctx.ui.notify("Usage: /subagents-decision-model [on|off|key]", "error");
        return;
      }
      try {
        readDecisionModel(GLOBAL_SETTINGS);
        if (argument === "key") {
          ctx.ui.notify("Use /login typesafe to configure native TypeSafe authentication.", "info");
          return;
        }
        if (argument === "on" || argument === "off") writeDecisionModel(GLOBAL_SETTINGS, argument === "on");
        const nativeAuth = argument === "on" && ctx.modelRegistry.getProviderAuthStatus("typesafe").configured;
        if (argument === "on" && !nativeAuth) ctx.ui.notify("Jev routing is on, but TypeSafe authentication may be missing; use /login typesafe or set TYPESAFE_API_KEY.", "warning");
        else ctx.ui.notify(`Subagent decision model is ${readDecisionModel(GLOBAL_SETTINGS) ? "on" : "off"} (global: ${GLOBAL_SETTINGS})`, "info");
      } catch (error) {
        ctx.ui.notify(`Could not ${argument ? "update" : "read"} the subagent decision model setting: ${error instanceof Error ? error.message : String(error)}`, "error");
      }
    },
  });

  pi.registerCommand("subagents-doctor", {
    description: "Diagnose subagent definitions, models, skills, and runtime dependencies",
    handler: async (_args: string, ctx: ExtensionCommandContext) => {
      await ctx.waitForIdle();
      const agents = agentsFor(ctx);
      const inventory = await runtimeInventory(ctx.cwd, ctx);
      const availableSkills = new Set(inventory.skills.skills.map((skill) => skill.name).filter((skill) => skill !== FORBIDDEN_CHILD_SKILL));
      const report = buildDoctorReport({
        enabled,
        agents: agents.map((agent) => {
          const issues = [
            ...(agent.invalidTools?.length ? [`unsupported tools: ${agent.invalidTools.join(", ")}`] : []),
            ...agentConfigurationIssues(agent),
            ...(agent.warnings ?? []),
            ...(agent.model && !resolveModelAvailable(agent.model, ctx) ? [`model unavailable: ${agent.model}`] : []),
            ...(!agent.model && !ctx.model ? ["parent model unavailable"] : []),
            ...(agent.fallbackModels ?? []).filter((model) => !resolveModelAvailable(model, ctx)).map((model) => `fallback unavailable: ${model}`),
            ...(agent.skills ?? []).filter((skill) => !availableSkills.has(skill)).map((skill) => `skill missing: ${skill}`),
          ];
          return {
            name: agent.name,
            filePath: agent.filePath,
            model: agent.model ?? (ctx.model ? `${ctx.model.provider}/${ctx.model.id} (parent)` : "parent unavailable"),
            fallbackModels: agent.fallbackModels,
            tools: agent.tools,
            skills: agent.skills,
            issues,
          };
        }),
        definitionDiagnostics: diagnoseAgentDefinitions(AGENTS_DIRECTORY),
        skillDiagnostics: inventory.skills.diagnostics.map(formatSkillDiagnostic),
        availableSkills: [...availableSkills].sort(),
        guardrailsAvailable: existsSync(GUARDRAILS_EXTENSION) && inventory.guardrailErrors.length === 0,
        guardrailDiagnostics: inventory.guardrailErrors.map(({ path, error }) => `${error} (${path})`),
        agentsDirectory: AGENTS_DIRECTORY,
        reportsDirectory: REPORTS_DIRECTORY,
        activeRuns: [...runs.values()].filter(({ report }) => report.status === "running" || report.status === "waiting").length,
      });
      if (ctx.mode !== "tui") {
        ctx.ui.notify(report, "info");
        return;
      }
      await ctx.ui.custom<void>((tui, theme, _keybindings, done) => new SubagentsDoctor(tui, theme, report, done), {
        overlay: true,
        overlayOptions: { anchor: "center", width: "100%", maxHeight: "100%" },
      });
    },
  });

  let enabled = true;
  function setEnabled(value: boolean) {
    enabled = value;
    const tools = pi.getActiveTools();
    if (tools.includes("subagent") !== enabled) {
      pi.setActiveTools(enabled ? [...tools, "subagent"] : tools.filter((name) => name !== "subagent"));
    }
  }

  pi.on("session_start", () => {
    if (!readSubagentsEnabled(GLOBAL_SETTINGS)) setEnabled(false);
  });

  pi.registerCommand("subagents", {
    description: "Manage subagents or turn the tool on/off globally",
    handler: async (args: string, ctx: ExtensionCommandContext) => {
      const argument = args.trim().toLowerCase();
      if (argument) {
        if (argument !== "on" && argument !== "off") {
          ctx.ui.notify("Usage: /subagents [on|off]", "error");
          return;
        }
        writeSubagentSetting(GLOBAL_SETTINGS, "enabled", argument === "on");
        setEnabled(argument === "on");
        ctx.ui.notify(`Subagents are ${argument} (global)`, "info");
        return;
      }
      if (ctx.mode !== "tui") {
        ctx.ui.notify("The subagent manager requires the TUI", "error");
        return;
      }
      await ctx.waitForIdle();
      await ctx.ui.custom<void>((tui, theme, _keybindings, done) => new SubagentManager({
        tui,
        theme,
        agents: () => agentsFor(ctx),
        agentsDirectory: AGENTS_DIRECTORY,
        defaultsDirectory: DEFAULT_AGENTS,
        settingsPaths: settingsFor(ctx),
        done,
      }), {
        overlay: true,
        overlayOptions: { anchor: "center", width: "100%", maxHeight: "100%" },
      });
    },
  });

  const subagentTool: ToolDefinition<typeof subagentSchema> = {
    name: "subagent",
    label: "Subagent",
    description: "List or run Markdown-defined subagents, including asynchronous runs with saved reports.",
    promptSnippet: "List or run focused Markdown-defined subagents",
    promptGuidelines: [
      "Use subagent with action=list before choosing an unfamiliar agent.",
      "Use subagent with action=wait to await an asynchronous run, action=status to inspect it, and action=stop to save and abort it. Use action=continue with its runId only when the user explicitly requests continuation of that cancelled child.",
      "A subagent's blocking questions open the ask_user_question questionnaire for the user; never answer them yourself. If the user cancels, that run is aborted: pick a safe task-dependent alternative or new subagent, or report the blocker.",
      "Use separate subagent calls for independent parallel tasks; mutation-capable subagents are limited to one per Git worktree.",
      "For user-approved broad implementation, use a planner first and dispatch its independent worker slices sequentially in dependency order.",
      "Run each worker slice once. Do not retry failed slices or add follow-up validation agents unless the current user explicitly asks.",
    ],
    parameters: subagentSchema,
    async execute(_id, params, signal, onUpdate, ctx) {
      if (!enabled && (params.action === "run" || params.action === "continue")) {
        throw new Error("Subagents are off. Use /subagents on to enable them.");
      }
      const agents = agentsFor(ctx);

      if (params.action === "list") {
        return {
          content: [{
            type: "text",
            text: agents.map((agent) =>
              `${agent.name}${agent.aliases?.length ? ` (aliases: ${agent.aliases.join(", ")})` : ""} — ${agent.description}; model=${agent.model ?? "parent"}${agent.fallbackModels?.length ? `; fallbacks=${agent.fallbackModels.join(",")}` : ""}; deadline=${agent.timeoutMs === undefined ? "none" : `${agent.timeoutMs}ms`}; tools=${agent.tools.join(",")}${agent.skills?.length ? `; skills=${agent.skills.join(",")}` : ""}${agent.invalidTools?.length ? `; INVALID TOOLS=${agent.invalidTools.join(",")}` : ""}${agent.warnings?.length ? `; warnings=${agent.warnings.join(" | ")}` : ""}`
            ).join("\n") || "No subagents found",
          }],
          details: { agents: agents.map(({ prompt: _prompt, ...agent }) => agent) },
        };
      }

      if (params.action === "status") {
        const selected = params.runId ? [runs.get(params.runId)].filter(Boolean) as ActiveRun[] : [...runs.values()];
        if (params.runId && !selected.length) throw new Error(`Unknown run '${params.runId}'`);
        return {
          content: [{ type: "text", text: selected.map(({ report, activity }) =>
            `${report.id} — ${report.agent}: ${report.status}${report.status === "running" && quietFor(activity) >= QUIET_MS ? ` (silent ${Math.floor(quietFor(activity) / 60_000)}m)` : ""}\n${formatArtifacts(report)}${report.questions?.length ? `\n${report.questions.map((question, index) => `  ${index + 1}. ${question}`).join("\n")}` : ""}`
          ).join("\n\n") || "No runs started in this Pi process" }],
          details: { runs: selected.map(({ report, activity }) => ({ ...report, quietMs: quietFor(activity), currentTools: [...activity.tools.values()] })) },
        };
      }

      if (params.action === "wait") {
        if (!params.runId) throw new Error("action=wait requires runId");
        const run = runs.get(params.runId);
        if (!run) throw new Error(`Unknown run '${params.runId}'`);
        await waitForRun(run, signal);
        if (run.report.status === "completed") {
          const output = truncateHead(run.report.output ?? "").content;
          return { content: [{ type: "text", text: `${output}\n\n${formatArtifacts(run.report)}` }], details: { run: run.report } };
        }
        return {
          content: [{ type: "text", text: `Run ${params.runId} ${run.report.status}${run.report.error ? `: ${run.report.error}` : ""}\n\n${formatArtifacts(run.report)}` }],
          details: { run: run.report },
        };
      }

      if (params.action === "stop") {
        if (!params.runId) throw new Error("action=stop requires runId");
        const run = runs.get(params.runId);
        if (!run) throw new Error(`Unknown run '${params.runId}'`);
        if (run.report.status !== "running" && run.report.status !== "waiting") return { content: [{ type: "text", text: `Run ${params.runId} is already ${run.report.status}\n\n${formatArtifacts(run.report)}` }], details: { run: run.report } };
        run.controller.abort();
        await run.promise;
        return { content: [{ type: "text", text: `Stopped ${params.runId}; transcript and file changes preserved. ${run.report.checkpoint ? "Use action=continue with this runId to resume explicitly." : "No child continuation checkpoint was saved."}\n\n${formatArtifacts(run.report)}` }], details: { run: run.report } };
      }

      const previous = params.action === "continue"
        ? loadRunHistory(ctx.sessionManager, runs).find(({ report }) => report.id === params.runId)?.report
        : undefined;
      if (params.action === "continue" && !previous) throw new Error("Continue requires a runId from this parent session's saved history");
      if (!previous && (!params.agent || !params.task)) throw new Error("action=run requires agent and task");
      if (previous && (params.agent || params.task)) throw new Error("Continuation uses the saved agent and assignment, not replacements");
      const agent = resolveAgent(agents, previous?.agent ?? params.agent!);
      if (!agent) throw new Error(`Unknown subagent '${previous?.agent ?? params.agent}'. Available: ${agents.map(({ name }) => name).join(", ")}`);
      if (agent.invalidTools?.length) throw new Error(`${agent.name} has unsupported tools: ${agent.invalidTools.join(", ")}`);
      const resume = previous ? validateContinuation(previous, agent, ctx.cwd, CHILD_SESSIONS_DIRECTORY) : undefined;
      if (resume && !resolveModelAvailable(resume.model, ctx)) throw new Error(`Saved model '${resume.model}' is unavailable; no replacement will be selected`);
      const task = previous?.task ?? params.task!;
      const writes = agent.tools.some((tool) => tool === "bash" || tool === "edit" || tool === "write");
      const report = startRunReport(REPORTS_DIRECTORY, agent.name, task, ctx.cwd);
      if (previous) { report.continuedFrom = previous.id; saveRunReport(report); }
      saveHistory(report, ctx);
      const runIdentity = identity(report, ctx, params.async === true);
      emitLifecycle(pi, { ...runIdentity, phase: "started" });
      let releaseLock: (() => void) | undefined;
      let questionnaireTool: ToolDefinition;
      try {
        questionnaireTool = await (questionnaire ??= loadQuestionnaire(pi).catch((error) => {
          questionnaire = undefined;
          throw error;
        }));
        releaseLock = writes ? acquireMutationLock(REPORTS_DIRECTORY, ctx.cwd, report.id) : undefined;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        finishRunReport(report, { status: "failed", error: message });
        saveHistory(report, ctx);
        emitLifecycle(pi, { ...runIdentity, phase: "finished", status: "failed", reason: message, claimed: false });
        throw new Error(`${message}\n${formatArtifacts(report)}`);
      }
      const activeRun = trackRun(runs, report, signal, params.async === true, runIdentity);
      if (releaseLock) releases.set(report.id, releaseLock);
      refreshStatus?.();
      const execute = () => executeRun(activeRun, activeRun.signal, ctx, () => runAgent(agent, resume ? continuationPrompt(task) : task, ctx.cwd, activeRun.signal, ctx, pi, {
        runId: report.id,
        resume,
        onRequest: (excerpt, model) => {
          recordRequest(report, excerpt, model);
          saveHistory(report, ctx);
          if (activeRun.activity.waitingSince === undefined) activeRun.activity.lastActivityAt = Date.now();
          refreshStatus?.();
        },
        onCheckpoint: (checkpoint) => { report.checkpoint = checkpoint; saveRunReport(report); saveHistory(report, ctx); },
        questionnaire: questionnaireTool,
        askParent: askParentFor(activeRun, ctx, questionnaireTool),
        decisionModel: decisionModelEnabled(),
        onSession: (sessionPath, model, thinking) => {
          recordRunSession(report, sessionPath, model, thinking);
          saveHistory(report, ctx);
          refreshStatus?.();
        },
        onEvent: (event) => {
          observeActivity(activeRun.activity, event);
          if (captureRunMessage(activeRun.messages, event)) refreshStatus?.();
        },
        onWarning: (warning) => {
          recordRunWarning(report, warning);
          saveHistory(report, ctx);
          refreshStatus?.();
          ctx.ui.notify(`${agent.name}: ${warning}`, "warning");
          if (warning.startsWith("Subagent watchdog")) {
            pi.sendMessage({ customType: "subagent-stall-warning", content: `${agent.name} · Run ID: ${report.id}\n${warning}`, display: true }, { triggerTurn: false });
          }
        },
      }));

      if (params.async) {
        activeRun.promise = execute()
          .then(() => {
            terminal.delete(report.id);
            if (!shuttingDown) ctx.ui.notify(`${agent.name} completed: ${report.filePath}`, "info");
          })
          .catch((error) => {
            const claimed = terminal.get(report.id)?.claimed === true;
            terminal.delete(report.id);
            if (shuttingDown) return;
            const message = `${agent.name} ${report.status}: ${error instanceof Error ? error.message : String(error)}`;
            ctx.ui.notify(message, "error");
            // A user cancellation or failure needs a fresh parent decision; a deliberate stop does not.
            // A lifecycle listener that claimed the terminal event owns that decision instead.
            if (!claimed && (error instanceof ParentQuestionError || report.status === "failed")) {
              pi.sendMessage({ customType: "subagent-run-ended", content: `${message}\nRun ID: ${report.id}\nThis run was stopped and will not be restarted automatically. Choose a safe task-dependent alternative or report the blocker; do not answer for the user.`, display: true }, { deliverAs: "steer", triggerTurn: true });
            }
          });
        return {
          content: [{ type: "text", text: `Started ${agent.name} asynchronously. Run ID: ${report.id}\n${formatArtifacts(report)}` }],
          details: { run: report },
        };
      }

      onUpdate?.({
        content: [{ type: "text", text: `${agent.name} is running…\nReport: ${report.filePath}` }],
        details: { agent: agent.name, report: report.filePath },
      });
      const execution = execute();
      activeRun.promise = execution.then(() => undefined, () => undefined);
      try {
        const result = await execution.finally(() => terminal.delete(report.id));
        const truncated = truncateHead(result.output);
        return {
          content: [{
            type: "text",
            text: `${truncated.content}\n\n${formatArtifacts(report)}`,
          }],
          details: { agent: agent.name, model: result.model, thinking: result.thinking, report: report.filePath, sessions: report.sessionPaths },
        };
      } catch (error) {
        throw new Error(`${error instanceof Error ? error.message : String(error)}\n${formatArtifacts(report)}`);
      }
    },
  };
  pi.registerTool(subagentTool);
}
