import { execFileSync, spawnSync } from "node:child_process";
import { X509Certificate } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { beforeAll, describe, expect } from "vitest";
import { createCommandTest, type CommandFixture } from "./helpers/command-fixture.js";

const it = createCommandTest();
const script = path.resolve("scripts/docker/cellect-nss-distrust.sh");
const policy = path.resolve("scripts/docker/chromium-policies/cellect-emudhra-distrust.json");
const hasTool = (name: string) => spawnSync("sh", ["-c", `command -v ${name}`]).status === 0;
const nssTools = hasTool("certutil") && hasTool("openssl");
// CI images without libnss3-tools skip the certutil-backed cases visibly;
// OPENCLAW_REQUIRE_NSS_TOOLS=1 turns that skip into a failure.
const requireNssTools = process.env.OPENCLAW_REQUIRE_NSS_TOOLS === "1";

function writePems(dir: string) {
  const ders: string[] = JSON.parse(fs.readFileSync(policy, "utf8")).CADistrustedCertificates;
  fs.mkdirSync(dir);
  return ders.map((der, i) => {
    const cert = new X509Certificate(Buffer.from(der, "base64"));
    const file = path.join(dir, `${String(i).padStart(2, "0")}.pem`);
    fs.writeFileSync(file, cert.toString());
    return { file, subject: cert.subject, fp: cert.fingerprint256.replaceAll(":", "") };
  });
}

function setup(command: CommandFixture) {
  const root = command.createTempDir("nss-distrust-");
  const pems = writePems(path.join(root, "pems"));
  const home = path.join(root, "home");
  const db = `sql:${path.join(home, ".pki/nssdb")}`;
  const certutil = (...args: string[]) =>
    execFileSync("certutil", ["-d", db, ...args], { encoding: "utf8", stdio: "pipe" });
  const run = (args: string[] = [], env: Record<string, string> = {}) =>
    command.run("/bin/sh", [script, ...args], {
      env: {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        HOME: home,
        CELLECT_NSS_DISTRUST_PEMS: path.join(root, "pems"),
        ...env,
      },
      timeout: 30000,
    });
  const createDb = () => {
    fs.mkdirSync(path.join(home, ".pki/nssdb"), { recursive: true });
    certutil("-N", "--empty-password");
  };
  return { root, pems, home, certutil, run, createDb };
}

describe("cellect-nss-distrust without certutil", () => {
  it("exits non-zero and reports zero coverage", async ({ command }) => {
    const f = setup(command);
    const result = await f.run([], { PATH: "/nonexistent" });
    expect(result.status).not.toBe(0);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("coverage=0/17 certutil missing");
  });
});

describe.skipIf(!nssTools && !requireNssTools)(
  "cellect-nss-distrust with real certutil (skipped when certutil or openssl is absent)",
  () => {
    beforeAll(() => {
      if (!nssTools) {
        throw new Error("OPENCLAW_REQUIRE_NSS_TOOLS=1 but certutil or openssl is not installed");
      }
    });

    it("seeds a fresh DB to 17/17, on stderr only, then writes nothing", async ({ command }) => {
      const f = setup(command);
      const first = await f.run();
      expect(first, first.stderr).toMatchObject({ status: 0, stdout: "" });
      expect(first.stderr).toContain("coverage=17/17");
      const cert9 = path.join(f.home, ".pki/nssdb/cert9.db");
      const before = fs.statSync(cert9).mtimeMs;
      const listing = f.certutil("-L");
      const second = await f.run();
      expect(second.status).toBe(0);
      expect(second.stderr).toContain("coverage=17/17");
      expect(fs.statSync(cert9).mtimeMs).toBe(before);
      expect(f.certutil("-L")).toBe(listing);
      expect((await f.run(["--check"])).status).toBe(0);
    });

    it("reaches 17/17 when its fingerprint nickname holds an unrelated cert", async ({
      command,
    }) => {
      const f = setup(command);
      f.createDb();
      const unrelated = path.join(f.root, "unrelated.pem");
      execFileSync(
        "openssl",
        [
          "req",
          "-x509",
          "-newkey",
          "ec",
          "-pkeyopt",
          "ec_paramgen_curve:P-256",
          "-nodes",
          "-keyout",
          path.join(f.root, "unrelated.key"),
          "-subj",
          "/CN=unrelated",
          "-days",
          "1",
          "-out",
          unrelated,
        ],
        { stdio: "pipe" },
      );
      const taken = `cellect-distrust-${f.pems[5].fp.slice(0, 16)}`;
      f.certutil("-A", "-a", "-n", taken, "-t", "C,,", "-i", unrelated);
      const result = await f.run();
      expect(result, result.stderr).toMatchObject({ status: 0 });
      expect(result.stderr).toContain("coverage=17/17");
      expect(f.certutil("-L")).toMatch(new RegExp(`${taken}\\s+C,,`));
    });

    it("does not count a trusted duplicate under a shared nickname", async ({ command }) => {
      const f = setup(command);
      const [first, second] = f.pems.filter((pem, i) =>
        f.pems.some((other, j) => j !== i && other.subject === pem.subject),
      );
      expect(first.subject).toBe(second.subject);
      f.createDb();
      for (const pem of f.pems) {
        if (pem !== second) {
          f.certutil(
            "-A",
            "-a",
            "-n",
            pem === first ? "shared" : pem.fp,
            "-t",
            "p,p,p",
            "-i",
            pem.file,
          );
        }
      }
      f.certutil("-A", "-a", "-n", "shared", "-t", "C,C,C", "-i", second.file);
      const check = await f.run(["--check"]);
      expect(check.status).not.toBe(0);
      expect(check.stderr).toContain("coverage=16/17");
      const repaired = await f.run();
      expect(repaired, repaired.stderr).toMatchObject({ status: 0 });
      expect(repaired.stderr).toContain("coverage=17/17");
      expect(f.certutil("-L")).not.toMatch(/C,C,C/);
    });

    it("fails closed when a PEM is missing", async ({ command }) => {
      const f = setup(command);
      fs.rmSync(f.pems[3].file);
      const result = await f.run();
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain("coverage=16/17");
    });
  },
);
