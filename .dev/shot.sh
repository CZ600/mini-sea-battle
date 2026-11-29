#!/usr/bin/env bash
# 无头浏览器截图 + 读取预览页统计。
#   用法: shot.sh <名字> "<URL 参数>" [宽,高] [页面] [虚拟时钟预算ms]
#   输出: .dev/shots/<名字>.png，并打印页面里的 STATS 行
#   每次用全新的浏览器配置目录，杜绝模块缓存。
NAME="$1"; Q="$2"; SIZE="${3:-1600,900}"; PAGE="${4:-index.html}"; BUDGET="${5:-40000}"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
OUT="$ROOT/.dev/shots/$NAME.png"
PROF="$(mktemp -d "${TEMP:-/tmp}/wow-visuals-chrome.XXXXXX")"
mkdir -p "$ROOT/.dev/shots"
CH="/c/Program Files/Google/Chrome/Application/chrome.exe"
[ -f "$CH" ] || CH="/c/Program Files (x86)/Google/Chrome/Application/chrome.exe"
[ -f "$CH" ] || CH="/c/Program Files (x86)/Microsoft/Edge/Application/msedge.exe"
rm -f "$OUT"
"$CH" --headless=new --disable-gpu-sandbox --no-first-run --hide-scrollbars \
  --force-device-scale-factor=1 --user-data-dir="$(cygpath -w "$PROF")" \
  --window-size="$SIZE" --virtual-time-budget="$BUDGET" \
  --screenshot="$(cygpath -w "$OUT")" --dump-dom \
  "http://127.0.0.1:5199/dev-preview/$PAGE?$Q" 2>/dev/null \
  | tr '\n' ' ' | grep -o 'STATS {.*</pre>' | sed 's#</pre>##' | head -c 2500
echo
[ -f "$OUT" ] && echo "saved: $OUT ($(stat -c %s "$OUT") bytes)" || echo "NO SCREENSHOT"
rm -rf "$PROF"
