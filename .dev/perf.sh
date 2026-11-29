#!/usr/bin/env bash
# 真实帧耗时测量（同步渲染，不走虚拟时钟）。
#   用法: perf.sh "<URL 参数>" 宽 高
Q="$1"; W="${2:-1920}"; H="${3:-1080}"
PROF="$(mktemp -d "${TEMP:-/tmp}/wow-visuals-chrome.XXXXXX")"
CH="/c/Program Files/Google/Chrome/Application/chrome.exe"
"$CH" --headless=new --disable-gpu-sandbox --no-first-run --hide-scrollbars \
  --force-device-scale-factor=1 --user-data-dir="$(cygpath -w "$PROF")" \
  --window-size="$W,$((H+140))" --timeout=60000 --dump-dom \
  "http://127.0.0.1:5199/dev-preview/index.html?perf=1&hud=0&frames=12&$Q" 2>/dev/null \
  | tr '\n' ' ' | grep -o 'STATS {.*</pre>' | sed 's#</pre>##' | sed 's/&quot;/"/g'
rm -rf "$PROF"
