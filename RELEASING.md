# Release Reserbase packages

Use the same release version across all twelve public Reserbase packages. The `0.1.2` source produces a matching set of local archives for [installation](INSTALLATION.md#pack-the-packages). Each package must contain its declared export map, Node.js range, external peers, build output, the [Apache License 2.0](LICENSE), and the [Reserbase notice](NOTICE).

Use major versions for incompatible public changes, minor versions for compatible additions, and patch versions for compatible fixes. Review REST and generated SDK compatibility, exported package entry points, host configuration, peer ranges, and migration and persisted-data compatibility when selecting a version. An upgrade can need a separate migration even when the public API is compatible. Describe deployment order, required host changes, and rollback limits for affected versions.

Evaluate the release from its exact source. Verify the database matrix, current and minimum runtime, representative apps, browser and protocol behavior, and benchmark inputs and results. The release gate installs the same package archives into clean downstream hosts on the current runtime and Node.js 22.24.0. SDK verification compares the candidate OpenAPI contract against the retained previous public contract. Update that baseline only after reviewing compatibility and versioning evidence.

The full gate runs the workspace build, type checks, unit tests and boundary checks on the current Node.js runtime. The database matrix runs the reservation engine, delivery schemas, SQLite services and identity suites once per applicable target. The current runtime keeps the remaining integration files, including files that the matrix selects only in part. Delivery jobs test concurrent workers and process recovery on PostgreSQL and MySQL.

Both runtimes load the native SQLite driver from a clean install. Node.js 22.24.0 also runs credentials, OAuth persistence and booking visibility tests across the supported storage configurations and installs the release archives in a clean host. For a complete workspace run on either runtime, run `pnpm verify` with the database fixtures available. Standalone `pnpm test:stage-5:dialect --dialect mysql` and `--dialect postgres` runs include the delivery schema and service tests.

The full gate includes package verification. Use `pnpm verify:package-contents` on its own to investigate packaging issues. Run concurrent verification commands in separate checkouts because builds replace local `dist` and `.next` directories.

```sh
evidence_parent="$(mktemp -d "${TMPDIR:-/tmp}/reserbase-release.XXXXXX")"
pnpm verify:release --output "$evidence_parent/evidence"
```

Run these checks from the workspace with its pinned pnpm version and a supported Node.js runtime. The full gate needs Docker with Compose, the configured browser executable, and `agent-browser`. On macOS the runner defaults to Google Chrome in `/Applications`. Set `AGENT_BROWSER_EXECUTABLE_PATH` to the absolute executable path when using a different browser installation. Keep the temporary directory outside the checkout. The parent must exist, and the runner creates the new output directory.

Keep release evidence in a private directory with protected ancestry on an operator-controlled filesystem. For the Lambda step, commit the candidate source files first so the tracked build snapshot matches the release inputs. The runner builds OpenNext from that snapshot with a restricted environment and a fresh lockfile install. It checks the full output for private configuration, SQLite databases, and test fixtures and retains the artifact in the attempt directory. The invocation uses those retained files.

If verification stops after writing its manifest, keep the evidence directory and use `pnpm verify:release --resume --output "$evidence_parent/evidence"` with the original commit, source digest, and current Node.js version. The runner checks receipts and verifies the retained Lambda and npm artifact digests before writing new work to a separate attempt directory. Start a new output directory after changing the source or runtime, or if the original output has no manifest.

The completed receipt records the archive directory relative to the evidence directory. Inspect those archives and verify their SHA-256 digests against the package receipt before authorizing publication of those files. A repack requires its own digest comparison.

For a GitHub release, tag the verified commit, attach the twelve verified archives and a `SHA256SUMS` file, and check the downloads against the receipt. The npm release requires separate maintainer approval.

## Stage an npm release

Wait for the [CI workflow](.github/workflows/ci.yml) triggered by the push to `main` to succeed on the exact release commit before tagging. The repository blocks force pushes and deletion of `main`. Only organization administrators can create `v*` tags. The repository blocks updates and deletion of those tags.

Tag verification checks the tag's commit and requires one matching push run and a successful `verify` job in its latest attempt. The staging job repeats the check immediately before the first npm submission. A failed, cancelled, skipped or unfinished check, ambiguous or missing evidence, or a GitHub API error blocks submission. For a transient failure, rerun the original push CI on the same commit, then rerun the failed release jobs. A manual CI run cannot replace the push run. For a source fix, use a new commit and a new version tag.

Create the GitHub environment `npm-stage` in `reserbase/reserbase`. Under **Deployment branches and tags**, allow only tags matching `v*`. For each public package, configure an [npm trusted publisher](https://docs.npmjs.com/trusted-publishers/) with the following settings.

| Field | Value |
| --- | --- |
| Provider | GitHub Actions |
| Organization or user | `reserbase` |
| Repository | `reserbase` |
| Workflow filename | `release.yml` |
| Environment | `npm-stage` |
| Allowed actions | Only `npm stage publish`. Leave direct publishing and dist-tag management disabled. |

Configure the publisher close to the first release. npm expires a new configuration if it does not validate within two days. Check the deadline on each package. Recreate expired entries before the next release.

A new stable tag such as `v1.2.3` must match all twelve package versions. After all 17 checks pass, the `npm-stage` job downloads the original preparation artifact, checks its receipt against the aggregate job output and verifies every archive digest before submission. Only this job requests GitHub OIDC credentials. It submits the archives for public access under `latest` without a stored npm token. Manual runs and prerelease tags do not submit packages.

In npm account settings, open **Staged Packages**. Wait for validation to finish and review all twelve names, versions, tags and archive checksums. Approve the release with two-factor authentication using the [npm approval flow](https://docs.npmjs.com/staged-publishing/). If submission stops partway through, inspect the pending versions before retrying. Do not approve an incomplete set or rebuild the archives. Resolve any conflicts before rerunning the failed job.

### Rehearse the archives locally

Use the exact archives listed in the completed release receipt. Check the target version with `npm view` before tagging. An anonymous 404 does not establish ownership.

Use npm 11.21.3 for the rehearsal. Set `PACKS_DIR` to the verified archive directory and `RELEASE_VERSION` to the package version without the leading `v`. Run the following outside the workspace. It stops on the first missing archive or failed dry run. The sequence places runtime dependencies before their consumers.

```sh
(
  set -eu
  cd "${PACKS_DIR:?Set PACKS_DIR to the verified archive directory}"
  version="${RELEASE_VERSION:?Set RELEASE_VERSION to the package version}"
  for name in core sdk testing auth caldav notifications payments typeorm admin server cli next; do
    archive="./reserbase-$name-$version.tgz"
    test -f "$archive"
    npm stage publish "$archive" --dry-run --ignore-scripts --access public \
      --registry=https://registry.npmjs.org/ --json
  done
)
```

Record the reported package IDs and SHA-512 integrity values. A dry run does not test registry write access. After approval, confirm each published `dist.integrity` against the rehearsal. If publication stops, compare the versions already on npm with the receipt before continuing. Stop on any mismatch. Never rebuild files for an existing name and version.

After all twelve packages are visible, repeat the [registry installation](INSTALLATION.md#install-from-the-npm-registry) in a clean host without workspace links or local overrides. Check `npm ls` and run the CLI preview before announcing the release.

## GitHub Actions

Jobs run only when the repository is public. They use standard Ubuntu 24.04 runners with read-only repository access.

- [CI](.github/workflows/ci.yml) selects checks for pushes and pull requests to `main`. Weekly and manual runs cover the full workspace, example tests and database integration.
- [Dependency audits](.github/workflows/security.yml) check production dependencies and the full workspace weekly, on demand, and when dependency inputs change in a push or pull request to `main`.
- [Release verification](.github/workflows/release.yml) runs in `full` mode on demand and when a tag matching `v*` is pushed.
- The standalone [reference benchmark](.github/workflows/benchmark.yml) runs weekly and on demand.

### Routine CI

The [change classifier](scripts/ci-scope.mjs) checks both sides of a rename. For pull requests it checks the proposed changes and the merge result. Documentation-only changes check public content, links and README images without installing the workspace.

Code changes retain type checks, package boundaries and product unit tests. The [CI runner](scripts/run-ci.mjs) narrows the build and test selection for known paths. CI also checks the generated SDK against the server contract unless the changes affect only isolated example files or documentation.

| Change | Checks |
| --- | --- |
| Selected files in individual examples | Build the workspace packages and affected Next.js hosts. Run the affected example tests. Omit unrelated build, process and reference verification tests. |
| SDK source or unit tests only | Build all hosts. Omit build and process verification tests and database integration. |
| Other recognized package source | Build all hosts. Omit build and process verification tests. Keep database integration on pushes to `main`. |
| Tooling, shared configuration, unrecognized inputs or an uncertain comparison | Build all hosts and run all unit tests. Keep database integration on pushes to `main`. |

Run CI manually for the full routine suite. Database integration runs up to two test files at a time. They share one PostgreSQL service and one MySQL service for the job. Each fixture owns its database or SQLite file. Release verification runs independently of the change classifier.

### Release verification modes

`full` checks the public source and packs the twelve archives once. Seven jobs can then run independently.

- `runtime-current` and `runtime-minimum` each verify a clean source snapshot against all database engines. The current runtime runs the process lifecycle tests serially, separately from integration tests. The minimum runtime runs the compatibility checks and installs the prepared archives in a downstream host.
- `database-postgres` covers PostgreSQL schemas and the representative browser scenarios. `database-main` covers MySQL databases and SQLite prefixes. `database-prefix` covers MySQL table prefixes. All three run migrations, functional scenarios and contention checks.
- `applications` checks the delivery browser flows first, then verifies the SDK, examples, Lambda, authentication, CalDAV and delivery integrations.
- `benchmark` runs the reference workloads in isolation.

The runtime and database jobs verify the downloaded archives against the preparation receipt. The final job requires both runtimes, all four database targets and matching evidence for all 17 checks.

On failure, inspect the step and phase in the job log. Look for `matrix-failure:` lines identifying the last runtime check, failed database phase, suite, representative scenario or tracked test file. These identifiers depend on how far the command progressed. The log omits test titles and raw database errors. Compare `matrix-timing:` lines for elapsed milliseconds by database phase and target.

Rerun failed jobs within the same workflow run to retain successful results. Start a full run if the prepared archives or receipts have expired, or if the source has changed.

For manual runs, `delivery-only` builds the reference host and diagnoses the delivery browser flows without producing a release result. Use `serial` to run the complete local sequence on a single hosted runner.

Full runs upload the prepared archives and verification receipts as workflow artifacts. Treat those files as public. Raw logs, browser state, databases and Lambda output stay in temporary job storage. The workflow leaves [npm approval](#stage-an-npm-release) and GitHub release creation to maintainers.
