#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""字体瘦身反查：用 MuPDF 当独立裁判，证明「删掉没用的字形」没有动到看得见的字。
   三条硬判据：① 页数一致；② 每页取文逐字相同；③ 每页按 96 dpi 渲染，像素差异不超过万分之一。
   另外报一份字体对象自身的前后字节，作为「确实瘦了」的证据。
   跑法：python -Xutf8 tests/check_subset.py"""
import os, sys, json, re
import pymupdf as fitz
try:
    import numpy as np
except Exception:
    np = None

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT = os.path.join(ROOT, 'tests', 'subset', 'out')
DPI = 96

PAIRS = [
    ('审计证据汇编.pdf', os.path.join(ROOT, 'fixtures', '审计证据汇编.pdf'), '整份 26 页'),
    ('拆4页1.pdf', os.path.join(ROOT, 'fixtures', '审计证据汇编.pdf'), '拆出的 4 页（对应原 1–4 页）'),
]
RANGE = {'拆4页1.pdf': (0, 4)}


def norm_text(d, i):
    return d[i].get_text("text").replace(' ', '').replace('\n', '')


def font_bytes(d):
    """文档里所有 FontFile2 解码后的字节总数"""
    tot = 0
    for x in range(1, d.xref_length()):
        try:
            s = d.xref_object(x, compressed=True) or ''
        except Exception:
            continue
        if '/FontFile2' not in s:
            continue
        m = re.search(r"/FontFile2\s+(\d+)", s)
        if not m:
            continue
        try:
            tot += len(d.xref_stream(int(m.group(1))) or b'')
        except Exception:
            pass
    return tot


def diff_pix(a, b, i):
    pa, pb = a[i].get_pixmap(dpi=DPI), b[i].get_pixmap(dpi=DPI)
    if (pa.width, pa.height) != (pb.width, pb.height):
        return None, 'size', 0
    if pa.samples == pb.samples:
        return 0, pa.width * pa.height, 0
    if np is None:                      # 没 numpy 就隔 97 个像素抽一个，别把回归拖死
        sa, sb, step = pa.samples, pb.samples, 4 * 97
        hit = n = 0
        for k in range(0, len(sa) - 3, step):
            n += 1
            if (abs(sa[k] - sb[k]) > 24 or abs(sa[k + 1] - sb[k + 1]) > 24
                    or abs(sa[k + 2] - sb[k + 2]) > 24):
                hit += 1
        return hit * 97, n * 97, 97
    x = np.frombuffer(pa.samples, dtype=np.uint8).reshape(-1, pa.n)[:, :3].astype(np.int16)
    y = np.frombuffer(pb.samples, dtype=np.uint8).reshape(-1, pb.n)[:, :3].astype(np.int16)
    dd = np.abs(x - y).max(axis=1)
    return int((dd > 24).sum()), int(dd.size), 0


def main():
    rows, bad = [], []
    for name, srcpath, label in PAIRS:
        outpath = os.path.join(OUT, name)
        if not os.path.exists(outpath):
            bad.append(name + ': 产物不存在（先跑 tests/probe_subset.cjs）')
            continue
        o, n = fitz.open(srcpath), fitz.open(outpath)
        lo, hi = RANGE.get(name, (0, o.page_count))
        if n.page_count != hi - lo:
            bad.append('%s: 页数 %d != %d' % (name, n.page_count, hi - lo))
        text_bad, diff_total, px_total, max_d = 0, 0, 0, 0
        for i in range(n.page_count):
            if norm_text(o, lo + i) != norm_text(n, i):
                text_bad += 1
            x, tot, samp = diff_pix(o, n, lo + i)
            if x is None:
                bad.append('%s p%d: 渲染尺寸变了' % (name, i + 1))
                continue
            diff_total += x
            px_total += tot
            max_d = max(max_d, samp)
        fs, fo = font_bytes(o), font_bytes(n)
        rows.append({'out': name, 'label': label, 'pages': n.page_count,
                     'srcBytes': os.path.getsize(srcpath), 'outBytes': os.path.getsize(outpath),
                     'fontSrc': fs, 'fontOut': fo,
                     'textDiffPages': text_bad, 'inkDiffPixels': diff_total, 'pixels': px_total,
                     'diffPermille': round(1000.0 * diff_total / max(1, px_total), 4)})
        o.close(); n.close()
    for r in rows:
        if r['textDiffPages']:
            bad.append('%s: %d 页取文不一致' % (r['out'], r['textDiffPages']))
        if r['pixels'] and r['inkDiffPixels'] * 10000 > r['pixels']:
            bad.append('%s: 像素差异超过万分之一（%d/%d）' % (r['out'], r['inkDiffPixels'], r['pixels']))
        if r['fontOut'] >= r['fontSrc']:
            bad.append('%s: 字体没变小（%d → %d）' % (r['out'], r['fontSrc'], r['fontOut']))
    ok = not bad and len(rows) == len(PAIRS)
    print('SUBSETCHECK ' + json.dumps({'ok': ok, 'rows': rows, 'bad': bad, 'dpi': DPI}, ensure_ascii=False))
    return 0 if ok else 1


if __name__ == '__main__':
    sys.exit(main())
