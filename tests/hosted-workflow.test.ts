import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

const entry = resolve(import.meta.dirname, "../.github/scripts/hosted-release.sh");
const temporaryDirectories: string[] = [];

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

function runHostedJob(mode: string, options: { cgroup?: string; commandStatus?: string; trace?: boolean } = {}) {
  const directory = mkdtempSync(join(tmpdir(), "reserbase-workflow-test-"));
  temporaryDirectories.push(directory);
  const bin = join(directory, "bin");
  const releaseDirectory = join(directory, "release");
  const dockerLog = join(directory, "docker.log");
  mkdirSync(bin);
  mkdirSync(releaseDirectory, { mode: 0o700 });
  writeFileSync(dockerLog, "");
  writeFileSync(join(bin, "docker"), `#!/bin/sh
printf '%s\n' "$*" >> "$DOCKER_LOG"
case "$1" in
  compose) printf 'Docker Compose fixture\n' ;;
  info) printf '%s\n' "$DOCKER_CGROUP" ;;
  *) exit 60 ;;
esac
`, { mode: 0o700 });
  writeFileSync(join(bin, "node"), `#!/bin/sh
printf '%s\n' "$TMPDIR" "$(umask)" "$@"
exit "$COMMAND_STATUS"
`, { mode: 0o700 });
  writeFileSync(join(bin, "curl"), "#!/bin/sh\nexit 70\n", { mode: 0o700 });
  const result = spawnSync("bash", [...(options.trace ? ["-x"] : []), entry, mode, releaseDirectory], {
    encoding: "utf8",
    env: {
      ...process.env,
      PATH: `${bin}:${process.env.PATH}`,
      DOCKER_LOG: dockerLog,
      DOCKER_CGROUP: options.cgroup ?? "2",
      COMMAND_STATUS: options.commandStatus ?? "0",
    },
  });
  return { result, releaseDirectory, docker: readFileSync(dockerLog, "utf8").trim() };
}

describe("hosted release job environment", () => {
  it.each([
    { mode: "prepare", dockerRequired: false, preparedArchives: false },
    { mode: "runtime-current", dockerRequired: true, preparedArchives: true },
    { mode: "runtime-minimum", dockerRequired: true, preparedArchives: true },
    { mode: "database-prefix", dockerRequired: true, preparedArchives: true },
    { mode: "benchmark", dockerRequired: true, preparedArchives: false },
    { mode: "aggregate", dockerRequired: false, preparedArchives: false },
  ])("runs $mode with private paths and only its required tool checks", ({ mode, dockerRequired, preparedArchives }) => {
    const { result, releaseDirectory, docker } = runHostedJob(mode);
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    expect(docker).toBe(dockerRequired ? "compose version\ninfo --format {{.CgroupVersion}}" : "");

    const expectedCommand = [
      join(releaseDirectory, "tmp"), "0077", "scripts/hosted-release.mjs", mode,
      ...(mode === "aggregate" ? [] : ["--work", join(releaseDirectory, "evidence")]),
      "--output", join(releaseDirectory, "export"),
      ...(preparedArchives ? ["--input", join(releaseDirectory, "prepare")] : []),
      ...(mode === "aggregate" ? ["--input", join(releaseDirectory, "input")] : []),
    ];
    expect(result.stdout.trim().split("\n").slice(-expectedCommand.length)).toEqual(expectedCommand);
  });

  it.each(["database-main", "database-postgres"])("checks browser prerequisites before starting %s", (mode) => {
    // The fixture blocks downloads even on runners where Chrome is installed.
    const { result } = runHostedJob(mode, { trace: true });
    expect(result.stderr).toContain("test -x /usr/bin/google-chrome");
    expect(result.status).not.toBe(0);
    expect(result.stdout).not.toContain("scripts/hosted-release.mjs");
  });

  it.each(["runtime-current", "runtime-minimum", "database-main", "database-postgres", "database-prefix"])("requires cgroup v2 before starting %s", (mode) => {
    const { result, docker } = runHostedJob(mode, { cgroup: "1" });
    expect(result.status).toBe(1);
    expect(result.stdout).not.toContain("scripts/hosted-release.mjs");
    expect(docker).toBe("compose version\ninfo --format {{.CgroupVersion}}");
  });

  it.each(["runtime", "database"])("rejects the retired hosted partition %s", (mode) => {
    const { result, docker } = runHostedJob(mode);
    expect(result.status).toBe(2);
    expect(result.stdout).not.toContain("scripts/hosted-release.mjs");
    expect(docker).toBe("");
  });

  it("preserves a nonzero verification exit", () => {
    const { result } = runHostedJob("aggregate", { commandStatus: "19" });
    expect(result.status).toBe(19);
  });
});

it("limits OIDC to staging verified packages on tag creation", () => {
  const workflow = readFileSync(resolve(import.meta.dirname, "../.github/workflows/release.yml"), "utf8");
  const job = workflow.split("\n  npm-stage:\n")[1]?.split(/\n  [a-z-]+:\n/u)[0];
  expect(job).toBeDefined();
  expect(workflow.match(/id-token: write/gu)).toHaveLength(1);
  for (const required of [
    "needs: aggregate", "needs.aggregate.result == 'success'", "needs.aggregate.outputs.preparation_sha256 != ''",
    "github.event_name == 'push'", "github.event.created",
    "github.ref_type == 'tag'", "github.repository == 'reserbase/reserbase'",
    "environment: npm-stage", "id-token: write", "persist-credentials: false",
    "needs.aggregate.outputs.preparation_sha256", "name: prepare", "hosted-release.mjs npm-stage",
  ]) expect(job).toContain(required);
  expect(job).not.toMatch(/NPM_TOKEN|NODE_AUTH_TOKEN|npm publish|always\(\).*github\.event_name/u);
});

it("checks main CI before preparing a tag and checks again with read-only Actions access when staging", () => {
  const workflow = readFileSync(resolve(import.meta.dirname, "../.github/workflows/release.yml"), "utf8");
  const prepare = workflow.split("\n  prepare:\n")[1]!.split("\n  verify:\n")[0]!;
  const stage = workflow.split("\n  npm-stage:\n")[1]!.split("\n  manual:\n")[0]!;
  expect(prepare).toMatch(/if: github.event_name == 'push'[\s\S]+node scripts\/verify-release-ci\.mjs[\s\S]+hosted-release\.sh prepare/u);
  for (const job of [prepare, stage]) {
    expect(job).toContain("actions: read");
    expect(job).toContain("RELEASE_CI_TOKEN: ${{ github.token }}");
    expect(job).not.toContain("continue-on-error");
  }
  expect(workflow.match(/RELEASE_CI_TOKEN:/gu)).toHaveLength(2);
  expect(workflow).not.toContain("actions: write");
});
