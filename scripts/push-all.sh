#!/usr/bin/env bash
set -euo pipefail

usage() {
  printf 'Usage: %s [--dry-run | --status | --commit "Commit message"]\n' "${0##*/}"
  printf 'Push the checked-out branch in yalla-backend, YallaJourney, and yalla-ops to its same-named branch on origin.\n'
  printf 'Only committed changes are pushed by default. Use --dry-run to preview the pushes.\n'
  printf 'Use --status to compare with origin, or --commit to review and approve staging before pushing.\n'
}

push_options=()
case "${1:-}" in
  ''|--dry-run|--status|-h|--help)
    if (( $# > 1 )); then usage >&2; exit 2; fi
    ;;
  --commit)
    if (( $# != 2 )) || [[ ! $2 =~ [^[:space:]] ]]; then usage >&2; exit 2; fi
    ;;
  *) usage >&2; exit 2 ;;
esac
mode=${1:-}
case "$mode" in
  --dry-run) push_options+=(--dry-run) ;;
  -h|--help) usage; exit 0 ;;
esac

workspace=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd -P)
repos=(yalla-backend YallaJourney yalla-ops)
branches=()

for repo in "${repos[@]}"; do
  path="$workspace/$repo"
  if ! git -C "$path" remote get-url --push origin >/dev/null; then
    printf '%s: Git repository with an origin remote is required.\n' "$repo" >&2
    exit 1
  fi
  if ! branch=$(git -C "$path" symbolic-ref --quiet --short HEAD) ||
     ! git -C "$path" rev-parse --verify --quiet "refs/heads/$branch" >/dev/null; then
    printf '%s: Check out a branch with at least one commit.\n' "$repo" >&2
    exit 1
  fi
  branches+=("$branch")

  if [[ $mode != --status && $mode != --commit && -n $(git -C "$path" status --porcelain --untracked-files=normal) ]]; then
    printf '%s: Local changes or untracked files will be excluded.\n' "$repo" >&2
  fi
done

show_changes() {
  printf '\n%s (%s)\n' "${repos[$1]}" "${branches[$1]}"
  git -C "$workspace/${repos[$1]}" status --short --untracked-files=all
}

if [[ $mode == --status ]]; then
  for index in "${!repos[@]}"; do
    show_changes "$index"
    path="$workspace/${repos[index]}"
    ref="refs/heads/${branches[index]}"
    remote_tip=$(git -C "$path" ls-remote --heads origin "$ref")
    if [[ -z $remote_tip ]]; then
      printf 'Ahead: n/a | Behind: n/a (no matching branch on origin)\n'
      continue
    fi
    remote_tip=${remote_tip%%$'\t'*}
    if ! git -C "$path" cat-file -e "$remote_tip^{commit}" 2>/dev/null; then
      git -C "$path" fetch --no-tags origin "$ref"
      remote_tip=$(git -C "$path" rev-parse FETCH_HEAD)
    fi
    counts=$(git -C "$path" rev-list --left-right --count "HEAD...$remote_tip")
    read -r ahead behind <<< "$counts"
    printf 'Ahead: %s | Behind: %s\n' "$ahead" "$behind"
  done
  exit 0
fi

scan_path() (
  shopt -s nocasematch
  case "/$1" in
    */backup/*|*/backups/*|*/.backup/*|*.bak|*.bak.*|*.backup|*.orig|*.swp|*~|*/.DS_Store|\
    */__pycache__/*|*/.cache/*|*/.pytest_cache/*|*/node_modules/*|\
    /Library/*|/Temp/*|/Obj/*|/Logs/*|/Build/*|/Builds/*|/dist/*|/output/*|/coverage/*|\
    *.pyc|*.apk|*.aab|*.ipa|*.xcarchive/*|*.unitypackage|*.tsbuildinfo)
      printf 'Blocked backup, cache, or build artifact: %q\n' "$1" >&2
      exit 1 ;;
    */.env.example|*/.env.sample|*/.env.template) ;;
    */.env|*/.env.*|*/.aws/credentials|*/.netrc|*/id_rsa|*/id_ed25519|\
    *.key|*.p12|*.pfx|*.p8|*.jks|*.keystore)
      printf 'Blocked sensitive file: %q\n' "$1" >&2
      exit 1 ;;
  esac
)

secret_pattern='-----BEGIN ([A-Z0-9]+ )*PRIVATE KEY-----|(AKIA|ASIA)[A-Z0-9]{16}|gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,}|xox[baprs]-[A-Za-z0-9-]{10,}|sk-(proj-|live-)?[A-Za-z0-9_-]{20,}'

scan_content() {
  local file=$1 label=$2 result
  if LC_ALL=C grep -IE -- "$secret_pattern" "$file" >/dev/null; then
    printf 'Potential credential in %q. Review the file before committing.\n' "$label" >&2
    return 1
  else
    result=$?
    if (( result != 1 )); then
      printf 'Could not check contents of %q.\n' "$label" >&2
      return 1
    fi
  fi
}

is_image_or_binary_asset() (
  shopt -s nocasematch
  case "$1" in
    *.png|*.jpg|*.jpeg|*.gif|*.webp|*.svg|*.ico|*.heic|*.tif|*.tiff|*.bmp|*.avif|*.tga|*.psd|\
    *.dds|*.exr|*.pdf|*.zip|*.gz|*.dll|*.so|*.dylib|*.exe|*.mp3|*.wav|*.ogg|*.mp4|*.mov) return 0 ;;
    *) return 1 ;;
  esac
)

scan_changes() {
  local path=$1 source=$2 file
  if [[ $source == index ]]; then
    git -C "$path" diff --cached --no-renames --name-only --diff-filter=ACMRT -z > "$scan_list"
  else
    git -C "$path" diff HEAD --no-renames --name-only --diff-filter=ACMRT -z > "$scan_list"
    git -C "$path" ls-files --others --exclude-standard -z >> "$scan_list"
  fi
  while IFS= read -r -d '' file; do
    if [[ $source == worktree && ! -e $path/$file && ! -L $path/$file ]]; then continue; fi
    scan_path "$file"
    if is_image_or_binary_asset "$file"; then continue; fi

    if [[ $source == index ]]; then
      git -C "$path" cat-file blob ":$file" > "$scan_blob"
      scan_content "$scan_blob" "$file"
    elif [[ -f $path/$file && ! -L $path/$file ]]; then
      scan_content "$path/$file" "$file"
    fi
  done < "$scan_list"
}

check_commit_state() {
  local path=$1 expected_branch=$2 state git_path
  if [[ $(git -C "$path" symbolic-ref --quiet --short HEAD) != "$expected_branch" ]]; then
    printf '%s: The checked-out branch changed.\n' "$path" >&2
    return 1
  fi
  for state in MERGE_HEAD CHERRY_PICK_HEAD REVERT_HEAD rebase-apply rebase-merge sequencer; do
    git_path=$(cd -- "$path" && git rev-parse --git-path "$state")
    if (cd -- "$path" && [[ -e $git_path ]]); then
      printf '%s: Finish the existing Git operation before using --commit.\n' "$path" >&2
      return 1
    fi
  done
}

if [[ $mode == --commit ]]; then
  scan_dir=$(mktemp -d)
  trap 'rm -f -- "$scan_list" "$scan_blob"; rmdir -- "$scan_dir"' EXIT
  scan_list="$scan_dir/paths"
  scan_blob="$scan_dir/blob"

  for index in "${!repos[@]}"; do show_changes "$index"; done
  for index in "${!repos[@]}"; do
    path="$workspace/${repos[index]}"
    check_commit_state "$path" "${branches[index]}"
    scan_changes "$path" index
    scan_changes "$path" worktree
  done

  printf '\nStage and commit the listed changes, then push all three branches? [y/N] '
  if ! IFS= read -r approval || [[ $approval != y && $approval != Y && $approval != yes && $approval != YES ]]; then
    printf 'Cancelled.\n'
    exit 0
  fi

  for index in "${!repos[@]}"; do
    path="$workspace/${repos[index]}"
    check_commit_state "$path" "${branches[index]}"
    git -C "$path" add -A
    scan_changes "$path" index
  done
  for index in "${!repos[@]}"; do
    path="$workspace/${repos[index]}"
    check_commit_state "$path" "${branches[index]}"
    if git -C "$path" diff --cached --quiet; then
      printf '%s: No changes to commit.\n' "${repos[index]}"
    else
      git -C "$path" commit -m "$2"
    fi
  done
fi

failed=()
for index in "${!repos[@]}"; do
  repo=${repos[index]}
  branch=${branches[index]}
  printf '\n%s: %s -> origin/%s\n' "$repo" "$branch" "$branch"
  if ! git -C "$workspace/$repo" push "${push_options[@]+${push_options[@]}}" origin "refs/heads/$branch:refs/heads/$branch"; then
    failed+=("$repo")
  fi
done

if (( ${#failed[@]} )); then
  printf '\nPush failed for: %s\n' "${failed[*]}" >&2
  exit 1
fi
