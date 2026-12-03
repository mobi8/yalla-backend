#!/usr/bin/env bash
set -u

cd -- "$(dirname -- "${BASH_SOURCE[0]}")" || exit 1
log_file=$(mktemp "${TMPDIR:-/tmp}/yalla-deploy-dev.XXXXXX") || exit 1

printf 'DEV 전체 배포를 시작합니다 (yalla-dev / ap-south-1).\n'
python3 -u scripts/deploy.py \
    --environment dev \
    --profile yalla-dev \
    --region ap-south-1 \
    --preserve-dev-bots 2>&1 | tee "$log_file"
statuses=("${PIPESTATUS[@]}")

if (( statuses[0] != 0 )); then
    printf '\nDEV 배포 실패 (종료 코드 %s). 전체 로그 %s\n' "${statuses[0]}" "$log_file" >&2
    exit "${statuses[0]}"
fi

if (( statuses[1] != 0 )); then
    printf '\nDEV 배포는 완료됐으나 로그 기록에 실패했습니다. 로그 경로 %s\n' "$log_file" >&2
    exit "${statuses[1]}"
fi

printf '\nDEV 전체 배포 성공.\n'
rm -f -- "$log_file"
