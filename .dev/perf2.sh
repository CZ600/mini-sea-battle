#!/usr/bin/env bash
# 真实帧耗时测量（同步渲染，不走虚拟时钟），取多帧的最小值 / 中位数。
# 无头浏览器和桌面合成器会偶发抢占 GPU，单帧的均值不可靠；最小值最接近
# 这帧真正的 GPU 耗时。
#   用法: perf2.sh "<URL 参数>" 宽 高 [帧数=40]
Q="$1"; W="${2:-1920}"; H="${3:-1080}"; N="${4:-40}"
PROF="$(mktemp -d "${TEMP:-/tmp}/wow-visuals-chrome.XXXXXX")"
CH="/c/Program Files/Google/Chrome/Application/chrome.exe"
"$CH" --headless=new --disable-gpu-sandbox --no-first-run --hide-scrollbars \
  --force-device-scale-factor=1 --user-data-dir="$(cygpath -w "$PROF")" \
  --window-size="$W,$((H+140))" --timeout=90000 --dump-dom \
  "http://127.0.0.1:5199/dev-preview/index.html?perf=1&hud=0&frames=$N&$Q" 2>/dev/null \
  | tr '\n' ' ' | grep -o 'STATS {.*</pre>' | sed 's#</pre>##' | sed 's/&quot;/"/g' \
  | python -c "
import sys, json, statistics
n = $N
s = json.loads(sys.stdin.read().split('STATS ', 1)[1])
w = s.get('frameMsWarm') or s['frameMsAll'][n:]
w.sort()
print('%-3s scale %.2f calls %4d tris %7d | min %6.2f  p25 %6.2f  median %6.2f  max %6.2f ms' % (
    s['tier'], s['scale'], s['calls'], s['triangles'], w[0], w[len(w) // 4], statistics.median(w), w[-1]))
"
rm -rf "$PROF"
