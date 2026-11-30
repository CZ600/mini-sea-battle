#!/usr/bin/env bash
# 读一个预览页在无头浏览器里的控制台（着色器编译失败、运行时异常都只能从这里看）。
#   用法: console.sh "<URL 参数>" [页面] [虚拟时钟预算ms]
Q="$1"; PAGE="${2:-index.html}"; BUDGET="${3:-20000}"
PROF="$(mktemp -d "${TEMP:-/tmp}/wow-visuals-chrome.XXXXXX")"
CH="/c/Program Files/Google/Chrome/Application/chrome.exe"
[ -f "$CH" ] || CH="/c/Program Files (x86)/Google/Chrome/Application/chrome.exe"
[ -f "$CH" ] || CH="/c/Program Files (x86)/Microsoft/Edge/Application/msedge.exe"
"$CH" --headless=new --disable-gpu-sandbox --no-first-run --enable-logging=stderr --v=0 \
  --user-data-dir="$(cygpath -w "$PROF")" --window-size=1200,700 --virtual-time-budget="$BUDGET" --dump-dom \
  "http://127.0.0.1:5199/dev-preview/$PAGE?$Q" 2> "$PROF/console.log" | tr '\n' ' ' > "$PROF/dom.html"
rm -rf "$PROF/Default" 2>/dev/null
grep -a 'CONSOLE' "$PROF/console.log" | perl -CS -pe 's/^.*CONSOLE\(\d+\)\] //; s/, source: http:\/\/127\.0\.0\.1:5199//; $_=substr($_,0,700)."\n"' | sort | uniq -c | sort -rn | head -12
grep -ao 'STATS {[^<]*' "$PROF/dom.html" | head -c 1500
echo
rm -rf "$PROF"
