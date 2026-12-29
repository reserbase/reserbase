import { expect, test } from "vitest";

import {
  databaseFunctionalCommands, planFunctionalBatches, verifyFunctionalBatch, verifyFunctionalReceipt,
} from "../scripts/run-stage-6-database-functional.mjs";

const file = "/workspace/fixture.test.ts";
const collected = ["suite > runs", "suite > intentional"].map((name) => ({ file, name }));
const spec = { files: ["fixture.test.ts"], pattern: " runs$", selectedCount: 1 };
function report(results: [string, string][], testFile = file, ancestorTitles = ["suite"]) {
  const passed = results.filter(([, status]) => status === "passed").length;
  return {
    success: true,
    numFailedTests: 0,
    numFailedTestSuites: 0,
    numTodoTests: 0,
    numPassedTests: passed,
    numPendingTests: results.length - passed,
    numTotalTests: results.length,
    testResults: [{ name: testFile, assertionResults: results.map(([title, status]) => ({
      ancestorTitles, title, status, fullName: [...ancestorTitles, title].join(" "),
    })) }],
  };
}

test("release receipts compare each collected test and its expected disposition", () => {
  const valid = report([["intentional", "skipped"], ["runs", "passed"]]);
  expect(verifyFunctionalReceipt("/workspace", spec, collected, valid)).toEqual([
    { file: "fixture.test.ts", name: "suite > intentional", status: "skipped" },
    { file: "fixture.test.ts", name: "suite > runs", status: "passed" },
  ]);
  expect(() => verifyFunctionalReceipt("/workspace", spec, collected,
    report([["intentional", "passed"], ["runs", "skipped"]]))).toThrow();
  expect(() => verifyFunctionalReceipt("/workspace", spec, collected,
    report([["different", "skipped"], ["runs", "passed"]]))).toThrow();
  expect(() => verifyFunctionalReceipt("/workspace", { ...spec, files: ["missing.test.ts"] }, collected, valid)).toThrow();
});

test("an unfiltered suite accepts added cases but requires the declared behavior names", () => {
  const probeSpec = { files: [file.slice("/workspace/".length)], requiredNames: ["suite > runs"] };
  const valid = report([["intentional", "passed"], ["runs", "passed"]]);
  expect(verifyFunctionalReceipt("/workspace", probeSpec, collected, valid)).toHaveLength(2);
  expect(() => verifyFunctionalReceipt("/workspace", probeSpec,
    [{ file, name: "suite > intentional" }], report([["intentional", "passed"]]))).toThrow(/required release test/);
});

test("the PostgreSQL payment expiry receipt requires both exact lock-wait test names", () => {
  const paymentSpec = databaseFunctionalCommands({
    key: "postgres-schema", dialect: "postgres", namespaceStrategy: "schema",
  }).find(({ id }) => id === "payment-capture-expiry");
  expect(paymentSpec).toBeDefined();
  const paymentFile = "/workspace/packages/server/test/payment-capture-postgres.integration.test.ts";
  const suffix = "a hold that expires while inventory is locked";
  const descriptions = ["retains a capture without advancing", "rejects a fresh payment intent on"];
  const exactTitles = descriptions.map((description) => `${description} ${suffix}`);
  const verify = (titles: string[]) => verifyFunctionalReceipt("/workspace", paymentSpec,
    titles.map((name) => ({ file: paymentFile, name })),
    report(titles.map((title) => [title, "passed"]), paymentFile, []));

  expect(verify(exactTitles)).toHaveLength(2);
  descriptions.forEach((description, index) => {
    const quotedTitles = exactTitles.map((title, titleIndex) =>
      titleIndex === index ? `'${description}' ${suffix}` : title);
    expect(() => verify(quotedTitles)).toThrow(/required release test/);
  });
});

test("functional batches share runner invocations only for the same config, flags and selection", () => {
  const specs = databaseFunctionalCommands({ key: "sqlite-prefix", dialect: "sqlite", namespaceStrategy: "prefix" });
  const batches = planFunctionalBatches(specs);
  expect(batches.map(({ specs }) => specs.map(({ id }) => id))).toEqual([
    ["reservation-engine"], ["booking-list"], ["caldav-booking-truth"], ["oauth-persistence"],
    ["delivery-persistence"], ["sqlite-public-services"], ["sqlite-identity"],
    ["sqlite-reference-probes", "sqlite-reference-host"], ["reference-delivery-authority"],
  ]);
  const reference = batches.find(({ specs }) => specs.length === 2)!;
  expect(reference.args.slice(0, 9)).toEqual([
    "exec", "vitest", "run", "--no-file-parallelism", "--isolate", "--no-allowOnly", "--config",
    "apps/reference-next/vitest.config.ts", "apps/reference-next/test/probes.test.ts",
  ]);
  expect(reference).not.toHaveProperty("collectArgs");
  expect(reference.args).toContain("--isolate");
  expect(reference.args).toContain("apps/reference-next/test/production-server.test.ts");

  const [probes, host] = reference.specs;
  for (const flags of [{ env: { EXAMPLE: "1" } }, { pattern: "probe$" }, { timeoutMilliseconds: 30_000 }]) {
    expect(planFunctionalBatches([probes, { ...host, ...flags }])).toHaveLength(2);
  }
  expect(() => planFunctionalBatches([probes, { ...host, files: probes.files }])).toThrow(/overlap/i);
});

test("batched receipts preserve the original suite inventories regardless of report order", () => {
  const secondFile = "/workspace/second.test.ts";
  const first = { id: "first", files: ["fixture.test.ts"], requiredNames: ["suite > runs"] };
  const second = { id: "second", files: ["second.test.ts"], requiredNames: ["suite > another"] };
  const gathered = [{ file: secondFile, name: "suite > another" }, { file, name: "suite > runs" }];
  const firstReport = report([["runs", "passed"]]);
  const secondReport = report([["another", "passed"]], secondFile);
  const merged = {
    ...firstReport, numPassedTests: 2, numTotalTests: 2,
    testResults: [...secondReport.testResults, ...firstReport.testResults],
  };
  expect(verifyFunctionalBatch("/workspace", [first, second], gathered, merged)).toEqual([
    { id: "first", passed: 1, skipped: 0, todo: 0, total: 1, cases: [{ file: "fixture.test.ts", name: "suite > runs", status: "passed" }] },
    { id: "second", passed: 1, skipped: 0, todo: 0, total: 1, cases: [{ file: "second.test.ts", name: "suite > another", status: "passed" }] },
  ]);
  expect(() => verifyFunctionalBatch("/workspace", [first, second], gathered, {
    ...merged, testResults: firstReport.testResults,
  })).toThrow(/release files/i);
  expect(() => verifyFunctionalBatch("/workspace", [first, second], gathered, {
    ...merged, testResults: [...merged.testResults, ...firstReport.testResults],
  })).toThrow(/release files/i);
  expect(() => verifyFunctionalBatch("/workspace", [first, second], gathered, {
    ...merged, testResults: [...report([["another", "skipped"]], secondFile).testResults, ...firstReport.testResults],
  })).toThrow(/disposition/i);
  expect(() => verifyFunctionalBatch("/workspace", [first, second], [...gathered, { file: "/workspace/wrong.test.ts", name: "suite > wrong" }], merged))
    .toThrow(/release files/i);
  expect(() => verifyFunctionalBatch("/workspace", [first, { ...second, requiredNames: ["suite > runs"] }], gathered, merged))
    .toThrow(/required release test/i);
});

test("reservation receipts require a complete nonnegative timing record for each passed case", () => {
  const reservation = { ...spec, id: "reservation-engine", fixtureTarget: "sqlite-prefix" };
  const valid = report([["intentional", "skipped"], ["runs", "passed"]]);
  const timings = [{ target: "sqlite-prefix", setup: 2, migrations: 4, seed: 0, execution: 12, teardown: 1 }];
  const withTimings = (fixtureMilliseconds: unknown) => ({
    ...valid, testResults: valid.testResults.map((result) => ({
      ...result, assertionResults: result.assertionResults.map((assertion) => ({
        ...assertion, ...(assertion.status === "passed" ? { duration: 20, meta: { fixtureMilliseconds, private: "ignored" } } : {}),
      })),
    })),
  });
  expect(verifyFunctionalReceipt("/workspace", reservation, collected, withTimings(timings))).toEqual([
    { file: "fixture.test.ts", name: "suite > intentional", status: "skipped" },
    { file: "fixture.test.ts", name: "suite > runs", status: "passed", durationMilliseconds: 20, fixtureMilliseconds: timings },
  ]);
  expect(() => verifyFunctionalReceipt("/workspace", reservation, collected, valid)).toThrow(/fixture timings/i);
  expect(() => verifyFunctionalReceipt("/workspace", reservation, collected, withTimings([]))).toThrow(/fixture timings/i);
  expect(() => verifyFunctionalReceipt("/workspace", reservation, collected, withTimings([{ ...timings[0], teardown: -1 }]))).toThrow(/fixture timings/i);
  expect(() => verifyFunctionalReceipt("/workspace", reservation, collected, withTimings([{ ...timings[0], target: "mysql-prefix" }]))).toThrow(/fixture target/i);
});

test("only suites covered in full by the database matrix leave the release runtime", async () => {
  const { matrixIntegrationFiles } = await import("../scripts/run-stage-6-database-functional.mjs");
  const files = matrixIntegrationFiles();
  expect(files).toHaveLength(28);
  expect(new Set(files).size).toBe(files.length);
  expect(files).toContain("packages/typeorm/test/stage-2-matrix.integration.test.ts");
  expect(files).toContain("packages/server/test/booking-series.integration.test.ts");
  expect(files).toContain("packages/typeorm/test/payment-schema.integration.test.ts");
  for (const partial of ["booking-list-database-matrix", "caldav-database-matrix", "oauth-persistence-matrix"]) {
    expect(files.some((path) => path.endsWith(`/${partial}.integration.test.ts`))).toBe(false);
  }
});

test("reservation selection rejects a new case outside every namespace pattern", () => {
  const engine = databaseFunctionalCommands({ key: "sqlite-prefix", dialect: "sqlite", namespaceStrategy: "prefix" })[0];
  const path = "/workspace/" + engine.files[0];
  expect(() => verifyFunctionalReceipt("/workspace", engine,
    [...engine.requiredNames, "unassigned case"].map((name) => ({ file: path, name })),
    report([["unassigned case", "skipped"], ["other", "passed"]], path, []))).toThrow(/unassigned reservation/i);
});


test("collection captures identities before results, including filtered tests", async () => {
  const { default: Collector } = await import("../scripts/release-collection.mjs");
  const reporter = new Collector();
  const cases = [{ fullName: "suite > runs" }, { fullName: "suite > intentional" }];
  reporter.onTestModuleCollected({ moduleId: file, children: { allTests: () => cases.values() } });
  cases[0].fullName = "changed";
  expect(reporter.collected).toEqual(collected);
});

test("aggregate coverage requires all functional suites, including the delegated runtime files", async () => {
  const { requireFunctionalCoverage } = await import("../scripts/run-stage-6-database-functional.mjs");
  const target = { key: "sqlite-prefix", dialect: "sqlite", namespaceStrategy: "prefix" };
  const complete = databaseFunctionalCommands(target).map((spec) => ({
    id: spec.id, passed: spec.files.length,
    cases: spec.files.map((file) => ({ file, status: "passed" })),
  }));
  expect(() => requireFunctionalCoverage(target, complete)).not.toThrow();
  expect(() => requireFunctionalCoverage(target, complete.slice(1))).toThrow();
  expect(() => requireFunctionalCoverage(target, [...complete, complete[0]])).toThrow();
  const incomplete = structuredClone(complete);
  incomplete.find(({ id }) => id === "sqlite-identity")!.cases[0].status = "skipped";
  expect(() => requireFunctionalCoverage(target, incomplete)).toThrow();
});
