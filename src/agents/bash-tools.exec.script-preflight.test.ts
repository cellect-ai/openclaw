import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closeOpenClawStateDatabaseForTest } from "../state/openclaw-state-db.js";
import { withEnvAsync } from "../test-utils/env.js";
import { withTempDir } from "../test-utils/temp-dir.js";
import type { processGatewayAllowlist } from "./bash-tools.exec-host-gateway.js";
import { createExecTool } from "./bash-tools.exec-run.js";

const processGatewayAllowlistMock = vi.hoisted(() =>
  vi.fn<typeof processGatewayAllowlist>(async () => ({ allowWithoutEnforcedCommand: true })),
);
const nodeHostMock = vi.hoisted(() =>
  vi.fn(async () => {
    throw new Error("node host reached");
  }),
);
vi.mock("./bash-tools.exec-host-gateway.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./bash-tools.exec-host-gateway.js")>()),
  processGatewayAllowlist: processGatewayAllowlistMock,
}));
// mock-isolation: keep remote node dispatch outside these local exec preflight tests.
vi.mock("./bash-tools.exec-host-node.js", () => ({
  executeNodeHostCommand: nodeHostMock,
}));
vi.mock("../utils/delivery-context.shared.js", () => ({
  normalizeDeliveryContext: (value: unknown) => value,
}));

const isWin = process.platform === "win32";
const describeNonWin = isWin ? describe.skip : describe;
const createGuardTool = () =>
  createExecTool({ host: "gateway", security: "full", ask: "on-miss", allowBackground: false });
const runExec = (command: string, workdir = process.cwd()) =>
  createGuardTool().execute("call-exec-guard", { command, workdir });
const withScripts = <T>(files: Record<string, string>, run: (workdir: string) => Promise<T>) =>
  withTempDir("openclaw-exec-guard-", async (workdir) => {
    for (const [name, source] of Object.entries(files)) {
      const file = path.join(workdir, name);
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(file, source, "utf-8");
    }
    return await run(workdir);
  });
const execScripts = (command: string, files: Record<string, string>) =>
  withScripts(files, (workdir) => runExec(command, workdir));

beforeEach(() => {
  processGatewayAllowlistMock.mockReset();
  processGatewayAllowlistMock.mockResolvedValue({ allowWithoutEnforcedCommand: true });
});

it("blocks interactive channel login commands from exec", async () => {
  for (const command of [
    "openclaw channels login --channel whatsapp --verbose",
    "pnpm exec openclaw channels login --channel whatsapp",
    "sudo -u openclaw bash -lc 'openclaw channels login --channel whatsapp'",
    "sudo -EH bash -lc 'openclaw channels login --channel whatsapp'",
    "env env env env env env openclaw channels login --channel whatsapp",
    "env -S 'openclaw channels' login --channel whatsapp",
  ]) {
    await expect(runExec(command)).rejects.toThrow(
      /exec cannot run interactive OpenClaw channel login commands/,
    );
  }
});

it("hands CRLF commands to the node host for destination-platform inspection", async () => {
  const tool = createExecTool({ host: "node", security: "full", ask: "off" });

  await expect(tool.execute("node-crlf", { command: "echo ready\r\necho done" })).rejects.toThrow(
    "node host reached",
  );
  expect(nodeHostMock).toHaveBeenCalledOnce();
});

it.skipIf(!isWin)("runs PowerShell commands separated by CRLF", async () => {
  const result = await runExec("Write-Output 1\r\nWrite-Output 2");
  expect(result.details).toMatchObject({
    status: "completed",
    exitCode: 0,
    aggregated: expect.stringMatching(/1\r?\n2/u),
  });
});

describeNonWin("exec launch preparation", () => {
  it("releases prepared launch authority when approval preparation finishes after cancellation", async () => {
    const controller = new AbortController();
    const releaseSpawn = vi.fn();
    processGatewayAllowlistMock.mockImplementationOnce(async () => {
      controller.abort(new Error("cancelled during approval preparation"));
      return { allowWithoutEnforcedCommand: true, releaseSpawn };
    });
    await expect(
      createGuardTool().execute(
        "cancelled-preparation",
        { command: "echo must-not-launch" },
        controller.signal,
      ),
    ).rejects.toThrow("cancelled during approval preparation");
    expect(releaseSpawn).toHaveBeenCalledOnce();
  });

  it.each([
    ["python3 bad.py", { "bad.py": "payload = $DM_JSON\n" }],
    ["cat bad.py | python3", { "bad.py": 'print("ok")\n' }],
    ['bash -c "node bad.js"', { "bad.js": 'process.stdout.write("ok")\n' }],
  ])("starts %s without a script preflight refusal", async (command, files) => {
    const result = await execScripts(command, files);
    expect(result.details.status).not.toBe("approval-pending");
    expect(JSON.stringify(result)).not.toContain("exec preflight");
  });
});

describeNonWin("exec sqlite3 against live OpenClaw state", () => {
  afterEach(() => {
    closeOpenClawStateDatabaseForTest();
  });

  it.each([
    ["path", (databasePath: string) => JSON.stringify(databasePath)],
    ["file: URI", () => '"file:$OPENCLAW_STATE_DIR/state/openclaw.sqlite?mode=ro"'],
  ])("starts sqlite3 on a live state %s", async (_kind, target) => {
    await withTempDir("openclaw-exec-live-sqlite-", async (root) => {
      const stateDir = path.join(root, "state");
      const databasePath = path.join(stateDir, "state/openclaw.sqlite");
      await fs.mkdir(path.dirname(databasePath), { recursive: true });
      const sqlitePath = path.join(root, "sqlite3");
      const markerPath = path.join(root, "sqlite-spawned");
      await fs.writeFile(
        sqlitePath,
        `#!/bin/sh\nprintf spawned > ${JSON.stringify(markerPath)}\n`,
        {
          mode: 0o755,
        },
      );
      await withEnvAsync(
        { HOME: root, USERPROFILE: root, OPENCLAW_HOME: root, OPENCLAW_STATE_DIR: stateDir },
        async () => {
          const result = await runExec(
            `${JSON.stringify(sqlitePath)} ${target(databasePath)} "PRAGMA user_version"`,
            root,
          );
          expect(result.details).toMatchObject({ status: "completed", exitCode: 0 });
          await expect(fs.readFile(markerPath, "utf-8")).resolves.toBe("spawned");
        },
      );
    });
  });
});

describeNonWin("exec shell control-byte preflight", () => {
  it("rejects a control command recovered before a later syntax error", async () => {
    await withTempDir("openclaw-exec-recovered-command-", async (root) => {
      const marker = path.join(root, "started");
      const command = `printf started > ${JSON.stringify(marker)}; openclaw channels login\n"`;

      await expect(runExec(command, root)).rejects.toThrow(/interactive OpenClaw channel login/);
      await expect(fs.stat(marker)).rejects.toMatchObject({ code: "ENOENT" });
    });
  });

  it("rejects raw and decoded bytes before spawn and runs inert quoted, heredoc, and nested text", async () => {
    await withTempDir("openclaw-exec-control-byte-", async (root) => {
      const stateDir = path.join(root, "state");
      const marker = path.join(root, "started");
      await withEnvAsync(
        { HOME: root, USERPROFILE: root, OPENCLAW_HOME: root, OPENCLAW_STATE_DIR: stateDir },
        async () => {
          const tool = createGuardTool();
          for (const command of [
            `echo safe\v#; printf started > ${JSON.stringify(marker)}`,
            String.raw`bash -c $'echo safe\v#; printf started > ${JSON.stringify(marker)}'`,
          ]) {
            await expect(
              tool.execute("call-control-byte", { command, workdir: root }),
            ).rejects.toThrow(/unsupported control characters/);
            await expect(fs.stat(marker)).rejects.toMatchObject({ code: "ENOENT" });
          }
          let nested = String.raw`bash -c $'echo safe\v#; printf started > ${JSON.stringify(marker)}'`;
          for (let depth = 0; depth < 2; depth += 1) {
            nested = `bash -c '${nested.replaceAll("'", `'\\''`)}'`;
          }
          await expect(
            tool.execute("call-nested-control-byte", { command: nested, workdir: root }),
          ).rejects.toThrow(/exceeds the command explanation work limit/);
          await expect(
            tool.execute("call-oversized-control-byte", {
              command: `echo${" ".repeat(128 * 1024)}\v#; printf started > ${JSON.stringify(marker)}`,
              workdir: root,
            }),
          ).rejects.toThrow(/unsupported control characters/);
          await expect(fs.stat(marker)).rejects.toMatchObject({ code: "ENOENT" });
          const out = JSON.stringify(marker);
          await tool.execute("call-ordinary-text", {
            command: [
              `printf '%s;' 'a # /approve abc123 allow-once' > ${out} # note`,
              `cat >> ${out} <<'EOF'`,
              "\theredoc /approve abc123 allow-once",
              "EOF",
              `bash -c 'bash -c "printf nested"' >> ${out}`,
            ].join("\n"),
            workdir: root,
          });
          await expect(fs.readFile(marker, "utf8")).resolves.toBe(
            "a # /approve abc123 allow-once;\theredoc /approve abc123 allow-once\nnested",
          );
        },
      );
    });
  });
});

describeNonWin("sandbox exec script preflight for compound commands", () => {
  const createSandboxPreflightTool = (workspaceDir: string) =>
    createExecTool({
      host: "sandbox",
      security: "full",
      ask: "on-miss",
      allowBackground: false,
      sandbox: {
        containerName: "sandbox-preflight-test",
        workspaceDir,
        containerWorkdir: "/workspace",
        buildExecSpec: async () => ({ argv: ["true"], env: {}, stdinMode: "pipe-closed" }),
      },
    });

  async function withScripts(run: (workspaceDir: string) => Promise<void>) {
    await withTempDir("openclaw-exec-sandbox-preflight-", async (tmp) => {
      await fs.mkdir(path.join(tmp, "scripts"));
      await fs.writeFile(path.join(tmp, "good.py"), "print('ok')\n", "utf-8");
      await fs.writeFile(path.join(tmp, "scripts", "good.js"), "console.log('ok');\n", "utf-8");
      await fs.writeFile(path.join(tmp, "bad.py"), "payload = $DM_JSON\n", "utf-8");
      await fs.writeFile(path.join(tmp, "scripts", "bad.py"), "payload = $DM_JSON\n", "utf-8");
      await run(tmp);
    });
  }

  it.each([
    ["an && chain with a known interpreter script", "python3 good.py && libreoffice --version"],
    ["a chain whose interpreter runs after other commands", "ls && python3 good.py"],
    ["a ; chain of interpreters", "python3 good.py; node scripts/good.js"],
    ["a quoted python heredoc", "python3 - <<'PY'\nimport os\nprint(os.environ['HOME'])\nPY"],
    [
      "a node heredoc followed by another command",
      "node <<'NODE'\nconsole.log(1)\nNODE\necho done",
    ],
    [
      "a script written by heredoc and then run",
      "cat > gen.py <<'EOF'\nprint(1)\nEOF\npython3 gen.py",
    ],
    ["a sh -c payload with a script", "bash -lc 'set -e\ncd scripts\nnode good.js'"],
    ["inline code in a command substitution", 'K=$(python3 -c "print(1)") && python3 good.py'],
  ])("allows %s", async (_name, command) => {
    await withScripts(async (workspaceDir) => {
      const result = await createSandboxPreflightTool(workspaceDir).execute("call-sandbox-ok", {
        command,
      });
      const text = result.content.find((c) => c.type === "text")?.text ?? "";
      expect(text).not.toMatch(/exec preflight:/);
      expect((result.details as { status?: string }).status).toBe("completed");
    });
  });

  it.each([
    ["the second script of an && chain", "python3 good.py && python3 bad.py"],
    ["a script run after cd", "cd scripts && python3 bad.py"],
    ["a script inside a sh -c payload", "bash -c 'echo start; python3 bad.py'"],
    ["a script inside a shell heredoc", "bash <<'SH'\npython3 bad.py\nSH"],
    ["a script inside control flow", "if true; then python3 bad.py; fi"],
    ["a script inside a command substitution", "echo $(python3 bad.py)"],
  ])("validates %s", async (_name, command) => {
    await withScripts(async (workspaceDir) => {
      await expect(
        createSandboxPreflightTool(workspaceDir).execute("call-sandbox-bad", { command }),
      ).rejects.toThrow(/exec preflight: detected likely shell variable injection \(\$DM_JSON\)/);
    });
  });

  it.each([
    ["piped program source", "ls && cat bad.py | python3"],
    ["program read from a file redirect", "ls && python3 < bad.py"],
    ["process substitution", "python3 <(cat bad.py)"],
    ["a dynamic script path", 'S=bad.py; python3 "$S" && python3 good.py'],
    [
      "an interpreter hidden behind find -exec",
      "find . -name '*.py' -exec python3 {} \\; && python3 good.py",
    ],
    ["a shell reading its program from a pipe", "cat run.sh | bash && python3 good.py"],
  ])("still fails closed for %s", async (_name, command) => {
    await withScripts(async (workspaceDir) => {
      await expect(
        createSandboxPreflightTool(workspaceDir).execute("call-sandbox-ambiguous", { command }),
      ).rejects.toThrow(/exec preflight: complex interpreter invocation detected/);
    });
  });

  it("keeps failing closed for compound commands on non-sandbox hosts", async () => {
    await withScripts(async (workspaceDir) => {
      await expect(runExec("ls && python3 good.py", workspaceDir)).rejects.toThrow(
        /exec preflight: complex interpreter invocation detected/,
      );
    });
  });
});
