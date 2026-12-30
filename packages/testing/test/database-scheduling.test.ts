import { expect, test, vi } from "vitest";
import { requiredDatabaseRepresentativeRows, runDatabaseRepresentativeRows } from "../src/release/database-contention.js";
import { releaseScenarioKey, type ReleaseScenarioKey } from "../src/release/scenario-manifest.js";
import { runReleaseScenario } from "../src/release/scenario-runner.js";

vi.mock("../src/release/scenario-runner.js", () => ({ runReleaseScenario: vi.fn() }));

const target = { key: "sqlite-prefix", dialect: "sqlite", namespaceStrategy: "prefix" } as const;
const rows = requiredDatabaseRepresentativeRows(target, ["headless"]);
const options = {
  root: "/workspace",
  async loadModule(path: string) {
    const releaseScenarios = rows.filter(({ implementation }) => path.includes(`/${implementation}/`))
      .map(({ id, surface }) => ({ id, surface, async run() {} }));
    return { releaseScenarios };
  },
};

function receipt(row: ReleaseScenarioKey) {
  const processes = row.id === "CX-06" ? [1, 2, 3] : [1];
  return {
    key: releaseScenarioKey(row), namespaceStrategy: target.namespaceStrategy,
    processCount: 1, origins: ["http://localhost"], processes,
    processIdentities: processes.map((pid) => ({ pid, node: process.versions.node, abi: process.versions.modules })),
    evidence: { publicState: [], persistedState: [] },
  } as Awaited<ReturnType<typeof runReleaseScenario>>;
}

test("runs at most two independent examples and emits evidence in manifest order", async () => {
  const active = new Set<string>();
  let peak = 0;
  const observed: string[] = [];
  vi.mocked(runReleaseScenario).mockImplementation(async ({ row }) => {
    expect(active.has(row.implementation)).toBe(false);
    active.add(row.implementation);
    peak = Math.max(peak, active.size);
    await new Promise((resolve) => setImmediate(resolve));
    active.delete(row.implementation);
    return receipt(row);
  });
  await runDatabaseRepresentativeRows(target, { ...options, observe: ({ key }) => { observed.push(key); } }, ["headless"]);
  expect(observed).toEqual(rows.map(releaseScenarioKey));
  expect(peak).toBe(2);
});

test("drains active examples and stops scheduling on failure", async () => {
  let started = 0;
  let closed = 0;
  vi.mocked(runReleaseScenario).mockImplementation(async ({ row }) => {
    const first = ++started === 1;
    await new Promise((resolve) => setImmediate(resolve));
    closed++;
    if (first) throw new Error("scenario failed");
    return receipt(row);
  });
  await expect(runDatabaseRepresentativeRows(target, options, ["headless"])).rejects.toThrow("scenario failed");
  expect(started).toBe(2);
  expect(closed).toBe(2);
});

test("does not schedule work after cancellation", async () => {
  const signal = AbortSignal.abort(new Error("cancelled"));
  vi.mocked(runReleaseScenario).mockClear();
  await expect(runDatabaseRepresentativeRows(target, { ...options, signal }, ["headless"])).rejects.toThrow("cancelled");
  expect(runReleaseScenario).not.toHaveBeenCalled();
});

test("identifies the failing row even when its batch cannot publish any successful receipts", async () => {
  const failed: string[] = [];
  const observed: string[] = [];
  vi.mocked(runReleaseScenario).mockImplementation(async ({ row }) => {
    if (releaseScenarioKey(row) === releaseScenarioKey(rows[0]!)) throw new Error("fixture failed");
    return receipt(row);
  });
  await expect(runDatabaseRepresentativeRows(target, {
    ...options,
    onFailure: (key: string) => { failed.push(key); },
    observe: ({ key }) => { observed.push(key); },
  }, ["headless"])).rejects.toThrow("fixture failed");
  expect(failed).toEqual([releaseScenarioKey(rows[0]!)]);
  expect(observed).toEqual([]);
});
