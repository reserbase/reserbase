import assert from "node:assert/strict";

import { defineConfig } from "vitest/config";

import base from "./vitest.config.js";

const scope = process.env.CI_SCOPE;
const narrowed = scope === "product" || scope === "client" || scope === "examples";
const additionalExcludes = narrowed ? [
  "tests/verification-build.test.ts",
  "tests/verification-process.test.ts",
  "packages/testing/test/owned-process.test.ts",
] : [];

// The profile self-test builds and exercises the reference host, which is
// unrelated to the presentation and local fixture files in the example tier.
if (scope === "examples") additionalExcludes.push("tests/stage-4-verification.test.ts");

const projects = base.test?.projects;
assert(projects, "Missing verification test projects");
let unitProjects = 0;
const configured = projects.map((project) => {
  if (typeof project !== "object" || !("test" in project) || project.test?.name !== "unit") return project;
  unitProjects++;
  return {
    ...project,
    test: {
      ...project.test,
      ...(narrowed ? { globalSetup: [] } : {}),
      exclude: [...(project.test.exclude ?? []), ...additionalExcludes],
    },
  };
});
assert.equal(unitProjects, 1, "Expected one unit verification project");

export default defineConfig({ ...base, test: { ...base.test, projects: configured } });
