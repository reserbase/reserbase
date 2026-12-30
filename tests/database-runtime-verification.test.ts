import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, expect, vi } from "vitest";

import { minimumRuntimeArguments, runRuntimeVerification, successfulRuntimeReceipt } from "../scripts/verify-database-runtime.mjs";

const boundary = vi.hoisted(() => ({ docker: vi.fn(), execute: vi.fn() }));

vi.mock("node:child_process", async (loadOriginal) => ({
  ...await loadOriginal<typeof import("node:child_process")>(),
  execFileSync: boundary.docker,
}));
vi.mock("../scripts/verification-process.mjs", () => ({ executeVerificationCommand: boundary.execute }));

const allTargets = ["postgres-schema", "mysql-database", "mysql-prefix", "sqlite-prefix"];

function plan(...args: string[]) {
  return spawnSync(process.execPath, ["scripts/verify-database-release.mjs", "--plan", ...args], {
    encoding: "utf8",
  });
}

test.each([
  [[], ["current", "minimum"]],
  [["--runtime", "current"], ["current"]],
  [["--runtime", "minimum", "--packed-archives", "archives"], ["minimum"]],
])("runtime plan %j selects %j while keeping all database targets", (args, runtimes) => {
  const result = plan("--phase", "runtime", ...args);
  expect(result.stderr).toBe("");
  expect(result.status).toBe(0);
  expect(JSON.parse(result.stdout)).toMatchObject({
    phases: ["runtime"], runtimes, targets: allTargets.map((key) => ({ key })),
    build: null, buildSkipped: false, useHistoricalCoverage: false,
  });
});

test.each([
  [undefined, ["current", "minimum"]], ["current", ["current"]], ["minimum", ["minimum"]],
] as const)("executes only the selected runtime %s and closes its resources", async (runtime, expected) => {
  const scratch = await mkdtemp(join(tmpdir(), "reserbase-runtime-test-"));
  const sourceDirectory = join(scratch, "source");
  await mkdir(sourceDirectory);
  const records: Array<{ runtime: string; state: string; log?: string }> = [];
  const packedArchives = runtime === "current" ? undefined : join(scratch, "archives");
  if (packedArchives !== undefined) await mkdir(packedArchives);
  let minimumContainer = false;
  let currentWorkspace: string | undefined;
  boundary.docker.mockImplementation((command: string, args: string[]) => {
    if (command !== "docker") throw new Error(`Unexpected executable ${command}`);
    if (args[0] === "inspect" && args[1] === "minimum") {
      return JSON.stringify([{ State: { ExitCode: 0, OOMKilled: false }, HostConfig: { Memory: 1152 * 1024 ** 2 } }]);
    }
    if (args[0] === "inspect" && (args[1] === "postgres" || args[1] === "mysql")) {
      return JSON.stringify([{
        State: { Running: true, OOMKilled: false },
        HostConfig: { Memory: (args[1] === "postgres" ? 384 : 512) * 1024 ** 2 },
        NetworkSettings: { Networks: { fixtures: { Aliases: [args[1]] } } },
      }]);
    }
    if (args[0] === "container") return minimumContainer ? "minimum" : "";
    if (args[0] === "rm" && args[2] === "minimum") {
      minimumContainer = false;
      return "";
    }
    throw new Error(`Unexpected Docker command ${args.join(" ")}`);
  });
  boundary.execute.mockImplementation(async ({ command, cwd, onStdout }) => {
    if (command === "docker") {
      minimumContainer = true;
      onStdout("Runtime: v22.24.0 linux x64 ABI 127 SQLite 3.50.0\n");
      onStdout('Packed consumer at minimum runtime: {"runtime":"v22.24.0"}\n');
    } else {
      currentWorkspace = cwd;
      expect((await stat(cwd)).isDirectory()).toBe(true);
      onStdout(`Runtime: ${process.version} ${process.platform} ${process.arch} ABI ${process.versions.modules} SQLite 3.50.0\n`);
    }
    onStdout(" Test Files 3 passed (3)\n Tests 1 passed (1)\n");
    return { exitCode: 0, signal: null, cleanupDiagnostics: [] };
  });

  const stdout = vi.spyOn(process.stdout, "write").mockReturnValue(true);
  try {
    const result = await runRuntimeVerification({
      root: process.cwd(), sourceDirectory, source: { commit: "a".repeat(40), digest: "b".repeat(64) },
      environment: {}, databaseNetwork: "fixtures", postgresContainer: "postgres", mysqlContainer: "mysql",
      packedArchives, runtime,
      observe: async (record) => { records.push(record); },
    });
    expect(result.runtimes.map(({ runtime }) => runtime)).toEqual(expected);
    expect(records.filter(({ state }) => state === "starting").map(({ runtime }) => runtime)).toEqual(expected);
    expect(records.filter(({ state }) => state === "removed").map(({ runtime }) => runtime))
      .toEqual(runtime === "current" ? [] : ["minimum"]);
    expect(minimumContainer).toBe(false);
    if (currentWorkspace !== undefined) await expect(stat(currentWorkspace)).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    stdout.mockRestore();
    await rm(scratch, { recursive: true, force: true });
    await Promise.all([...new Set(records.flatMap(({ log }) => log ? [dirname(log)] : []))]
      .map((path) => rm(path, { recursive: true, force: true })));
  }
});

test("the minimum runtime runs its native probe, compatibility suite and read-only archive consumer", () => {
  const args = minimumRuntimeArguments("/snapshot", "fixtures", "owner", "/archives");
  expect(args).toContain("1152m");
  expect(args).toContain("/snapshot:/source:ro");
  expect(args).toContain("/archives:/release-archives:ro");
  expect(args).toContain("node:22.24.0-bookworm");
  const script = args.at(-1)!;
  expect(script).toMatch(/SELECT sqlite_version[\s\S]*vitest run[\s\S]*--minimum-consumer \/release-archives/u);
  expect(script).toContain("RESERBASE_BOOKING_LIST_DIALECTS=postgres,mysql,sqlite");
  expect(script).toContain("default-credentials.integration.test.ts");
  expect(script).toContain("oauth-persistence-matrix.integration.test.ts");
  expect(script).toContain("booking-list-database-matrix.integration.test.ts");
  expect(script).not.toContain("pnpm verify");
  expect(minimumRuntimeArguments("/snapshot", "fixtures", "owner").at(-1)).toContain("pnpm verify");
});

test("only the aggregate release partitions current runtime coverage", async () => {
  const { releaseSteps } = await import("../scripts/verify-release.mjs");
  const step = releaseSteps("/evidence").find(({ id }) => id === "runtime-verification")!;
  expect(step.invocation?.[1]).toContain("--matrix-companion");
  expect(plan("--phase", "functional", "--matrix-companion").status).not.toBe(0);
  expect(plan("--phase", "runtime", "--matrix-companion").status).toBe(0);
});

test("runtime receipts require clean process teardown and the selected packed consumer", () => {
  const receipt = {
    runtime: "minimum", exitCode: 0, signal: null, cleanupDiagnostics: [],
    version: "v22.24.0 linux x64 ABI 127 SQLite 3.50.0", files: "3 passed (3)", tests: "1 passed (1)",
  };
  const withConsumer = { ...receipt, packedConsumer: { runtime: "v22.24.0" } };
  expect(successfulRuntimeReceipt(receipt, "/archives")).toBe(false);
  expect(successfulRuntimeReceipt(withConsumer, "/archives")).toBe(true);
  expect(successfulRuntimeReceipt({ ...withConsumer, files: "2 passed (2)" }, "/archives")).toBe(false);
  expect(successfulRuntimeReceipt({ ...withConsumer, tests: "2 passed | 1 skipped (3)" }, "/archives")).toBe(false);
  expect(successfulRuntimeReceipt({ ...withConsumer, cleanupDiagnostics: ["leftover"] }, "/archives")).toBe(false);
  expect(successfulRuntimeReceipt({ ...withConsumer, signal: "SIGTERM" }, "/archives")).toBe(false);
});

test.each([
  [["--runtime", "current"], /runtime phase alone/u],
  [["--phase", "runtime", "--phase", "functional", "--runtime", "current"], /runtime phase alone/u],
  [["--phase", "runtime", "--runtime", "current", "--target", "sqlite-prefix"], /requires all engines/u],
  [["--phase", "runtime", "--runtime", "unknown"], /runtime.*current.*minimum/u],
  [["--phase", "runtime", "--runtime", "current", "--runtime", "minimum"], /one runtime/u],
  [["--phase", "runtime", "--runtime", "current", "--packed-archives", "archives"], /current.*packed archives/u],
  [["--phase", "runtime", "--runtime", "minimum"], /minimum.*packed archives/u],
  [["--phase", "runtime", "--runtime", "minimum", "--packed-archives="], /packed archives/u],
] as const)("rejects unsupported runtime options %j", (args, reason) => {
  const result = plan(...args);
  expect(result.status).toBe(1);
  expect(result.stdout).toBe("");
  expect(result.stderr).toMatch(reason);
});

test.each([
  [["sqlite-prefix", "mysql-database", "postgres-schema"], ["postgres-schema", "mysql-database", "sqlite-prefix"], true],
  [["postgres-schema"], ["postgres-schema"], false],
  [["sqlite-prefix", "mysql-database"], ["mysql-database", "sqlite-prefix"], true],
  [["mysql-prefix"], ["mysql-prefix"], false],
] as const)("the hosted database target plan %j keeps fresh representative coverage", (requested, targets, referenceHost) => {
  const result = plan("--phase", "migration", "--phase", "functional", "--phase", "contention",
    ...requested.flatMap((target) => ["--target", target]));
  expect(result.stderr).toBe("");
  expect(result.status).toBe(0);
  expect(JSON.parse(result.stdout)).toMatchObject({
    phases: ["migration", "functional", "contention"], runtimes: [],
    targets: targets.map((key) => ({ key })), buildSkipped: false, useHistoricalCoverage: false,
    build: {
      hosts: ["meeting-room", "auto-service", "salon", "clinic", "museum", "academy"]
        .map((host) => `@reserbase/example-${host}`).concat(referenceHost ? ["@reserbase/reference-next"] : []),
      dependenciesOf: referenceHost ? [] : ["@reserbase/reference-next"],
    },
  });
});
