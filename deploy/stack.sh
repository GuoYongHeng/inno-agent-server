#!/usr/bin/env bash
# 拉起多 worker 动态副本栈（registry 模式）。停止用:deploy/stack.sh down
set -euo pipefail
cd "$(dirname "$0")/.."

if [[ "${1:-up}" == "down" ]]; then
	exec docker compose -f deploy/docker-compose.yml -f deploy/docker-compose.registry.yml down
fi

exec docker compose -f deploy/docker-compose.yml -f deploy/docker-compose.registry.yml up -d "$@"
