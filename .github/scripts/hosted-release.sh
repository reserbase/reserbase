#!/usr/bin/env bash
set -euo pipefail
umask 077

mode="$1"
release_directory="$2"
mkdir "$release_directory/tmp"
export TMPDIR="$release_directory/tmp"

case "$mode" in
  runtime-current|runtime-minimum|database-postgres|database-main|database-prefix|applications|benchmark|serial)
    docker compose version
    test "$(docker info --format '{{.CgroupVersion}}')" = 2
    ;;
esac

# SQLite runs the reference host browser smoke test in database-main.
case "$mode" in
  database-postgres|database-main|applications|delivery|serial)
    test -x /usr/bin/google-chrome
    socket_directory="$(mktemp -d /tmp/rb.XXXXXX)"
    trap 'rm -rf -- "$socket_directory"' EXIT
    mkdir "$release_directory/bin"

    browser_cli="$release_directory/agent-browser-linux-x64"
    curl --fail --silent --show-error --location --proto '=https' \
      --output "$browser_cli" \
      https://github.com/vercel-labs/agent-browser/releases/download/v0.38.1/agent-browser-linux-x64
    printf '%s  %s\n' '5100149a1903211c889de4e545bf36d90803740cea4f99aa22651649f9205ea1' "$browser_cli" |
      sha256sum --check --status

    # agent-browser 0.38.1 automatically disables the Chrome sandbox when CI is set.
    cat > "$release_directory/bin/agent-browser" <<'AGENT_BROWSER'
#!/bin/sh
exec env -u CI "$(dirname "$0")/../agent-browser-linux-x64" "$@"
AGENT_BROWSER
    cat > "$release_directory/bin/chrome" <<'CHROME'
#!/bin/sh
for arg do
  case "$arg" in
    --no-sandbox|--no-sandbox=*|-no-sandbox|-no-sandbox=*)
      echo 'Chrome sandbox is required for release verification.' >&2
      exit 1
      ;;
  esac
done
exec /usr/bin/google-chrome "$@"
CHROME
    chmod 700 "$browser_cli" "$release_directory/bin/agent-browser" "$release_directory/bin/chrome"

    export PATH="$release_directory/bin:$PATH"
    export AGENT_BROWSER_EXECUTABLE_PATH="$release_directory/bin/chrome"
    export AGENT_BROWSER_SOCKET_DIR="$socket_directory"
    test "$(agent-browser --version)" = 'agent-browser 0.38.1'
    ;;
esac

work=(--work "$release_directory/evidence")
output=(--output "$release_directory/export")
case "$mode" in
  prepare|applications|benchmark)
    node scripts/hosted-release.mjs "$mode" "${work[@]}" "${output[@]}"
    ;;
  runtime-current|runtime-minimum|database-postgres|database-main|database-prefix)
    node scripts/hosted-release.mjs "$mode" "${work[@]}" "${output[@]}" --input "$release_directory/prepare"
    ;;
  aggregate)
    node scripts/hosted-release.mjs "$mode" "${output[@]}" --input "$release_directory/input"
    ;;
  delivery)
    node scripts/hosted-release.mjs "$mode" "${work[@]}"
    ;;
  serial)
    pnpm verify:release --output "$release_directory/evidence"
    ;;
  *)
    echo 'Unknown hosted release verification mode.' >&2
    exit 2
    ;;
esac
