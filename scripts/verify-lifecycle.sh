#!/bin/sh
set -eu
: "${HYPERBOT_TEST_ROOT:?Set an absolute path to the built Hyperbot checkout}"
pnpm build
node --test scripts/verify-storage-lock.mjs dist/test/st/background.test.js \
  dist/test/e2e/wal-durability-sigterm.test.js dist/test/e2e/reconcile-interrupted-e2e.test.js
node scripts/benchmark-cold-start.mjs
cd "$HYPERBOT_TEST_ROOT"
node --test --test-concurrency=1 tests/conversation-schedules.test.mjs tests/schedule-lifecycle.test.mjs
