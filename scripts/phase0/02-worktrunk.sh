#!/usr/bin/env bash
# Phase 0 Probe #2: Worktrunk (wt) isolated config + non-default integration branch lifecycle
# Usage: ./scripts/phase0/02-worktrunk.sh
set -euo pipefail

if ! command -v wt >/dev/null 2>&1; then
  echo "[P0-02] BLOCKED: 'wt' (Worktrunk) is not installed."
  echo "Install with: brew install worktrunk"
  exit 2
fi

echo "[P0-02] wt version: $(wt --version)"
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/nudge-p0-wt.XXXXXX")"
trap 'rm -rf "$TMP_DIR"' EXIT

WT_CFG="$TMP_DIR/wt-automation.toml"
cat > "$WT_CFG" <<'TOML'
worktree-path = "{{ repo_path }}/../{{ repo }}.{{ branch | sanitize }}"

[list]
json-schema = 2
TOML
export WORKTRUNK_CONFIG_PATH="$WT_CFG"

REPO="$TMP_DIR/demo"
mkdir -p "$REPO/.config"
git -C "$REPO" init -b main >/dev/null
git -C "$REPO" config user.name "Nudge Probe"
git -C "$REPO" config user.email "probe@nudge.local"

cat > "$REPO/.gitignore" <<'GI'
.env
.nudge/
cache/
GI

cat > "$REPO/.worktreeinclude" <<'WI'
.env
cache/
WI

cat > "$REPO/.config/wt.toml" <<'WT'
[pre-start]
copy = "wt step copy-ignored"
WT

echo "hello" > "$REPO/README.md"
echo "SECRET=demo" > "$REPO/.env"
mkdir -p "$REPO/cache" && echo "cached" > "$REPO/cache/data.txt"
git -C "$REPO" add .
git -C "$REPO" commit -m "init" >/dev/null

INTEGRATION="nudge/demo/integration"
TASK_BRANCH="task/t1-demo"
DIRTY_BRANCH="task/t2-dirty"
git -C "$REPO" branch "$INTEGRATION" main

echo "[P0-02] 1) wt switch -c $TASK_BRANCH --base $INTEGRATION --yes"
(cd "$REPO" && wt switch -c "$TASK_BRANCH" --base "$INTEGRATION" --yes --no-cd >/dev/null)

echo "[P0-02] 2) wt list --format=json (Schema 2)"
LIST_JSON="$(cd "$REPO" && wt list --format=json)"
WT_PATH="$(python3 -c 'import json,sys; d=json.loads(sys.stdin.read()); items=d.get("items", d if isinstance(d,list) else []); print(next(((i.get("worktree") or {}).get("path", "") for i in items if i.get("branch")==sys.argv[1]), ""))' "$TASK_BRANCH" <<< "$LIST_JSON")"
echo "[P0-02] parsed worktree path: $WT_PATH"
test -n "$WT_PATH"
test -f "$WT_PATH/.env"
test -f "$WT_PATH/cache/data.txt"

echo "[P0-02] 3) wt step commit --yes"
echo "feature 1" > "$WT_PATH/feat.txt"
(cd "$WT_PATH" && wt step commit --yes </dev/null >/dev/null)

echo "[P0-02] 4) wt step rebase $INTEGRATION --yes"
(cd "$WT_PATH" && wt step rebase "$INTEGRATION" --yes >/dev/null)

echo "[P0-02] 5) wt merge $INTEGRATION --branch $TASK_BRANCH --yes --no-remove --no-hooks"
(cd "$REPO" && wt merge "$INTEGRATION" --branch "$TASK_BRANCH" --yes --no-remove --no-hooks </dev/null >/dev/null)
git -C "$REPO" show "$INTEGRATION:feat.txt" | grep -q "feature 1"

echo "[P0-02] 6) wt remove -D $TASK_BRANCH --yes"
(cd "$REPO" && wt remove -D --foreground "$TASK_BRANCH" --yes </dev/null >/dev/null)
if git -C "$REPO" show-ref --verify --quiet "refs/heads/$TASK_BRANCH"; then
  echo "[P0-02] FAIL: branch $TASK_BRANCH still exists after wt remove -D"
  exit 1
fi

echo "[P0-02] 7) dirty worktree cleanup: wt remove -f -D $DIRTY_BRANCH --yes"
(cd "$REPO" && wt switch -c "$DIRTY_BRANCH" --base "$INTEGRATION" --yes --no-cd >/dev/null)
DIRTY_JSON="$(cd "$REPO" && wt list --format=json)"
DIRTY_PATH="$(python3 -c 'import json,sys; d=json.loads(sys.stdin.read()); items=d.get("items", d if isinstance(d,list) else []); print(next(((i.get("worktree") or {}).get("path", "") for i in items if i.get("branch")==sys.argv[1]), ""))' "$DIRTY_BRANCH" <<< "$DIRTY_JSON")"
echo "dirty" > "$DIRTY_PATH/untracked.txt"
(cd "$REPO" && wt remove -f -D --foreground "$DIRTY_BRANCH" --yes </dev/null >/dev/null)
if git -C "$REPO" show-ref --verify --quiet "refs/heads/$DIRTY_BRANCH"; then
  echo "[P0-02] FAIL: dirty branch $DIRTY_BRANCH still exists after wt remove -f -D"
  exit 1
fi

echo "[P0-02] PASS — Worktrunk isolated config + non-default integration branch lifecycle verified"
