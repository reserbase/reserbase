import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";

import { aggregateHostedReceipts, hostedReleaseSteps } from "../scripts/hosted-release.mjs";

const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const encode = (value: unknown) => JSON.stringify(value) + "\n";
const context = {
  runId: "3050",
  runAttempt: 2,
  candidate: {
    commit: "a".repeat(40), digest: digest("source"), lockfileSha256: digest("lockfile"), planSha256: digest("plan"),
    toolchain: { node: "v24.11.0", pnpm: "11.29.1", platform: "linux", architecture: "x64", abi: "137" },
  },
};
const obligations = [
  "public-contents", "package-contents", "runtime-verification", "database-verification", "sdk-contract",
  "example-integration", "example-browser", "lambda-artifact", "lambda-invocation", "reference-auth-browser",
  "interaction-browser", "caldav-fixtures", "caldav-client-profiles", "delivery-browser", "delivery-postgres",
  "delivery-mysql", "reference-benchmarks",
];
const packageIds = ["admin", "auth", "caldav", "cli", "core", "next", "notifications", "payments", "sdk", "server", "testing", "typeorm"];
const consumer = { migrations: 26, repeat: 0, nextBuild: true, sdkImport: true };
const packages = {
  archives: packageIds.map((name) => ({
    package: `@reserbase/${name}`, version: "0.1.0", filename: `reserbase-${name}-0.1.0.tgz`, files: 3, sha256: digest(name),
  })),
  consumer,
  bookingDemo: { migrations: 26, repeat: 0, nextBuild: true, bookingFlow: true },
};

const claims: Record<string, unknown> = {
  "package-contents": packages,
  "runtime-verification": {
    sha256: digest("runtime ledger"),
    versions: ["v24.11.0 linux x64 ABI 137 SQLite 3.53.1", "v22.24.0 linux x64 ABI 127 SQLite 3.53.1"],
  },
  "database-verification": {
    sha256: digest("database ledger"), gates: 12, sqliteMigrations: 26, representative: 400,
    surfaces: { headless: 124, browser: 23, protocol: 15, contention: 238 },
  },
  "lambda-artifact": { sha256: digest("lambda"), files: 29 },
  "lambda-invocation": { sha256: digest("lambda"), files: 29 },
  "reference-benchmarks": { comparisonSha256: digest("benchmark comparisons") },
};

const jobSteps = {
  prepare: obligations.slice(0, 2),
  runtime: ["runtime-verification"],
  database: ["database-verification"],
  applications: ["delivery-browser", ...obligations.slice(4, 13), "delivery-postgres", "delivery-mysql"],
  benchmark: ["reference-benchmarks"],
};
type Job = keyof typeof jobSteps;

function receipt(job: Job, preparationSha256?: string) {
  return {
    schema: 1, ...context, runAttempt: job === "runtime" ? 2 : 1, job, state: "passed",
    ...(preparationSha256 === undefined ? {} : { preparationSha256 }),
    steps: jobSteps[job].map((id) => ({
      id,
      ...(id === "public-contents" ? {} : { logSha256: digest(`${id}.log`), stdoutSha256: digest(`${id}.stdout`) }),
      ...(claims[id] === undefined ? {} : { proof: claims[id] }),
    })),
  };
}

let input: string;
let preparationSha256: string;

async function writeReceipt(job: Job, update: Record<string, unknown> = {}) {
  const content = encode({ ...receipt(job, job === "runtime" || job === "database" ? preparationSha256 : undefined), ...update });
  await writeFile(join(input, job, "receipt.json"), content);
  return digest(content);
}

beforeEach(async () => {
  input = await mkdtemp(join(tmpdir(), "reserbase-hosted-receipts-"));
  for (const job of Object.keys(jobSteps) as Job[]) await mkdir(join(input, job));
  await mkdir(join(input, "prepare", "packages"));
  for (const [index, archive] of packages.archives.entries()) {
    await writeFile(join(input, "prepare", "packages", archive.filename), packageIds[index]);
  }
  preparationSha256 = await writeReceipt("prepare");
  for (const job of ["runtime", "database", "applications", "benchmark"] as const) await writeReceipt(job);
});

afterEach(async () => rm(input, { recursive: true, force: true }));

test("hosted execution prioritizes delivery while preserving the explicit application checks", () => {
  expect(hostedReleaseSteps("applications", input).map(({ id }: { id: string }) => id)).toEqual(jobSteps.applications);
  expect(hostedReleaseSteps("delivery", input).map(({ id }: { id: string }) => id)).toEqual(["delivery-browser"]);
  expect(() => hostedReleaseSteps("lambda-invocation", input)).toThrow(/hosted release job/i);
});

test("aggregates compatible same-run retry receipts in local release order", async () => {
  const result = await aggregateHostedReceipts(input, context);
  expect(result).toMatchObject({ ...context, state: "passed", executed: obligations });
  expect(result.receipts.prepare).toBe(preparationSha256);
});

test("requires every release job", async () => {
  await rm(join(input, "benchmark"), { recursive: true });
  await expect(aggregateHostedReceipts(input, context)).rejects.toThrow();
});

test("rejects a cancelled job receipt", async () => {
  await writeReceipt("runtime", { state: "cancelled" });
  await expect(aggregateHostedReceipts(input, context)).rejects.toThrow(/complete successfully/i);
});

test("rejects a duplicate receipt directory and a duplicate step", async () => {
  await mkdir(join(input, "duplicate-runtime"));
  await expect(aggregateHostedReceipts(input, context)).rejects.toThrow(/evidence/i);
  await rm(join(input, "duplicate-runtime"), { recursive: true });
  const applications = receipt("applications");
  await writeReceipt("applications", { steps: [...applications.steps, applications.steps[0]] });
  await expect(aggregateHostedReceipts(input, context)).rejects.toThrow(/evidence/i);
});

test.each([
  ["commit", "b".repeat(40)], ["digest", digest("different source")],
  ["lockfileSha256", digest("different lockfile")], ["planSha256", digest("different plan")],
])("rejects a mixed candidate %s", async (field, value) => {
  await writeReceipt("runtime", { candidate: { ...context.candidate, [field]: value } });
  await expect(aggregateHostedReceipts(input, context)).rejects.toThrow(/candidate/i);
});

test.each([{ runId: "3000" }, { runAttempt: 3 }])("rejects a receipt from an incompatible run or attempt", async (update) => {
  await writeReceipt("runtime", update);
  await expect(aggregateHostedReceipts(input, context)).rejects.toThrow(/run/i);
});

test.each([
  ["v24.12.0 linux x64 ABI 137 SQLite 3.53.1", "v22.24.0 linux x64 ABI 127 SQLite 3.53.1"],
  ["v24.11.0 linux x64 ABI 137 SQLite 3.53.1", "v22.24.1 linux x64 ABI 127 SQLite 3.53.1"],
  ["v24.11.0 linux x64 ABI 137 SQLite 3.53.1", "v22.24.0 linux x64 ABI 128 SQLite 3.53.1"],
])("rejects invalid runtime version evidence for %s and %s", async (current, minimum) => {
  const [step] = receipt("runtime", preparationSha256).steps;
  await writeReceipt("runtime", { steps: [{ ...step, proof: {
    sha256: digest("runtime ledger"), versions: [current, minimum],
  } }] });
  await expect(aggregateHostedReceipts(input, context)).rejects.toThrow(/runtime version/i);
});

test("rejects toolchain drift even when the candidate SHA matches", async () => {
  const candidate = { ...context.candidate, toolchain: { ...context.candidate.toolchain, pnpm: "11.29.2" } };
  await writeReceipt("database", { candidate });
  await expect(aggregateHostedReceipts(input, context)).rejects.toThrow(/candidate/i);
});

test("rejects ambiguous JSON with duplicate fields", async () => {
  const json = encode(receipt("runtime", preparationSha256));
  await writeFile(join(input, "runtime", "receipt.json"), json.replace('{"schema":1', '{"schema":2,"schema":1'));
  await expect(aggregateHostedReceipts(input, context)).rejects.toThrow(/canonical/i);
});

test("rejects substituted archive bytes and proof from a superseded preparation", async () => {
  const archive = join(input, "prepare", "packages", packages.archives[0].filename);
  await writeFile(archive, "different archive");
  await expect(aggregateHostedReceipts(input, context)).rejects.toThrow(/digest changed/i);
  await writeFile(archive, packageIds[0]);
  await writeReceipt("prepare", { runAttempt: 2 });
  await expect(aggregateHostedReceipts(input, context)).rejects.toThrow(/preparation/i);
});

test("rejects an unsafe receipt field or a substituted Lambda invocation", async () => {
  const [delivery] = receipt("applications").steps;
  await writeReceipt("applications", { steps: [{ ...delivery, rawTrace: "sensitive fixture" }, ...receipt("applications").steps.slice(1)] });
  await expect(aggregateHostedReceipts(input, context)).rejects.toThrow(/receipt fields/i);
  const steps = receipt("applications").steps.map((step) => step.id === "lambda-invocation"
    ? { ...step, proof: { sha256: digest("other Lambda"), files: 29 } } : step);
  await writeReceipt("applications", { steps });
  await expect(aggregateHostedReceipts(input, context)).rejects.toThrow(/lambda artifact/i);
});
