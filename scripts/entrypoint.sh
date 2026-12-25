#!/bin/sh
set -eu

mkdir -p "${DIGITALMATE_WORKSPACE:-/data/state}/adapter" "${DIGITALMATE_WORKSPACE:-/data/state}/hyperbot"
exec node /opt/adapter/dist/src/index.js
