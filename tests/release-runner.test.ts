import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";

import { hostedReleaseSteps } from "../scripts/hosted-release.mjs";
import {
  assertReleaseCoverage, executeReleaseSteps, packageProof, releaseSteps, requireEvidenceKeys, runtimeProof, verifyRetainedArchives,
} from "../scripts/verify-release.mjs";

test("the release plan names every current and historical delivery gate", () => {
  const steps = releaseSteps("/tmp/release-evidence");
  expect(() => assertReleaseCoverage(steps)).not.toThrow();
  expect(() => assertReleaseCoverage(steps.filter(({ id }) => id !== "lambda-invocation"))).toThrow(/coverage/i);
  expect(() => assertReleaseCoverage([...steps, steps[0]])).toThrow(/duplicate/i);
});

test("accepts exact ordered evidence and rejects missing, duplicate and substituted cases", () => {
  expect(() => requireEvidenceKeys(["first", "second"], ["first", "second"])).not.toThrow();
  expect(() => requireEvidenceKeys(["first", "second"], ["first"])).toThrow(/evidence/i);
  expect(() => requireEvidenceKeys(["first", "second"], ["first", "first"])).toThrow(/evidence/i);
  expect(() => requireEvidenceKeys(["first", "second"], ["first", "substitute"])).toThrow(/evidence/i);
});

test("accepts only complete machine-readable archive and consumer evidence", () => {
  const version = "0.1.1";
  const report = {
    archives: ["admin", "auth", "caldav", "cli", "core", "next", "notifications",
      "payments", "sdk", "server", "testing", "typeorm"].map((name) => ({
      package: `@reserbase/${name}`, filename: `reserbase-${name}-${version}.tgz`, version, sha256: "a".repeat(64),
    })),
    consumer: { migrations: 26, repeat: 0, nextBuild: true, sdkImport: true },
    bookingDemo: { migrations: 26, repeat: 0, nextBuild: true, bookingFlow: true },
  };
  const output = JSON.stringify(report);
  expect(packageProof(output)).toEqual(report);
  expect(() => packageProof(JSON.stringify({ ...report, bookingDemo: undefined }))).toThrow(/booking demo/i);
  expect(() => packageProof(output.slice(0, -1))).toThrow();
  expect(() => packageProof(JSON.stringify({ ...report, archives: report.archives.slice(1) }))).toThrow(/archive/i);
  expect(() => packageProof(JSON.stringify({ ...report, consumer: { ...report.consumer, repeat: 1 } }))).toThrow(/consumer/i);
});

test("retained package bytes must match the verified archive", async () => {
  const directory = await mkdtemp(join(tmpdir(), "reserbase-release-archives-"));
  try {
    const filename = "reserbase-test-0.1.1.tgz";
    const path = join(directory, filename);
    const sha256 = createHash("sha256").update("verified bytes").digest("hex");
    const proof = { archives: [{ filename, sha256 }] };
    await writeFile(path, "verified bytes");
    await expect(verifyRetainedArchives(directory, proof)).resolves.toBeUndefined();
    await writeFile(path, "repacked bytes");
    await expect(verifyRetainedArchives(directory, proof)).rejects.toThrow(/digest changed/i);
  } finally {
    await rm(directory, { force: true, recursive: true });
  }
});

test("the serial runtime proof still requires both runtimes", async () => {
  const output = await mkdtemp(join(tmpdir(), "reserbase-runtime-proof-"));
  const source = { commit: "a".repeat(40), digest: "b".repeat(64) };
  const targets = [
    { key: "postgres-schema", dialect: "postgres", namespaceStrategy: "schema" },
    { key: "mysql-database", dialect: "mysql", namespaceStrategy: "database" },
    { key: "mysql-prefix", dialect: "mysql", namespaceStrategy: "prefix" },
    { key: "sqlite-prefix", dialect: "sqlite", namespaceStrategy: "prefix" },
  ];
  const project = "reserbase-release-a0123456789bcdef";
  const report = { runtime: "current", state: "finished", source, exitCode: 0, signal: null,
    version: `${process.version} ${process.platform} ${process.arch} ABI ${process.versions.modules} SQLite 3.54.1`,
    files: "133 passed", tests: "1780 passed", cleanupDiagnostics: [] };
  const evidence = [
    { type: "manifest", ...source, targets, phases: ["runtime"], runtimes: ["current"], useHistoricalCoverage: false, buildSkipped: false },
    { type: "resource", state: "starting", project, services: ["postgres", "mysql"] },
    { type: "resource", state: "ready", project, service: "postgres", port: 24501 },
    { type: "resource", state: "ready", project, service: "mysql", port: 24502 },
    { type: "resource", service: "sqlite", version: "3.54.1" },
    { type: "gate", phase: "runtime", state: "started" },
    { type: "runtime", state: "starting", runtime: "current" },
    { type: "runtime", ...report },
    { type: "gate", phase: "runtime", state: "passed", proof: { runtimes: [report] } },
    { type: "resource", state: "false 402653184", project, id: "postgres" },
    { type: "resource", state: "false 536870912", project, id: "mysql" },
    { type: "resource", state: "removed", project, closedPorts: [24501, 24502] },
    { type: "complete", ...source, executed: ["runtime"] },
  ];
  const path = join(output, "runtime.jsonl");
  const write = (records: unknown[]) => writeFile(path, records.map((row) => JSON.stringify(row)).join("\n") + "\n");
  try {
    await write(evidence);
    await expect(runtimeProof(output, source, undefined, "current")).resolves.toMatchObject({
      runtimes: [{ runtime: "current", version: report.version }],
    });
    await expect(runtimeProof(output, source, undefined)).rejects.toThrow(/evidence/i);
    await write(evidence.map((row) => row.state === "removed" ? { ...row, closedPorts: [24501, 24503] } : row));
    await expect(runtimeProof(output, source, undefined, "current")).rejects.toThrow(/teardown/i);
    await write(evidence.map((row) => row.type === "manifest" ? { ...row, buildSkipped: true } : row));
    await expect(runtimeProof(output, source, undefined, "current")).rejects.toThrow(/fresh/i);
  } finally {
    await rm(output, { recursive: true, force: true });
  }
});

test.each([
  ["runtime-current", []],
  ["runtime-minimum", ["--packed-archives", "/tmp/prepared-packages"]],
  ["serial", ["--packed-archives", "/tmp/prepared-packages"]],
] as const)("%s passes archives only when verifying the minimum runtime", async (job, flags) => {
  const runDirectory = "/tmp/release-evidence";
  const steps = job === "serial" ? releaseSteps(runDirectory).filter(({ id }: { id: string }) => id === "runtime-verification")
    : hostedReleaseSteps(job, runDirectory);
  const stop = new Error("stop before running runtime verification");
  let launched: string[] = [];
  await expect(executeReleaseSteps({
    steps, output: runDirectory, runDirectory, source: undefined, write: async () => {}, abortSignal: new AbortController().signal,
    environment: { AGENT_BROWSER_EXECUTABLE_PATH: "/tmp/browser" }, attempt: 1,
    packages: { directory: "/tmp/prepared-packages" },
    execute(_id: string, args: string[]) {
      launched = args;
      throw stop;
    },
  })).rejects.toMatchObject({ cause: stop });
  const index = launched.indexOf("--packed-archives");
  expect(index === -1 ? [] : launched.slice(index)).toEqual(flags);
});

test.each(["postgres", "mysql"])("release delivery on %s complements the database matrix", (dialect) => {
  for (const plan of [releaseSteps("/tmp/release"), hostedReleaseSteps("applications", "/tmp/release")]) {
    expect(plan.find(({ id }) => id === "delivery-" + dialect)?.invocation?.[1])
      .toEqual(["test:stage-5:dialect", "--dialect", dialect, "--matrix-companion"]);
  }
});
