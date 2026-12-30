#!/usr/bin/env bash
set -Eeuo pipefail

main() {
  repo="${CHAT_DEPLOY_ROOT:-/volume1/www/_System}/chat-api-nest"
  env_file="${CHAT_API_ENV_FILE:-$repo/.env}"
  network="${CHAT_DOCKER_NETWORK:-teddy-infra}"
  port="${CHAT_HOST_PORT:-3044}"
  image="${CHAT_API_IMAGE:-chat-api-nest:latest}"
  name="${CHAT_API_CONTAINER:-teddy-chat-api}"
  timeout="${CHAT_HEALTH_TIMEOUT_SECONDS:-180}"
  previous="$name.previous"
  candidate_name="$name.candidate"
  dry=false

  usage() {
    printf '%s\n' \
      'Usage: bash scripts/deploy-prod.sh [--dry-run]' \
      'Deploy only Chat on the NAS; PostgreSQL, Redis, Auth and volumes are never removed.' \
      'CHAT_DEPLOY_ROOT              /volume1/www/_System' \
      'CHAT_API_ENV_FILE            <repo>/.env (Docker env-file syntax; never sourced)' \
      'CHAT_DOCKER_NETWORK          teddy-infra' \
      'CHAT_HOST_PORT               3044 (127.0.0.1 only)' \
      'CHAT_API_IMAGE               chat-api-nest:latest' \
      'CHAT_API_CONTAINER           teddy-chat-api' \
      'CHAT_HEALTH_TIMEOUT_SECONDS  180' \
      'Provision production .env and back up the Chat DB before running.' \
      'Rollback restores the previous container, not database state.'
  }
  die() { printf '%s\n' "$*" >&2; exit 1; }
  (( $# <= 1 )) || { usage >&2; return 2; }
  case "${1-}" in
    '') (( $# == 0 )) || { usage >&2; return 2; } ;;
    --dry-run) dry=true ;;
    --help|-h) usage; return 0 ;;
    *) usage >&2; return 2 ;;
  esac

  [[ $port =~ ^[1-9][0-9]{0,4}$ ]] && (( port <= 65535 )) || die 'Invalid CHAT_HOST_PORT'
  [[ $timeout =~ ^[1-9][0-9]{0,3}$ ]] && (( timeout <= 3600 )) || die 'Invalid CHAT_HEALTH_TIMEOUT_SECONDS'
  [[ $name =~ ^[a-zA-Z0-9][a-zA-Z0-9_.-]*$ ]] || die 'Invalid CHAT_API_CONTAINER'
  [[ $network =~ ^[a-zA-Z0-9][a-zA-Z0-9_.-]*$ ]] || die 'Invalid CHAT_DOCKER_NETWORK'
  [[ $image =~ ^[a-zA-Z0-9][a-zA-Z0-9_./:@-]*$ ]] || die 'Invalid CHAT_API_IMAGE'
  [[ -e $repo/.git && -f $repo/Dockerfile ]] || die "Expected a Chat checkout at $repo"
  [[ -f $env_file && -r $env_file ]] || die "Provision production env file: $env_file"

  if "$dry"; then
    printf '%s\n' \
      "DRY RUN: verify clean main, origin and Docker network $network at $repo" \
      "Pull origin main with --ff-only and build $image from tracked HEAD" \
      "Offline validate --env-file $env_file; no secrets are printed" \
      "Keep $name as $previous until replacement is healthy" \
      "Start $name on $network at 127.0.0.1:$port:3044" \
      "Check http://127.0.0.1:$port/api/health (timeout ${timeout}s)" \
      'On failure restore the prior container state; never undo database data'
    return 0
  fi

  command -v git >/dev/null || die 'git is required'
  command -v docker >/dev/null || die 'docker is required'
  command -v curl >/dev/null || die 'curl is required'
  lock=$(git -C "$repo" rev-parse --git-path chat-deploy.lock)
  [[ $lock == /* ]] || lock="$repo/$lock"
  mkdir "$lock" || die "Deployment lock exists or cannot be created: $lock"

  old='' candidate='' was_running=false committed=false cutover=false
  finish() {
    local rc=$? restored=true
    trap - EXIT
    trap '' INT TERM HUP
    set +e
    if ! "$committed"; then
      if [[ -n $candidate ]]; then docker rm -f "$candidate" >/dev/null || restored=false; fi
      if "$cutover" && [[ -n $old ]]; then
        if [[ $(docker inspect -f '{{.Name}}' "$old") != "/$name" ]]; then
          docker rename "$old" "$name" || restored=false
        fi
        if "$was_running"; then docker start "$old" >/dev/null || restored=false; fi
      fi
      "$restored" || printf 'Manual container recovery needed: old=%s candidate=%s. No DB rollback attempted.\n' "$old" "$candidate" >&2
    fi
    rmdir "$lock"
    exit "$rc"
  }
  trap finish EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM HUP

  docker info >/dev/null
  docker network inspect "$network" >/dev/null
  [[ $(git -C "$repo" symbolic-ref --short HEAD) == main ]] || die 'Expected main branch'
  [[ -z $(git -C "$repo" status --porcelain --untracked-files=no) ]] || die 'Refusing to deploy modified tracked files'
  origin=$(git -C "$repo" remote get-url origin)
  case "$origin" in
    https://github.com/lafamila/chat-api-nest.git|git@github.com:lafamila/chat-api-nest.git) ;;
    *) die 'Unexpected Chat origin; configure the intended GitHub repository' ;;
  esac
  git -C "$repo" pull --ff-only origin main
  git -C "$repo" cat-file -e HEAD:scripts/validate-production-env.mjs
  git -C "$repo" archive HEAD | docker build -t "$image" -

  docker run --rm --network none --env-file "$env_file" \
    -e NODE_ENV=production -e HOST=0.0.0.0 -e PORT=3044 \
    --entrypoint node "$image" scripts/validate-production-env.mjs

  lookup() { docker ps -aq --no-trunc --filter "name=^/${1//./\\.}$"; }
  [[ -z $(lookup "$previous") ]] || die "Inspect existing $previous before retrying"
  [[ -z $(lookup "$candidate_name") ]] || die "Inspect existing $candidate_name before retrying"
  old=$(lookup "$name")
  if [[ -n $old ]]; then
    owner=$(docker inspect -f '{{index .Config.Labels "xyz.lafamila.service"}}' "$old")
    prior_image=$(docker inspect -f '{{.Config.Image}}' "$old")
    if [[ $owner != chat && $prior_image != chat-api-nest && $prior_image != chat-api-nest:* && $prior_image != "$image" ]]; then
      die "Refusing to replace unrecognized container $name"
    fi
    was_running=$(docker inspect -f '{{.State.Running}}' "$old")
  fi

  candidate=$(docker create --name "$candidate_name" --label xyz.lafamila.service=chat \
    --network "$network" --restart unless-stopped --env-file "$env_file" \
    -e NODE_ENV=production -e HOST=0.0.0.0 -e PORT=3044 \
    -p "127.0.0.1:$port:3044" "$image")
  cutover=true
  if [[ -n $old ]]; then
    if "$was_running"; then docker stop "$old" >/dev/null; fi
    docker rename "$old" "$previous"
  fi
  docker rename "$candidate" "$name"
  docker start "$candidate" >/dev/null

  deadline=$((SECONDS + timeout))
  while (( SECONDS < deadline )); do
    [[ $(docker inspect -f '{{.State.Running}}' "$candidate") == true ]] || die 'Chat exited before readiness'
    if curl --noproxy '*' -fsS --max-time 2 "http://127.0.0.1:$port/api/health" 2>/dev/null |
      docker exec -i "$candidate" node -e '
        try { const h = JSON.parse(require("fs").readFileSync(0)); process.exitCode = +(h.ok !== true || h.service !== "chat-api-nest"); }
        catch { process.exitCode = 1; }
      '; then
      committed=true
      if [[ -n $old ]] && ! docker rm "$old" >/dev/null; then
        printf 'Chat is ready; inspect retained previous container %s\n' "$old" >&2
      fi
      printf 'Chat ready at 127.0.0.1:%s\n' "$port"
      return 0
    fi
    sleep 1
  done
  die 'Timed out waiting for Chat /api/health'
}

# Parse the complete implementation before git pull can replace this file.
main "$@"; exit $?
