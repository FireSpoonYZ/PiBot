#!/bin/sh
set -eu

AGY_BIN="/usr/local/bin/agy"
export PIBOT_AGY_BIN="$AGY_BIN" PIBOT_AGY_AUTO_UPDATE=false
if [ -f "$AGY_BIN" ] && [ -x "$AGY_BIN" ] \
  && awk '$2 == "/usr/local/bin/agy" { ro = ($4 ~ /(^|,)ro(,|$)/) } END { exit !ro }' /proc/self/mounts 2>/dev/null; then
  unset PIBOT_INTERNAL_DOCKER_AGY_UNAVAILABLE
else
  export PIBOT_INTERNAL_DOCKER_AGY_UNAVAILABLE=1
fi

[ -x /opt/pibot-mijia/bin/python ] || node /app/scripts/install-mijia.mjs --target /opt/pibot-mijia --background || true
exec node /app/center-server/cli.js
