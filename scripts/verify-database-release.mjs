#!/usr/bin/env node
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { access, appendFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { isDeepStrictEqual, parseArgs } from "node:util";

import { createServer } from "vite";

import { planFunctionalBatches, verifyFunctionalBatch } from "./run-stage-6-database-functional.mjs";
import { assertSQLiteDeploymentDocumentation } from "./sqlite-release-documentation.mjs";
import { buildVerification } from "./verification-build.mjs";
import { runRuntimeVerification, selectRuntimeVerification } from "./verify-database-runtime.mjs";
import { archiveSource, command, verificationBuildCommand, withDatabases } from "./verify-representative-scenarios.mjs";

const root = resolve(import.meta.dirname, "..");
const chrome = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const functionalSurfaces = ["headless", "browser", "protocol"];
const acceptedRepresentative = Object.freeze({
  tree: "5f750eb1172470b55de110be82d1d7d6f41edde3",
  base: "f36f13c835f4b5f9e37154f810a3d48a1e0b0256",
  digest: "45cd251bf5b180b449ed3ba9272a6380638dfff385eccf7e55d772fc60086c2f",
  receipt: "d7741b3de08f2453cc31919d7057f140f03acf06f6f3e7af5e548f6fe826c75d",
});
const databaseReleaseScripts = new Set([
  "scripts/run-stage-6-database-functional.mjs",
  "scripts/release-collection.mjs",
  "scripts/verify-database-release.mjs",
  "scripts/verify-database-runtime.mjs",
  "scripts/verify-representative-scenarios.mjs",
]);

function output(executable, args, options = {}) {
  return execFileSync(executable, args, {
    cwd: root,
    stdio: ["ignore", "pipe", "pipe"],
    encoding: "utf8",
    timeout: 30_000,
    ...options,
  });
}

function committedDigest(commit, base) {
  const tree = output("git", ["ls-tree", "--full-tree", "-r", "-z", commit])
    .split("\0").filter(Boolean).map((entry) => {
      const match = /^100(?:644|755) blob ([0-9a-f]{40})\t(.+)$/su.exec(entry);
      assert(match, "Historical release tree contains an unsupported file");
      return { oid: match[1], path: match[2] };
    });
  const members = new Map(tree.map(({ path, oid }) => [path, oid]));
  const parentPaths = output("git", ["ls-tree", "--full-tree", "-r", "--name-only", "-z", base])
    .split("\0").filter(Boolean);
  const paths = [...new Set([...members.keys(), ...parentPaths])].sort();
  const blobs = output("git", ["cat-file", "--batch"], {
    input: paths.flatMap((path) => members.has(path) ? [members.get(path)] : []).join("\n") + "\n",
    stdio: ["pipe", "pipe", "pipe"],
    encoding: null,
    maxBuffer: 256 * 1024 * 1024,
  });
  const digest = createHash("sha256").update(base + "\0");
  let offset = 0;
  for (const path of paths) {
    const oid = members.get(path);
    digest.update(path + "\0");
    if (oid === undefined) {
      digest.update("missing\0");
      continue;
    }
    const headerEnd = blobs.indexOf(10, offset);
    assert(headerEnd >= offset);
    const [observed, type, length] = blobs.toString("utf8", offset, headerEnd).split(" ");
    const start = headerEnd + 1;
    const end = start + Number(length);
    assert(observed === oid && type === "blob" && Number.isSafeInteger(end) && blobs[end] === 10);
    digest.update(createHash("sha256").update(blobs.subarray(start, end)).digest("hex") + "\0");
    offset = end + 1;
  }
  assert.equal(offset, blobs.length);
  return digest.digest("hex");
}

async function historicalCoverage(path, tree, source, validate) {
  if (path === undefined && tree === undefined) return undefined;
  assert(path && tree && /^[0-9a-f]{40}$/u.test(tree),
    "Provide both --representative-receipt and the full --representative-commit hash");
  const buffer = await readFile(path);
  const receipt = validate(buffer.toString("utf8"));
  const receiptSha256 = createHash("sha256").update(buffer).digest("hex");
  assert(tree === acceptedRepresentative.tree && receipt.commit === acceptedRepresentative.base
    && receipt.digest === acceptedRepresentative.digest && receiptSha256 === acceptedRepresentative.receipt,
  "Historical coverage requires the accepted representative receipt");
  output("git", ["merge-base", "--is-ancestor", receipt.commit, tree]);
  output("git", ["merge-base", "--is-ancestor", tree, source.commit]);
  assert.equal(committedDigest(tree, receipt.commit), receipt.digest, "Historical representative receipt does not match the committed tree");
  const changed = [
    ...output("git", ["diff", "--name-only", "-z", tree]).split("\0"),
    ...output("git", ["ls-files", "--others", "--exclude-standard", "-z"]).split("\0"),
  ].filter(Boolean);
  const onlyVerificationPathsChanged = changed.every((file) => databaseReleaseScripts.has(file)
    || /^(?:packages\/testing\/|(?:packages|apps)\/[^/]+\/test\/)/u.test(file)
    || file === "package.json");
  const currentPackage = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
  const historicalPackage = JSON.parse(output("git", ["show", `${tree}:package.json`]));
  delete currentPackage.scripts["verify:database-release"];
  return {
    type: "historical-representative",
    ...receipt,
    representativeCommit: tree,
    receiptSha256,
    equivalentApplicationSource: onlyVerificationPathsChanged && isDeepStrictEqual(currentPackage, historicalPackage),
  };
}

function databaseBuildPlan(phases, targets, implementations) {
  if (!phases.some((phase) => phase !== "runtime")) return null;
  const hosts = [];
  if (phases.some((phase) => phase === "functional" || phase === "contention")) {
    for (const implementation of implementations) hosts.push(`@reserbase/example-${implementation}`);
  }
  const dependenciesOf = [];
  if (phases.includes("functional")) {
    // The production reference host tests are in the SQLite suite. The live
    // dialect suites import the reference app's workspace dependencies.
    if (targets.some(({ dialect }) => dialect === "sqlite")) hosts.push("@reserbase/reference-next");
    else dependenciesOf.push("@reserbase/reference-next");
  }
  return { packages: ["@reserbase/testing", "@reserbase/typeorm"], hosts, dependenciesOf };
}

async function runFunctionalChecks(specs, environment, scratch, target, observe) {
  const proofs = [];
  for (const batch of planFunctionalBatches(specs)) {
    const collectPath = join(scratch, `${target.key}-${batch.id}-collection.json`);
    const reportPath = join(scratch, `${target.key}-${batch.id}.json`);
    const startedAt = new Date().toISOString();
    const env = { ...environment, ...batch.env, NEXT_TELEMETRY_DISABLED: "1" };
    for (const { id } of batch.specs) {
      await observe({ type: "functional-suite", target: target.key, id, batch: batch.id, state: "started", startedAt });
    }
    const executionStarted = performance.now();
    await command("pnpm", [
      ...batch.args, "--reporter", "default", "--reporter", "json", "--outputFile", reportPath,
      "--reporter", join(root, "scripts/release-collection.mjs"),
    ], { ...env, RESERBASE_RELEASE_COLLECTION: collectPath }).catch((error) => {
      process.stderr.write(`matrix-suite:${batch.id}\n`);
      throw error;
    });
    const executionMilliseconds = performance.now() - executionStarted;
    const collected = JSON.parse(await readFile(collectPath, "utf8"));
    const report = JSON.parse(await readFile(reportPath, "utf8"));
    const receipts = verifyFunctionalBatch(root, batch.specs, collected, report);
    const completedAt = new Date().toISOString();
    await observe({
      type: "functional-batch", target: target.key, id: batch.id, startedAt, completedAt,
      executionMilliseconds,
    });
    for (const [index, spec] of batch.specs.entries()) {
      const proof = {
        ...receipts[index], target: target.key, batch: batch.id, args: spec.args, selectionEnvironment: spec.env,
        ...(spec.pattern === undefined ? {} : { skipReason: "Outside this suite's declared test-name selection." }),
        completedAt,
      };
      proofs.push(proof);
      await observe({ type: "functional-suite", state: "passed", startedAt, ...proof });
    }
  }
  return proofs;
}

async function browserEvidence(environment, write) {
  if (environment.AGENT_BROWSER_EXECUTABLE_PATH === undefined && process.platform === "darwin") {
    await access(chrome);
    environment.AGENT_BROWSER_EXECUTABLE_PATH = chrome;
  }
  const cli = output("agent-browser", ["--version"], { env: environment }).trim();
  const executable = environment.AGENT_BROWSER_EXECUTABLE_PATH;
  const installed = executable === undefined ? undefined : output(executable, ["--version"]).trim();
  await write({ type: "browser", cli, installed });
}

async function main() {
  const abort = new AbortController();
  const interrupt = () => abort.abort(new Error("Database release verification was interrupted"));
  process.once("SIGINT", interrupt);
  process.once("SIGTERM", interrupt);
  const { values } = parseArgs({
    options: {
      phase: { type: "string", multiple: true },
      target: { type: "string", multiple: true },
      runtime: { type: "string", multiple: true },
      "matrix-companion": { type: "boolean" },
      "skip-build": { type: "boolean" },
      plan: { type: "boolean" },
      output: { type: "string" },
      "packed-archives": { type: "string" },
      "representative-receipt": { type: "string" },
      "representative-commit": { type: "string" },
    },
  });
  const matrixCompanion = values["matrix-companion"] === true;
  assert(!matrixCompanion || (values.phase?.length === 1 && values.phase[0] === "runtime"),
    "Matrix companion requires the runtime phase alone");
  const includesRuntime = values.phase === undefined || values.phase.includes("runtime");
  const fullMatrix = values.phase === undefined && values.target === undefined;
  const buildSkipped = values["skip-build"] ?? false;
  assert(values.runtime === undefined || values.runtime.length === 1, "Select one runtime");
  const runtime = values.runtime?.[0];
  assert(runtime === undefined || (values.phase?.length === 1 && includesRuntime),
    "A runtime selector requires the runtime phase alone");
  assert(values["packed-archives"] === undefined || includesRuntime, "Packed archives require the runtime phase");
  assert(!buildSkipped || !fullMatrix, "A full database release must build its source");
  assert(!includesRuntime || values.target === undefined, "Runtime verification requires all engines");
  const runtimes = includesRuntime ? selectRuntimeVerification(runtime, values["packed-archives"]) : [];
  const loader = await createServer({ root, configFile: false, server: { middlewareMode: true, watch: null, hmr: false, ws: false }, logLevel: "error" });
  const scratch = await mkdtemp(join(tmpdir(), "reserbase-database-matrix-"));
  try {
    const {
      RELEASE_DATABASE_TARGETS, RELEASE_DATABASE_PHASES, runDatabaseMatrix, validateHistoricalRepresentativeReceipt,
    } = await loader.ssrLoadModule("/packages/testing/src/release/database-matrix.ts");
    const scenarioManifest = await loader.ssrLoadModule("/packages/testing/src/release/scenario-manifest.ts");
    const select = (available, requested, key) => {
      if (requested === undefined) return available;
      assert(new Set(requested).size === requested.length, "Duplicate database matrix selector");
      const selected = available.filter((item) => requested.includes(key(item)));
      assert(selected.length === requested.length, "Unknown database matrix selector");
      return selected;
    };
    const phases = select(RELEASE_DATABASE_PHASES, values.phase, (value) => value);
    const targets = select(RELEASE_DATABASE_TARGETS, values.target, (value) => value.key);
    const build = buildSkipped ? null : databaseBuildPlan(phases, targets, scenarioManifest.RELEASE_IMPLEMENTATIONS);
    const sourceDirectory = join(scratch, "source");
    const historicalRequested = values["representative-receipt"] !== undefined || values["representative-commit"] !== undefined;
    const source = !values.plan || historicalRequested
      ? await archiveSource(!values.plan && includesRuntime ? sourceDirectory : undefined)
      : undefined;
    const historical = await historicalCoverage(values["representative-receipt"], values["representative-commit"],
      source, validateHistoricalRepresentativeReceipt);
    const useHistoricalCoverage = historical?.equivalentApplicationSource === true;
    if (values.plan) {
      process.stdout.write(JSON.stringify({
        phases, targets, runtimes, fullMatrix, build, buildSkipped, historical, useHistoricalCoverage,
      }, null, 2) + "\n");
      return;
    }
    const evidence = values.output ?? join(await mkdtemp(join(tmpdir(), "reserbase-database-evidence-")), "database-release.jsonl");
    await writeFile(evidence, "", { flag: "wx", mode: 0o600 });
    const write = (record) => appendFile(evidence, JSON.stringify(record) + "\n");
    await write({ type: "manifest", ...source, startedAt: new Date().toISOString(), fullMatrix,
      runtime: process.version, abi: process.versions.modules, platform: process.platform, architecture: process.arch,
      pnpm: output("pnpm", ["--version"]).trim(), targets, phases, runtimes, buildSkipped, useHistoricalCoverage });
    if (historical !== undefined) await write(historical);
    process.stdout.write(`Database release evidence: ${evidence}\n`);
    if (build !== null) await buildVerification({ root, ...build, run: verificationBuildCommand });
    abort.signal.throwIfAborted();

    const architecture = phases.includes("migration") ? await import("../packages/typeorm/dist/index.js") : undefined;
    const migration = phases.includes("migration")
      ? await loader.ssrLoadModule("/packages/testing/src/release/migration-matrix.ts") : undefined;
    const functional = phases.includes("functional")
      ? await import("./run-stage-6-database-functional.mjs") : undefined;
    const representative = phases.includes("functional") || phases.includes("contention")
      ? await loader.ssrLoadModule("/packages/testing/src/release/database-contention.ts") : undefined;

    const dialects = [...new Set(targets.map(({ dialect }) => dialect))];
    const executed = await withDatabases(dialects, (resource) => write({ type: "resource", ...resource }), async (database) => {
      const { environment } = database;
      abort.signal.throwIfAborted();
      if (functional !== undefined && !useHistoricalCoverage && dialects.includes("postgres")) {
        await browserEvidence(environment, write);
      }
      if (dialects.includes("sqlite")) {
        const version = output(process.execPath, ["--input-type=module", "--eval",
          `import { createRequire } from "node:module";
const SQLite = createRequire(process.argv[1])("better-sqlite3");
const db = new SQLite(":memory:");
try { console.log(db.prepare("SELECT sqlite_version() AS version").get().version); }
finally { db.close(); }`, join(root, "examples", "meeting-room", "package.json")]).trim();
        await write({ type: "resource", service: "sqlite", version });
      }
      async function publicRows(phase, target, surfaces) {
        const freshOnly = useHistoricalCoverage || target.key === "mysql-database";
        const required = freshOnly
          ? representative.requiredFreshDatabaseRepresentativeRows(target, surfaces)
          : representative.requiredDatabaseRepresentativeRows(target, surfaces);
        const keys = required.map(scenarioManifest.releaseScenarioKey);
        await write({ type: "representative-plan", phase, target: target.key,
          coverage: freshOnly ? "focused" : "full-dialect", keys });
        return {
          root, environment, freshOnly, signal: abort.signal,
          loadModule: (id) => loader.ssrLoadModule(id),
          onFailure(key) { process.stderr.write(`scenario-failed:${key}\n`); },
          async observe(receipt) {
            await write({ type: "representative-row", phase, target: target.key, ...receipt });
            process.stdout.write(`[${phase}/${target.key}] ${receipt.key} passed\n`);
            abort.signal.throwIfAborted();
          },
        };
      }
      return runDatabaseMatrix({
        phases, targets,
        async observe(record) {
          if (record.state === "started") abort.signal.throwIfAborted();
          await write({ type: "gate", ...record });
          process.stdout.write(`[${record.phase}${record.target ? `/${record.target}` : ""}] ${record.state}\n`);
        },
        migration: (target) => migration.runMigrationMatrix(target, architecture),
        async functional(target) {
          const specs = functional.databaseFunctionalCommands(target);
          const suites = await runFunctionalChecks(specs, environment, scratch, target, write);
          if (target.dialect === "sqlite") {
            await assertSQLiteDeploymentDocumentation(root);
          }
          const options = await publicRows("functional", target, functionalSurfaces);
          const rows = await representative.runDatabaseRepresentativeRows(target, options, functionalSurfaces);
          return { suites, representativeRows: rows.length };
        },
        async contention(target) {
          const options = await publicRows("contention", target, ["contention"]);
          const rows = await representative.runDatabaseContention(target, options);
          return { representativeRows: rows.length, maxApplicationProcesses: target.dialect === "sqlite" ? 1 : 2 };
        },
        runtime: () => runRuntimeVerification({
          ...database, root, sourceDirectory, source, signal: abort.signal, runtime, matrixCompanion,
          packedArchives: values["packed-archives"] === undefined ? undefined : resolve(values["packed-archives"]),
          observe: (receipt) => write({ ...receipt, type: "runtime" }),
        }),
      });
    });
    abort.signal.throwIfAborted();
    assert.deepEqual(await archiveSource(), source, "Database release source changed during verification");
    await write({ type: "complete", ...source, completedAt: new Date().toISOString(), fullMatrix, executed });
  } finally {
    process.off("SIGINT", interrupt);
    process.off("SIGTERM", interrupt);
    await loader.close();
    await rm(scratch, { recursive: true, force: true });
  }
}

main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.message : "Database release verification failed"}\n`);
  if (process.env.RESERBASE_RELEASE_DEBUG === "1") console.error(error);
  process.exitCode = 1;
});
