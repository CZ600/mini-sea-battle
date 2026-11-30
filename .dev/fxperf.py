# 真实帧耗时对照（perf=1 同步渲染 + 读回像素，不走虚拟时钟）。
#   用法: python fxperf.py "<标签>|<URL 参数>" ...
#   可选环境变量: W=1920 H=1080 FRAMES=60 REPEAT=3
# 每个场景跑 REPEAT 遍，各去掉前 10 帧（着色器编译 / 贴图上传的预热）后合并，
# 报告最小值、中位数 —— 无头浏览器偶发被抢占，最小值最接近真实的 GPU 耗时。
import sys, os, re, json, html, subprocess, tempfile, shutil, statistics
from concurrent.futures import ThreadPoolExecutor

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
CH = r'C:\Program Files\Google\Chrome\Application\chrome.exe'
if not os.path.exists(CH):
    CH = r'C:\Program Files (x86)\Google\Chrome\Application\chrome.exe'
if not os.path.exists(CH):
    CH = r'C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe'
W, H = os.environ.get('W', '1920'), os.environ.get('H', '1080')
FRAMES = os.environ.get('FRAMES', '60')
REPEAT = int(os.environ.get('REPEAT', '3'))


def run_once(query):
    prof = tempfile.mkdtemp(prefix='wow-perf-')
    url = 'http://127.0.0.1:5199/dev-preview/index.html?perf=1&hud=0&frames=%s&%s' % (FRAMES, query)
    cmd = [CH, '--headless=new', '--disable-gpu-sandbox', '--no-first-run', '--hide-scrollbars',
           '--force-device-scale-factor=1', '--user-data-dir=' + prof, '--window-size=%s,%s' % (W, int(H) + 140),
           '--timeout=120000', '--dump-dom', url]
    try:
        r = subprocess.run(cmd, capture_output=True, timeout=200)
        dom = r.stdout.decode('utf-8', 'replace')
    finally:
        shutil.rmtree(prof, ignore_errors=True)
    m = re.search(r'STATS (\{.*?\})</pre>', dom, re.S)
    if not m:
        return None
    return json.loads(html.unescape(m.group(1)))


def measure(item):
    label, query = item.split('|', 1)
    times = []
    calls = tris = None
    errs = 0
    for _ in range(REPEAT):
        s = run_once(query)
        if not s:
            continue
        times.extend((s.get('frameMsAll') or [])[10:])
        calls, tris, errs = s.get('calls'), s.get('triangles'), len(s.get('errors') or [])
    if not times:
        return '%-26s NO DATA' % label
    return '%-26s min %6.2f  p25 %6.2f  median %6.2f ms | calls %s tris %sk err %d' % (
        label, min(times), sorted(times)[len(times) // 4], statistics.median(times), calls, round((tris or 0) / 1000), errs)


def main():
    items = sys.argv[1:]
    with ThreadPoolExecutor(max_workers=1) as ex:      # 逐个跑：并行会互相抢 GPU
        for line in ex.map(measure, items):
            print(line)


main()
