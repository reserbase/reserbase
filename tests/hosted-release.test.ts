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
    package: `@reserbase/${name}`, version: "0.1.2", filename: `reserbase-${name}-0.1.2.tgz`, files: 3, sha256: digest(name),
  })),
  consumer,
  bookingDemo: { migrations: 26, repeat: 0, nextBuild: true, bookingFlow: true },
};

const claims: Record<string, unknown> = {
  "package-contents": packages,
  "runtime-current": {
    sha256: digest("current runtime ledger"), runtime: "current", version: "v24.11.0 linux x64 ABI 137 SQLite 3.53.1",
  },
  "runtime-minimum": {
    sha256: digest("minimum runtime ledger"), runtime: "minimum", version: "v22.24.0 linux x64 ABI 127 SQLite 3.53.1",
    packedConsumerSha256: digest(encode({
      archives: packages.archives.map(({ filename, sha256 }) => [filename, sha256]),
      consumer: [26, 0, true, true],
    })),
  },
  "database-main": {
    sha256: digest("main database ledger"), gates: 6, sqliteMigrations: 26, representative: 136,
    targets: ["mysql-database", "sqlite-prefix"],
    surfaces: { headless: 47, browser: 0, protocol: 5, contention: 84 },
  },
  "database-postgres": {
    sha256: digest("postgres ledger"), gates: 3, representative: 137,
    targets: ["postgres-schema"], surfaces: { headless: 32, browser: 23, protocol: 5, contention: 77 },
  },
  "database-prefix": {
    sha256: digest("prefix database ledger"), gates: 3, representative: 127,
    targets: ["mysql-prefix"], surfaces: { headless: 45, browser: 0, protocol: 5, contention: 77 },
  },
  "lambda-artifact": { sha256: digest("lambda"), files: 29 },
  "lambda-invocation": { sha256: digest("lambda"), files: 29 },
  "reference-benchmarks": { comparisonSha256: digest("benchmark comparisons") },
};

const jobSteps = {
  prepare: obligations.slice(0, 2),
  "runtime-current": ["runtime-verification"],
  "runtime-minimum": ["runtime-verification"],
  "database-postgres": ["database-verification"],
  "database-main": ["database-verification"],
  "database-prefix": ["database-verification"],
  applications: ["delivery-browser", ...obligations.slice(4, 13), "delivery-postgres", "delivery-mysql"],
  benchmark: ["reference-benchmarks"],
};
type Job = keyof typeof jobSteps;

function receipt(job: Job, preparationSha256?: string) {
  return {
    schema: 2, ...context, runAttempt: job === "runtime-current" ? 2 : 1, job, state: "passed",
    ...(preparationSha256 === undefined ? {} : { preparationSha256 }),
    steps: jobSteps[job].map((id) => ({
      id,
      ...(id === "public-contents" ? {} : { logSha256: digest(`${id}.log`), stdoutSha256: digest(`${id}.stdout`) }),
      ...((claims[job] ?? claims[id]) === undefined ? {} : { proof: claims[job] ?? claims[id] }),
    })),
  };
}

let input: string;
let preparationSha256: string;

async function writeReceipt(job: Job, update: Record<string, unknown> = {}) {
  const content = encode({ ...receipt(job, /^(runtime|database)-/u.test(job) ? preparationSha256 : undefined), ...update });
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
  for (const job of (Object.keys(jobSteps) as Job[]).filter((name) => name !== "prepare")) await writeReceipt(job);
});

afterEach(async () => rm(input, { recursive: true, force: true }));

test("hosted execution prioritizes delivery while preserving the explicit application checks", () => {
  expect(hostedReleaseSteps("applications", input).map(({ id }: { id: string }) => id)).toEqual(jobSteps.applications);
  expect(hostedReleaseSteps("delivery", input).map(({ id }: { id: string }) => id)).toEqual(["delivery-browser"]);
  expect(() => hostedReleaseSteps("lambda-invocation", input)).toThrow(/hosted release job/i);
});

test.each([
  ["runtime-current", ["--runtime", "current"]],
  ["runtime-minimum", ["--runtime", "minimum"]],
  ["database-postgres", ["--target", "postgres-schema"]],
  ["database-main", ["--target", "mysql-database", "--target", "sqlite-prefix"]],
  ["database-prefix", ["--target", "mysql-prefix"]],
] as const)("uses only the fixed selector for %s", (job, expected) => {
  const [{ invocation }] = hostedReleaseSteps(job, input);
  const selected = invocation[1].findIndex((arg: string) => arg === "--runtime" || arg === "--target");
  expect(invocation[1].slice(selected)).toEqual(expected);
});

test("aggregates compatible same-run retry receipts in local release order", async () => {
  const result = await aggregateHostedReceipts(input, context);
  expect(result).toMatchObject({ ...context, state: "passed", executed: obligations });
  expect(result.receipts.prepare).toBe(preparationSha256);
});

test.each(["runtime-current", "runtime-minimum", "database-main", "database-postgres", "database-prefix", "benchmark"])(
  "requires the %s release job", async (job) => {
    await rm(join(input, job), { recursive: true });
    await expect(aggregateHostedReceipts(input, context)).rejects.toThrow();
  },
);

test("rejects a cancelled job receipt", async () => {
  await writeReceipt("runtime-current", { state: "cancelled" });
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
  await writeReceipt("runtime-current", { candidate: { ...context.candidate, [field]: value } });
  await expect(aggregateHostedReceipts(input, context)).rejects.toThrow(/candidate/i);
});

test.each([{ runId: "3000" }, { runAttempt: 3 }])("rejects a receipt from an incompatible run or attempt", async (update) => {
  await writeReceipt("runtime-current", update);
  await expect(aggregateHostedReceipts(input, context)).rejects.toThrow(/run/i);
});

test.each([
  ["runtime-current", "v24.12.0 linux x64 ABI 137 SQLite 3.53.1"],
  ["runtime-minimum", "v22.24.1 linux x64 ABI 127 SQLite 3.53.1"],
  ["runtime-minimum", "v22.24.0 linux x64 ABI 128 SQLite 3.53.1"],
] as const)("rejects invalid runtime version evidence for %s at %s", async (job, version) => {
  const [step] = receipt(job, preparationSha256).steps;
  await writeReceipt(job, { steps: [{ ...step, proof: { ...claims[job] as object, version } }] });
  await expect(aggregateHostedReceipts(input, context)).rejects.toThrow(/runtime version/i);
});

test("rejects the current runtime proof in the minimum partition", async () => {
  const [step] = receipt("runtime-minimum", preparationSha256).steps;
  await writeReceipt("runtime-minimum", { steps: [{ ...step, proof: {
    ...claims["runtime-minimum"] as object, ...claims["runtime-current"] as object,
  } }] });
  await expect(aggregateHostedReceipts(input, context)).rejects.toThrow(/runtime version/i);
});

test("rejects minimum consumer evidence from another archive set even with the same prepare link", async () => {
  const [step] = receipt("runtime-minimum", preparationSha256).steps;
  await writeReceipt("runtime-minimum", { steps: [{ ...step, proof: {
    ...claims["runtime-minimum"] as object, packedConsumerSha256: digest("different archive set"),
  } }] });
  await expect(aggregateHostedReceipts(input, context)).rejects.toThrow(/packed consumer/i);
});

test("rejects identical database partition receipts under different job names", async () => {
  const [step] = receipt("database-main", preparationSha256).steps;
  await writeReceipt("database-prefix", { steps: [step] });
  await expect(aggregateHostedReceipts(input, context)).rejects.toThrow(/database coverage/i);
});

test("rejects a reused database ledger digest even when all target lists are present", async () => {
  const [step] = receipt("database-prefix", preparationSha256).steps;
  await writeReceipt("database-prefix", { steps: [{ ...step, proof: {
    ...claims["database-prefix"] as object, sha256: digest("main database ledger"),
  } }] });
  await expect(aggregateHostedReceipts(input, context)).rejects.toThrow(/same ledger/i);
});

test("rejects database coverage with the right job and incorrect surface counts", async () => {
  const [step] = receipt("database-prefix", preparationSha256).steps;
  await writeReceipt("database-prefix", { steps: [{ ...step, proof: {
    ...claims["database-prefix"] as object, surfaces: { headless: 44, browser: 1, protocol: 5, contention: 77 },
  } }] });
  await expect(aggregateHostedReceipts(input, context)).rejects.toThrow(/database coverage/i);
});

test("rejects toolchain drift even when the candidate SHA matches", async () => {
  const candidate = { ...context.candidate, toolchain: { ...context.candidate.toolchain, pnpm: "11.29.2" } };
  await writeReceipt("database-main", { candidate });
  await expect(aggregateHostedReceipts(input, context)).rejects.toThrow(/candidate/i);
});

test("rejects ambiguous JSON with duplicate fields", async () => {
  const json = encode(receipt("runtime-current", preparationSha256));
  await writeFile(join(input, "runtime-current", "receipt.json"), json.replace('{"schema":2', '{"schema":1,"schema":2'));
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

const tagEvent = {
  GITHUB_EVENT_NAME: "push",
  GITHUB_REPOSITORY: "reserbase/reserbase",
  GITHUB_REF: "refs/tags/v0.1.2",
  RELEASE_CI_TOKEN: "test-only",
};

const ciRun = {
  id: 271, run_attempt: 2, event: "push", head_branch: "main", head_sha: context.candidate.commit,
  repository: { full_name: tagEvent.GITHUB_REPOSITORY }, head_repository: { full_name: tagEvent.GITHUB_REPOSITORY },
  path: ".github/workflows/ci.yml", status: "completed", conclusion: "success",
};
const ciJob = {
  name: "verify", run_id: ciRun.id, run_attempt: ciRun.run_attempt, head_sha: ciRun.head_sha,
  status: "completed", conclusion: "success",
};
const ciRuns = { total_count: 1, workflow_runs: [ciRun] };
const ciJobs = { total_count: 1, jobs: [ciJob] };

function githubEvidence(override: Record<string, unknown> = {}) {
  const responses: Record<string, unknown> = {
    "commits/refs%2Ftags%2Fv0.1.2": { sha: ciRun.head_sha },
    [runList]: ciRuns,
    [attemptJobs]: ciJobs,
    "actions/runs/271": ciRun,
    ...override,
  };
  return async (url: string, options: RequestInit) => {
    const base = "https://api.github.com/repos/reserbase/reserbase/";
    expect(url.startsWith(base)).toBe(true);
    expect(options.redirect).toBe("error");
    expect(new Headers(options.headers).get("authorization")).toBe("Bearer test-only");
    const value = responses[url.slice(base.length)];
    if (!value) throw new Error("Unexpected CI lookup");
    return value instanceof Response ? value : Response.json(value);
  };
}

const runList = `actions/workflows/ci.yml/runs?event=push&branch=main&head_sha=${ciRun.head_sha}&per_page=2`;
const attemptJobs = "actions/runs/271/attempts/2/jobs";
test.each([
  ["missing CI", runList, { total_count: 0, workflow_runs: [] }],
  ["ambiguous CI", runList, { total_count: 2, workflow_runs: [ciRun, ciRun] }],
  ["missing job", attemptJobs, { total_count: 0, jobs: [] }],
  ["moved tag", "commits/refs%2Ftags%2Fv0.1.2", { sha: "b".repeat(40) }],
  ["API failure", runList, new Response("unavailable", { status: 503 })],
  ["malformed JSON", runList, new Response("bad")],
  ["rerun during lookup", "actions/runs/271", { ...ciRun, run_attempt: 3 }],
  ["cancelled during lookup", "actions/runs/271", { ...ciRun, conclusion: "cancelled" }],
  ...[
    { conclusion: "failure" }, { conclusion: "cancelled" }, { conclusion: null }, { status: "in_progress" },
    { event: "pull_request" }, { head_branch: "other" }, { head_sha: "b".repeat(40) },
    { head_repository: { full_name: "other/reserbase" } }, { path: ".github/workflows/release.yml" },
  ].map((change) => [JSON.stringify(change), runList, { ...ciRuns, workflow_runs: [{ ...ciRun, ...change }] }]),
  ...[
    { conclusion: "skipped" }, { conclusion: "failure" }, { status: "queued" }, { name: "other" },
    { run_attempt: 1 }, { run_id: 272 }, { head_sha: "b".repeat(40) },
  ].map((change) => [JSON.stringify(change), attemptJobs, { ...ciJobs, jobs: [{ ...ciJob, ...change }] }]),
])("blocks all npm submissions for %s", async (_name, key, value) => {
  const { stageHostedPackages } = await import("../scripts/hosted-release.mjs");
  let calls = 0;
  await expect(stageHostedPackages(join(input, "prepare"), context, {
    ...tagEvent, PREPARATION_SHA256: preparationSha256,
  }, () => { calls++; }, githubEvidence({ [String(key)]: value }))).rejects.toThrow();
  expect(calls).toBe(0);
});

test("stages only the verified archives in dependency order after aggregation", async () => {
  const { stageHostedPackages } = await import("../scripts/hosted-release.mjs");
  const summary = await aggregateHostedReceipts(input, context);
  const calls: string[][] = [];
  await stageHostedPackages(join(input, "prepare"), context, {
    ...tagEvent, PREPARATION_SHA256: summary.receipts.prepare,
  }, (args: string[]) => { calls.push(args); }, githubEvidence());
  const order = ["core", "sdk", "testing", "auth", "caldav", "notifications", "payments", "typeorm", "admin", "server", "cli", "next"];
  expect(calls).toEqual(order.map((name) => [
    "stage", "publish", join(input, "prepare", "packages", `reserbase-${name}-0.1.2.tgz`),
    "--access=public", "--tag=latest", "--ignore-scripts", "--registry=https://registry.npmjs.org/",
  ]));
});

test.each([
  { GITHUB_EVENT_NAME: "workflow_dispatch" },
  { GITHUB_REPOSITORY: "fork/reserbase" },
  { GITHUB_REF: "refs/heads/v0.1.2" },
  { GITHUB_REF: "refs/tags/v0.1.2-rc.1" },
  { GITHUB_REF: "refs/tags/v0.1.3" },
  { RELEASE_CI_TOKEN: "" },
  { PREPARATION_SHA256: "" },
  { PREPARATION_SHA256: digest("wrong receipt") },
])("rejects incompatible npm staging context %j before sending any files", async (update) => {
  const { stageHostedPackages } = await import("../scripts/hosted-release.mjs");
  let calls = 0;
  await expect(stageHostedPackages(join(input, "prepare"), context, {
    ...tagEvent, PREPARATION_SHA256: preparationSha256, ...update,
  }, () => { calls++; }, githubEvidence())).rejects.toThrow();
  expect(calls).toBe(0);
});

test("checks the entire archive set before the first upload", async () => {
  const { stageHostedPackages } = await import("../scripts/hosted-release.mjs");
  await writeFile(join(input, "prepare", "packages", "reserbase-next-0.1.2.tgz"), "changed");
  let calls = 0;
  await expect(stageHostedPackages(join(input, "prepare"), context, {
    ...tagEvent, PREPARATION_SHA256: preparationSha256,
  }, () => { calls++; }, githubEvidence())).rejects.toThrow(/digest changed/);
  expect(calls).toBe(0);
});

test("stops staging on the first npm error", async () => {
  const { stageHostedPackages } = await import("../scripts/hosted-release.mjs");
  let calls = 0;
  await expect(stageHostedPackages(join(input, "prepare"), context, {
    ...tagEvent, PREPARATION_SHA256: preparationSha256,
  }, () => { if (++calls === 2) throw new Error("registry refused"); }, githubEvidence())).rejects.toThrow("registry refused");
  expect(calls).toBe(2);
});
