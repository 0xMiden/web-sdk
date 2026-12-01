#!/usr/bin/env bash
set -euo pipefail

vite_version=${1:?Pass an exact Vite version}
package_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)
consumer=$(mktemp -d "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/miden-vite-consumer.XXXXXX")

cleanup() {
  local status=$?
  if [[ -n ${vite_pid:-} ]]; then
    kill "$vite_pid" 2>/dev/null || true
    wait "$vite_pid" 2>/dev/null || true
  fi
  if [[ "$status" != 0 && -f "$consumer/vite.log" ]]; then
    cat "$consumer/vite.log" >&2
  fi
  rm -rf -- "$consumer"
}
trap cleanup EXIT

cd "$package_dir"
pnpm pack --pack-destination "$consumer"
mv "$consumer"/*.tgz "$consumer/vite-plugin.tgz"
cd "$consumer"
cat > package.json <<EOF
{
  "name": "miden-vite-consumer",
  "private": true,
  "type": "module",
  "dependencies": {
    "@miden-sdk/miden-sdk": "0.18.2",
    "@miden-sdk/miden-wallet-adapter-react": "0.18.2",
    "@miden-sdk/react": "0.18.2",
    "@miden-sdk/vite-plugin": "file:./vite-plugin.tgz",
    "@types/react": "19.1.8",
    "react": "19.1.1",
    "typescript": "5.9.3",
    "vite": "$vite_version"
  }
}
EOF

cat > vite.config.mjs <<'EOF'
import { defineConfig } from "vite";
import { midenVitePlugin } from "@miden-sdk/vite-plugin";

export default defineConfig({
  cacheDir: ".vite",
  plugins: [
    midenVitePlugin({ crossOriginIsolation: true, rpcProxyTarget: false }),
  ],
});
EOF

cat > index.html <<'EOF'
<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <title>Miden Vite compatibility</title>
  </head>
  <body>
    <script type="module" src="/main.mjs"></script>
  </body>
</html>
EOF

cat > main.mjs <<'EOF'
import { MidenFiSignerProvider } from "@miden-sdk/miden-wallet-adapter-react";
import { useSigner } from "@miden-sdk/react";

document.body.textContent = `${MidenFiSignerProvider.name} ${useSigner.name}`;
EOF

pnpm install --no-frozen-lockfile --strict-peer-dependencies --config.auto-install-peers=false
./node_modules/.bin/vite --version | grep -F "vite/$vite_version "
./node_modules/.bin/vite build
test -s dist/index.html

./node_modules/.bin/vite dev --host 127.0.0.1 --port 4173 --strictPort > vite.log 2>&1 &
vite_pid=$!
origin=http://127.0.0.1:4173
curl -fsS --retry 20 --retry-connrefused --retry-delay 1 --max-time 5 -D headers.txt -o /dev/null "$origin/"
grep -i '^cross-origin-opener-policy: same-origin' headers.txt
grep -i '^cross-origin-embedder-policy: require-corp' headers.txt
curl -fsS --max-time 30 -o /dev/null "$origin/main.mjs"

# An external import keeps the adapter and app on the same signer context.
bundle=.vite/deps/@miden-sdk_miden-wallet-adapter-react.js
for ((attempt = 0; attempt < 30; attempt++)); do
  [[ -s "$bundle" ]] && break
  sleep 1
done
if ! grep -E "from ['\"]@miden-sdk/react['\"]" "$bundle"; then
  echo 'Expected the optimized adapter to keep its external @miden-sdk/react import' >&2
  exit 1
fi
