import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFile, copyFile, lstat, mkdir, readFile, readdir, realpath, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual, parseArgs } from "node:util";

import { lambdaArtifactProof, privateOutputDirectory } from "./build-reference-lambda.mjs";
import { ReleaseCommandError } from "./release-diagnostics.mjs";
import { archiveSource } from "./verify-representative-scenarios.mjs";
import {
  assertReleaseCoverage, createReleaseExecutor, executeReleaseSteps, packageProof, releaseSteps,
  requireEvidenceKeys, verifyRetainedArchives,
} from "./verify-release.mjs";

const root = resolve(import.meta.dirname, "..");
const groups = {
  prepare: ["public-contents", "package-contents"],
  runtime: ["runtime-verification"],
  database: ["database-verification"],
  applications: [
    "delivery-browser", "sdk-contract", "example-integration", "example-browser", "lambda-artifact", "lambda-invocation",
    "reference-auth-browser", "interaction-browser", "caldav-fixtures", "caldav-client-profiles", "delivery-postgres", "delivery-mysql",
  ],
  benchmark: ["reference-benchmarks"],
};
const preparations = {
  "package-contents": { phase: "setup", invocation: ["pnpm", ["install", "--frozen-lockfile"]] },
  "delivery-browser": { phase: "build", invocation: [process.execPath, [
    "scripts/verification-build.mjs", "ensure", "--package", "@reserbase/testing", "--host", "@reserbase/reference-next",
  ]] },
};
const schema = 1;
const receiptName = "receipt.json";
const needsPreparation = (job) => job === "runtime" || job === "database";
const digest = (value) => createHash("sha256").update(value).digest("hex");
const encode = (value) => JSON.stringify(value) + "\n";
const isHash = (value) => typeof value === "string" && /^[0-9a-f]{64}$/u.test(value);
const isPositiveInteger = (value) => Number.isSafeInteger(value) && value > 0;

export function hostedReleaseSteps(job, output) {
  assert(job === "delivery" || Object.hasOwn(groups, job), "Unknown hosted release job");
  const steps = releaseSteps(output);
  assertReleaseCoverage(steps);
  const partition = Object.values(groups).flat();
  requireEvidenceKeys(steps.map(({ id }) => id).sort(), [...partition].sort());
  const ids = job === "delivery" ? ["delivery-browser"] : groups[job];
  return ids.map((id) => steps.find((step) => step.id === id));
}

function exactFields(value, fields) {
  assert(value && typeof value === "object" && !Array.isArray(value)
    && Object.keys(value).length === fields.length && fields.every((key) => Object.hasOwn(value, key)),
  "Unexpected hosted receipt fields");
}

const claims = {
  "package-contents": {
    select({ archives, consumer, bookingDemo }) {
      return { archives, consumer, bookingDemo };
    },
    validate(proof) {
      exactFields(proof, ["archives", "consumer", "bookingDemo"]);
      assert(Array.isArray(proof.archives), "Missing hosted package archives");
      for (const archive of proof.archives) {
        exactFields(archive, ["package", "version", "filename", "files", "sha256"]);
        assert(isPositiveInteger(archive.files) && isHash(archive.sha256)
          && typeof archive.version === "string", "Invalid hosted archive metadata");
      }
      exactFields(proof.consumer, ["migrations", "repeat", "nextBuild", "sdkImport"]);
      exactFields(proof.bookingDemo, ["migrations", "repeat", "nextBuild", "bookingFlow"]);
      packageProof(encode(proof));
    },
  },
  "runtime-verification": {
    select({ sha256, runtimes }) {
      return { sha256, versions: runtimes.map(({ version }) => version) };
    },
    validate(proof) {
      exactFields(proof, ["sha256", "versions"]);
      const versions = [
        /^v24\.11\.0 linux x64 ABI 137 SQLite \d+\.\d+\.\d+$/u,
        /^v22\.24\.0 linux x64 ABI 127 SQLite \d+\.\d+\.\d+$/u,
      ];
      assert(isHash(proof.sha256) && Array.isArray(proof.versions) && proof.versions.length === versions.length
        && versions.every((pattern, index) => typeof proof.versions[index] === "string" && pattern.test(proof.versions[index])),
      "Invalid hosted runtime version evidence");
    },
  },
  "database-verification": {
    select({ sha256, gates, sqliteMigrations, representative, surfaces }) {
      return { sha256, gates, sqliteMigrations, representative, surfaces };
    },
    validate(proof) {
      exactFields(proof, ["sha256", "gates", "sqliteMigrations", "representative", "surfaces"]);
      assert(isHash(proof.sha256) && proof.gates === 12 && proof.sqliteMigrations === 26 && proof.representative === 400
        && isDeepStrictEqual(proof.surfaces, { headless: 124, browser: 23, protocol: 15, contention: 238 }),
      "Invalid hosted database coverage evidence");
    },
  },
  "lambda-artifact": lambdaClaim(),
  "lambda-invocation": lambdaClaim(),
  "reference-benchmarks": {
    select({ fresh, published }) {
      return { comparisonSha256: digest(encode({ fresh, published })) };
    },
    validate(proof) {
      exactFields(proof, ["comparisonSha256"]);
      assert(isHash(proof.comparisonSha256), "Invalid hosted benchmark comparison evidence");
    },
  },
};

function lambdaClaim() {
  return {
    select({ sha256, files }) {
      return { sha256, files };
    },
    validate(proof) {
      exactFields(proof, ["sha256", "files"]);
      assert(isHash(proof.sha256) && isPositiveInteger(proof.files), "Invalid hosted Lambda artifact evidence");
    },
  };
}

function validateReceipt(receipt, job, context, preparationSha256) {
  const { runId, runAttempt, candidate } = context;
  exactFields(receipt, ["schema", "runId", "runAttempt", "candidate", "job", "state", "steps",
    ...(needsPreparation(job) ? ["preparationSha256"] : []),
  ]);
  assert(receipt.schema === schema && receipt.job === job, "Unexpected hosted release job/schema");
  assert(receipt.state === "passed", "Hosted release job did not complete successfully");
  // Retried jobs can use successful jobs retained from an earlier attempt of this run.
  assert(receipt.runId === runId && isPositiveInteger(receipt.runAttempt) && receipt.runAttempt <= runAttempt,
    "Hosted release receipt has an incompatible run or attempt");
  assert(isDeepStrictEqual(receipt.candidate, candidate), "Hosted release receipt has an incompatible candidate");
  if (needsPreparation(job)) {
    assert(isHash(preparationSha256) && receipt.preparationSha256 === preparationSha256,
      "Hosted release receipt has an incompatible preparation");
  }
  assert(Array.isArray(receipt.steps), "Missing hosted release step evidence");
  const steps = hostedReleaseSteps(job, "");
  requireEvidenceKeys(steps.map(({ id }) => id), receipt.steps.map((step) => step?.id));
  for (const [index, { id, invocation }] of steps.entries()) {
    const record = receipt.steps[index];
    const claim = claims[id];
    exactFields(record, ["id", ...(invocation === undefined ? [] : ["logSha256", "stdoutSha256"]),
      ...(claim === undefined ? [] : ["proof"]),
    ]);
    if (invocation !== undefined) {
      assert(isHash(record.logSha256) && isHash(record.stdoutSha256), "Missing hosted release step digests");
    }
    claim?.validate(record.proof);
  }
  if (job === "applications") {
    const artifact = receipt.steps.find(({ id }) => id === "lambda-artifact").proof;
    const invocation = receipt.steps.find(({ id }) => id === "lambda-invocation").proof;
    assert(isDeepStrictEqual(artifact, invocation), "Hosted Lambda invocation used a different Lambda artifact");
  }
}

async function readReceipt(directory, job, context, preparationSha256) {
  assert((await lstat(directory)).isDirectory(), "Expected a regular hosted artifact directory");
  const names = job === "prepare" ? ["packages", receiptName] : [receiptName];
  requireEvidenceKeys(names, (await readdir(directory)).sort());
  const path = join(directory, receiptName);
  const info = await lstat(path);
  assert(info.isFile() && info.size <= 64 * 1024, "Expected a bounded regular hosted receipt");
  const content = await readFile(path, "utf8");
  // Canonical producer output excludes ambiguous JSON with duplicate keys.
  let receipt;
  try {
    receipt = JSON.parse(content);
  } catch {
    throw new Error("Invalid hosted receipt JSON");
  }
  assert(content === encode(receipt), "Expected canonical hosted receipt JSON");
  validateReceipt(receipt, job, context, preparationSha256);
  return { receipt, sha256: digest(content) };
}

async function readPreparation(input, context) {
  const { receipt, sha256 } = await readReceipt(input, "prepare", context);
  const proof = receipt.steps.find(({ id }) => id === "package-contents").proof;
  const directory = join(input, "packages");
  await verifyRetainedArchives(directory, proof);
  return { receipt, sha256, packages: { proof, directory } };
}

export async function aggregateHostedReceipts(input, context) {
  assert((await lstat(input)).isDirectory(), "Expected a regular hosted evidence directory");
  requireEvidenceKeys(Object.keys(groups).sort(), (await readdir(input)).sort());
  const prepared = await readPreparation(join(input, "prepare"), context);
  const receipts = { prepare: prepared.sha256 };
  const observed = prepared.receipt.steps.map(({ id }) => id);
  for (const job of Object.keys(groups).filter((name) => name !== "prepare")) {
    const { receipt, sha256 } = await readReceipt(join(input, job), job, context, prepared.sha256);
    if (needsPreparation(job)) {
      assert(receipt.runAttempt >= prepared.receipt.runAttempt, "Hosted job predates its preparation");
    }
    observed.push(...receipt.steps.map(({ id }) => id));
    receipts[job] = sha256;
  }
  const ordered = releaseSteps("").map(({ id }) => id);
  requireEvidenceKeys([...ordered].sort(), observed.sort());
  return { schema, ...context, state: "passed", executed: ordered, receipts };
}

function commandOutput(command, args) {
  try {
    return execFileSync(command, args, { cwd: root, encoding: "utf8", timeout: 30_000,
      stdio: ["ignore", "pipe", "pipe"] }).trim();
  } catch (cause) {
    throw new Error(`Could not inspect hosted release ${command === "git" ? "checkout" : "toolchain"}`, { cause });
  }
}

async function hostedContext() {
  const { GITHUB_RUN_ID: runId, GITHUB_RUN_ATTEMPT, GITHUB_SHA } = process.env;
  const runAttempt = Number(GITHUB_RUN_ATTEMPT);
  assert(/^\d+$/u.test(runId ?? "") && /^\d+$/u.test(GITHUB_RUN_ATTEMPT ?? "") && isPositiveInteger(runAttempt)
    && /^[0-9a-f]{40}$/u.test(GITHUB_SHA ?? ""), "Expected a hosted release run and exact candidate SHA");
  const commit = commandOutput("git", ["rev-parse", "--verify", `${GITHUB_SHA}^{commit}`]);
  assert(commandOutput("git", ["status", "--porcelain", "--untracked-files=normal"]) === "",
    "Hosted release verification requires a clean checkout");
  const source = await archiveSource();
  assert(source.commit === commit, "Checkout differs from the hosted release candidate");
  const toolchain = {
    node: process.version, pnpm: commandOutput("pnpm", ["--version"]), platform: process.platform,
    architecture: process.arch, abi: process.versions.modules,
  };
  const manifest = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
  assert(toolchain.node === "v24.11.0" && toolchain.abi === "137" && toolchain.platform === "linux"
    && toolchain.architecture === "x64" && `pnpm@${toolchain.pnpm}` === manifest.packageManager,
  "Unexpected hosted release toolchain");
  const lockfileSha256 = digest(await readFile(join(root, "pnpm-lock.yaml")));
  // The source digest binds case inventories and configuration. The plan also binds the
  // fixed job selections and extra setup, with stable output paths and executable names.
  const portable = (invocation) => invocation?.map((part) => part === process.execPath ? "node" : part);
  const plan = Object.fromEntries(Object.keys(groups).map((job) => [job, hostedReleaseSteps(job, "release-evidence").map((step) => ({
    ...step, invocation: portable(step.invocation), preparation: portable(preparations[step.id]?.invocation),
  }))]));
  const planSha256 = digest(encode(plan));
  return { source, context: { runId, runAttempt, candidate: { ...source, lockfileSha256, planSha256, toolchain } } };
}

async function outsideCheckout(path) {
  const requested = resolve(path);
  const physical = join(await realpath(dirname(requested)), basename(requested));
  const entry = relative(await realpath(root), physical);
  assert(isAbsolute(entry) || entry === ".." || entry.startsWith(".." + sep), "Use an evidence path outside the checkout");
  return physical;
}

async function exportReceipt(output, receipt, packages) {
  await mkdir(output, { mode: 0o700 });
  await privateOutputDirectory(output);
  if (packages !== undefined) {
    const directory = join(output, "packages");
    await mkdir(directory, { mode: 0o700 });
    for (const { filename } of packages.proof.archives) {
      await copyFile(join(packages.directory, filename), join(directory, filename));
    }
    await verifyRetainedArchives(directory, packages.proof);
  }
  await writeFile(join(output, receiptName), encode(receipt), { mode: 0o600, flag: "wx" });
}

async function runHostedJob(job, { work, input, output }, { source, context }) {
  const runDirectory = await outsideCheckout(work);
  assert(runDirectory !== output, "Use distinct work and export directories");
  await mkdir(runDirectory, { mode: 0o700 });
  await privateOutputDirectory(runDirectory);
  const steps = hostedReleaseSteps(job, runDirectory);
  const ledger = join(runDirectory, "release.jsonl");
  const observed = [];
  const prepared = input === undefined ? undefined : await readPreparation(input, context);
  const abort = new AbortController();
  const interrupt = () => abort.abort(new Error("Hosted release verification interrupted"));
  process.once("SIGINT", interrupt);
  process.once("SIGTERM", interrupt);
  try {
    const environment = { ...process.env, NO_COLOR: "1", NEXT_TELEMETRY_DISABLED: "1" };
    const execute = createReleaseExecutor(runDirectory, abort.signal, environment);
    const result = await executeReleaseSteps({
      steps, output: runDirectory, runDirectory, source, abortSignal: abort.signal, environment, execute, preparations,
      attempt: context.runAttempt, packages: prepared?.packages,
      async write(record) {
        await appendFile(ledger, encode(record), { mode: 0o600 });
        if (record.type === "step" && record.state === "passed") {
          const { id, logSha256, stdoutSha256, proof } = record;
          const claim = claims[id];
          observed.push({ id, ...(logSha256 === undefined ? {} : { logSha256, stdoutSha256 }),
            ...(claim === undefined ? {} : { proof: claim.select(proof) }),
          });
        }
      },
    });
    if (result.packages !== undefined) await verifyRetainedArchives(result.packages.directory, result.packages.proof);
    if (result.lambda !== undefined) {
      assert(isDeepStrictEqual(result.lambda.proof, await lambdaArtifactProof(result.lambda.directory)),
        "Retained Lambda artifact changed");
    }
    abort.signal.throwIfAborted();
    requireEvidenceKeys(steps.map(({ id }) => id), result.executed);
    if (job === "delivery") return;
    const receipt = {
      schema, ...context, job, state: "passed", ...(prepared === undefined ? {} : { preparationSha256: prepared.sha256 }),
      steps: observed,
    };
    validateReceipt(receipt, job, context, prepared?.sha256);
    await exportReceipt(output, receipt, job === "prepare" ? result.packages : undefined);
    abort.signal.throwIfAborted();
  } finally {
    process.off("SIGINT", interrupt);
    process.off("SIGTERM", interrupt);
  }
}

async function main() {
  const { positionals: [job, ...extra], values } = parseArgs({ allowPositionals: true, options: {
    work: { type: "string" }, input: { type: "string" }, output: { type: "string" },
  } });
  assert(extra.length === 0 && (job === "aggregate" || job === "delivery" || Object.hasOwn(groups, job)),
    "Use a fixed hosted release job: prepare, runtime, database, applications, benchmark, delivery, or aggregate");
  assert(Boolean(values.work) === (job !== "aggregate") && Boolean(values.output) === (job !== "delivery")
    && Boolean(values.input) === (job === "aggregate" || needsPreparation(job)), "Invalid hosted release job arguments");
  const output = values.output === undefined ? undefined : await outsideCheckout(values.output);
  const input = values.input === undefined ? undefined : await outsideCheckout(values.input);
  const identity = await hostedContext();
  if (job === "aggregate") {
    const receipt = await aggregateHostedReceipts(input, identity.context);
    assert(isDeepStrictEqual(await archiveSource(), identity.source), "Release source changed during aggregation");
    await exportReceipt(output, receipt);
    process.stdout.write(`Hosted release verification passed all ${receipt.executed.length} checks.\n`);
  } else {
    await runHostedJob(job, { work: values.work, input, output }, identity);
  }
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : "Hosted release verification failed"}\n`);
    process.exitCode = error.cause instanceof ReleaseCommandError ? error.cause.exitCode : 1;
  });
}
