# -*- coding: utf-8 -*-
"""看一眼 MuPDF 怎么读这些夹具与产物的表单值（写 check_form.py 之前先摸清对照表的口径）。
跑法：python tests/peek_form.py"""
import os
import sys

sys.stdout.reconfigure(errors="replace")
import pymupdf

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
want = os.environ.get("PT_WANT", "")


def dump(rel):
    d = pymupdf.open(os.path.join(ROOT, rel))
    cat = " ".join((d.xref_object(d.pdf_catalog()) or "").split())
    print("=== %s  页%d  NeedAppearances=%s  XFA=%s" % (
        rel, d.page_count,
        "true" if "/NeedAppearances true" in cat else ("false" if "/NeedAppearances" in cat else "缺"),
        "有" if "/XFA" in cat else "无"))
    print("  目录:", cat[:220])
    for p in range(d.page_count):
        for w in d[p].widgets() or []:
            print("  页%d %-14s type=%-6s value=%r  states=%r  flags=%d rect=%s" % (
                p + 1, w.field_name, w.field_type_string, w.field_value,
                w.button_states(), w.field_flags, tuple(round(v, 1) for v in w.rect)))
            if want and w.field_name and want in w.field_name:
                x = w.xref
                for _ in range(4):
                    o = " ".join((d.xref_object(x) or "").split())
                    print("     对象%d: %s" % (x, o[:300]))
                    if "/Parent" not in o:
                        break
                    import re as _re
                    m = _re.search(r"/Parent\s+(\d+)\s+0\s+R", o)
                    if not m:
                        break
                    x = int(m.group(1))
    d.close()


for f in sys.argv[1:]:
    dump(f)
