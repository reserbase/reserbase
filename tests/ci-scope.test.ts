import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const script = resolve(import.meta.dirname, "../scripts/ci-scope.mjs");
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
    write(path);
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
