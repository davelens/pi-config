import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const repo = resolve(import.meta.dirname, "..");
const root = mkdtempSync(join(repo, ".auto-model-test-"));
process.on("exit", () => rmSync(root, { recursive: true, force: true }));
process.env.PI_CODING_AGENT_DIR = root;
const modules = join(repo, "install/releases", readFileSync(join(repo, "install/current-version"), "utf8").trim(), "node_modules");
const { createJiti } = await import(pathToFileURL(join(modules, "jiti/lib/jiti.mjs")).href);
const jiti = createJiti(import.meta.url, { alias: {
  "@earendil-works/pi-ai": join(modules, "@earendil-works/pi-ai/dist/index.js"),
  "@earendil-works/pi-coding-agent": join(modules, "@earendil-works/pi-coding-agent/dist/index.js"),
} });
const { default: autoModel, localTarget, routable } = await jiti.import(join(repo, "extensions/auto-model/index.ts"));
const { onlineCandidates } = await jiti.import(join(repo, "extensions/subagents/decision-model.ts"));
const realFetch = globalThis.fetch;
// Fake local servers: 127.0.0.1:9 serves "big" and "small", 127.0.0.1:8 is down.
const probes = [];
globalThis.fetch = async (url) => {
  probes.push(String(url));
  if (String(url) === "http://127.0.0.1:9/models") return Response.json({ data: [{ id: "big" }, { id: "small" }] });
  throw new TypeError("fetch failed");
};

const settingsPath = join(root, "settings.json");
const model = (provider, id, extra = {}) => ({ id, name: id, api: "openai-completions", provider, baseUrl: "http://127.0.0.1:9", reasoning: false, input: ["text"], cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 }, contextWindow: 128000, maxTokens: 8192, ...extra });
const big = model("fake", "big", { baseUrl: "claude-bridge", reasoning: true, input: ["text", "image"], contextWindow: 1000000 });
const small = model("fake", "small", { reasoning: true, contextWindow: 32000 });
const models = [big, small];

// Candidate filtering by context size and image support.
{
  const candidates = [{ model: big, thinking: "high" }, { model: small, thinking: "off" }];
  assert.deepEqual(routable(candidates, 10000, false), candidates);
  assert.deepEqual(routable(candidates, 50000, false), [candidates[0]], "a model too small for the conversation is dropped");
  assert.deepEqual(routable(candidates, 0, true), [candidates[0]], "a text-only model is dropped when images are attached");
}

// Only models a local server serves right now are candidates; remote providers are not probed.
{
  const offline = model("radiance", "qwen", { baseUrl: "http://127.0.0.1:8" });
  const unlisted = model("llamacpp", "gemma", { baseUrl: "http://127.0.0.1:9" });
  const remote = model("claude-bridge", "opus", { baseUrl: "claude-bridge" });
  const tls = model("openai-codex", "gpt", { baseUrl: "https://example.test" });
  const pairs = [big, small, offline, unlisted, remote, tls].map((model) => ({ model, thinking: "off" }));
  probes.length = 0;
  assert.deepEqual((await onlineCandidates(pairs)).map(({ model }) => `${model.provider}/${model.id}`), ["fake/big", "fake/small", "claude-bridge/opus", "openai-codex/gpt"]);
  assert.deepEqual(probes.sort(), ["http://127.0.0.1:8/models", "http://127.0.0.1:9/models"], "each local server is probed once");
}

// Local truth table: only a clear "no" to both questions picks the local model.
{
  const pairs = [{ model: big, thinking: "high" }, { model: small, thinking: "off" }, { model: small, thinking: "low" }];
  const bools = (changes, deep) => ({ changes_files: { type: "bool", probability: changes }, needs_deep_reasoning: { type: "bool", probability: deep } });
  assert.deepEqual(localTarget(bools(0.1, 0.1), pairs), { model: "fake/small", thinking: "low" });
  assert.equal(localTarget(bools(0.5, 0.1), pairs), undefined, "unsure about file changes");
  assert.equal(localTarget(bools(0.1, 0.9), pairs), undefined, "needs deep reasoning");
  assert.equal(localTarget({}, pairs), undefined, "missing answers");
  assert.equal(localTarget(bools(0.1, 0.1), [pairs[0]]), undefined, "no local model online");
  assert.deepEqual(localTarget(bools(0.1, 0.1), [pairs[1]]), { model: "fake/small", thinking: "off" }, "falls back to a supported level");
}

const handlers = {};
const commands = {};
const calls = [];
const notices = [];
let answer;
const pi = {
  on: (event, handler) => handlers[event] = handler,
  registerCommand: (name, command) => commands[name] = command,
  getActiveTools: () => ["read", "edit"],
  setModel: async (target) => { calls.push(`model:${target.provider}/${target.id}`); return true; },
  setThinkingLevel: (level) => calls.push(`thinking:${level}`),
};
const statuses = [];
const ctx = {
  model: big,
  scopedModels: [],
  getContextUsage: () => ({ tokens: 1000, contextWindow: 1000000, percent: 0 }),
  modelRegistry: {
    getAvailable: () => models,
    find: (provider, id) => models.find((candidate) => candidate.provider === provider && candidate.id === id),
    getModelOfType: () => ({ provider: "typesafe", id: "jev-latest" }),
    getProviderAuthStatus: () => ({ configured: true }),
    classify: async (_classifier, context) => {
      const ids = Object.keys(context.questions.route.criteria);
      return answer(ids, context);
    },
  },
  ui: { notify: (message, level) => notices.push(`${level}: ${message}`), setStatus: (_key, text) => statuses.push(text), theme: { fg: (color, text) => `<${color}>${text}` } },
};
let local = { changes_files: 0.9, needs_deep_reasoning: 0.9 };
const choose = (pick) => answer = (_ids, context) => ({ stopReason: "stop", answers: {
  ...Object.fromEntries(Object.entries(local).map(([id, probability]) => [id, { type: "bool", probability }])),
  route: { type: "choice", choice: Object.keys(context.questions.route.criteria).find((id) => pick(id, context.questions.route.criteria[id])) },
} });
const prompt = (text, extra = {}) => handlers.input({ type: "input", text, source: "interactive", ...extra }, ctx);

autoModel(pi);
writeFileSync(settingsPath, JSON.stringify({ defaultProvider: "fake", defaultModel: "big", defaultThinkingLevel: "high" }));

// Off by default: no routing.
choose((id) => id !== "defaults");
await prompt("List the files");
assert.deepEqual(calls, []);

// Toggle on, persisted in global settings without losing other keys.
await commands["auto-model"].handler("on", ctx);
assert.equal(JSON.parse(readFileSync(settingsPath, "utf8")).autoModel, true);
assert.equal(JSON.parse(readFileSync(settingsPath, "utf8")).defaultModel, "big");

// Jev picks a cheap pair: the session switches model and thinking.
choose((_id, criteria) => criteria.includes('"fake/small"'));
await prompt("List the files");
assert.deepEqual(calls.splice(0), ["model:fake/small", "thinking:off"]);
assert.equal(statuses.at(-1), "<success>● auto-model");

// "defaults" goes back to the configured default model and thinking level.
choose((id) => id === "defaults");
ctx.model = small;
await prompt("Refactor the parser");
assert.deepEqual(calls.splice(0), ["model:fake/big", "thinking:high"]);
assert.equal(statuses.at(-1), "<success>● auto-model");
ctx.model = big;

// A quick read-only task goes to the online local model, whatever the route answer says; both questions share one request.
let questionIds;
choose((id) => id === "defaults");
const routeAnswer = answer;
answer = (ids, context) => { questionIds = Object.keys(context.questions); return routeAnswer(ids, context); };
local = { changes_files: 0.05, needs_deep_reasoning: 0.1 };
await prompt("Which files call fetch?");
assert.deepEqual(questionIds.sort(), ["changes_files", "needs_deep_reasoning", "route"]);
assert.deepEqual(calls.splice(0), ["model:fake/small", "thinking:low"]);
local = { changes_files: 0.9, needs_deep_reasoning: 0.9 };

// Steering and follow-up messages are not routed.
await prompt("also check tests", { streamingBehavior: "steer" });
assert.deepEqual(calls, []);

// A failed classification warns and keeps the current model.
answer = () => ({ stopReason: "error", errorMessage: "boom" });
await prompt("Fix the bug");
assert.deepEqual(calls, []);
assert.match(notices.at(-1), /^warning: Auto model failed, keeping fake\/big/);
assert.equal(statuses.at(-1), "<error>● auto-model");

// Toggle off: no routing.
await commands["auto-model"].handler("off", ctx);
assert.equal(JSON.parse(readFileSync(settingsPath, "utf8")).autoModel, false);
assert.equal(statuses.at(-1), undefined, "status is cleared when off");
choose((_id, criteria) => criteria.includes('"fake/small"'));
await prompt("List the files");
assert.deepEqual(calls, []);

await commands["auto-model"].handler("maybe", ctx);
assert.match(notices.at(-1), /^error: Usage/);

// Live check against the real local servers; skipped when the user's models.json is absent.
const modelsJson = join(repo, "models.json");
if (process.env.AUTO_MODEL_LIVE === "1") {
  globalThis.fetch = realFetch;
  const providers = JSON.parse(readFileSync(modelsJson, "utf8")).providers;
  const pairs = Object.entries(providers).flatMap(([provider, config]) => config.models.map((entry) => ({ model: { provider, id: entry.id, baseUrl: config.baseUrl }, thinking: "off" })));
  console.log("live online local models:", (await onlineCandidates(pairs)).map(({ model }) => `${model.provider}/${model.id}`));
}

console.log("auto-model tests passed");
