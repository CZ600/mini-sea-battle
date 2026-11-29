#!/usr/bin/env bash
# 交错 A/B 帧耗时：.dev/ab.sh "<URL 参数，不含 ab>" 宽 高 ab参数
#   例: ab.sh "ship=destroyer&q=high" 1920 1080 ab=water      → 海面的开销
#       ab.sh "ship=destroyer" 1920 1080 abq=high,low         → 两档画质的耗时
Q="$1"; W="${2:-1920}"; H="${3:-1080}"; AB="${4:-ab=water}"
PROF="$(mktemp -d "${TEMP:-/tmp}/wow-visuals-chrome.XXXXXX")"
CH="/c/Program Files/Google/Chrome/Application/chrome.exe"
"$CH" --headless=new --disable-gpu-sandbox --no-first-run --hide-scrollbars \
  --force-device-scale-factor=1 --user-data-dir="$(cygpath -w "$PROF")" \
  --window-size="$W,$((H+140))" --timeout=90000 --dump-dom \
  "http://127.0.0.1:5199/dev-preview/index.html?perf=1&hud=0&frames=40&$AB&$Q" 2>/dev/null \
  | tr '\n' ' ' | grep -o 'STATS {.*</pre>' | sed 's#</pre>##' | sed 's/&quot;/"/g' \
  | python -c "
import sys, json
s = json.loads(sys.stdin.read().split('STATS ', 1)[1])
ab = s['ab']
if 'on' in ab:
    print('%-8s on: min %6.2f median %6.2f | off: min %6.2f median %6.2f | diff min %.2f' % ('', ab['on']['min'], ab['on']['median'], ab['off']['min'], ab['off']['median'], ab['on']['min'] - ab['off']['min']))
else:
    print('  '.join('%s: min %6.2f median %6.2f' % (k, v['min'], v['median']) for k, v in ab.items()))
"
rm -rf "$PROF"
