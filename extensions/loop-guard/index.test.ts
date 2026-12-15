import assert from "node:assert/strict";
import test from "node:test";
import { createGuard } from "./index.ts";

const A = { command: "grep -rn installers lib/ | head -5" };
const B = { command: "grep -rn installers lib/ | head -5; grep -rn workers lib/" };

test("blocks an A-B-A-B loop on the third A", () => {
  const g = createGuard();
  assert.deepEqual([A, B, A, B, A].map(i => g.check("bash", i)), ["ok", "ok", "ok", "ok", "block"]);
});

test("stops after three blocks in a row", () => {
  const g = createGuard();
  g.check("bash", A);
  g.check("bash", A);
  assert.deepEqual([1, 2, 3].map(() => g.check("bash", A)), ["block", "block", "stop"]);
});

test("an edit allows the same check again", () => {
  const g = createGuard();
  g.check("bash", A);
  g.check("bash", A);
  g.check("edit", { path: "x" });
  assert.equal(g.check("bash", A), "ok");
});

test("reset clears the history", () => {
  const g = createGuard();
  g.check("bash", A);
  g.check("bash", A);
  g.reset();
  assert.equal(g.check("bash", A), "ok");
});
