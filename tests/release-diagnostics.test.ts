import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";

import { assertSQLiteDeploymentDocumentation } from "../scripts/sqlite-release-documentation.mjs";
import {
  ReleaseCommandError,
  publishBenchmarkFailure,
  publishDeliveryDiagnostics,
  reportDeliveryBrowserObservation,
  runReleasePhase,
  withReleaseCleanup,
} from "../scripts/release-diagnostics.mjs";

const fakeSecret = "secret-test-session-token";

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
