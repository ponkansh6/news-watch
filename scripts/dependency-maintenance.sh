#!/usr/bin/env bash
set -Eeuo pipefail

PROJECT_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
readonly PROJECT_ROOT
APPROVED_REMOTE="git@github.com:ponkansh6/news-watch.git"
readonly APPROVED_REMOTE
BRANCH="master"
readonly BRANCH

log() {
  printf '[dependency-maintenance] %s\n' "$*"
}

fail() {
  log "ERROR: $*" >&2
  exit 1
}

command -v git >/dev/null || fail 'git is required'
command -v flock >/dev/null || fail 'flock is required'
command -v timeout >/dev/null || fail 'timeout is required'
umask 077
STATE_DIR="$PROJECT_ROOT/.dependency-maintenance"
WORK_ROOT="$STATE_DIR/work"
mkdir -p "$WORK_ROOT" "$STATE_DIR/pnpm-cache" "$STATE_DIR/pnpm-state" "$STATE_DIR/corepack"
readonly STATE_DIR WORK_ROOT

export PATH="${HOME:?}/.local/bin:${PATH}"
export GIT_SSH_COMMAND='ssh -o BatchMode=yes -o ConnectTimeout=20'
export GIT_TERMINAL_PROMPT=0
export CI=true
# Keep Vitest's parallel test workers from competing with the pre-push build
# and smoke-test lane on this memory-constrained host.
export VITEST_MAX_WORKERS=1
export COREPACK_HOME="$STATE_DIR/corepack"
command -v pnpm >/dev/null || fail 'pnpm is required'
command -v node >/dev/null || fail 'Node.js is required'

exec 9>"$STATE_DIR/dependency-maintenance.lock"
flock -n 9 || fail 'another maintenance run is already active'

WORK_DIR="$(mktemp -d "$WORK_ROOT/run.XXXXXX")"
readonly WORK_DIR
cleanup() {
  rm -rf -- "$WORK_DIR"
}
trap cleanup EXIT

log 'Creating an isolated checkout inside the repository directory'
git clone --quiet --single-branch --branch "$BRANCH" "$APPROVED_REMOTE" "$WORK_DIR/repo"
cd "$WORK_DIR/repo"
mkdir -p "$WORK_DIR/tmp"
export TMPDIR="$WORK_DIR/tmp"
export pnpm_config_cache_dir="$STATE_DIR/pnpm-cache"
export pnpm_config_state_dir="$STATE_DIR/pnpm-state"
FETCH_URL="$(git remote get-url origin)"
PUSH_URL="$(git remote get-url --push origin)"
[[ "$FETCH_URL" == "$APPROVED_REMOTE" && "$PUSH_URL" == "$APPROVED_REMOTE" ]] || \
  fail 'temporary clone fetch and push URLs must match the approved News Watch repository'

audit_report() {
  local report_file="$1"
  local exit_code="$2"
  node - "$report_file" "$exit_code" <<'NODE'
const fs = require('node:fs');
const [file, statusText] = process.argv.slice(2);
let report;
try {
  report = JSON.parse(fs.readFileSync(file, 'utf8'));
} catch {
  console.error('[dependency-maintenance] audit returned invalid JSON');
  process.exit(2);
}

const counts = report?.metadata?.vulnerabilities;
if (!counts || !['info', 'low', 'moderate', 'high', 'critical'].every((key) => Number.isInteger(counts[key]))) {
  console.error('[dependency-maintenance] audit JSON did not include vulnerability counts');
  process.exit(2);
}

const auditExit = Number(statusText);
const total = counts.info + counts.low + counts.moderate + counts.high + counts.critical;
if (![0, 1].includes(auditExit)) {
  console.error(`[dependency-maintenance] audit failed with exit code ${auditExit}`);
  process.exit(2);
}

console.log(`[dependency-maintenance] audit findings: ${total} total, ${counts.high} high, ${counts.critical} critical`);
NODE
}

run_audit() {
  local label="$1"
  local report_file="$WORK_DIR/audit-${label}.json"
  local exit_code=0
  log "Running $label dependency audit"
  timeout 30s pnpm audit --json >"$report_file" 2>/dev/null || exit_code=$?
  [[ "$exit_code" -eq 0 || "$exit_code" -eq 1 ]] || fail "$label audit failed or timed out (exit $exit_code)"
  audit_report "$report_file" "$exit_code" || fail "$label audit could not be verified"
}

run_audit before-upgrade

log 'Updating dependencies within the existing manifest ranges'
timeout 10m pnpm update --no-save

git diff --check || fail 'dependency update produced whitespace errors'
mapfile -t changed_files < <(git status --short --untracked-files=all | awk '{print $2}')
for file in "${changed_files[@]}"; do
  [[ "$file" == 'pnpm-lock.yaml' ]] || fail "unexpected update output: $file"
done

if [[ "${#changed_files[@]}" -eq 0 ]]; then
  log 'No compatible dependency updates are available'
  exit 0
fi

[[ -f pnpm-lock.yaml ]] || fail 'pnpm-lock.yaml is missing after update'
log 'Installing and preparing the updated dependency tree'
timeout 10m pnpm install --frozen-lockfile
HOOKS_PATH="$(git config --get core.hooksPath || true)"
[[ "$HOOKS_PATH" == '.husky/_' ]] || fail 'Husky hooks are not configured in the temporary clone'
[[ -x .husky/_/pre-commit && -x .husky/_/pre-push ]] || fail 'Husky Git hook shims are unavailable'
[[ -f .husky/pre-commit && -f .husky/pre-push ]] || fail 'project Git hooks are unavailable'

run_audit after-upgrade

log 'Running the repository security gate'
pnpm run security-check

git add -- pnpm-lock.yaml
if git diff --cached --quiet; then
  log 'No lockfile changes remain after installation'
  exit 0
fi

log 'Committing through the repository pre-commit hook'
git commit -m 'chore(deps): update compatible dependencies'

log 'Pushing through the repository pre-push checks'
if [[ -f "$PROJECT_ROOT/.env.local" ]]; then
  ln -s "$PROJECT_ROOT/.env.local" .env.local
fi
git push origin "HEAD:refs/heads/$BRANCH"
log 'Dependency update passed repository hooks and was pushed to origin/master'
