import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const WINDOW = 10;
const MAX_REPEATS = 2;
const MAX_BLOCKS = 3;

// Local models (Qwen4 without thinking) can repeat the same tool calls for 100+ turns.
export function createGuard() {
  let recent: string[] = [];
  let blocks = 0;
  return {
    reset() {
      recent = [];
      blocks = 0;
    },
    check(toolName: string, input: unknown): "ok" | "block" | "stop" {
      // A file change can make an earlier check worth running again.
      if (toolName === "edit" || toolName === "write") recent = [];
      const key = `${toolName} ${JSON.stringify(input)}`;
      if (recent.filter(k => k === key).length >= MAX_REPEATS) {
        return ++blocks >= MAX_BLOCKS ? "stop" : "block";
      }
      blocks = 0;
      recent = [...recent, key].slice(-WINDOW);
      return "ok";
    },
  };
}

export default function loopGuard(pi: ExtensionAPI) {
  const guard = createGuard();

  pi.on("session_start", () => guard.reset());
  pi.on("before_agent_start", () => guard.reset());

  pi.on("tool_call", (event, ctx) => {
    if (!ctx.model?.baseUrl?.startsWith("http://")) return;
    const verdict = guard.check(event.toolName, event.input);
    if (verdict === "ok") return;
    if (verdict === "stop") {
      ctx.ui.notify(`loop-guard: stopped the run, ${event.toolName} kept repeating`, "warning");
      return { block: true, terminate: true, reason: "Stopped: the same tool call kept repeating. Wait for the user." };
    }
    ctx.ui.notify(`loop-guard: blocked a repeated ${event.toolName} call`, "warning");
    return {
      block: true,
      reason: `Blocked: you already made this exact ${event.toolName} call ${MAX_REPEATS} times. `
        + "Its result will not change. Use the results you have, try a different approach, or ask the user.",
    };
  });
}
