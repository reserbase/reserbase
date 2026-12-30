import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vitest";

import { assertSQLiteDeploymentDocumentation } from "../scripts/sqlite-release-documentation.mjs";
import {
  ReleaseCommandError,
  benchmarkValidationStage,
  publishBenchmarkFailure,
  publishDeliveryDiagnostics,
  reportDeliveryBrowserObservation,
  runReleasePhase,
  withReleaseCleanup,
} from "../scripts/release-diagnostics.mjs";

const fakeSecret = "secret-test-session-token";

test.each([
  ["PostgreSQL read p95 is 333 ms, above 300 ms", "read-p95"],
  ["PostgreSQL write p95 is 1005 ms, above 1000 ms", "write-p95"],
  ["Dispatch timing did not follow the offered schedule", "dispatch"],
  ["Ten booking attempts must overlap concurrently", "burst"],
  ["Committed inventory capacity was oversold or did not match the successful booking", "capacity"],
  ["Exactly one successful booking must match independent committed truth per burst", "booking"],
  ["The other nine concurrent booking attempts must be expected capacity conflicts", "conflicts"],
  ["PostgreSQL unexpected errors reached one percent", "error-rate"],
  ["Sustained unrelated-read starvation during booking contention", "read-gap"],
  [fakeSecret, "validation"],
])("reports a fixed benchmark category for %s", (message, stage) => {
  const records: string[] = [];
  const category = benchmarkValidationStage(message + "\n" + fakeSecret);
  publishBenchmarkFailure("benchmark-failure:postgres:" + category, (line: string) => records.push(line));
  expect(records).toEqual([`benchmark-failure:postgres:${stage}\n`]);
});

test("only known benchmark stages reach the public failure log", () => {
  const records: string[] = [];
  publishBenchmarkFailure([
    fakeSecret, "benchmark-failure:postgres:validation",
    "benchmark-failure:mysql:workload " + fakeSecret,
    "benchmark-failure:postgres:" + fakeSecret, "benchmark-failure:other:workload",
  ].join("\n"), (line: string) => records.push(line));
  expect(records).toEqual(["benchmark-failure:postgres:validation\n"]);
});

test("the SQLite deployment check requires README single-node wording", async () => {
  const directory = await mkdtemp(join(tmpdir(), "reserbase-sqlite-documentation-"));
  try {
    const readme = join(directory, "README.md");
    await writeFile(readme, "SQLite supports local tests.\nPostgreSQL supports single-node deployments.\n");
    await expect(assertSQLiteDeploymentDocumentation(directory)).rejects.toThrow(/SQLite single-node/u);
    await writeFile(readme, "SQLite supports single-node deployments with one application process and one database file.\n");
    await expect(assertSQLiteDeploymentDocumentation(directory)).resolves.toBeUndefined();
  } finally {
    await rm(directory, { force: true, recursive: true });
  }
});

test.each([
  ["build", null, "not-required"],
  ["fixture", null, "not-required"],
  ["readiness", null, "not-required"],
  ["browser-startup", null, "not-required"],
  ["interaction", "WEBHOOK-ROTATE", "not-required"],
  ["teardown", null, "failed"],
])("reports a failed %s phase without exposing the cause", async (phase, caseId, cleanup) => {
  const records: string[] = [];
  const failure = new Error(fakeSecret);
  await expect(runReleasePhase(
    { step: "delivery-browser", phase, caseId, write: (line: string) => records.push(line) },
    () => Promise.reject(failure),
  )).rejects.toBe(failure);
  expect(records.join("")).not.toContain(fakeSecret);
  expect(records.map((line) => JSON.parse(line))).toEqual([{
    type: "release-diagnostic", step: "delivery-browser", phase, caseId,
    durationMs: expect.any(Number), exitCode: 1, signal: null, cleanup,
  }]);
});

test("reports process exit, signal and cleanup independently", async () => {
  const records: string[] = [];
  const failure = new ReleaseCommandError(fakeSecret, {
    exitCode: 143, signal: "SIGTERM", cleanupDiagnostics: [fakeSecret],
  });
  await expect(runReleasePhase(
    { step: "delivery-browser", phase: "build", write: (line: string) => records.push(line) },
    () => Promise.reject(failure),
  )).rejects.toBe(failure);
  expect(records.map((line) => JSON.parse(line))).toEqual([{
    type: "release-diagnostic", step: "delivery-browser", phase: "build", caseId: null,
    durationMs: expect.any(Number), exitCode: 143, signal: "SIGTERM", cleanup: "failed",
  }]);
});

test("forwards only validated delivery metadata from private command stdout", () => {
  const valid = {
    type: "release-diagnostic", step: "delivery-browser", phase: "interaction", caseId: "WAITLIST-PROMOTE",
    durationMs: 10, exitCode: 0, signal: null, cleanup: "not-required",
  };
  const privateOutput = [
    fakeSecret,
    JSON.stringify({ ...valid, caseId: "SECRET-TEST-SESSION-TOKEN" }),
    JSON.stringify({ ...valid, step: "runtime-verification" }),
    JSON.stringify({ ...valid, signal: fakeSecret }),
    JSON.stringify({ ...valid, signal: { toString: fakeSecret } }),
    JSON.stringify({ ...valid, headers: { authorization: fakeSecret } }),
    JSON.stringify(valid),
  ].join("\n");
  const publicOutput: string[] = [];
  expect(publishDeliveryDiagnostics(privateOutput, (line: string) => publicOutput.push(line))).toBe(true);
  expect(publicOutput.map((line) => JSON.parse(line))).toEqual([valid]);
});

test("assigns a partial browser batch failure to the active flow", () => {
  const records: string[] = [];
  const write = (line: string) => records.push(line);
  const cases = [{ caseId: "WAITLIST-PROMOTE", end: 3 }, { caseId: "NOTIFICATION-PUT", end: 7 }];
  reportDeliveryBrowserObservation({ phase: "batch", durationMs: 500, exitCode: 7, signal: null, passed: false,
    commands: [
      { passed: true }, { passed: true }, { passed: true }, { passed: true, evidenceStatus: 200 },
      { passed: false, error: fakeSecret },
    ] }, cases, write);
  expect(records.map((line) => JSON.parse(line))).toEqual([
    expect.objectContaining({ phase: "browser-startup", caseId: null, exitCode: 0 }),
    expect.objectContaining({ phase: "interaction", caseId: "WAITLIST-PROMOTE", exitCode: 0 }),
    expect.objectContaining({ phase: "interaction", caseId: "NOTIFICATION-PUT", exitCode: 7 }),
    expect.objectContaining({ phase: "interaction", caseId: null, exitCode: 7, durationMs: 500 }),
  ]);
  expect(records.join("")).not.toContain(fakeSecret);
});

test("preserves the original failure when teardown also fails", async () => {
  const primary = new Error("interaction failed");
  const teardown = new Error("teardown failed");
  let cleaned = false;
  const cleanup = () => {
    cleaned = true;
    throw teardown;
  };
  await expect(withReleaseCleanup(() => Promise.reject(primary), cleanup)).rejects.toBe(primary);
  expect(cleaned).toBe(true);
  await expect(withReleaseCleanup(() => Promise.resolve(), cleanup)).rejects.toBe(teardown);
});

test("matrix failures expose only known phases, scenario keys and tracked test files", async () => {
  const { publishMatrixFailure } = await import("../scripts/release-diagnostics.mjs");
  const output: string[] = [];
  publishMatrixFailure([
    "runtime-check:build", "runtime-check:tests", "runtime-check:" + fakeSecret,
    "[contention/postgres-schema] failed",
    "scenario-failed:salon/postgres/contention/CC-01",
    "scenario-failed:salon/postgres/contention/" + fakeSecret,
    "scenario-failed:unknown/postgres/contention/CC-01",
    " FAIL  |unit| tests/ci-scope.test.ts > " + fakeSecret,
    " FAIL  |unit| tests/ci-scope.test.ts > repeated case",
    " FAIL  |integration| tests/" + fakeSecret + ".test.ts > confidential",
    " FAIL  |unit| /tmp/secret.test.ts", " FAIL  tests/../../secret.test.ts",
    " FAIL  |unit| tests/ci-scope.test.ts::warning::bad",
    " FAIL  tests/ci-scope.test.tsx > other",
    " FAIL  tests/example.test.ts",
    "[functional/" + fakeSecret + "] failed",
  ].join("\n"), new Set(["tests/ci-scope.test.ts", "tests/example.test.ts", "/tmp/secret.test.ts", "tests/../../secret.test.ts"]),
  (line: string) => output.push(line));
  expect(output).toEqual([
    "matrix-failure:runtime-check:tests\n",
    "matrix-failure:contention/postgres-schema\n",
    "matrix-failure:scenario:salon/postgres/contention/CC-01\n",
    "matrix-failure:file:tests/ci-scope.test.ts\n",
    "matrix-failure:file:tests/example.test.ts\n",
  ]);
});

test("the database executor keeps raw child output private and preserves the failed exit", async () => {
  const { createReleaseExecutor } = await import("../scripts/verify-release.mjs");
  const directory = await mkdtemp(join(tmpdir(), "reserbase-executor-"));
  const write = vi.spyOn(process.stdout, "write").mockReturnValue(true);
  vi.stubEnv("GIT_DIR", join(directory, "missing-index"));
  try {
    const execute = createReleaseExecutor(directory, new AbortController().signal, process.env);
    const lines = [
      "matrix-suite:reservation-engine", "matrix-suite:" + fakeSecret,
      " FAIL  integration  packages/typeorm/test/stage-2-matrix.integration.test.ts > " + fakeSecret,
      "[functional/mysql-prefix] failed",
    ];
    await expect(execute("database-verification", [
      "-e", `console.error(${JSON.stringify(lines.join("\n"))}); process.exitCode = 7;`,
    ], process.execPath)).rejects.toMatchObject({ exitCode: 7 });
    expect(write.mock.calls.map(([line]) => line)).toEqual([
      "matrix-failure:suite:reservation-engine\n",
      "matrix-failure:functional/mysql-prefix\n",
    ]);
  } finally {
    vi.unstubAllEnvs();
    write.mockRestore();
    await rm(directory, { recursive: true, force: true });
  }
});

test("database timings identify the slow target without dumping private receipt fields", async () => {
  const { publishDatabaseTimings } = await import("../scripts/release-diagnostics.mjs");
  const output: string[] = [];
  const gate = { type: "gate", phase: "functional", target: "mysql-prefix", state: "passed",
    startedAt: "2026-12-29T15:35:10.416Z", completedAt: "2026-12-29T15:41:14.015Z", proof: fakeSecret };
  publishDatabaseTimings([
    gate, { ...gate, phase: "migration", target: "postgres-schema", state: "failed" },
    { ...gate, state: "started" }, { ...gate, type: "resource" }, { ...gate, phase: fakeSecret },
    { ...gate, target: fakeSecret }, { ...gate, completedAt: "bad" }, { ...gate, startedAt: gate.completedAt, completedAt: gate.startedAt },
  ], (line: string) => output.push(line));
  expect(output).toEqual([
    "matrix-timing:functional/mysql-prefix:passed:363599ms\n",
    "matrix-timing:migration/postgres-schema:failed:363599ms\n",
  ]);
});
