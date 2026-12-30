import { join } from "node:path";

import type { ReleaseDatabaseTarget } from "./database-matrix.js";
import {
  assertReleaseScenarioExecutions,
  assertReleaseScenarioRegistry,
  releaseScenarioKey,
  RELEASE_IMPLEMENTATIONS,
  REQUIRED_RELEASE_SCENARIOS,
  type ReleaseScenarioKey,
  type ReleaseScenarioModule,
  type ReleaseScenarioSurface,
} from "./scenario-manifest.js";
import { runReleaseScenario, type ReleaseScenarioExecution } from "./scenario-runner.js";

export interface DatabaseRepresentativeOptions {
  readonly root: string;
  readonly loadModule: (id: string) => Promise<ReleaseScenarioModule>;
  readonly environment?: Readonly<NodeJS.ProcessEnv>;
  readonly observe?: (receipt: ReleaseScenarioExecution) => void | Promise<void>;
  readonly onFailure?: (key: string) => void;
  readonly freshOnly?: boolean;
  readonly signal?: AbortSignal;
}

const freshRows = new Set([
  "auto-service/contention/CC-04",
  "auto-service/contention/CC-05",
  "auto-service/contention/CC-07",
  "auto-service/contention/CC-08",
  "auto-service/contention/CC-12",
  "auto-service/headless/CX-13",
  "museum/contention/MU-01",
  "museum/contention/MU-03",
]);

export function requiredDatabaseRepresentativeRows(
  target: ReleaseDatabaseTarget,
  surfaces: readonly ReleaseScenarioSurface[],
): readonly ReleaseScenarioKey[] {
  return Object.freeze(REQUIRED_RELEASE_SCENARIOS
    .filter((row) => row.target === target.dialect
      && row.namespaceStrategy === undefined
      && surfaces.includes(row.surface))
    .map((row) => target.namespaceStrategy === "database"
      ? Object.freeze({ ...row, namespaceStrategy: "database" as const })
      : row));
}

export function requiredFreshDatabaseRepresentativeRows(
  target: ReleaseDatabaseTarget,
  surfaces: readonly ReleaseScenarioSurface[],
): readonly ReleaseScenarioKey[] {
  return Object.freeze(requiredDatabaseRepresentativeRows(target, surfaces)
    .filter(({ implementation, surface, id }) => (
      freshRows.has(`${implementation}/${surface}/${id}`)
      || (implementation === "museum" && surface === "headless"
        && id === (target.dialect === "postgres" ? "MU-05" : "MU-03"))
    )));
}

function requireProcessScope(result: ReleaseScenarioExecution, row: ReleaseScenarioKey, target: ReleaseDatabaseTarget) {
  const expectedActive = row.surface === "contention" && target.dialect !== "sqlite" ? 2 : 1;
  const restartCount = row.id === "CX-06" ? 2 : Number(["CC-07", "CC-08"].includes(row.id));
  if (
    result.namespaceStrategy !== target.namespaceStrategy
    || result.processCount !== expectedActive
    || result.origins.length !== expectedActive
    || new Set(result.origins).size !== expectedActive
    || new Set(result.processes).size !== result.processes.length
    || result.processes.length !== expectedActive + restartCount
    || result.processIdentities.length !== result.processes.length
    || result.processIdentities.some(({ pid, node, abi }, index) => (
      pid !== result.processes[index]
      || node !== process.versions.node
      || abi !== process.versions.modules
    ))
  ) {
    throw new Error(`Unexpected application process scope for ${result.key}`);
  }
}

export async function runDatabaseRepresentativeRows(
  target: ReleaseDatabaseTarget,
  options: DatabaseRepresentativeOptions,
  surfaces: readonly ReleaseScenarioSurface[],
): Promise<readonly ReleaseScenarioExecution[]> {
  const requiredRows = options.freshOnly ? requiredFreshDatabaseRepresentativeRows : requiredDatabaseRepresentativeRows;
  const rows = requiredRows(target, surfaces);
  const receipts: ReleaseScenarioExecution[] = [];
  const groups = RELEASE_IMPLEMENTATIONS.map((implementation) => ({
    implementation, selected: rows.filter((row) => row.implementation === implementation),
  })).filter(({ selected }) => selected.length > 0);
  // Each implementation owns its own module state. Keep browser sessions serial.
  const width = rows.some(({ surface }) => surface === "browser") ? 1 : 2;
  let stopped = false;
  async function execute({ implementation, selected }: typeof groups[number]) {
    const results: ReleaseScenarioExecution[] = [];
    const module = await options.loadModule(`/examples/${implementation}/test/release-scenarios.ts`);
    const cases = assertReleaseScenarioRegistry(implementation, module.releaseScenarios, selected);
    for (const row of selected) {
      if (stopped) break;
      options.signal?.throwIfAborted();
      const scenario = cases.get(`${row.surface}/${row.id}`)!;
      try {
        const receipt = await runReleaseScenario({
          row,
          scenario,
          module,
          packageDirectory: join(options.root, "examples", implementation),
          interruptionModule: join(options.root, "examples", "shared", "test", "interruption-checkpoint.mjs"),
          ...(options.environment === undefined ? {} : { environment: options.environment }),
        });
        requireProcessScope(receipt, row, target);
        results.push(receipt);
      } catch (error) {
        options.onFailure?.(releaseScenarioKey(row));
        throw error;
      }
    }
    return results;
  }

  for (let offset = 0; offset < groups.length; offset += width) {
    options.signal?.throwIfAborted();
    const settled = await Promise.allSettled(groups.slice(offset, offset + width).map(async (group) => {
      try {
        return await execute(group);
      } catch (error) {
        stopped = true;
        throw error;
      }
    }));
    const failures = settled.filter((result) => result.status === "rejected");
    if (failures.length === 1) throw failures[0]!.reason;
    if (failures.length > 1) throw new AggregateError(failures.map(({ reason }) => reason), "Release scenarios failed");
    options.signal?.throwIfAborted();
    for (const result of settled) {
      if (result.status !== "fulfilled") continue;
      for (const receipt of result.value) {
        receipts.push(receipt);
        await options.observe?.(receipt);
      }
    }
  }
  assertReleaseScenarioExecutions(rows, receipts.map(({ key }) => key));
  return Object.freeze(receipts);
}

export function runDatabaseContention(
  target: ReleaseDatabaseTarget,
  options: DatabaseRepresentativeOptions,
): Promise<readonly ReleaseScenarioExecution[]> {
  return runDatabaseRepresentativeRows(target, options, ["contention"]);
}
