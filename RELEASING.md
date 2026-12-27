# Release Reserbase packages

Use the same release version across all twelve public Reserbase packages. The `0.1.0` source produces a matching set of local archives for [installation](INSTALLATION.md#pack-the-packages). Each package must contain its declared export map, Node.js range, external peers, build output, the [Apache License 2.0](LICENSE), and the [Reserbase notice](NOTICE).

Use major versions for incompatible public changes, minor versions for compatible additions, and patch versions for compatible fixes. Review REST and generated SDK compatibility, exported package entry points, host configuration, peer ranges, and migration and persisted-data compatibility when selecting a version. An upgrade can need a separate migration even when the public API is compatible. Describe deployment order, required host changes, and rollback limits for affected versions.

Evaluate the release from its exact source. Verify the database matrix, current and minimum runtime, representative apps, browser and protocol behavior, and benchmark inputs and results. The release gate installs the same package archives into clean downstream hosts on the current runtime and Node.js 22.24.0. SDK verification compares the candidate OpenAPI contract against the retained previous public contract. Update that baseline only after reviewing compatibility and versioning evidence.

The full gate includes package verification. Use `pnpm verify:package-contents` on its own to investigate packaging issues. Run concurrent verification commands in separate checkouts because builds replace local `dist` and `.next` directories.

```sh
evidence_parent="$(mktemp -d "${TMPDIR:-/tmp}/reserbase-release.XXXXXX")"
pnpm verify:release --output "$evidence_parent/evidence"
```

Run these checks from the workspace with its pinned pnpm version and a supported Node.js runtime. The full gate needs Docker with Compose, the configured browser executable, and `agent-browser`. On macOS the runner defaults to Google Chrome in `/Applications`. Set `AGENT_BROWSER_EXECUTABLE_PATH` to the absolute executable path when using a different browser installation. Keep the temporary directory outside the checkout. The parent must exist, and the runner creates the new output directory.

Keep release evidence in a private directory with protected ancestry on an operator-controlled filesystem. For the Lambda step, commit the candidate source files first so the tracked build snapshot matches the release inputs. The runner builds OpenNext from that snapshot with a restricted environment and a fresh lockfile install. It checks the full output for private configuration, SQLite databases, and test fixtures and retains the artifact in the attempt directory. The invocation uses those retained files.

If verification stops after writing its manifest, keep the evidence directory and use `pnpm verify:release --resume --output "$evidence_parent/evidence"` with the original commit, source digest, and current Node.js version. The runner checks receipts and verifies the retained Lambda and npm artifact digests before writing new work to a separate attempt directory. Start a new output directory after changing the source or runtime, or if the original output has no manifest.

The completed receipt records the archive directory relative to the evidence directory. Inspect those archives and verify their SHA-256 digests against the package receipt before authorizing publication of those files. A repack requires its own digest comparison.

For a GitHub release, tag the verified commit, attach the twelve verified archives and a `SHA256SUMS` file, and check the downloads against the receipt. Publishing to a package registry requires registry credentials and separate authorization.

## GitHub Actions

Jobs run only when the repository is public. They use standard Ubuntu 24.04 runners with read-only repository access.

- [CI](.github/workflows/ci.yml) checks public documentation, links and the README image when all changed paths appear in the [documentation list](scripts/ci-scope.mjs). Other changes and uncertain comparisons run workspace builds, type checks, unit tests and package boundary checks. Full runs on pushes to `main` also test PostgreSQL, MySQL and SQLite.
- [Dependency audits](.github/workflows/security.yml) check production dependencies and the full workspace weekly, on demand, and when dependency inputs change in a push or pull request to `main`.
- [Release verification](.github/workflows/release.yml) runs in `full` mode on demand and when a tag matching `v*` is pushed.
- The standalone [reference benchmark](.github/workflows/benchmark.yml) runs on demand.

### Release verification modes

`full` checks the public source and packs the twelve archives once. Four independent jobs verify the runtimes, database matrix, applications and reference benchmarks. The application job checks the delivery browser flows first. The runtime and database jobs check the downloaded package set against the preparation receipt. The final job requires successful jobs and matching evidence for all 17 checks.

On failure, inspect the step, phase and case identifier in the job log. Rerun failed jobs within the same workflow run to retain successful results. Start a full run if the prepared archives or receipts have expired, or if the source has changed.

For manual runs, `delivery-only` builds the reference host and diagnoses the delivery browser flows without producing a release result. Use `serial` to run the complete local sequence on a single hosted runner.

Full runs upload the prepared archives and verification receipts as workflow artifacts. Treat those files as public. Raw logs, browser state, databases and Lambda output stay in temporary job storage. The workflows never publish a release or update a registry. Before publication, run the independent release gate above and retain its evidence.
