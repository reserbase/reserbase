import { execFileSync, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { access, mkdir, readFile, readdir, readlink, rename, rm, writeFile } from "node:fs/promises";
import { delimiter, join, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

const repositoryRoot = resolve(import.meta.dirname, "..");
const workspaceDirectories = ["apps", "benchmarks", "examples", "packages"];
const generated = new Set([".next", ".open-next", "coverage", "dist", "node_modules"]);
const commonInputs = [
  ".npmrc", ".pnpmfile.cjs", "pnpmfile.cjs", "package.json", "pnpm-lock.yaml",
  "pnpm-workspace.yaml", "tsconfig.base.json", "node_modules/.modules.yaml", "node_modules/.pnpm/lock.yaml",
  "scripts/verification-build.mjs", "scripts/write-source-digest.mjs",
];

function digest(value) {
  return createHash("sha256").update(value).digest("hex");
}

function fingerprint(value) {
  return digest(JSON.stringify(value));
}

async function optionalRead(path) {
  try {
    return await readFile(path);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
}

async function entries(path) {
  try {
    return await readdir(path, { withFileTypes: true });
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    return [];
  }
}

async function fileDigests(root, paths) {
  const records = [];
  for (let index = 0; index < paths.length; index += 32) {
    records.push(...await Promise.all(paths.slice(index, index + 32).map(async (path) => {
      const contents = await optionalRead(join(root, path));
      return [path, contents === undefined ? null : digest(contents)];
    })));
  }
  return records;
}

async function treeFiles(root, ignore, { directory = "", links } = {}) {
  const files = [];
  for (const entry of await entries(join(root, directory))) {
    if (ignore(entry.name, directory)) continue;
    const path = join(directory, entry.name);
    if (entry.isDirectory()) files.push(...await treeFiles(root, ignore, { directory: path, links }));
    else if (entry.isFile()) files.push(path);
    else if (entry.isSymbolicLink() && links !== undefined) links.push(path);
    else throw new Error(`Unsupported verification build path: ${join(root, path)}.`);
  }
  return files.sort();
}

function ignoreGenerated(name) {
  return generated.has(name) || name === "next-env.d.ts" || name.endsWith(".tsbuildinfo");
}

async function readWorkspace(root) {
  const workspace = new Map();
  for (const directory of workspaceDirectories) {
    for (const entry of await entries(join(root, directory))) {
      if (!entry.isDirectory()) continue;
      const path = join(directory, entry.name);
      const contents = await optionalRead(join(root, path, "package.json"));
      if (contents === undefined) continue;
      const manifest = JSON.parse(contents);
      const dependencies = Object.entries({
        ...manifest.dependencies,
        ...manifest.devDependencies,
        ...manifest.optionalDependencies,
        ...manifest.peerDependencies,
      }).filter(([, constraint]) => constraint.startsWith("workspace:")).map(([name]) => name);
      if (workspace.has(manifest.name)) throw new Error(`Duplicate workspace package: ${manifest.name}.`);
      workspace.set(manifest.name, {
        path, name: manifest.name, dependencies,
        build: manifest.scripts?.build,
        host: manifest.scripts?.build === "next build",
      });
    }
  }
  return workspace;
}

function packageClosure(workspace, names) {
  const selected = new Set();
  const ordered = [];
  function visit(name) {
    if (selected.has(name)) return;
    const project = workspace.get(name);
    if (project === undefined) throw new Error(`Unknown verification build package: ${name}.`);
    selected.add(name);
    for (const dependency of project.dependencies.toSorted()) visit(dependency);
    ordered.push(project);
  }
  for (const name of names.toSorted()) visit(name);
  return ordered;
}

async function workspaceInputs(root) {
  const pnpmVersion = execFileSync("pnpm", ["--version"], { cwd: root, encoding: "utf8" }).trim();
  const virtualStore = join(root, "node_modules", ".pnpm");
  // pnpm's bin shims prepend their own virtual-store paths. The installed
  // lockfile covers those paths independently of which shim launched the check.
  const nodePath = (process.env.NODE_PATH ?? "").split(delimiter)
    .filter((path) => path && path !== virtualStore && !path.startsWith(virtualStore + sep));
  return fingerprint([
    root, process.execPath, process.platform, process.arch, process.versions, pnpmVersion,
    process.env.NODE_OPTIONS, nodePath, process.env.npm_config_script_shell,
    ...await fileDigests(root, commonInputs),
  ]);
}

async function sourceInputs(root, projects) {
  const sources = new Map();
  for (const project of projects) {
    const path = join(root, project.path);
    const files = await treeFiles(project.host ? path : join(path, "src"), ignoreGenerated);
    const inputs = project.host ? files : ["package.json", "tsconfig.json", ...files.map((file) => join("src", file))];
    sources.set(project.name, fingerprint(await fileDigests(path, inputs)));
  }
  return sources;
}

function nextEnvironment() {
  // Next evaluates application code and configuration while producing the host.
  // Connection settings for the verification fixtures belong to test execution.
  return Object.entries(process.env).filter(([name]) =>
    /^(?:CI$|NODE_ENV$|NEXT_|VERCEL_|TURBOPACK|RESERBASE_)/u.test(name)
    && name !== "NEXT_TELEMETRY_DISABLED"
    && !/^RESERBASE_(?:DELIVERY_PROJECT$|MYSQL_|POSTGRES_|TEST_|VERIFICATION_)/u.test(name),
  ).sort(([left], [right]) => left.localeCompare(right));
}

async function outputDigest(root, project) {
  const path = join(root, project.path, project.host ? ".next" : "dist");
  const links = project.host ? [] : undefined;
  const files = await treeFiles(
    path,
    (name, directory) => project.host && directory === "" && (name === "cache" || name === "dev"),
    { links },
  );
  if (files.length === 0 || (project.host && !files.includes("BUILD_ID"))) return undefined;
  const records = await fileDigests(path, files);
  if (records.some(([, value]) => value === null)) return undefined;
  const linkTargets = [];
  for (const link of links?.sort() ?? []) {
    const location = join(path, link);
    try {
      // Next links external packages into its output. Keep the link in the
      // fingerprint without traversing the installed dependency tree.
      await access(location);
      linkTargets.push([link, await readlink(location)]);
    } catch (error) {
      if (error.code !== "ENOENT" && error.code !== "EINVAL") throw error;
      return undefined;
    }
  }
  return fingerprint([records, linkTargets]);
}

function localCommand(cwd, command, args, environment) {
  return new Promise((resolveCommand, reject) => {
    const child = spawn(command, args, { cwd, env: environment, stdio: "inherit" });
    child.once("error", reject);
    child.once("close", (code, signal) => {
      if (code === 0) resolveCommand();
      else reject(new Error(`${command} ${args.join(" ")} exited ${code ?? signal}.`));
    });
  });
}

export async function buildVerification({
  root = repositoryRoot, packages = [], hosts = [], dependenciesOf = [], workspaceBuild = false, fresh = false,
  run = (command, args, { cwd = root, environment } = {}) => localCommand(cwd, command, args, environment),
} = {}) {
  root = resolve(root);
  const workspace = await readWorkspace(root);
  const all = [...workspace.values()];
  function selectHost(name) {
    const project = workspace.get(name);
    if (!project?.host) throw new Error(`Unknown verification Next.js host: ${name}.`);
    return project;
  }
  const selectedHosts = workspaceBuild ? all.filter(({ host }) => host) : hosts.map(selectHost);
  const packageNames = workspaceBuild ? all.filter(({ host }) => !host).map(({ name }) => name) : packages;
  const selectedProjects = packageClosure(workspace, [
    ...packageNames, ...[...selectedHosts, ...dependenciesOf.map(selectHost)].flatMap(({ dependencies }) => dependencies),
  ]);
  if (selectedProjects.some(({ host }) => host)) {
    throw new Error("Next.js hosts must be built after their workspace packages.");
  }
  const selectedPackages = selectedProjects.filter(({ build }) => build !== undefined);
  const cache = join(root, "node_modules", ".cache", "reserbase-verification");
  await mkdir(cache, { recursive: true, mode: 0o700 });
  const common = await workspaceInputs(root);
  const sources = await sourceInputs(root, [...selectedProjects, ...selectedHosts]);
  const outputs = new Map();

  function receiptPath(project) {
    return join(cache, `${digest(project.name)}.json`);
  }

  async function reusable(project, input) {
    if (workspaceBuild || fresh) return false;
    const receipt = await optionalRead(receiptPath(project));
    if (receipt === undefined) return false;
    const output = await outputDigest(root, project);
    if (output === undefined || receipt.toString() !== JSON.stringify({ input, output })) return false;
    outputs.set(project.name, output);
    return true;
  }

  async function invalidate(project) {
    await rm(receiptPath(project), { force: true });
    await rm(join(root, project.path, project.host ? ".next" : "dist"), { recursive: true, force: true });
  }

  async function save(project, input) {
    const output = await outputDigest(root, project);
    if (output === undefined) throw new Error(`Verification build produced incomplete outputs for ${project.name}.`);
    const destination = receiptPath(project);
    const temporary = `${destination}.${randomUUID()}`;
    try {
      await writeFile(temporary, JSON.stringify({ input, output }), { mode: 0o600, flag: "wx" });
      await rename(temporary, destination);
    } finally {
      await rm(temporary, { force: true });
    }
    outputs.set(project.name, output);
  }

  function inputFor(project, hostInputs) {
    const dependencySources = packageClosure(workspace, [project.name]).map(({ name }) =>
      [name, sources.get(name), name === project.name ? undefined : outputs.get(name)]);
    return fingerprint([common, dependencySources, hostInputs]);
  }

  async function requireStableSources(projects) {
    const current = await sourceInputs(root, projects);
    for (const [name, input] of current) {
      if (input !== sources.get(name)) {
        throw new Error(`Verification source changed while building ${name}. Run the build again.`);
      }
    }
  }

  const rebuild = [];
  for (const project of selectedPackages) {
    const input = inputFor(project);
    if (!await reusable(project, input)) rebuild.push(project);
  }
  if (rebuild.length > 0) {
    for (const project of rebuild) await invalidate(project);
    await run("pnpm", [
      ...rebuild.flatMap(({ name }) => ["--filter", name]),
      "--workspace-concurrency=1", "--fail-if-no-match", "run", "build",
    ]);
    await requireStableSources(selectedProjects);
    for (const project of rebuild) await save(project, inputFor(project));
  }

  const hostInputs = selectedHosts.length === 0 ? undefined : [
    nextEnvironment(),
    ...await fileDigests(root, (await entries(root))
      .filter((entry) => /^\.env(?:\.|$)/u.test(entry.name) && entry.isFile()).map(({ name }) => name).sort()),
  ];
  for (const project of selectedHosts) {
    const input = inputFor(project, hostInputs);
    if (await reusable(project, input)) continue;
    await invalidate(project);
    const cwd = join(root, project.path);
    const bin = join(cwd, "node_modules", ".bin");
    const environment = {
      ...process.env,
      PATH: [bin, join(root, "node_modules", ".bin"), process.env.PATH].filter(Boolean).join(delimiter),
    };
    await run(join(bin, "next"), ["build"], { cwd, environment });
    await requireStableSources(packageClosure(workspace, [project.name]));
    await save(project, input);
  }
}

async function main(args) {
  const { positionals: [mode, ...extra], values } = parseArgs({
    args, allowPositionals: true,
    options: { package: { type: "string", multiple: true }, host: { type: "string", multiple: true } },
  });
  const hosts = values.host ?? [];
  const packages = values.package ?? [];
  if (extra.length === 0 && mode === "workspace" && hosts.length + packages.length === 0) {
    await buildVerification({ workspaceBuild: true });
  } else if (extra.length === 0 && mode === "ensure" && hosts.length + packages.length > 0) {
    await buildVerification({ hosts, packages });
  } else if (extra.length === 0 && mode === "dependencies" && hosts.length === 1 && packages.length === 0) {
    await buildVerification({ dependenciesOf: hosts });
  } else {
    throw new Error("Select workspace, ensure with --package or --host, or dependencies with one --host.");
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    await main(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
