#!/usr/bin/env bash
set -euo pipefail

# Use a fresh data directory and loopback ports separate from any running BB.
tmp=$(mktemp -d)
server_pid=
cleanup() {
  local code=$?
  if [[ -n "$server_pid" ]]; then
    kill "$server_pid" 2>/dev/null || true
    wait "$server_pid" 2>/dev/null || true
  fi
  if [[ "$code" != 0 ]]; then
    tail -n 80 "$tmp/server.log" "$tmp/data"/logs/server-stdio.log 2>/dev/null || true
  fi
  rm -rf -- "$tmp"
}
trap cleanup EXIT

free_port() {
  node --input-type=module -e '
    import { createServer } from "node:net";
    const server = createServer();
    server.listen(0, "127.0.0.1", () => {
      console.log(server.address().port);
      server.close();
    });
  '
}

port=$(free_port)
host_port=$(free_port)
unset BB_CLI BB_THREAD_ID BB_PROJECT_ID BB_ENVIRONMENT_ID BB_SERVER_TOKEN
export BB_DATA_DIR="$tmp/data"
export BB_SERVER_URL="http://127.0.0.1:$port"

# Publish the checked-out commit to a disposable Git repository so BB runs its
# managed install path and only sees tracked files and production dependencies.
git init --quiet --bare --initial-branch=main "$tmp/source.git"
# GitHub Actions can fetch only the current commit.
git -C "$tmp/source.git" config receive.shallowUpdate true
git push --quiet "$tmp/source.git" HEAD:refs/heads/main

bb-server --data-dir "$BB_DATA_DIR" --server-bind-host 127.0.0.1 \
  --server-port "$port" --host-daemon-port "$host_port" >"$tmp/server.log" 2>&1 &
server_pid=$!

for ((attempt = 0; attempt < 30; attempt++)); do
  if bb plugin list --json >"$tmp/plugins.json" 2>"$tmp/ready.log"; then
    break
  fi
  if ! kill -0 "$server_pid" 2>/dev/null || [[ "$attempt" == 29 ]]; then
    cat "$tmp/ready.log" >&2
    exit 1
  fi
  sleep 1
done

bb plugin install "git:$tmp/source.git@main" --yes --json >"$tmp/install.json"
plugin_root=$(jq -er '
  select(
  .ok and .plugin.id == "pushover" and .plugin.status == "running"
  and (.plugin.source | startswith("git:")) and .plugin.app.bundle.compatible
  ) | .plugin.rootDir
' "$tmp/install.json")
test -d "$plugin_root/node_modules/zod"
test ! -d "$plugin_root/node_modules/@get-bb/plugin-sdk"

bb pushover status --json | jq -e '
  .ok and .automatic == false and .hasToken == false
  and .recipients == [] and .lastDelivery == null
' >/dev/null

if bb pushover test --json >"$tmp/test.json" 2>"$tmp/test.log"; then
  echo "Expected the test command to reject delivery without credentials." >&2
  exit 1
fi
jq -e '.ok == false and .error.code == "not_configured"' "$tmp/test.json" >/dev/null

bb plugin rpc call pushover status --json | jq -e '
  .lastDelivery.source == "test"
  and .lastDelivery.deliveries == [{"recipient": 1, "code": "not_configured"}]
' >/dev/null
echo "BB installed the plugin from Git with production dependencies and passed the CLI and RPC smoke checks."
