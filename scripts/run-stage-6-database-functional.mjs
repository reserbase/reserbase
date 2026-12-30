import assert from "node:assert/strict";
import { relative } from "node:path";
import { isDeepStrictEqual } from "node:util";

export const databaseTargets = {
  "postgres-schema": { dialect: "postgres", namespaceStrategy: "schema", cases: [32, 23, 5, 77] },
  "mysql-database": { dialect: "mysql", namespaceStrategy: "database", cases: [2, 0, 0, 7] },
  "mysql-prefix": { dialect: "mysql", namespaceStrategy: "prefix", cases: [45, 0, 5, 77] },
  "sqlite-prefix": { dialect: "sqlite", namespaceStrategy: "prefix", cases: [45, 0, 5, 77] },
};
export const databasePhases = ["migration", "functional", "contention"];

const referenceConfig = ["--config", "apps/reference-next/vitest.config.ts"];
const isolatedFiles = ["--no-file-parallelism", "--isolate"];
const sqliteServerSuites = [
  "audit-idempotency", "auth-routes", "booking-series", "booking-transitions",
  "caldav-server", "delivery-administration", "extensions", "host-booking",
  "interaction-routes", "job-execution", "notification-jobs", "notification-recovery",
  "outbox-jobs", "payment-saga", "public-authorization-service",
  "public-operation-services", "rest-api", "waitlist-promotion", "webhook-jobs",
];
const sqliteAuthSuites = [
  "default-credentials", "exchange-credentials", "oauth-interactions", "oauth-oidc-conformance",
];

function suite(id, files, {
  requiredNames,
  pattern,
  env = {},
  timeoutMilliseconds,
  fixtureTarget,
  reservationCases,
  config = ["--project", "integration"],
} = {}) {
  return {
    id, files, env, config, pattern, requiredNames, timeoutMilliseconds, fixtureTarget, reservationCases,
    args: [
      "exec", "vitest", "run", ...isolatedFiles, "--no-allowOnly",
      ...config,
      ...files,
      ...(pattern === undefined ? [] : ["--testNamePattern", pattern]),
      ...(timeoutMilliseconds === undefined ? [] : ["--testTimeout", String(timeoutMilliseconds)]),
    ],
  };
}

export function planFunctionalBatches(specs) {
  assert(specs.length > 0, "No functional suites were selected");
  const groups = [];
  const ids = new Set();
  for (const spec of specs) {
    assert(/^[a-z0-9-]+$/u.test(spec.id) && !ids.has(spec.id), "Invalid or duplicate functional suite");
    ids.add(spec.id);
    const { config, env, pattern, timeoutMilliseconds } = spec;
    const options = { config, env, pattern, timeoutMilliseconds };
    const previous = groups.at(-1);
    if (previous !== undefined && isDeepStrictEqual(previous.options, options)) previous.specs.push(spec);
    else groups.push({ options, specs: [spec] });
  }
  return groups.map(({ options, specs }) => {
    const files = specs.flatMap(({ files }) => files);
    assert.equal(new Set(files).size, files.length, "Batched functional suites overlap");
    const id = specs.map(({ id }) => id).join("+");
    const { args, env } = suite(id, files, options);
    return { id, args, env, specs };
  });
}

const fixturePhases = ["setup", "migrations", "seed", "execution", "teardown"];

function fixtureMilliseconds(entry, target) {
  assert(Array.isArray(entry) && entry.length > 0, "Missing reservation fixture timings");
  return entry.map((times) => {
    assert(times !== null && typeof times === "object" && fixturePhases.every((phase) => (
      Number.isFinite(times[phase]) && times[phase] >= 0
    )), "Invalid reservation fixture timings");
    assert.equal(times.target, target, "Unexpected reservation fixture target");
    return { target, ...Object.fromEntries(fixturePhases.map((phase) => [phase, times[phase]])) };
  });
}

function verifyCases(root, spec, collected, observed) {
  const pattern = spec.pattern === undefined ? undefined : new RegExp(spec.pattern, "u");
  const expected = collected.map(({ file, name }) => ({
    file: relative(root, file), name,
    status: pattern !== undefined && !pattern.test(name.replaceAll(" > ", " ")) ? "skipped" : "passed",
  }));
  if (spec.reservationCases !== undefined) {
    assert.deepEqual(expected.map(({ name }) => name).sort(), [...spec.reservationCases].sort(),
      "Unassigned reservation case or missing namespace coverage");
  }
  const selected = expected.filter(({ status }) => status === "passed");
  if (spec.requiredNames !== undefined) {
    const names = new Set(selected.map(({ name }) => name));
    assert(spec.requiredNames.every((name) => names.has(name)), "A required release test was not selected");
    if (pattern !== undefined) assert.equal(selected.length, spec.requiredNames.length, "Release selection changed");
  }
  const order = (a, b) => a.file.localeCompare(b.file) || a.name.localeCompare(b.name);
  assert.equal(new Set(expected.map(({ file, name }) => JSON.stringify([file, name]))).size, expected.length,
    "Duplicate collected release test identity");
  const ordered = observed.sort(order);
  assert.deepEqual(ordered.map(({ file, name, status }) => ({ file, name, status })), expected.sort(order),
    "Release test identity or disposition changed");
  assert(selected.length > 0, `Functional suite ${spec.id} did not select any cases`);
  return {
    id: spec.id, passed: selected.length, skipped: expected.length - selected.length,
    todo: 0, total: expected.length,
    cases: ordered.map(({ timings, ...testCase }) => ({
      ...testCase,
      ...(spec.fixtureTarget !== undefined && testCase.status === "passed"
        ? { fixtureMilliseconds: fixtureMilliseconds(timings, spec.fixtureTarget) }
        : {}),
    })),
  };
}

export function verifyFunctionalBatch(root, specs, collected, report) {
  assert(report.success && report.numPassedTests > 0 && report.numFailedTests === 0
    && report.numFailedTestSuites === 0 && (report.numRuntimeErrorTestSuites ?? 0) === 0,
  `Functional suites ${specs.map(({ id }) => id).join(", ")} did not pass`);
  const files = specs.flatMap(({ files }) => files);
  const expectedFiles = new Set(files);
  assert.equal(expectedFiles.size, files.length, "Batched functional suites overlap");
  assert.deepEqual(new Set(collected.map(({ file }) => relative(root, file))), expectedFiles,
    "Collected release files differ from the suite specification");
  assert.deepEqual(report.testResults.map(({ name }) => relative(root, name)).sort(), [...files].sort(),
    "Reported release files differ from the suite specification");
  const observed = report.testResults.flatMap(({ name, assertionResults }) => assertionResults.map(
    ({ ancestorTitles, title, status, duration, meta }) => ({
      file: relative(root, name), name: [...ancestorTitles, title].join(" > "), status,
      ...(Number.isFinite(duration) && duration >= 0 ? { durationMilliseconds: duration } : {}),
      timings: meta?.fixtureMilliseconds,
    }),
  ));
  const proofs = specs.map((spec) => {
    const suiteFiles = new Set(spec.files);
    return verifyCases(root, spec, collected.filter(({ file }) => suiteFiles.has(relative(root, file))),
      observed.filter(({ file }) => suiteFiles.has(file)));
  });
  assert.equal(report.numPassedTests, proofs.reduce((sum, { passed }) => sum + passed, 0));
  assert.equal(report.numPendingTests, proofs.reduce((sum, { skipped }) => sum + skipped, 0));
  assert.equal(report.numTodoTests, 0);
  assert.equal(report.numTotalTests, collected.length);
  return proofs;
}

export function verifyFunctionalReceipt(root, spec, collected, report) {
  return verifyFunctionalBatch(root, [spec], collected, report)[0].cases;
}

const liveSeriesCases = [
  "promotes an eligible series waitlist entry after a committed series exclusion",
  "promotes an eligible ordinary waitlist entry after a committed series exclusion",
  "promotes an eligible series waitlist entry after a committed series move",
];

const reservationEngineCases = [
  "finite occurrence contention does not overbook",
  "on-demand contention does not overbook",
  "effective overlaps use half-open boundaries and buffers",
  "multi-resource and multi-date guards are canonical",
  "transient contention retries the complete mutation",
  "retry exhaustion returns stable contention",
  "concurrent idempotency returns one stored outcome",
  "termination before commit rolls back and releases locks",
  "termination after commit replays without another mutation",
  "expired holds stop consuming database-time capacity",
  "cancellation, reschedule, and quantity changes preserve capacity",
  "a series conflict rolls back every member",
  "the configured maximum series persists atomically",
  "unrelated inventory can progress independently",
  "tenant identifiers do not cross inventory families",
  "migrations reverse exactly while preserving host state",
];

const referenceProbeCases = [
  "reports aggregate migrations and SQLite's single-node limit without initializing the primary",
  "liveness reports process availability without opening the database",
  "anonymous detailed probes leave a cold database untouched",
  "readiness checks an already migrated database on a cold application instance",
  "readiness does not create a missing database or migration ledger",
  "readiness detects a pending migration until its ledger entry is restored",
  "readiness recovers when the initialized database can answer queries again",
];

function integrationFiles(directory, names) {
  return names.map((name) => `${directory}/test/${name}.integration.test.ts`);
}

function reservationNames(key) {
  return reservationEngineCases.map((name) => `Stage 2 reservation engine matrix: ${key} > ${key}: ${name}`);
}

// Only unfiltered suites or exhaustive partitions can replace the runtime file.
export function matrixIntegrationFiles() {
  const suites = databaseFunctionalCommands({ key: "sqlite-prefix", dialect: "sqlite", namespaceStrategy: "prefix" });
  return ["reservation-engine", "delivery-persistence", "sqlite-public-services", "sqlite-identity"]
    .flatMap((id) => {
      const spec = suites.find((suite) => suite.id === id);
      assert(spec && (spec.pattern === undefined || spec.reservationCases), "Incomplete matrix coverage");
      return spec.files;
    });
}

export function databaseFunctionalCommands(target) {
  const { key, dialect, namespaceStrategy } = target;
  const mysql = dialect === "mysql";
  const tier = mysql ? key : dialect;
  const mysqlNamespace = mysql
    ? { RESERBASE_STAGE6_MYSQL_NAMESPACE_STRATEGY: namespaceStrategy }
    : {};
  const commands = [
    suite("reservation-engine", integrationFiles("packages/typeorm", ["stage-2-matrix"]), {
      env: { RESERBASE_TEST_DIALECTS: dialect },
      fixtureTarget: key,
      pattern: `Stage 2 reservation engine matrix: ${key} `,
      requiredNames: reservationNames(key),
      reservationCases: (mysql ? ["mysql-database", "mysql-prefix"] : [key]).flatMap(reservationNames),
    }),
    suite("booking-list", integrationFiles("packages/server", ["booking-list-database-matrix"]), {
      env: { RESERBASE_BOOKING_LIST_DIALECTS: dialect },
      pattern: `filters ordered cursor pages on '${key}'$`,
      requiredNames: [`booking list database visibility matrix > filters ordered cursor pages on '${key}'`],
    }),
    suite("caldav-booking-truth", integrationFiles("packages/server", ["caldav-database-matrix"]), {
      pattern: `preserves booking truth on '${key}'$`,
      requiredNames: [`CalDAV database behavior matrix > preserves booking truth on '${key}'`],
    }),
    suite("oauth-persistence", integrationFiles("packages/auth", ["oauth-persistence-matrix"]), {
      env: mysqlNamespace,
      pattern: `on ${dialect}$`,
      requiredNames: [`OAuth persistence matrix > persists configuration and serializes adapter initialization on ${dialect}`],
    }),
    suite("delivery-persistence", integrationFiles("packages/typeorm", [
      "outbox-schema", "notification-schema", "webhook-schema", "payment-schema",
    ]), {
      env: { RESERBASE_STAGE5_DIALECT: tier },
    }),
  ];

  const deliveryAuthority = suite(
    "reference-delivery-authority",
    integrationFiles("apps/reference-next", ["delivery-service-principal-dialect"]),
    {
      env: { ...mysqlNamespace, RESERBASE_STAGE5_REFERENCE_DIALECT: dialect },
    },
  );
  if (dialect === "sqlite") {
    return [
      ...commands,
      suite("sqlite-public-services", integrationFiles("packages/server", sqliteServerSuites), {
        env: { RESERBASE_STAGE6_DELIVERY_ADMIN_TIER: "sqlite-prefix" },
      }),
      suite("sqlite-identity", integrationFiles("packages/auth", sqliteAuthSuites)),
      suite("sqlite-reference-probes", ["apps/reference-next/test/probes.test.ts"], {
        config: referenceConfig,
        requiredNames: referenceProbeCases,
      }),
      suite("sqlite-reference-host", [
        "administration", "delivery-administration", "oauth-endpoints", "operation-composition",
        "payment-callback-route", "production-server", "public-api", "shared-auth-persistence", "stage-3-production",
      ].map((name) => `apps/reference-next/test/${name}.test.ts`), {
        config: referenceConfig,
      }),
      deliveryAuthority,
    ];
  }

  commands.push(
    suite("delivery-administration", integrationFiles("packages/server", ["delivery-administration"]), {
      env: { RESERBASE_STAGE6_DELIVERY_ADMIN_TIER: key },
      timeoutMilliseconds: 30_000,
    }),
    suite("waitlist-promotion", integrationFiles("packages/server", ["waitlist-promotion-dialect"]), {
      env: { RESERBASE_STAGE5_WAITLIST_VARIANT: tier },
    }),
    suite("series-waitlist-release", integrationFiles("packages/server", ["booking-series"]), {
      env: { RESERBASE_STAGE5_WAITLIST_VARIANT: tier },
      pattern: `^(?:${liveSeriesCases.join("|")})$`,
      requiredNames: liveSeriesCases,
      timeoutMilliseconds: 30_000,
    }),
    deliveryAuthority,
  );
  if (dialect === "postgres") {
    commands.push(
      suite("oauth-live-provider", integrationFiles("packages/auth", ["oauth-live-provider"])),
      suite("payment-capture-expiry", integrationFiles("packages/server", ["payment-capture-postgres"]), {
        env: { RESERBASE_STAGE5_CAPTURE_POSTGRES: "1" },
        requiredNames: [
          "retains a capture without advancing a hold that expires while inventory is locked",
          "rejects a fresh payment intent on a hold that expires while inventory is locked",
        ],
      }),
    );
  }
  return commands;
}

export function requireFunctionalCoverage(target, receipts) {
  const specs = databaseFunctionalCommands(target);
  assert.deepEqual(receipts.map(({ id }) => id), specs.map(({ id }) => id),
    `Missing, duplicate or reordered functional suites for ${target.key}`);
  for (const [index, spec] of specs.entries()) {
    const passed = receipts[index].cases.filter(({ status }) => status === "passed");
    assert.equal(passed.length, receipts[index].passed);
    assert.deepEqual(new Set(passed.map(({ file }) => file)), new Set(spec.files),
      `Missing passing tests in ${target.key}/${spec.id}`);
  }
}
