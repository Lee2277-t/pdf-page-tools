# -*- coding: utf-8 -*-
"""用 MuPDF（经 PyMuPDF）作为「顶尖工具」基准，量一遍损坏样本的可打开性。

只做行为观察（能不能打开、页数、首页文字），不复制任何代码。
结果写 tests/damaged-oracle.json
"""
import glob
import io
import json
import os
import sys
import warnings

warnings.filterwarnings('ignore')
import pymupdf  # noqa: E402

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
BASE = os.path.join(ROOT, 'fixtures', 'enc_base.pdf')
OUT = os.path.join(ROOT, 'tests', 'damaged-oracle.json')


def probe(path):
    r = {'file': os.path.basename(path), 'open': False, 'pages': None,
         'text1': None, 'repaired': None, 'err': None}
    try:
        doc = pymupdf.open(path)
        r['open'] = True
        try:
            r['pages'] = doc.page_count
        except Exception as e:
            r['err'] = 'page_count: ' + str(e)
        try:
            r['repaired'] = bool(getattr(doc, 'is_repaired', False))
        except Exception:
            pass
        try:
            if r['pages']:
                t = doc[0].get_text().strip()
                r['text1'] = t[:40]
        except Exception as e:
            r['err'] = (r['err'] or '') + ' text: ' + str(e)
        doc.close()
    except Exception as e:
        r['err'] = str(e)[:160]
    return r


rows = [probe(BASE)]
for p in sorted(glob.glob(os.path.join(ROOT, 'tests', 'damaged', '*.pdf'))):
    rows.append(probe(p))

with io.open(OUT, 'w', encoding='utf-8') as f:
    json.dump(rows, f, ensure_ascii=False, indent=1)

ok = sum(1 for r in rows[1:] if r['open'] and r['pages'])
print('MuPDF 基准：损坏样本 %d 个，能打开且读出页数 %d 个' % (len(rows) - 1, ok))
for r in rows:
    print('  %-24s open=%-5s pages=%-5s repaired=%-5s text=%s%s' % (
        r['file'], r['open'], r['pages'], r['repaired'],
        (r['text1'] or '')[:24].replace('\n', ' '),
        ('  err=' + (r['err'] or '')[:60]) if r['err'] else ''))
