#!/usr/bin/env bash
# Local preflight only. No CloudFormation changes, publishing or AWS credentials.
set -euo pipefail
cd "$(dirname "$0")/.."
export AWS_EC2_METADATA_DISABLED=true SAM_CLI_TELEMETRY=0 NO_COLOR=true
unset WEBIM_SIGNAL_URL WEBIM_ICE_SERVERS TRUNK_BUILD_DIST TURN_KEY_ID TURN_KEY_API_TOKEN
for tool in cargo trunk node npm sam cfn-lint python curl; do
  command -v "$tool" >/dev/null || { echo "Missing tool: $tool" >&2; exit 1; }
done
python -c "import yaml, playwright.sync_api"
if curl --silent --max-time 2 http://127.0.0.1:3000/ >/dev/null; then
  echo 'Stop the local server on port 3000 before running the preflight.' >&2
  exit 1
fi

node --test tests/*.test.mjs
cfn-lint -r us-east-1 -t infra/billing-alarm.yaml
(
  cd signaling
  npm ci --include=dev
  npm test
  sam validate --lint --region us-east-1
  npm_config_omit=dev sam build
  artifact=.aws-sam/build/Signaling
  test -f "$artifact/src/index.js"
  test ! -e "$artifact/local.js"
  for package in ws serve-handler; do
    test ! -e "$artifact/node_modules/$package"
  done
  node -e "import('./$artifact/src/index.js').then(m => require('node:assert').equal(typeof m.handler, 'function'))"
)
(
  cd frontend
  cargo fmt --check
  cargo test --locked
  trunk build --release --locked
)

# Use the freshly built frontend and the shared DynamoDB Local instance.
(cd signaling && HOST=127.0.0.1 exec node local.js) &
server=$!
trap 'kill "$server" 2>/dev/null || true; wait "$server" 2>/dev/null || true' EXIT
for _ in {1..60}; do
  kill -0 "$server" || exit 1
  if curl -fs http://127.0.0.1:3000/ >/dev/null; then break; fi
  sleep 0.25
done
curl -fsS http://127.0.0.1:3000/ >/dev/null
python tests/deployment.py
python tests/e2e.py
