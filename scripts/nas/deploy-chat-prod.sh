#!/usr/bin/env bash
set -Eeuo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
if [[ $here == */scripts/nas ]]; then
  repo="${here%/scripts/nas}"
  export CHAT_DEPLOY_ROOT="${CHAT_DEPLOY_ROOT:-${repo%/*}}"
else
  export CHAT_DEPLOY_ROOT="${CHAT_DEPLOY_ROOT:-$here}"
  repo="$CHAT_DEPLOY_ROOT/chat-api-nest"
fi

# The repository script owns origin checks, preflight, cutover and rollback.
target="$repo/scripts/deploy-prod.sh"
[[ -f $target ]] || { printf 'Missing repository deployment script: %s\n' "$target" >&2; exit 1; }
exec bash "$target" "$@"
