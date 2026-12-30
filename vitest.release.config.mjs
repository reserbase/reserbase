import assert from "node:assert/strict";
import { defineConfig } from "vitest/config";

import { matrixIntegrationFiles } from "./scripts/run-stage-6-database-functional.mjs";
import base from "./vitest.config.ts";

const projects = base.test.projects;
const unit = projects.find(({ test }) => test.name === "unit");
const integration = projects.find(({ test }) => test.name === "integration");
assert(unit && integration && projects.length === 2, "Expected unit and integration projects");
const lifecycle = ["tests/verification-process.test.ts", "packages/testing/test/owned-process.test.ts"];

export default defineConfig({
  ...base,
  test: {
    ...base.test,
    projects: [
      { ...unit, test: { ...unit.test, globalSetup: [], exclude: [...unit.test.exclude, ...lifecycle] } },
      { ...integration, test: { ...integration.test, exclude: [...integration.test.exclude, ...matrixIntegrationFiles()] } },
      // Keep signal delivery and cleanup deadlines independent of database load.
      { ...unit, test: { ...unit.test, name: "lifecycle", include: lifecycle, fileParallelism: false } },
    ],
  },
});
