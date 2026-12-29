import assert from "node:assert/strict";
import { defineConfig } from "vitest/config";

import { matrixIntegrationFiles } from "./scripts/run-stage-6-database-functional.mjs";
import base from "./vitest.config.ts";

const projects = base.test.projects;
const integration = projects.filter(({ test }) => test.name === "integration");
assert.equal(integration.length, 1, "Expected one integration project");

export default defineConfig({
  ...base,
  test: {
    ...base.test,
    projects: projects.map((project) => project !== integration[0] ? project : {
      ...project,
      test: { ...project.test, exclude: [...project.test.exclude, ...matrixIntegrationFiles()] },
    }),
  },
});
