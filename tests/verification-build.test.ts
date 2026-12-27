import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, join, relative, resolve } from "node:path";

import { afterEach, expect, test, vi } from "vitest";

import { buildVerification } from "../scripts/verification-build.mjs";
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
const packages = [
  ["packages/core", "core"],
  ["packages/testing", "testing", "core"],
  ["examples/shared", "example-shared", "testing"],
];
const outputs = { package: ["index.js", "internal.js"], next: ["BUILD_ID", "server.js"] };
const sharedPackages = { packages: ["@reserbase/example-shared"] };
const referenceHost = { hosts: ["@reserbase/reference-next"] };
const packageBuildCommands = ["package:core", "package:testing", "package:shared"];
const temporaryDirectories: string[] = [];

afterEach(() => {
  vi.unstubAllEnvs();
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
      for (const file of ${JSON.stringify(outputs)}[phase]) {
        writeFileSync(directory + "/" + file, phase);
      }
      if (phase === "next") symlinkSync("server.js", directory + "/external-module");
    }
    const command = phase === "next" && process.env.npm_command === "exec" ? "pnpm-exec:next" : phase;
    appendFileSync(resolve(root, "commands.log"), command + ":" + name + "\\n");
  `);
  mkdirSync(join(root, "scripts"));
  const buildScript = "scripts/verification-build.mjs";
  copyFileSync(join(repository, buildScript), join(root, buildScript));
  for (const [path, name, dependency] of packages) {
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
    run(args: string[]) {
      const log = join(root, "commands.log");
      rmSync(log, { force: true });
      const result = spawnSync("pnpm", args, {
        cwd: root, encoding: "utf8", timeout: 30_000,
      });
      expect(result.status, result.stdout + result.stderr).toBe(0);
      return existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [];
    },
    async build(selection: { packages?: string[]; hosts?: string[]; fresh?: boolean }) {
      const commands: string[] = [];
      function emit(project: string, phase: keyof typeof outputs) {
        const directory = join(project, phase === "package" ? "dist" : ".next");
        for (const file of outputs[phase]) write(join(directory, file), phase);
        if (phase === "next") symlinkSync("server.js", join(root, directory, "external-module"));
        commands.push(`${phase}:${basename(project)}`);
      }
      await buildVerification({
        ...selection, root,
        run(command: string, args: string[], { cwd = root, environment }: {
          cwd?: string; environment?: NodeJS.ProcessEnv;
        } = {}) {
          if (command === "pnpm") {
            const selected = args.flatMap((argument, index) => argument === "--filter" ? [args[index + 1]] : []);
            expect(selected.length).toBeGreaterThan(0);
            for (const name of selected) {
              const project = packages.find(([, packageName]) => name === `@reserbase/${packageName}`);
              if (!project) throw new Error(`Unknown fixture package ${name}`);
              emit(project[0], "package");
            }
          } else {
            const bin = join(cwd, "node_modules", ".bin");
            expect(command).toBe(join(bin, "next"));
            expect(args).toEqual(["build"]);
            expect(environment?.PATH?.split(delimiter)[0]).toBe(bin);
            emit(relative(root, cwd), "next");
          }
        },
      });
      return commands;
    },
  };
}

test("builds each shared package in dependency order before the seven local Next hosts", () => {
  const workspace = fixture();
  const commands = workspace.run(["build:verification"]);

  expect(commands.slice(0, 3)).toEqual(packageBuildCommands);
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

test("publication builds selected packages afresh even when compatible outputs exist", async () => {
  const workspace = fixture();
  await workspace.build(sharedPackages);
  expect(await workspace.build({ packages: ["@reserbase/testing"], fresh: true }))
    .toEqual(["package:core", "package:testing"]);
  expect(await workspace.build(sharedPackages)).toEqual([]);
}, 40_000);

test.each([
  ["build", "next:academy"],
  ["test", "test:academy"],
])("a standalone example %s compiles its dependencies in a clean workspace", (command, last) => {
  const workspace = fixture();
  expect(workspace.run(["--dir", "examples/academy", command])).toEqual([
    ...packageBuildCommands, last,
  ]);
}, 40_000);

test("reuses compatible packages and rebuilds after a dependency changes or loses an output", async () => {
  const workspace = fixture();
  await workspace.build(sharedPackages);

  expect(await workspace.build(sharedPackages)).toEqual([]);
  const shimNodePath = [
    join(workspace.root, "node_modules/.pnpm/vitest-fixture/node_modules"),
    process.env.NODE_PATH,
  ].filter(Boolean).join(delimiter);
  vi.stubEnv("NODE_PATH", shimNodePath);
  expect(await workspace.build(sharedPackages)).toEqual([]);
  workspace.write("packages/core/src/index.ts", "export const input = 2;\n");
  expect(await workspace.build(sharedPackages)).toEqual(packageBuildCommands);
  rmSync(join(workspace.root, "packages/core/dist/internal.js"));
  expect(await workspace.build(sharedPackages)).toContain("package:core");
  expect(existsSync(join(workspace.root, "packages/core/dist/internal.js"))).toBe(true);
  vi.stubEnv("NODE_PATH", join(workspace.root, "external-modules"));
  expect(await workspace.build(sharedPackages)).toEqual(packageBuildCommands);
}, 70_000);

test("reuses a compatible reference host and rebuilds it when the fixture build environment differs", async () => {
  const workspace = fixture();
  vi.stubEnv("RESERBASE_REFERENCE_FIXTURE_BUILD", "0");
  expect(workspace.run(["test:stage-3:reference"])).toEqual([
    ...packageBuildCommands, "next:reference-next", "test:reference-next",
  ]);

  expect(await workspace.build(referenceHost)).toEqual([]);
  vi.stubEnv("RESERBASE_REFERENCE_FIXTURE_BUILD", "1");
  expect(await workspace.build(referenceHost)).toEqual(["next:reference-next"]);
  rmSync(join(workspace.root, "apps/reference-next/.next/external-module"));
  expect(await workspace.build(referenceHost)).toEqual(["next:reference-next"]);
  rmSync(join(workspace.root, "apps/reference-next/.next/server.js"));
  expect(await workspace.build(referenceHost)).toEqual(["next:reference-next"]);
}, 70_000);
