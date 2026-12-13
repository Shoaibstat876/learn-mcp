// Step 17: runs scripts/check-architecture.sh with the right bash (npm run check:architecture).
// On Windows a bare `bash` can be WSL's (C:\Windows\System32\bash.exe), which would read a different
// file system, so Git Bash is required there; on Linux and macOS the system bash is used.
// The check's exit code (0 passed, 1 violations, 2 could not run) is passed through unchanged.

import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";

export function findBash(): string {
  if (process.platform !== "win32") return "bash";
  const candidates = [process.env.ARCH_BASH, "C:\\Program Files\\Git\\bin\\bash.exe", "C:\\Program Files\\Git\\usr\\bin\\bash.exe"];
  const found = candidates.find((path) => path !== undefined && path !== "" && existsSync(path));
  if (found === undefined) throw new Error("Git Bash was not found. Install Git for Windows, or set ARCH_BASH to its bash.exe.");
  return found;
}

if (import.meta.main) {
  const step = join(import.meta.dirname, "..");
  const run = spawnSync(findBash(), [join(step, "scripts", "check-architecture.sh").replace(/\\/g, "/"), step.replace(/\\/g, "/")], { stdio: "inherit" });
  process.exitCode = run.status ?? 2;
}
