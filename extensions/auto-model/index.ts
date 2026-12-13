import { join } from "node:path";
import { getAgentDir, type ExtensionAPI, type ExtensionCommandContext, type ExtensionContext, type InputEvent } from "@earendil-works/pi-coding-agent";
import type { ClassifierAnswer } from "@earendil-works/pi-ai";
import type { ThinkingLevel } from "../subagents/agents.ts";
import { classifyRoute, DECISION_TIMEOUT_MS, decisionCandidates, isLocalModel, onlineCandidates, readAutoModel, readSettings, writeAutoModel, type DecisionCandidate, type DecisionChoice } from "../subagents/decision-model.ts";

const SETTINGS = join(getAgentDir(), "settings.json");
const DESCRIPTION = "Main interactive coding session. The task is the user's latest message; earlier conversation is not shown, so a short follow-up such as 'yes' or 'continue' carries on earlier work.";

// Questions that decide whether a local model is enough.
const LOCAL_QUESTIONS = {
  changes_files: {
    type: "bool",
    instructions: "Does `task` ask the agent to create, edit, or delete files?",
    criteria: {
      true: "The user wants files changed, for example 'fix the typo in README.md' or 'add a test for the parser'.",
      false: "The user only wants information, for example 'which files call fetch?' or 'what does this function return?'. A summary or explanation given in the reply is not a file change.",
    },
  },
  needs_deep_reasoning: {
    type: "bool",
    instructions: "Does `task` need careful multi-step reasoning, such as debugging, design, or planning?",
    criteria: {
      true: "The answer needs investigation or judgment, for example 'why does this test fail intermittently?' or 'how should we split this module?'.",
      false: "The answer is a quick lookup, listing, summary, or short factual reply, for example 'list the extensions in this repo'.",
    },
  },
} as const;
const LOCAL_MAX_PROBABILITY = 0.3;
// Small local models loop on agentic work without reasoning.
const LOCAL_THINKING: ThinkingLevel = "high";

// Truth table: a clear "no" to both questions and an online local model means local; anything else uses Jev's route.
export function localTarget(answers: Record<string, ClassifierAnswer>, candidates: DecisionCandidate[]): DecisionChoice | undefined {
  const no = (id: keyof typeof LOCAL_QUESTIONS) => answers[id]?.type === "bool" && answers[id].probability < LOCAL_MAX_PROBABILITY;
  if (!no("changes_files") || !no("needs_deep_reasoning")) return;
  const local = candidates.filter(({ model }) => isLocalModel(model));
  const pick = local.find(({ thinking }) => thinking === LOCAL_THINKING) ?? local[0];
  return pick && { model: `${pick.model.provider}/${pick.model.id}`, thinking: pick.thinking };
}

// The next model must hold the current conversation and any attached images.
export function routable(candidates: DecisionCandidate[], contextTokens: number, needsImages: boolean): DecisionCandidate[] {
  return candidates.filter(({ model }) => model.contextWindow > contextTokens && (!needsImages || model.input.includes("image")));
}

function enabled(): boolean {
  try {
    return readAutoModel(SETTINGS);
  } catch {
    return false;
  }
}

async function route(pi: ExtensionAPI, event: InputEvent, ctx: ExtensionContext): Promise<void> {
  const settings = readSettings(SETTINGS);
  // "defaults" goes back to the configured default, so one cheap pick does not stick.
  const baseline = typeof settings.defaultProvider === "string" && typeof settings.defaultModel === "string" ? `${settings.defaultProvider}/${settings.defaultModel}` : undefined;
  const baselineThinking = typeof settings.defaultThinkingLevel === "string" ? settings.defaultThinkingLevel as ThinkingLevel : undefined;
  const candidates = await onlineCandidates(routable(decisionCandidates(ctx.scopedModels ?? [], ctx.modelRegistry.getAvailable()), ctx.getContextUsage()?.tokens ?? 0, Boolean(event.images?.length)));
  const { choice, answers } = await classifyRoute({
    task: event.text,
    agent: { name: "main", description: DESCRIPTION, tools: pi.getActiveTools(), model: baseline, thinking: baselineThinking },
    candidates,
    extraQuestions: LOCAL_QUESTIONS,
    classifier: ctx.modelRegistry.getModelOfType("classifier", "typesafe", "jev-latest"),
    classify: (model, context, options) => ctx.modelRegistry.classify(model, context, options),
    signal: new AbortController().signal,
    timeoutMs: DECISION_TIMEOUT_MS,
  });
  const target = localTarget(answers, candidates) ?? choice ?? (baseline ? { model: baseline, thinking: baselineThinking } : undefined);
  if (!target) return;
  const slash = target.model.indexOf("/");
  const model = ctx.modelRegistry.find(target.model.slice(0, slash), target.model.slice(slash + 1));
  if (!model) throw new Error(`${target.model} is not in the model registry`);
  if (`${ctx.model?.provider}/${ctx.model?.id}` !== target.model && !(await pi.setModel(model))) throw new Error(`no credentials for ${target.model}`);
  if (target.thinking) pi.setThinkingLevel(target.thinking);
}

export default function autoModel(pi: ExtensionAPI) {
  // Green dot: routing works (or has not run yet); red dot: the last routing failed.
  const showStatus = (ctx: ExtensionContext, ok = true) => ctx.ui.setStatus("auto-model", enabled() ? `${ctx.ui.theme.fg(ok ? "success" : "error", "●")} auto-model` : undefined);

  pi.on("session_start", (_event, ctx) => showStatus(ctx));

  pi.on("input", async (event, ctx) => {
    // Steering and follow-up messages join a run whose model is already fixed.
    if (event.streamingBehavior || !event.text.trim() || !enabled()) return;
    try {
      await route(pi, event, ctx);
      showStatus(ctx);
    } catch (error) {
      showStatus(ctx, false);
      const current = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : "the current model";
      ctx.ui.notify(`Auto model failed, keeping ${current}: ${error instanceof Error ? error.message : String(error)}`, "warning");
    }
  });

  pi.registerCommand("auto-model", {
    description: "Let Jev pick the model and thinking level for each prompt (on|off, global)",
    handler: async (args: string, ctx: ExtensionCommandContext) => {
      const argument = args.trim();
      if (argument && argument !== "on" && argument !== "off") {
        ctx.ui.notify("Usage: /auto-model [on|off]", "error");
        return;
      }
      try {
        if (argument) writeAutoModel(SETTINGS, argument === "on");
        showStatus(ctx);
        if (argument === "on" && !ctx.modelRegistry.getProviderAuthStatus("typesafe").configured) ctx.ui.notify("Auto model is on, but TypeSafe authentication may be missing; use /login typesafe or set TYPESAFE_API_KEY.", "warning");
        else ctx.ui.notify(`Auto model is ${readAutoModel(SETTINGS) ? "on" : "off"}`, "info");
      } catch (error) {
        ctx.ui.notify(`Could not ${argument ? "update" : "read"} the auto model setting: ${error instanceof Error ? error.message : String(error)}`, "error");
      }
    },
  });
}
