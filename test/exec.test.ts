import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { runBinary } from "../src/exec.ts";

process.env.WAYLAND_DISPLAY ??= "wayland-test"; // desktopEnv() needs a display name, never a real one here

/** Running, not gone or a zombie waiting to be reaped. */
const running = (pid: number) => {
  try {
    return !/^\d+ \(.*\) [ZX]/.test(readFileSync(`/proc/${pid}/stat`, "utf8"));
  } catch {
    return false;
  }
};

async function until(check: () => boolean, ms = 2000): Promise<boolean> {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 20))) if (check()) return true;
  return check();
}

describe("helpers Puck runs", () => {
  it("are killed at their timeout, even if they ignore SIGTERM", async () => {
    await expect(runBinary("sh", ["-c", "trap '' TERM; exec sleep 30"], { timeoutMs: 200 })).rejects.toThrow("sh timed out after 0.2 s");
  });

  it("die with Puck when something SIGTERMs it mid-run", async () => {
    // A Puck stuck on a helper that never returns, as with grim on a window the compositor never captures.
    const exec = fileURLToPath(new URL("../src/exec.ts", import.meta.url));
    const script = `const { runBinary } = await import(${JSON.stringify(exec)}); const p = runBinary("sleep", ["30"]); console.log("ready"); await p;`;
    const puck = spawn(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", script], { stdio: ["ignore", "pipe", "inherit"] });
    let helper = 0;
    try {
      await new Promise((resolve, reject) => {
        puck.stdout.once("data", resolve);
        puck.once("exit", (code) => reject(new Error(`Puck exited (${code}) before running its helper`)));
      });
      expect(await until(() => (helper = Number(readFileSync(`/proc/${puck.pid}/task/${puck.pid}/children`, "utf8").split(" ")[0])) > 0)).toBe(true);
      puck.kill("SIGTERM");
      expect(await until(() => !running(helper))).toBe(true);
    } finally {
      puck.kill("SIGKILL");
      if (helper && running(helper)) process.kill(helper, "SIGKILL");
    }
  });
});
