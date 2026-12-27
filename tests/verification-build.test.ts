import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";

import { afterEach, expect, test } from "vitest";

import { verificationBuildCommand } from "../scripts/verify-representative-scenarios.mjs";

const repository = resolve(import.meta.dirname, "..");
const hosts = [
  "apps/reference-next",
  "examples/academy",
  "examples/auto-service",
  "examples/clinic",
  "examples/meeting-room",
  "examples/museum",
  "examples/salon",
];
const temporaryDirectories: string[] = [];

afterEach(() => {
  for (const path of temporaryDirectories.splice(0)) rmSync(path, { recursive: true, force: true });
});

function manifest(path: string) {
  return JSON.parse(readFileSync(join(repository, path, "package.json"), "utf8"));
}

function fixture() {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "reserbase-verification-build-"));
  temporaryDirectories.push(root);
  function write(path: string, value: string, mode?: number) {
    const file = join(root, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, value, { mode });
  }
  write("pnpm-workspace.yaml", 'packages: ["apps/*", "examples/*", "packages/*"]\n');
  write("package.json", JSON.stringify({
    name: "fixture",
    private: true,
    scripts: {
      "build:verification": manifest(".").scripts["build:verification"],
      "test:stage-3:reference": manifest(".").scripts["test:stage-3:reference"],
      "build:publication": "node --input-type=module --eval 'import { buildVerification } from \"./scripts/verification-build.mjs\"; await buildVerification({ packages: [\"@reserbase/testing\"], fresh: true });'",
    },
  }));
  write("record.mjs", `
    import assert from "node:assert/strict";
    import { appendFileSync, existsSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
    import { basename, delimiter, resolve } from "node:path";
    const root = import.meta.dirname;
    const name = basename(process.cwd());
    const phase = process.argv[2];
    if (name !== "core") assert(existsSync(resolve(root, "packages/core/dist/index.js")));
    if (name === "shared") assert(existsSync(resolve(root, "packages/testing/dist/index.js")));
    if (phase !== "package") assert(existsSync(resolve(root, "examples/shared/dist/index.js")));
    if (phase === "next") {
      assert.equal(resolve(process.env.PATH.split(delimiter)[0]), resolve("node_modules/.bin"));
    }
    if (phase === "package" || phase === "next") {
      const directory = phase === "package" ? "dist" : ".next";
      mkdirSync(directory, { recursive: true });
      for (const file of phase === "package" ? ["index.js", "internal.js"] : ["BUILD_ID", "server.js"]) {
        writeFileSync(directory + "/" + file, phase);
      }
      if (phase === "next") symlinkSync("server.js", directory + "/external-module");
    }
    const command = phase === "next" && process.env.npm_command === "exec" ? "pnpm-exec:next" : phase;
    appendFileSync(resolve(root, "commands.log"), command + ":" + name + "\\n");
  `);
  for (const path of ["scripts/verification-build.mjs", "scripts/verification-process.mjs"]) {
    if (existsSync(join(repository, path))) {
      mkdirSync(join(root, "scripts"), { recursive: true });
      copyFileSync(join(repository, path), join(root, path));
    }
  }
  for (const [path, name, dependency] of [
    ["packages/core", "core"],
    ["packages/testing", "testing", "core"],
    ["examples/shared", "example-shared", "testing"],
  ]) {
    write(`${path}/package.json`, JSON.stringify({
      name: `@reserbase/${name}`,
      version: "1.0.0",
      scripts: { build: "node ../../record.mjs package" },
      dependencies: dependency ? { [`@reserbase/${dependency}`]: "workspace:*" } : {},
    }));
    write(`${path}/src/index.ts`, "export const input = 1;\n");
  }
  for (const path of hosts) {
    const { name, scripts } = manifest(path);
    write(`${path}/package.json`, JSON.stringify({
      name, scripts, version: "1.0.0", dependencies: { "@reserbase/example-shared": "workspace:*" },
    }));
    for (const [binary, phase] of [["next", "next"], ["vitest", "test"]]) {
      write(`${path}/node_modules/.bin/${binary}`, `#!/bin/sh\nexec node ../../record.mjs ${phase}\n`, 0o755);
    }
  }
  return {
    root,
    write,
    run(args: string[], environment: NodeJS.ProcessEnv = {}) {
      const log = join(root, "commands.log");
      rmSync(log, { force: true });
      const result = spawnSync("pnpm", args, {
        cwd: root, env: { ...process.env, ...environment }, encoding: "utf8", timeout: 30_000,
      });
      expect(result.status, result.stdout + result.stderr).toBe(0);
      return existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [];
    },
  };
}

test("builds each shared package in dependency order before the seven local Next hosts", () => {
  const workspace = fixture();
  const commands = workspace.run(["build:verification"]);

  expect(commands.slice(0, 3)).toEqual(["package:core", "package:testing", "package:shared"]);
  expect(commands.slice(3).sort()).toEqual([
    "next:academy", "next:auto-service", "next:clinic", "next:meeting-room",
    "next:museum", "next:reference-next", "next:salon",
  ]);
}, 40_000);

test("keeps the release environment when launching a host from its own directory", async () => {
  const cwd = join(repository, "apps", "reference-next");
  const path = join(cwd, "node_modules", ".bin");
  await verificationBuildCommand(process.execPath, [
    "--eval",
    `const assert = require("node:assert/strict");
     assert.equal(process.cwd(), process.argv[1]);
     assert.equal(process.env.PATH, process.argv[2]);
     assert.equal(process.env.RESERBASE_BUILD_TEST_OVERRIDE, undefined);`,
    cwd, path,
  ], { cwd, environment: { PATH: path, RESERBASE_BUILD_TEST_OVERRIDE: "discarded" } });
});

test("publication builds selected packages afresh even when compatible outputs exist", () => {
  const workspace = fixture();
  const exampleTest = ["--dir", "examples/academy", "test"];
  workspace.run(exampleTest);

  expect(workspace.run(["build:publication"])).toEqual(["package:core", "package:testing"]);
  expect(workspace.run(exampleTest)).toEqual(["test:academy"]);
}, 40_000);

test.each([
  ["build", "next:academy"],
  ["test", "test:academy"],
])("a standalone example %s compiles its dependencies in a clean workspace", (command, last) => {
  const workspace = fixture();
  expect(workspace.run(["--dir", "examples/academy", command])).toEqual([
    "package:core", "package:testing", "package:shared", last,
  ]);
}, 40_000);

test("reuses compatible packages and rebuilds after a dependency changes or loses an output", () => {
  const workspace = fixture();
  const exampleTest = ["--dir", "examples/academy", "test"];
  workspace.run(exampleTest);

  expect(workspace.run(exampleTest)).toEqual(["test:academy"]);
  const shimNodePath = [
    join(workspace.root, "node_modules/.pnpm/vitest-fixture/node_modules"),
    process.env.NODE_PATH,
  ].filter(Boolean).join(delimiter);
  expect(workspace.run(exampleTest, { NODE_PATH: shimNodePath })).toEqual(["test:academy"]);
  workspace.write("packages/core/src/index.ts", "export const input = 2;\n");
  expect(workspace.run(exampleTest)).toEqual(["package:core", "package:testing", "package:shared", "test:academy"]);
  rmSync(join(workspace.root, "packages/core/dist/internal.js"));
  expect(workspace.run(exampleTest)).toContain("package:core");
  expect(existsSync(join(workspace.root, "packages/core/dist/internal.js"))).toBe(true);
  expect(workspace.run(exampleTest, { NODE_PATH: join(workspace.root, "external-modules") }))
    .toEqual(["package:core", "package:testing", "package:shared", "test:academy"]);
}, 70_000);

test("reuses a compatible reference host and rebuilds it when the fixture build environment differs", () => {
  const workspace = fixture();
  workspace.run(["test:stage-3:reference"], { RESERBASE_REFERENCE_FIXTURE_BUILD: "0" });

  expect(workspace.run(["test:stage-3:reference"], { RESERBASE_REFERENCE_FIXTURE_BUILD: "0" }))
    .toEqual(["test:reference-next"]);
  expect(workspace.run(["test:stage-3:reference"], { RESERBASE_REFERENCE_FIXTURE_BUILD: "1" }))
    .toEqual(["next:reference-next", "test:reference-next"]);
  rmSync(join(workspace.root, "apps/reference-next/.next/external-module"));
  expect(workspace.run(["test:stage-3:reference"], { RESERBASE_REFERENCE_FIXTURE_BUILD: "1" }))
    .toEqual(["next:reference-next", "test:reference-next"]);
  rmSync(join(workspace.root, "apps/reference-next/.next/server.js"));
  expect(workspace.run(["test:stage-3:reference"], { RESERBASE_REFERENCE_FIXTURE_BUILD: "1" }))
    .toEqual(["next:reference-next", "test:reference-next"]);
}, 70_000);
