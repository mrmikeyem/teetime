#!/usr/bin/env bash
# Manual production deploy, run on the droplet. The steps (pull, npm ci,
# migrate, build, restart) live in /usr/local/bin/deploy-app, which is
# root-owned and runs as the unprivileged "deploy" user. CI runs it directly.
set -euo pipefail

case "$(id -un)" in
  deploy) exec /usr/local/bin/deploy-app teetimes ;;
  root)   exec runuser -l deploy -c "/usr/local/bin/deploy-app teetimes" ;;
  *)      echo "run this on the droplet as root or deploy" >&2; exit 1 ;;
esac
