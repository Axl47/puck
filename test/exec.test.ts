import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { runBinary } from "../src/exec.ts";

process.env.WAYLAND_DISPLAY ??= "wayland-test"; // desktopEnv() needs a display name, never a real one here

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

describe("helpers Puck runs", () => {
  it("time out with an error that says so", async () => {
    await expect(runBinary("sleep", ["30"], { timeoutMs: 200 })).rejects.toThrow("sleep timed out after 0.2 s");
  });

  it("die with Puck when something SIGTERMs it mid-run", async () => {
    // A Puck stuck on a helper that never returns, as with grim on a window the compositor never captures.
    const exec = fileURLToPath(new URL("../src/exec.ts", import.meta.url));
    const script = `const { runBinary } = await import(${JSON.stringify(exec)}); const p = runBinary("sleep", ["30"]); console.log("ready"); await p;`;
    const puck = spawn(process.execPath, ["--input-type=module", "-e", script], { stdio: ["ignore", "pipe", "inherit"] });
    await new Promise((r) => puck.stdout.once("data", r));
    const helper = await waitForChild(puck.pid!);
    puck.kill("SIGTERM");
    await new Promise((r) => puck.once("exit", r));
    expect(alive(helper)).toBe(false);
  });
});

/** The pid of `parent`'s first child, from /proc. */
async function waitForChild(parent: number): Promise<number> {
  for (let i = 0; i < 50; i++) {
    const kids = readFileSync(`/proc/${parent}/task/${parent}/children`, "utf8").trim();
    if (kids) return Number(kids.split(" ")[0]);
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error("no helper started");
}
