# -*- coding: utf-8 -*-
"""量首屏：站点（web/ 多文件）与离线单文件各要下多少、什么时候下。

用法：
  python scripts/measure_first_screen.py            # 站点 + 已构建的单文件（有就量）
  python scripts/measure_first_screen.py --json     # 另存一份机器可读结果

口径：
  · 首屏文档 = index.html 自己；
  · 首屏关键路径 = 文档 + CSS + 常驻脚本（打开页面就下载/解析的部分）；
  · 按需 = index.html 里 <script type="text/plain" data-pt-src> 登记、由 loader.js
    在第一次处理文件时才取的部分。
"""
import argparse
import gzip
import json
import os
import re

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
WEB = os.path.join(ROOT, 'web')
INDEX = os.path.join(WEB, 'index.html')
SINGLE = os.path.join(ROOT, '分页工具-网页版.html')

EAGER_SCRIPT = re.compile(r'<script src="([^"]+)"></script>')
EAGER_CSS = re.compile(r'<link rel="stylesheet" href="([^"]+)">')
LAZY = re.compile(r'<script type="text/plain"([^>]*)>(.*?)</script>', re.S)


def size(path):
    return os.path.getsize(path) if os.path.exists(path) else 0


def gz(n):
    return n


def fmt(n):
    return '{:,}'.format(n)


def human(n):
    if n >= 1024 * 1024:
        return '%.2f MB' % (n / 1024 / 1024)
    return '%.1f KB' % (n / 1024)


def read(p):
    with open(p, 'r', encoding='utf-8', errors='surrogateescape') as f:
        return f.read()


def site_rows():
    html = read(INDEX)
    alts = []
    for src in EAGER_CSS.findall(html):
        alts.append({'file': src, 'bytes': size(os.path.join(WEB, src.replace('/', os.sep))),
                     'tier': '首屏', 'why': '样式表，阻塞首屏渲染'})
    for src in EAGER_SCRIPT.findall(html):
        alts.append({'file': src, 'bytes': size(os.path.join(WEB, src.replace('/', os.sep))),
                     'tier': '首屏', 'why': '常驻脚本（界面骨架 / 加载器 / 报告模块）'})
    for m in LAZY.finditer(html):
        src_m = re.search(r'data-pt-src="([^"]+)"', m.group(1))
        grp_m = re.search(r'data-pt-group="([^"]+)"', m.group(1))
        if not src_m:
            continue
        alts.append({'file': src_m.group(1),
                     'bytes': size(os.path.join(WEB, src_m.group(1).replace('/', os.sep))),
                     'tier': '按需',
                     'why': 'engine group: ' + (grp_m.group(1) if grp_m else '?')})
    return {'html_bytes': len(html.encode('utf-8')), 'assets': alts}


def single_rows():
    if not os.path.exists(SINGLE):
        return None
    html = read(SINGLE)
    cut = html.find('<script type="text/plain"')
    shell = html[:cut] if cut > 0 else html
    rest = html[cut:] if cut > 0 else ''
    rows = []
    for m in re.finditer(r'/\* ==== (.+?) ==== \*/', html):
        start = m.start()
        nxt = html.find('/* ==== ', start + 1)
        end = nxt if nxt > 0 else len(html)
        rows.append({'file': m.group(1), 'bytes': len(html[start:end].encode('utf-8')),
                     'tier': '首屏' if start < cut else '按需'})
    return {'total_bytes': len(html.encode('utf-8')),
            'shell_bytes': len(shell.encode('utf-8')),
            'deferred_bytes': len(rest.encode('utf-8')),
            'assets': rows}


def table(title, rows):
    print('')
    print('### ' + title)
    print('')
    print('| 文件 | 字节 | 归属 | 说明 |')
    print('| --- | ---: | --- | --- |')
    for a in rows:
        print('| `%s` | %s | %s | %s |' % (a['file'], fmt(a['bytes']), a['tier'], a.get('why', '')))
    total = sum(a['bytes'] for a in rows)
    first = sum(a['bytes'] for a in rows if a['tier'] == '首屏')
    later = total - first
    print('| **合计** | **%s** | 首屏 %s / 按需 %s | |' % (fmt(total), fmt(first), fmt(later)))
    return total, first, later


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--json', action='store_true', help='把结果另存为 first-screen.json')
    args = ap.parse_args()

    site = site_rows()
    print('# 首屏测量（%s）' % ROOT)
    print('')
    print('口径：首屏 = 打开页面就要下载并解析的部分；按需 = 第一次处理文件才下载。')
    total, first, later = table('站点（web/，Pages 实际部署的就是这一份）', site['assets'])
    doc = site['html_bytes']
    first += doc
    print('| `index.html`（文档本身） | %s | 首屏 | 首屏 HTML |' % fmt(doc))
    print('')
    print('- 首屏文档：**%s**（%s）' % (fmt(doc), human(doc)))
    print('- 首屏关键路径（文档 + CSS + 常驻脚本）：**%s**（%s）' % (fmt(first), human(first)))
    print('- 首次处理文件才下发：**%s**（%s）' % (fmt(later), human(later)))
    gz_total = len(gzip.compress(''.join(read(os.path.join(WEB, a['file'].replace('/', os.sep)))
                                           for a in site['assets'] if a['tier'] == '首屏').encode('utf-8'), 6))
    print('- 首屏关键路径的 gzip 量级：**约 %s**（文本类资源实测压缩后）' % human(gz_total))

    single = single_rows()
    if single:
        print('')
        print('### 离线单文件（Release 资产，双击打开）')
        print('')
        print('| 部分 | 字节 | 说明 |')
        print('| --- | ---: | --- |')
        print('| 首屏外壳（打开就解析） | %s | %s |' % (fmt(single['shell_bytes']), human(single['shell_bytes'])))
        print('| 按需引擎（表单里内嵌，用到才执行） | %s | %s |' % (fmt(single['deferred_bytes']), human(single['deferred_bytes'])))
        print('| **单文件总计** | **%s** | %s（离线完整能力的成本，不占站点首屏） |' % (fmt(single['total_bytes']), human(single['total_bytes'])))
    else:
        print('')
        print('（还没构建单文件，跳过；`python build_single.py` 后再跑一次即可）')

    if args.json:
        out = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'first-screen.json')
        with open(out, 'w', encoding='utf-8', newline='\n') as f:
            json.dump({'site': site, 'site_first_screen': first, 'site_deferred': later,
                       'single': single}, f, ensure_ascii=False, indent=2)
        print('')
        print('已写出：' + out)


if __name__ == '__main__':
    main()
