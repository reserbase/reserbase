import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { exampleNames } from "./ci-scope.mjs";

const scope = process.env.CI_SCOPE;
const narrowExamples = scope === "examples";
const scopedCode = narrowExamples || scope === "client" || scope === "product";
const examples = JSON.parse(process.env.CI_EXAMPLES || "[]");
assert(Array.isArray(examples) && (!narrowExamples || examples.length > 0)
  && new Set(examples).size === examples.length && examples.every((name) => exampleNames.includes(name)),
"Invalid example selection");

function run(command, args) {
  const { status, signal, error } = spawnSync(command, args, { stdio: "inherit" });
  if (error) throw error;
  if (signal) {
    process.kill(process.pid, signal);
  } else if (status !== 0) {
    process.exit(status ?? 1);
  }
}

function packageNames() {
  const directories = readdirSync("packages", { withFileTypes: true })
    .filter((entry) => entry.isDirectory()).map(({ name }) => join("packages", name)).sort();
  return [...directories, "examples/shared"].map((directory) => {
    const { name } = JSON.parse(readFileSync(join(directory, "package.json"), "utf8"));
    assert.equal(typeof name, "string");
    return name;
  });
}

switch (process.argv[2]) {
  case "build":
    if (narrowExamples) {
      run(process.execPath, [
        "scripts/verification-build.mjs", "ensure",
        ...packageNames().flatMap((name) => ["--package", name]),
        ...examples.flatMap((name) => ["--host", `@reserbase/example-${name}`]),
      ]);
    } else {
      run("pnpm", ["build:verification"]);
    }
    break;
  case "unit":
    run("pnpm", [
      "test:unit", "--no-file-parallelism", ...(scopedCode ? ["--config", "vitest.ci.config.ts"] : []),
    ]);
    break;
  case "examples":
    for (const name of examples) run("pnpm", ["--dir", `examples/${name}`, "test"]);
    break;
  default:
    throw new Error("Choose build, unit, or examples for CI verification.");
}
