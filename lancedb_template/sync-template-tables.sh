#!/usr/bin/env bash
# 将模板库的 tools.lance / skills.lance 覆盖到 groups 下所有 Agent 的 memory.lance。
# 用法：bash lancedb_template/sync-template-tables.sh [--dry-run]
set -euo pipefail

ROOT="${RCLAW_ROOT:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
SRC="$ROOT/lancedb_template/memory.lance"
GROUPS_DIR="$ROOT/groups"
DRY_RUN=0
[ "${1:-}" = "--dry-run" ] && DRY_RUN=1

for t in tools.lance skills.lance; do
  [ -d "$SRC/$t" ] || { echo "缺少模板表: $SRC/$t"; exit 1; }
done
[ -d "$GROUPS_DIR" ] || { echo "找不到 groups: $GROUPS_DIR"; exit 1; }

STAMP="$(date +%Y%m%d-%H%M%S)"
BACKUP="$ROOT/backups/template-tables-$STAMP"
COUNT=0

for db in "$GROUPS_DIR"/*/memory.lance; do
  [ -d "$db" ] || continue
  AGENT="$(basename "$(dirname "$db")")"
  echo "== $AGENT"

  for t in tools.lance skills.lance; do
    if [ "$DRY_RUN" = 1 ]; then
      echo "  将替换: $db/$t"
      continue
    fi

    mkdir -p "$BACKUP/$AGENT"
    [ -d "$db/$t" ] && cp -a "$db/$t" "$BACKUP/$AGENT/$t"

    TMP="$db/.$t.sync.$$"
    OLD="$db/.$t.old.$$"
    rm -rf "$TMP" "$OLD"
    cp -a "$SRC/$t" "$TMP"

    if [ -d "$db/$t" ]; then
      mv "$db/$t" "$OLD"
    fi
    mv "$TMP" "$db/$t"
    rm -rf "$OLD"

    echo "  已替换 $t"
  done

  COUNT=$((COUNT + 1))
done

if [ "$DRY_RUN" = 1 ]; then
  echo "dry-run 完成，共 $COUNT 个 Agent"
else
  echo "完成，共 $COUNT 个 Agent"
  echo "旧表已备份到: $BACKUP"
fi
