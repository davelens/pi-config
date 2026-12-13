import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const repo = resolve(import.meta.dirname, "..");
const versionFile = join(repo, "install/current-version");

// The managed install that bin/pi runs; a global npm install otherwise.
export const piRoot = existsSync(versionFile)
  ? join(repo, "install/releases", readFileSync(versionFile, "utf8").trim(), "node_modules/@earendil-works/pi-coding-agent")
  : join(execFileSync("npm", ["root", "-g"], { encoding: "utf8" }).trim(), "@earendil-works/pi-coding-agent");

// Pi's dependencies are nested in a global npm install and flat in a managed release.
export function piDependency(name) {
  const nested = join(piRoot, "node_modules", name);
  return existsSync(nested) ? nested : join(piRoot, "../..", name);
}
