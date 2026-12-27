import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { extname, isAbsolute, relative, resolve, sep } from "node:path";

const logo = "docs/assets/reserbase.png";
const documentation = new Set([
  "README.md",
  "ROADMAP.md",
  "docs/README.md",
  "docs/en/README.md",
  "docs/en/building-a-reservation-product.md",
  logo,
]);
const oid = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;

function git(...args) {
  return execFileSync("git", ["--no-replace-objects", ...args], {
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function commit(value) {
  assert(typeof value === "string" && oid.test(value) && !/^0+$/u.test(value));
  assert.equal(git("rev-parse", "--verify", value + "^{commit}").trim(), value);
  return value;
}

function changedPaths(base, head) {
  // With rename detection disabled, both sides of a rename must qualify.
  const changes = git("diff", "--raw", "--no-renames", "--no-abbrev", "--ignore-submodules=none", "-z", base, head, "--");
  if (changes === "") return [];
  const entries = changes.split("\0");
  assert.equal(entries.pop(), "");
  assert.equal(entries.length % 2, 0);
  const paths = [];
  for (let index = 0; index < entries.length; index += 2) {
    const match = /^:(\d{6}) (\d{6}) [0-9a-f]+ [0-9a-f]+ ([AMD])$/u.exec(entries[index]);
    assert(match);
    const allowedModes = { A: ["000000", "100644"], M: ["100644", "100644"], D: ["100644", "000000"] };
    assert.deepEqual(match.slice(1, 3), allowedModes[match[3]]);
    paths.push(entries[index + 1]);
  }
  return paths;
}

function scope() {
  try {
    const eventName = process.env.GITHUB_EVENT_NAME;
    if (!(eventName === "push" || eventName === "pull_request")) return "full";
    assert.equal(git("rev-parse", "--is-shallow-repository").trim(), "false");
    const checkout = commit(process.env.GITHUB_SHA);
    assert.equal(git("rev-parse", "HEAD").trim(), checkout);
    const event = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, "utf8"));
    let paths;
    if (eventName === "push") {
      assert.equal(event.ref, "refs/heads/main");
      assert.equal(event.after, checkout);
      paths = changedPaths(commit(event.before), checkout);
    } else {
      const base = commit(event.pull_request.base.sha);
      const head = commit(event.pull_request.head.sha);
      assert.deepEqual(git("show", "-s", "--format=%P", checkout).trim().split(" "), [base, head]);
      const mergeBase = git("merge-base", "--all", base, head).trim();
      assert(oid.test(mergeBase));
      paths = [...changedPaths(mergeBase, head), ...changedPaths(base, checkout)];
    }
    return paths.length > 0 && paths.every((path) => documentation.has(path)) ? "documentation" : "full";
  } catch {
    return "full";
  }
}

function checkReadmeImages() {
  const root = realpathSync(".");
  const readme = readFileSync("README.md", "utf8");
  const images = new Set(git("ls-files", "--", logo).trim() === logo ? [logo] : []);
  for (const match of readme.matchAll(/<img\b[^>]*\s+src\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>]+))/giu)) {
    const source = match[1] ?? match[2] ?? match[3];
    if (/^https?:\/\//iu.test(source)) continue;
    images.add(decodeURIComponent(source.split(/[?#]/u, 1)[0]));
  }

  const signature = Buffer.from("89504e470d0a1a0a", "hex");
  for (const image of images) {
    assert(image && !isAbsolute(image), `Invalid README image path: ${image}`);
    const target = resolve(root, image);
    assert(existsSync(target), `Missing README image: ${image}`);
    const path = realpathSync(target);
    const fromRoot = relative(root, path);
    assert(fromRoot !== ".." && !fromRoot.startsWith(".." + sep) && statSync(path).isFile(),
      `Invalid README image path: ${image}`);
    if (extname(image).toLowerCase() === ".png") {
      assert(readFileSync(path).subarray(0, signature.length).equals(signature), `Invalid PNG signature: ${image}`);
    }
  }
}

if (process.argv[2] === "--check-images") {
  checkReadmeImages();
} else {
  process.stdout.write(`scope=${scope()}\n`);
}
