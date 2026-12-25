#!/bin/sh
set -eu

mkdir -p "${DIGITALMATE_WORKSPACE:-/data/state}/adapter" "${DIGITALMATE_WORKSPACE:-/data/state}/hyperbot"

if [ -z "${HYPERBOT_START_COMMAND:-}" ]; then
  if [ -x "/usr/local/bin/hyperbot-entrypoint" ]; then
    export HYPERBOT_START_COMMAND="/usr/local/bin/hyperbot-entrypoint"
  elif [ -f "/opt/hyperbot/apps/server/dist/headless.js" ]; then
    export HYPERBOT_START_COMMAND="node /opt/hyperbot/apps/server/dist/headless.js serve"
  fi
fi

exec node /opt/adapter/dist/src/index.js
