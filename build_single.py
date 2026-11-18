# -*- coding: utf-8 -*-
"""把 web/ 目录打成「双击即开」的单文件 HTML：所有 CSS/JS（含 pdf-lib/JSZip/pdf.js）全部内联，零外部依赖。"""
import os, re, sys

BASE = os.path.dirname(os.path.abspath(__file__))
WEB = os.path.join(BASE, 'web')
OUT = os.path.join(BASE, '分页工具-网页版.html')

def read(p, enc='utf-8'):
    with open(p, 'r', encoding=enc, errors='surrogateescape') as f:
        return f.read()

def safe_js(code):
    # 防止内联脚本被 </script> 提前截断
    return code.replace('</script>', '<\\/script>')

def main():
    html = read(os.path.join(WEB, 'index.html'))
    html = html.replace('<meta name="pt-inline" content="0">', '<meta name="pt-inline" content="1">')
    # 安装元数据只用于托管版；离线 HTML 不再请求外部清单或图标。
    html = re.sub(r'<link rel="(?:manifest|icon|apple-touch-icon)"[^>]*>\s*', '', html)

    css = read(os.path.join(WEB, 'css', 'app.css'))
    html = re.sub(r'<link rel="stylesheet" href="css/app\.css">',
                  lambda m: '<style>\n' + css + '\n</style>', html)

    def inline_script(m):
        src = m.group(1)
        path = os.path.join(WEB, src.replace('/', os.sep))
        if not os.path.exists(path):
            raise SystemExit('缺少文件：' + src)
        code = safe_js(read(path))
        return '<script>\n/* ==== ' + src + ' ==== */\n' + code + '\n</script>'

    html = re.sub(r'<script src="([^"]+)"></script>', inline_script, html)
    # 单文件里不再有外部引用
    left = re.findall(r'<script src="[^"]+"|<link rel="stylesheet"', html)
    if left:
        raise SystemExit('仍有未内联的外部引用：' + str(left))

    with open(OUT, 'w', encoding='utf-8') as f:
        f.write(html)
    size = os.path.getsize(OUT)
    print('已生成：%s  (%.2f MB)' % (OUT, size / 1024 / 1024))
    if size > 9 * 1024 * 1024:
        print('⚠ 单文件超过 9MB，部分浏览器打开会比较慢')

if __name__ == '__main__':
    main()
