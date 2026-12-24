#!/usr/bin/env bash
# Builds and runs the packed SDK in a Next.js app bundled by Turbopack.
# Needs crates/web-client/dist and Playwright's Chromium and WebKit.
set -euo pipefail

next_version=${1:?Pass an exact Next.js version}
package_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)
consumer=$(mktemp -d "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/miden-next-consumer.XXXXXX")

cleanup() {
  local status=$?
  if [[ -n ${next_pid:-} ]]; then
    kill "$next_pid" 2>/dev/null || true
    wait "$next_pid" 2>/dev/null || true
  fi
  if [[ "$status" != 0 && -f "$consumer/next.log" ]]; then
    cat "$consumer/next.log" >&2
  fi
  rm -rf -- "$consumer"
}
trap cleanup EXIT

cd "$package_dir"
pnpm pack --pack-destination "$consumer"
mv "$consumer"/*.tgz "$consumer/miden-sdk.tgz"
cp test/consumer/turbopack.mjs "$consumer/check.mjs"
playwright_version=$(node -p 'require("@playwright/test/package.json").version')
cd "$consumer"
cat > package.json <<EOF
{
  "name": "miden-next-consumer",
  "private": true,
  "type": "module",
  "dependencies": {
    "@miden-sdk/miden-sdk": "file:./miden-sdk.tgz",
    "@playwright/test": "$playwright_version",
    "next": "$next_version",
    "react": "19.1.1",
    "react-dom": "19.1.1"
  }
}
EOF

cat > next.config.mjs <<'EOF'
export default {
  // Strict Mode runs effects twice in dev, and the thread pool starts only once.
  reactStrictMode: false,
  async headers() {
    return [
      {
        source: "/(.*)",
        headers: [
          { key: "Cross-Origin-Opener-Policy", value: "same-origin" },
          { key: "Cross-Origin-Embedder-Policy", value: "require-corp" },
        ],
      },
    ];
  },
};
EOF

mkdir -p app/mt
cat > app/layout.jsx <<'EOF'
export default function Layout({ children }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
EOF

cat > app/page.jsx <<'EOF'
"use client";
import { useEffect, useState } from "react";
import { MidenClient } from "@miden-sdk/miden-sdk/lazy";

async function run() {
  const client = await MidenClient.createMock();
  const summary = await client.sync();
  client.terminate();
  return `synced ${summary.blockNum()}`;
}

export default function Page() {
  const [status, setStatus] = useState("running");
  useEffect(() => {
    run().then(setStatus, (error) => setStatus(`error: ${error}`));
  }, []);
  return <pre id="status">{status}</pre>;
}
EOF

cat > app/mt/page.jsx <<'EOF'
"use client";
import { useEffect, useState } from "react";

async function run() {
  // The /mt glue reads `self` when it loads, so it must stay out of prerendering.
  const { MidenClient, initThreadPool, mtProbeAsync } = await import(
    "@miden-sdk/miden-sdk/mt/lazy"
  );
  await MidenClient.ready();
  await initThreadPool(2);
  const probe = await mtProbeAsync();
  const client = await MidenClient.createMock();
  const summary = await client.sync();
  client.terminate();
  return `synced ${summary.blockNum()} ${probe}`;
}

export default function Page() {
  const [status, setStatus] = useState("running");
  useEffect(() => {
    run().then(setStatus, (error) => setStatus(`error: ${error}`));
  }, []);
  return <pre id="status">{status}</pre>;
}
EOF

pnpm install --no-frozen-lockfile
export NEXT_TELEMETRY_DISABLED=1

# A worker cycle in the SDK hangs this build instead of failing it.
timeout 180 ./node_modules/.bin/next build --turbopack

for mode in start dev; do
  # Call next through node so that $! is the server, not a shell wrapper.
  node node_modules/next/dist/bin/next "$mode" -H 127.0.0.1 -p 4174 > next.log 2>&1 &
  next_pid=$!
  curl -fsS --retry 20 --retry-connrefused --retry-delay 1 --max-time 30 \
    -o /dev/null http://127.0.0.1:4174/
  node check.mjs http://127.0.0.1:4174 "$mode"
  kill "$next_pid"
  wait "$next_pid" 2>/dev/null || true
  next_pid=
done
