# -*- coding: utf-8 -*-
"""把 web/ 目录打成「双击即开」的单文件 HTML。

分两层，双击后先出界面、引擎等真正要用时再解析：
  · 首屏层：index.html 骨架 + app.css + loader/core/engine-validate/ui-report/app 直接内联；
  · 引擎层：pdf.js / pdf-lib / JSZip / pdf.worker 与三个格式引擎，按 index.html 里的
    <script type="text/plain" data-pt-src="..."> 占位整段内嵌，运行时由 web/js/loader.js
    按需取出执行。

离线双击依然是零外部请求（一个文件拷走就能用），但打开时不用先解析两兆多脚本；
worker 也改成「第一次处理 PDF 时才注入」，不再占首屏的解析时间。

唯一事实来源是 web/index.html：这个脚本只负责把占位填实，不维护第二份资源清单。
"""
import os
import re

BASE = os.path.dirname(os.path.abspath(__file__))
WEB = os.path.join(BASE, 'web')
OUT = os.path.join(BASE, '分页工具-网页版.html')
FIRST_SCREEN_WARN = 400 * 1024   # 首屏外壳的警戒线（不是硬上限，只是提醒）

LAZY_TAG = '<script type="text/plain"'
LAZY_RE = re.compile(r'<script type="text/plain"([^>]*)>(.*?)</script>', re.S)


def read(p):
    with open(p, 'r', encoding='utf-8', errors='surrogateescape') as f:
        return f.read()


def safe_js(code):
    # 防止内联脚本被 </script> 提前截断
    return code.replace('</script>', '<\\/script>')


def nbytes(text):
    return len(text.encode('utf-8'))


def asset_path(src):
    path = os.path.join(WEB, src.replace('/', os.sep))
    if not os.path.exists(path):
        raise SystemExit('缺少文件：' + src)
    return path


def inline_eager(m):
    src = m.group(1)
    return '<script>\n/* ==== ' + src + ' ==== */\n' + safe_js(read(asset_path(src))) + '\n</script>'


def fill_lazy(m):
    attrs, body = m.group(1), m.group(2)
    hit = re.search(r'data-pt-src="([^"]+)"', attrs)
    if not hit:
        raise SystemExit('惰性占位缺少 data-pt-src：' + m.group(0)[:120])
    src = hit.group(1)
    if '==== ' + src + ' ====' in body:
        return m.group(0)   # 已经填过
    return (LAZY_TAG + attrs + '>\n/* ==== ' + src + ' ==== */\n'
            + safe_js(read(asset_path(src))) + '\n</script>')


def main():
    html = read(os.path.join(WEB, 'index.html'))
    html = html.replace('<meta name="pt-inline" content="0">', '<meta name="pt-inline" content="1">')
    # 安装元数据只用于托管版；离线 HTML 不再请求外部清单或图标。
    html = re.sub(r'<link rel="(?:manifest|icon|apple-touch-icon)"[^>]*>\s*', '', html)

    css = read(os.path.join(WEB, 'css', 'app.css'))
    html = re.sub(r'<link rel="stylesheet" href="css/app\.css">',
                  lambda m: '<style>\n' + css + '\n</style>', html)

    html = re.sub(r'<script src="([^"]+)"></script>', inline_eager, html)
    html = LAZY_RE.sub(fill_lazy, html)

    left = re.findall(r'<script src="[^"]+"|<link rel="stylesheet"', html)
    if left:
        raise SystemExit('仍有未内联的外部引用：' + str(left))

    # 每个惰性占位都必须真的塞进代码，否则离线双击时会「点了没反应」
    for m in LAZY_RE.finditer(html):
        hit = re.search(r'data-pt-src="([^"]+)"', m.group(1))
        if hit and len(m.group(2).strip()) < 200:
            raise SystemExit('惰性资源没内联进去：' + hit.group(1))

    # 换行统一成 LF：Windows / Linux 上构建出来的字节数一致，产物可复现。
    with open(OUT, 'w', encoding='utf-8', newline='\n') as f:
        f.write(html)

    cut = html.find(LAZY_TAG)
    shell = html[:cut] if cut > 0 else html
    deferred = html[cut:] if cut > 0 else ''
    size = os.path.getsize(OUT)
    print('已生成：%s  (%d 字节 / %.2f MB)' % (OUT, size, size / 1024 / 1024))
    print('  首屏外壳 %7d 字节（%5.1f KB）— 打开就要解析的部分' % (nbytes(shell), nbytes(shell) / 1024))
    print('  按需引擎 %7d 字节（%5.2f MB）— 第一次处理文件时才注入' % (nbytes(deferred), nbytes(deferred) / 1024 / 1024))
    if nbytes(shell) > FIRST_SCREEN_WARN:
        print('⚠ 首屏外壳超过 %d KB，下一步该拆 app.js 了' % (FIRST_SCREEN_WARN // 1024))
    if size > 9 * 1024 * 1024:
        print('⚠ 单文件超过 9MB，部分浏览器打开会比较慢')


if __name__ == '__main__':
    main()
