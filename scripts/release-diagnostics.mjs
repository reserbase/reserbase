import { constants } from "node:os";
import { stripVTControlCharacters } from "node:util";

import { databaseFunctionalCommands, databasePhases, databaseTargets, planFunctionalBatches } from "./run-stage-6-database-functional.mjs";
import { STAGE_5_1_REQUIRED_BROWSER_CASE_IDS } from "./verify-stage-5.mjs";

export const releaseStepIds = Object.freeze([
  "public-contents", "package-contents", "runtime-verification", "database-verification",
  "sdk-contract", "example-integration", "example-browser", "lambda-artifact", "lambda-invocation",
  "reference-auth-browser", "interaction-browser", "caldav-fixtures", "caldav-client-profiles",
  "delivery-browser", "delivery-postgres", "delivery-mysql", "reference-benchmarks",
]);

const generalPhases = ["setup", "command", "proof", "teardown"];
const deliveryPhases = ["build", "fixture", "host-startup", "readiness", "browser-startup", "interaction",
  "browser-teardown", "host-teardown", "public-state", "durable-state"];
const cleanups = ["not-required", "passed", "failed"];
const fields = ["type", "step", "phase", "caseId", "durationMs", "exitCode", "signal", "cleanup"];

function isDiagnostic(record) {
  return record !== null && typeof record === "object"
    && Object.keys(record).length === fields.length && fields.every((field) => Object.hasOwn(record, field))
    && record.type === "release-diagnostic"
    && releaseStepIds.includes(record.step)
    && (generalPhases.includes(record.phase) || record.step === "delivery-browser" && deliveryPhases.includes(record.phase))
    && (record.caseId === null || record.phase === "interaction" && STAGE_5_1_REQUIRED_BROWSER_CASE_IDS.includes(record.caseId))
    && (record.durationMs === null && ["interaction", "browser-startup"].includes(record.phase)
      || Number.isSafeInteger(record.durationMs) && record.durationMs >= 0)
    && (record.exitCode === null || Number.isSafeInteger(record.exitCode) && record.exitCode >= 0 && record.exitCode <= 255)
    && (record.signal === null || typeof record.signal === "string" && Object.hasOwn(constants.signals, record.signal))
    && cleanups.includes(record.cleanup);
}

function stdout(line) {
  process.stdout.write(line);
}

export function publishDatabaseTimings(records, write = stdout) {
  for (const { type, phase, target, state, startedAt, completedAt } of records) {
    if (type !== "gate" || !databasePhases.includes(phase)
      || typeof target !== "string" || !Object.hasOwn(databaseTargets, target)
      || !["passed", "failed"].includes(state)) continue;
    const duration = Date.parse(completedAt) - Date.parse(startedAt);
    if (Number.isSafeInteger(duration) && duration >= 0) {
      write(`matrix-timing:${phase}/${target}:${state}:${duration}ms\n`);
    }
  }
}

// Child output can contain request data and credentials. Reconstruct only
// bounded identifiers, never the error text, test titles or absolute paths.
export function publishMatrixFailure(log, tracked, write = stdout) {
  const failures = new Set();
  const suites = new Set(Object.entries(databaseTargets).flatMap(([key, target]) =>
    planFunctionalBatches(databaseFunctionalCommands({ key, ...target })).map(({ id }) => id)));
  let runtime;
  for (const raw of log.split("\n")) {
    if (raw.length > 4096) continue;
    const line = stripVTControlCharacters(raw).trim();
    if (/^runtime-check:(install|native|build|types|tests|consumer|boundaries)$/u.test(line)) runtime = line;
    const gate = /^\[([a-z]+)\/([a-z-]+)\] failed$/u.exec(line);
    if (gate && databasePhases.includes(gate[1]) && Object.hasOwn(databaseTargets, gate[2])) {
      failures.add(`${gate[1]}/${gate[2]}`);
    }
    const suite = /^matrix-suite:([a-z0-9+-]+)$/u.exec(line)?.[1];
    if (suites.has(suite)) failures.add(`suite:${suite}`);
    const scenario = /^scenario-failed:((?:meeting-room|auto-service|salon|clinic|museum|academy)\/(?:postgres|mysql|mysql-database|sqlite)\/(?:headless|browser|protocol|contention)\/(?:MR|VS|SA|CL|MU|AC|CX|CC)-\d{2})$/u.exec(line);
    if (scenario) failures.add(`scenario:${scenario[1]}`);
    const file = /^FAIL\s+(?:(?:\|[\w-]+\||unit|integration|lifecycle)\s+)?((?:[\w-]+\/)+[\w.-]+\.test\.tsx?)(?:\s|$)/u.exec(line)?.[1];
    if (file && tracked.has(file)) failures.add(`file:${file}`);
  }
  if (runtime) write(`matrix-failure:${runtime}\n`);
  for (const failure of failures) write(`matrix-failure:${failure}\n`);
}

const benchmarkValidationMessages = {
  "read-p95": "PostgreSQL read p95 is",
  "write-p95": "PostgreSQL write p95 is",
  dispatch: "Dispatch timing did not follow",
  burst: "Ten booking attempts must overlap",
  capacity: "Committed inventory capacity was oversold or did not match",
  booking: "Exactly one successful booking must match independent committed truth",
  conflicts: "The other nine concurrent booking attempts must be expected capacity conflicts",
  "error-rate": "PostgreSQL unexpected errors reached one percent",
  "read-gap": "Sustained unrelated-read starvation during booking contention",
};

export function benchmarkValidationStage(log) {
  return Object.entries(benchmarkValidationMessages).find(([, message]) => log.includes(message))?.[0] ?? "validation";
}

export function publishBenchmarkFailure(output, write = stdout) {
  for (const line of output.split("\n")) {
    const category = /^benchmark-failure:(?:postgres|mysql):([a-z0-9-]+)$/u.exec(line)?.[1];
    if (/^benchmark-failure:setup:(snapshot|image|install|build)$/u.test(line)
      || /^benchmark-failure:(postgres|mysql):(database|seed|readiness|workload|resources|cleanup|validation)$/u.test(line)
      || (category && Object.hasOwn(benchmarkValidationMessages, category))) {
      write(line + "\n");
    }
  }
}

export function publishDeliveryDiagnostics(output, write = stdout) {
  let observed = false;
  for (const line of output.split("\n")) {
    if (!line.startsWith('{"type":"release-diagnostic"') || line.length > 512) continue;
    let record;
    try {
      record = JSON.parse(line);
    } catch {
      continue;
    }
    if (record?.step !== "delivery-browser" || !isDiagnostic(record)) continue;
    write(JSON.stringify(record) + "\n");
    observed = true;
  }
  return observed;
}

export class ReleaseCommandError extends Error {
  constructor(message, { exitCode, signal, cleanupDiagnostics }, phase) {
    super(message);
    this.exitCode = exitCode || 1;
    this.signal = signal;
    this.cleanup = cleanupDiagnostics.length === 0 ? "passed" : "failed";
    this.phase = phase;
  }
}

export function reportReleaseDiagnostic(record, write = stdout) {
  const diagnostic = { type: "release-diagnostic", ...record };
  if (isDiagnostic(diagnostic)) write(JSON.stringify(diagnostic) + "\n");
}

export function reportDeliveryBrowserObservation(observation, cases, write) {
  const { durationMs, signal, passed } = observation;
  const failedExit = observation.exitCode || (signal === null ? 1 : 128 + constants.signals[signal]);
  const report = (phase, fields) => reportReleaseDiagnostic({
    step: "delivery-browser", phase, caseId: null, durationMs, exitCode: 0, signal: null, cleanup: "not-required", ...fields,
  }, write);
  if (observation.phase === "close") {
    report("browser-teardown", { exitCode: passed ? 0 : failedExit, signal, cleanup: passed ? "passed" : "failed" });
    return passed ? 0 : failedExit;
  }

  const { commands } = observation;
  const failedCommand = commands.findIndex(({ passed }) => !passed);
  const failedAt = failedCommand === -1 ? commands.length : failedCommand;
  if (failedAt < 3) {
    report("browser-startup", { exitCode: failedExit, signal });
    return failedExit;
  }
  // The browser CLI times the whole batch. Its individual results have no timing data.
  report("browser-startup", { durationMs: null });
  for (const { caseId, end } of cases) {
    if (end >= failedAt) {
      report("interaction", { caseId, durationMs: null, exitCode: failedExit, signal });
      break;
    }
    report("interaction", { caseId, durationMs: null, exitCode: commands[end].evidenceStatus === 200 ? 0 : 1 });
  }
  report("interaction", { exitCode: passed ? 0 : failedExit, signal });
  return passed ? 0 : failedExit;
}

export async function runReleasePhase({ step, phase, caseId = null, write, managedCleanup = false }, run) {
  const started = performance.now();
  const report = (exitCode, signal, cleanup, failedPhase = phase) => reportReleaseDiagnostic({
    step, phase: failedPhase, caseId, durationMs: Math.round(performance.now() - started), exitCode, signal, cleanup,
  }, write);
  try {
    const result = await run();
    report(0, null, managedCleanup || phase.endsWith("teardown") ? "passed" : "not-required");
    return result;
  } catch (error) {
    if (error instanceof ReleaseCommandError) report(error.exitCode, error.signal, error.cleanup, error.phase);
    else report(1, null, phase.endsWith("teardown") ? "failed" : "not-required");
    throw error;
  }
}

export async function withReleaseCleanup(run, cleanup) {
  let failed = false;
  try {
    return await run();
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    try {
      await cleanup();
    } catch (error) {
      if (!failed) throw error;
    }
  }
}
