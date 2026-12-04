import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { describe, expect, it, vi } from "vitest";
import { createSandboxProcessCleanup } from "./process-cleanup.js";

const execFileAsync = promisify(execFile);

describe("createSandboxProcessCleanup", () => {
  it("exits early without sleeping when no owned processes exist", async () => {
    let capturedScript = "";
    let capturedArgs: string[] = [];
    const runShellCommand = vi.fn(async (spec: { script: string; args?: string[] }) => {
      capturedScript = spec.script;
      capturedArgs = spec.args ?? [];
      return { stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), code: 0 };
    });

    const cleanup = createSandboxProcessCleanup(runShellCommand, {});
    await cleanup.terminate();

    expect(runShellCommand).toHaveBeenCalledOnce();
    expect(capturedScript).toContain('[ -n "$owned" ] || exit 0');

    const startedAt = Date.now();
    await execFileAsync("/bin/sh", ["-c", capturedScript, "_", ...capturedArgs]);
    expect(Date.now() - startedAt).toBeLessThan(500);
  });

  it("terminates a live owned process and exits quickly once it stops", async () => {
    let capturedScript = "";
    let capturedArgs: string[] = [];
    const runShellCommand = vi.fn(async (spec: { script: string; args?: string[] }) => {
      capturedScript = spec.script;
      capturedArgs = spec.args ?? [];
      return { stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), code: 0 };
    });

    const cleanup = createSandboxProcessCleanup(runShellCommand, {});
    await cleanup.terminate();

    const child = spawn("/bin/sh", ["-c", "sleep 30"], {
      env: { ...process.env, ...cleanup.env },
      stdio: "ignore",
    });
    try {
      await new Promise((resolve) => setTimeout(resolve, 50));
      const startedAt = Date.now();
      await execFileAsync("/bin/sh", ["-c", capturedScript, "_", ...capturedArgs]);
      const elapsedMs = Date.now() - startedAt;
      expect(elapsedMs).toBeLessThan(900);
    } finally {
      child.kill("SIGKILL");
    }
  });
});
