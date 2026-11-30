# 批量截图 + 一行统计 + 拼成一张对比图。
#   用法: python fxbatch.py <输出拼图.png> "<标签>|<URL 参数>" ["<标签>|<URL 参数>" ...]
#         可选环境变量: SIZE=1280,720  BUDGET=40000  PAGE=index.html  JOBS=4
# 每张图存在 .dev/shots/<标签>.png；拼图里每格 800×450。
import sys, os, re, json, html, subprocess, tempfile, shutil
from concurrent.futures import ThreadPoolExecutor
from PIL import Image, ImageDraw

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SHOTS = os.path.join(ROOT, '.dev', 'shots')
CH = r'C:\Program Files\Google\Chrome\Application\chrome.exe'
if not os.path.exists(CH):
    CH = r'C:\Program Files (x86)\Google\Chrome\Application\chrome.exe'
if not os.path.exists(CH):
    CH = r'C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe'
SIZE = os.environ.get('SIZE', '1280,720')
BUDGET = os.environ.get('BUDGET', '40000')
PAGE = os.environ.get('PAGE', 'index.html')
JOBS = int(os.environ.get('JOBS', '4'))


def shot(item):
    label, query = item.split('|', 1)
    out = os.path.join(SHOTS, label + '.png')
    prof = tempfile.mkdtemp(prefix='wow-fx-')
    if os.path.exists(out):
        os.remove(out)
    url = 'http://127.0.0.1:5199/dev-preview/%s?%s' % (PAGE, query)
    cmd = [CH, '--headless=new', '--disable-gpu-sandbox', '--no-first-run', '--hide-scrollbars',
           '--force-device-scale-factor=1', '--user-data-dir=' + prof, '--window-size=' + SIZE,
           '--virtual-time-budget=' + BUDGET, '--screenshot=' + out, '--dump-dom', url]
    try:
        r = subprocess.run(cmd, capture_output=True, timeout=240)
        dom = r.stdout.decode('utf-8', 'replace')
        if 'STATS {' not in dom:
            # 偶发：截图那一次的 DOM 导出早于页面写统计。只读 DOM 再跑一次（预算放大）。
            cmd2 = [c for c in cmd if not c.startswith('--screenshot=')]
            cmd2[cmd2.index('--virtual-time-budget=' + BUDGET)] = '--virtual-time-budget=' + str(int(BUDGET) * 3)
            r2 = subprocess.run(cmd2, capture_output=True, timeout=240)
            dom = r2.stdout.decode('utf-8', 'replace')
    except Exception as ex:
        dom = ''
        print(label, 'FAILED', ex)
    finally:
        shutil.rmtree(prof, ignore_errors=True)
    m = re.search(r'STATS (\{.*?\})</pre>', dom, re.S)
    if not m:
        line = '%-22s %s  (no stats)' % (label, 'ok' if os.path.exists(out) else 'NO IMAGE')
        return label, line, []
    try:
        s = json.loads(html.unescape(m.group(1)))
    except Exception as ex:
        return label, '%-22s stats parse failed %s' % (label, ex), []
    errs = s.get('errors') or []
    fx = s.get('fx')
    hud = s.get('hud')
    line = '%-22s err=%d calls=%s tris=%sk gpu=%sms fx=%s bad=%s %s' % (
        label, len(errs), s.get('calls'), round((s.get('triangles') or 0) / 1000),
        s.get('frameMsGpuMean'), json.dumps(fx) if fx else '-', json.dumps(s.get('fxBad')) if s.get('fxBad') else '-',
        ('fps=%s hud=%s' % (s.get('fps'), json.dumps(hud))) if hud is not None or s.get('fps') is not None else '')
    return label, line, [re.sub(r'\s+', ' ', str(e))[:400] for e in errs[:3]]


def main():
    sheet_path = sys.argv[1]
    items = sys.argv[2:]
    os.makedirs(SHOTS, exist_ok=True)
    with ThreadPoolExecutor(max_workers=JOBS) as ex:
        results = list(ex.map(shot, items))
    for label, line, errs in results:
        print(line)
        for e in errs:
            print('    !', e)
    W, H, BAR = 800, 450, 18
    cols = 2 if len(items) > 1 else 1
    rows = (len(items) + cols - 1) // cols
    sheet = Image.new('RGB', (W * cols, (H + BAR) * rows), (20, 20, 20))
    d = ImageDraw.Draw(sheet)
    for k, item in enumerate(items):
        label = item.split('|', 1)[0]
        p = os.path.join(SHOTS, label + '.png')
        if not os.path.exists(p):
            continue
        im = Image.open(p).convert('RGB').resize((W, H), Image.LANCZOS)
        x = (k % cols) * W
        y = (k // cols) * (H + BAR)
        sheet.paste(im, (x, y + BAR))
        d.text((x + 6, y + 3), label, fill=(255, 255, 255))
    sheet.save(sheet_path)
    print('sheet:', sheet_path, sheet.size)


main()
