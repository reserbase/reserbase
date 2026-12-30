import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const script = resolve(import.meta.dirname, "../scripts/ci-scope.mjs");
const runner = resolve(import.meta.dirname, "../scripts/run-ci.mjs");
const root = resolve(import.meta.dirname, "..");
let scratch: string;
let repository: string;
let base: string;

function git(...args: string[]) {
  return execFileSync("git", args, { cwd: repository, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function write(path: string, content: string | Buffer = "Changed\n") {
  const target = join(repository, path);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, content);
}

function commit() {
  git("add", "--all");
  git("commit", "-qm", "fixture");
  return git("rev-parse", "HEAD");
}

function scope(eventName: string, event: object, sha = git("rev-parse", "HEAD")) {
  const eventPath = join(scratch, "event.json");
  writeFileSync(eventPath, JSON.stringify(event));
  const result = spawnSync(process.execPath, [script], {
    cwd: repository,
    encoding: "utf8",
    env: { ...process.env, GITHUB_EVENT_NAME: eventName, GITHUB_EVENT_PATH: eventPath, GITHUB_SHA: sha },
  });
  expect(result.status, result.stderr).toBe(0);
  return result.stdout.trim();
}

function push(after: string, before = base) {
  return scope("push", { ref: "refs/heads/main", before, after });
}

function pullRequest(baseSha: string, head: string) {
  return scope("pull_request", { pull_request: { base: { sha: baseSha }, head: { sha: head } } });
}

beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), "reserbase-ci-scope-"));
  repository = join(scratch, "repository");
  mkdirSync(repository);
  git("init", "-q", "-b", "main");
  git("config", "user.name", "CI Test");
  git("config", "user.email", "ci@example.invalid");
  git("config", "commit.gpgsign", "false");
  write("README.md", "Readme\n");
  write("ROADMAP.md", "Roadmap\n");
  write("src/application.ts", "export const value = 1;\n");
  for (const name of ["academy", "auto-service", "clinic", "meeting-room", "museum", "salon"]) {
    write(`examples/${name}/package.json`, JSON.stringify({ name: `@reserbase/example-${name}` }));
  }
  base = commit();
});

afterEach(() => rmSync(scratch, { recursive: true, force: true }));

describe("CI scope", () => {
  it("accepts the README-only push", () => {
    write("README.md");
    expect(push(commit())).toBe("scope=documentation");
  });

  it("accepts the known documentation image", () => {
    write("docs/assets/reserbase.png");
    expect(push(commit())).toBe("scope=documentation");
  });

  it("classifies a removed prose file from its former path", () => {
    git("rm", "ROADMAP.md");
    expect(push(commit())).toBe("scope=documentation");
  });

  it("can narrow a rename between known prose paths", () => {
    mkdirSync(join(repository, "docs"));
    git("mv", "ROADMAP.md", "docs/README.md");
    expect(push(commit())).toBe("scope=documentation");
  });

  it.each([
    ["runnable demo script", "docs/en/booking-demo/scripts/verify.mjs"],
    ["runnable demo guide", "docs/en/booking-demo/README.md"],
    ["executable examples guide", "docs/en/examples.md"],
    ["build input", "tsconfig.json"],
    ["manifest", "package.json"],
    ["workflow", ".github/workflows/ci.yml"],
    ["unclassified Markdown", "other.md"],
    ["unclassified documentation image", "docs/assets/other.png"],
  ])("runs full CI for a %s change", (_label, path) => {
    write(path, path === "package.json" ? '{"private":true}\n' : undefined);
    expect(push(commit())).toBe("scope=full");
  });

  it("runs full CI for a code deletion", () => {
    git("rm", "src/application.ts");
    expect(push(commit())).toBe("scope=full");
  });

  it("runs full CI if a rename's source is code", () => {
    git("rm", "ROADMAP.md");
    git("mv", "src/application.ts", "ROADMAP.md");
    expect(push(commit())).toBe("scope=full");
  });

  it("runs full CI if a prose file becomes a symlink", () => {
    rmSync(join(repository, "README.md"));
    symlinkSync("ROADMAP.md", join(repository, "README.md"));
    expect(push(commit())).toBe("scope=full");
  });

  it("compares an entire push with its before SHA", () => {
    write("src/application.ts");
    commit();
    write("README.md");
    expect(push(commit())).toBe("scope=full");
  });

  it.each([["unavailable base", "1".repeat(40)], ["first push", "0".repeat(40)], ["missing base", ""]])(
    "runs full CI for a %s",
    (_label, before) => {
      write("README.md");
      expect(push(commit(), before)).toBe("scope=full");
    },
  );

  it("runs full CI when CI has an incomplete clone", () => {
    write("README.md");
    const after = commit();
    const clone = join(scratch, "shallow");
    git("clone", "-q", "--depth", "1", "--no-local", repository, clone);
    repository = clone;
    expect(push(after)).toBe("scope=full");
  });

  it("runs full CI when a push points to another checkout", () => {
    write("README.md");
    const after = commit();
    git("checkout", "--detach", base);
    expect(push(after)).toBe("scope=full");
  });

  it("excludes base-only code changes from a pull request", () => {
    git("checkout", "-qb", "topic");
    write("README.md");
    const head = commit();
    git("checkout", "-q", "main");
    write("src/application.ts");
    const currentBase = commit();
    git("merge", "--no-ff", "-qm", "PR merge", head);
    expect(pullRequest(currentBase, head)).toBe("scope=documentation");
  });

  it("includes a pull request's code changes even if the base already has the same edit", () => {
    git("checkout", "-qb", "topic");
    write("README.md");
    write("src/application.ts");
    const head = commit();
    git("checkout", "-q", "main");
    write("src/application.ts");
    const currentBase = commit();
    git("merge", "--no-ff", "-qm", "PR merge", head);
    expect(pullRequest(currentBase, head)).toBe("scope=full");
  });

  it("includes changes introduced by the pull request merge", () => {
    git("checkout", "-qb", "topic");
    write("README.md");
    const head = commit();
    git("checkout", "-q", "main");
    git("merge", "--no-ff", "--no-commit", "-q", head);
    write("src/application.ts");
    commit();
    expect(pullRequest(base, head)).toBe("scope=full");
  });

  it("runs full CI if the PR event and merge parents disagree", () => {
    git("checkout", "-qb", "topic");
    write("README.md");
    const head = commit();
    git("checkout", "-q", "main");
    git("merge", "--no-ff", "-qm", "PR merge", head);
    expect(pullRequest(head, base)).toBe("scope=full");
  });

  it("runs full CI for an unsupported event", () => {
    write("README.md");
    const after = commit();
    expect(scope("release", { before: base, after })).toBe("scope=full");
  });

  it.each(["schedule", "workflow_dispatch"])("runs full CI on %s regardless of changes", (event) => {
    write("README.md");
    const after = commit();
    expect(scope(event, { before: base, after })).toBe("scope=full");
  });

  it("selects the product tier for persistence and auth source changes", () => {
    write("packages/typeorm/src/repositories/bookings.ts");
    write("packages/auth/src/session.ts");
    expect(push(commit())).toBe("scope=product");
  });

  it("selects the client tier when only SDK source or tests and public prose change", () => {
    write("packages/sdk/src/booking-client.ts");
    write("packages/sdk/test/booking-client.test.ts");
    write("README.md");
    expect(push(commit())).toBe("scope=client");
  });

  it("selects the product tier for SDK and critical package source changes", () => {
    write("packages/sdk/src/booking-client.ts");
    write("packages/server/src/operations/booking.ts");
    expect(push(commit())).toBe("scope=product");
  });

  it("selects all changed presentation hosts alongside public prose", () => {
    write("examples/museum/src/browser-app.tsx");
    write("examples/clinic/app/page.tsx");
    write("README.md");
    expect(push(commit())).toBe('scope=examples\nexamples=["clinic","museum"]');
  });

  it("selects a host for its local SQLite fixture and reservation test", () => {
    write("examples/academy/src/fixture.ts");
    write("examples/academy/test/reservation.test.ts");
    expect(push(commit())).toBe('scope=examples\nexamples=["academy"]');
  });

  it.each([
    ["examples/auto-service/src/extension.ts", '["auto-service","clinic"]'],
    ["examples/salon/app/api/reserbase/route.ts", '["clinic","salon"]'],
    ["examples/clinic/package.json", '["clinic"]'],
    ["examples/shared/src/production-host.ts", '["clinic"]'],
    ["packages/testing/src/process/owned-process.ts", '["clinic"]'],
    ["packages/testing/test/owned-process.test.ts", '["clinic"]'],
    ["scripts/verification-process.mjs", '["clinic"]'],
    ["tests/stage-4-verification.test.ts", '["clinic"]'],
    ["packages/unknown/src/index.ts", '["clinic"]'],
  ])("uses full CI when a narrowed change also touches %s", (path, examples) => {
    write("examples/clinic/app/page.tsx");
    write(path);
    expect(push(commit())).toBe(`scope=full\nexamples=${examples}`);
  });

  it("uses full CI when a product change also touches an example", () => {
    write("examples/clinic/app/page.tsx");
    write("packages/auth/src/session.ts");
    expect(push(commit())).toBe('scope=full\nexamples=["clinic"]');
  });

  it("checks the old source of an example rename", () => {
    write("examples/clinic/app/api/reserbase/route.ts");
    commit();
    const before = git("rev-parse", "HEAD");
    git("mv", "examples/clinic/app/api/reserbase/route.ts", "examples/clinic/app/page.tsx");
    expect(push(commit(), before)).toBe('scope=full\nexamples=["clinic"]');
  });

  it("tests a surviving example after a source deletion", () => {
    write("examples/clinic/app/page.tsx");
    const before = commit();
    git("rm", "examples/clinic/app/page.tsx");
    expect(push(commit(), before)).toBe('scope=full\nexamples=["clinic"]');
  });

  it("tests both surviving examples after a cross-host rename", () => {
    write("examples/clinic/app/page.tsx");
    const before = commit();
    mkdirSync(join(repository, "examples/museum/app"));
    git("mv", "examples/clinic/app/page.tsx", "examples/museum/app/page.tsx");
    expect(push(commit(), before)).toBe('scope=full\nexamples=["clinic","museum"]');
  });

  it("runs full CI without targeting an example removed from the checkout", () => {
    write("examples/clinic/app/page.tsx");
    const before = commit();
    git("rm", "-r", "examples/clinic");
    expect(push(commit(), before)).toBe("scope=full");
  });

  it("runs full CI for an example path without a checked-in manifest", () => {
    git("rm", "examples/clinic/package.json");
    const before = commit();
    write("examples/clinic/app/page.tsx");
    write("examples/clinic/package.json", '{"name":"@reserbase/example-clinic"}');
    git("add", "--", "examples/clinic/app/page.tsx");
    git("commit", "-qm", "only the page is tracked");
    expect(push(git("rev-parse", "HEAD"), before)).toBe("scope=full");
  });

  it("uses full CI when a product file is deleted", () => {
    write("packages/typeorm/src/legacy.ts");
    const before = commit();
    git("rm", "packages/typeorm/src/legacy.ts");
    expect(push(commit(), before)).toBe("scope=full");
  });
});

describe("README image checks", () => {
  function checkImages() {
    return spawnSync(process.execPath, [script, "--check-images"], { cwd: repository, encoding: "utf8" });
  }

  it("checks the local HTML image reference", () => {
    write("README.md", '<img src="./docs/assets/reserbase.png" alt="Reserbase">\n');
    const result = checkImages();
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("docs/assets/reserbase.png");
  });

  it("rejects a logo without a PNG signature", () => {
    write("README.md", '<img src="./docs/assets/reserbase.png" alt="Reserbase">\n');
    write("docs/assets/reserbase.png", "Not a PNG");
    const result = checkImages();
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("PNG signature");
  });

  it("accepts a local HTML image with a PNG signature", () => {
    write("README.md", '<img src="./docs/assets/reserbase.png" alt="Reserbase">\n');
    write("docs/assets/reserbase.png", Buffer.from("89504e470d0a1a0a", "hex"));
    const result = checkImages();
    expect(result.status, result.stderr).toBe(0);
  });
});

describe("routine CI commands", () => {
  beforeEach(() => {
    write("packages/core/package.json", '{"name":"@reserbase/core"}');
    write("examples/shared/package.json", '{"name":"@reserbase/example-shared"}');
    write("scripts/verification-build.mjs", 'console.log(JSON.stringify(["build", ...process.argv.slice(2)]));');
    write("bin/pnpm", `#!${process.execPath}
console.log(JSON.stringify(["pnpm", ...process.argv.slice(2)]));
`);
    chmodSync(join(repository, "bin/pnpm"), 0o755);
  });

  function run(phase: string, ciScope: string, examples = "") {
    const result = spawnSync(process.execPath, [runner, phase], {
      cwd: repository,
      encoding: "utf8",
      env: {
        ...process.env, CI_SCOPE: ciScope, CI_EXAMPLES: examples,
        PATH: [join(repository, "bin"), process.env.PATH].join(delimiter),
      },
    });
    expect(result.status, result.stderr).toBe(0);
    return result.stdout.trim().split("\n").map((line) => JSON.parse(line));
  }

  it("builds workspace packages and only the selected production hosts", () => {
    expect(run("build", "examples", '["clinic","museum"]')).toEqual([[
      "build", "ensure", "--package", "@reserbase/core", "--package", "@reserbase/example-shared",
      "--host", "@reserbase/example-clinic", "--host", "@reserbase/example-museum",
    ]]);
  });

  it("runs the published test entry points of selected examples", () => {
    expect(run("examples", "examples", '["clinic","museum"]')).toEqual([
      ["pnpm", "--dir", "examples/clinic", "test"],
      ["pnpm", "--dir", "examples/museum", "test"],
    ]);
  });

  it("runs only selected example tests when a changed example also requires full CI", () => {
    expect(run("examples", "full", '["clinic"]')).toEqual([
      ["pnpm", "--dir", "examples/clinic", "test"],
    ]);
  });

  it("runs the original complete workspace build on unclassified changes", () => {
    expect(run("build", "unclassified")).toEqual([["pnpm", "build:verification"]]);
  });

  it("selects the CI test project only on a narrowed scope", () => {
    expect(run("unit", "product")).toEqual([[
      "pnpm", "test:unit", "--no-file-parallelism", "--config", "vitest.ci.config.ts",
    ]]);
  });

  it("runs the full unit suite with serial execution by default", () => {
    expect(run("unit", "full")).toEqual([["pnpm", "test:unit", "--no-file-parallelism"]]);
  });
});

describe("actual Vitest collection", () => {
  const processTests = [
    "tests/verification-build.test.ts",
    "tests/verification-process.test.ts",
    "packages/testing/test/owned-process.test.ts",
  ];
  const profileTest = "tests/stage-4-verification.test.ts";

  function listTests(ciScope: string, config = "vitest.ci.config.ts") {
    const result = spawnSync(process.execPath, [
      "node_modules/vitest/vitest.mjs", "list", "--project", "unit", "--config", config, "--filesOnly",
    ], { cwd: root, encoding: "utf8", env: { ...process.env, CI_SCOPE: ciScope } });
    expect(result.status, result.stderr).toBe(0);
    return result.stdout.trim().split("\n").map((line) => line.replace(/^\[unit\] /u, ""));
  }

  it("keeps the complete default suite even with an inherited CI scope", () => {
    expect(listTests("examples", "vitest.config.ts")).toEqual(expect.arrayContaining([...processTests, profileTest]));
  });

  it("keeps the complete suite when the dedicated config has no scope", () => {
    expect(listTests("")).toEqual(expect.arrayContaining([...processTests, profileTest]));
  });

  it("omits only infrastructure self-tests on the product and client tiers", () => {
    const complete = listTests("full");
    const expected = complete.filter((path) => !processTests.includes(path));
    expect(listTests("product").sort()).toEqual(expected.sort());
    expect(listTests("client").sort()).toEqual(expected);
  });

  it("omits the reference profile self-test on the isolated example tier", () => {
    const complete = listTests("full");
    expect(listTests("examples").sort()).toEqual(
      complete.filter((path) => ![...processTests, profileTest].includes(path)).sort(),
    );
  });
});

it("isolates lifecycle tests in the release run without losing or duplicating unit files", () => {
  function files(config: string) {
    const result = spawnSync(process.execPath, [
      "node_modules/vitest/vitest.mjs", "list", "--config", config, "--filesOnly",
    ], { cwd: root, encoding: "utf8" });
    expect(result.status, result.stderr).toBe(0);
    return result.stdout.trim().split("\n").filter((line) => /^\[(unit|lifecycle)\] /u.test(line));
  }
  const baseline = files("vitest.config.ts");
  const release = files("vitest.release.config.mjs");
  const paths = (lines: string[]) => lines.map((line) => line.replace(/^\[\w+\] /u, "")).sort();
  expect(paths(release)).toEqual(paths(baseline));
  expect(paths(release.filter((line) => line.startsWith("[lifecycle] ")))).toEqual([
    "packages/testing/test/owned-process.test.ts", "tests/verification-process.test.ts",
  ]);
});
