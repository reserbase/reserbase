import assert from "node:assert/strict";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const repository = "reserbase/reserbase";

function requireSuccess(result, label) {
  assert(result.status === "completed" && result.conclusion === "success",
    `Release blocked: ${label} must complete successfully`);
}

export async function requireReleaseCI(commit, env, request = fetch) {
  assert(/^[a-f0-9]{40}$/u.test(commit) && env.GITHUB_REPOSITORY === repository
    && env.GITHUB_EVENT_NAME === "push" && env.GITHUB_REF?.startsWith("refs/tags/v"),
  "Release blocked: expected a Reserbase tag push and commit SHA");
  assert(env.RELEASE_CI_TOKEN, "Release blocked: missing Actions read token");

  async function read(path, label) {
    try {
      const response = await request(`https://api.github.com/repos/${repository}/${path}`, {
        headers: { Accept: "application/vnd.github+json", Authorization: `Bearer ${env.RELEASE_CI_TOKEN}` },
        redirect: "error",
        signal: AbortSignal.timeout(15_000),
      });
      if (response.ok) return await response.json();
    } catch {
      // Keep request credentials and API responses out of the public log.
    }
    throw new Error(`Release blocked: cannot read ${label} from GitHub`);
  }

  const tag = await read(`commits/${encodeURIComponent(env.GITHUB_REF)}`, "release tag");
  assert(tag.sha === commit, "Release blocked: tag no longer points to the candidate");

  // Filtering by success would hide a failed or unfinished rerun.
  const runs = await read(`actions/workflows/ci.yml/runs?event=push&branch=main&head_sha=${commit}&per_page=2`,
    "main push CI");
  assert(runs.total_count === 1 && Array.isArray(runs.workflow_runs) && runs.workflow_runs.length === 1,
    "Release blocked: expected one main push CI run for this commit");
  const [run] = runs.workflow_runs;
  function checkRun(candidate) {
    assert(candidate.repository?.full_name === repository && candidate.head_repository?.full_name === repository
      && candidate.path === ".github/workflows/ci.yml" && candidate.event === "push"
      && candidate.head_branch === "main" && candidate.head_sha === commit
      && Number.isSafeInteger(candidate.id) && candidate.id > 0
      && Number.isSafeInteger(candidate.run_attempt) && candidate.run_attempt > 0,
    "Release blocked: CI run does not match the candidate");
    requireSuccess(candidate, "main push CI");
  }
  checkRun(run);

  // A skipped job can leave the workflow green. Inspect the exact attempt.
  const result = await read(`actions/runs/${run.id}/attempts/${run.run_attempt}/jobs`, "CI jobs");
  assert(result.total_count === 1 && Array.isArray(result.jobs) && result.jobs.length === 1,
    "Release blocked: expected the CI verify job");
  const [job] = result.jobs;
  assert(job.name === "verify" && job.run_id === run.id && job.run_attempt === run.run_attempt
    && job.head_sha === commit, "Release blocked: verify job does not match the CI attempt");
  requireSuccess(job, "CI verify job");

  const current = await read(`actions/runs/${run.id}`, "current CI attempt");
  checkRun(current);
  assert(current.id === run.id && current.run_attempt === run.run_attempt,
    "Release blocked: CI attempt changed during verification");
  return { runId: run.id, attempt: run.run_attempt };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const { runId, attempt } = await requireReleaseCI(process.env.GITHUB_SHA, process.env);
  console.log(`Verified main CI run ${runId}, attempt ${attempt}`);
}
