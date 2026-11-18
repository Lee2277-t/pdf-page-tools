#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""看真实产物里「显示文字」到底长什么样：字体有没有 /ToUnicode、内容流的操作数写法。
只用夹具，不碰用户作品。"""
import sys
import fitz

sys.stdout.reconfigure(errors="replace")
PATH = sys.argv[1] if len(sys.argv) > 1 else "fixtures/审计证据汇编.pdf"
PAGE = int(sys.argv[2]) if len(sys.argv) > 2 else 1

d = fitz.open(PATH)
p = d[PAGE - 1]
print("pages=%d  page=%d" % (d.page_count, PAGE))
print("---- fonts ----")
for f in p.get_fonts(full=True):
    xref = f[0]
    obj = d.xref_object(xref, compressed=True) or ""
    print("xref=%d name=%s type=%s subtype=%s toUnicode=%s" % (
        xref, f[3], f[2], f[1], "/ToUnicode" in obj))
    print("   " + obj[:260].replace("\n", " "))
print("---- content stream (first 2400 chars) ----")
c = p.read_contents()
print(c[:2400].decode("latin-1", "replace"))
print("---- how many show-text operands ----")
s = c.decode("latin-1", "replace")
n = 0
for ln in s.splitlines():
    t = ln.strip()
    if t.endswith(" Tj") or t.endswith(" TJ") or t.endswith(" '"):
        n += 1
        print("   %s" % t[:150])
print("show-lines=%d" % n)
print("---- mupdf text items ----")
td = p.get_text("dict")
cnt = 0
for b in td["blocks"]:
    for l in b.get("lines", []):
        for sp in l.get("spans", []):
            cnt += 1
            print("   span=%r font=%s size=%.1f" % (sp["text"][:60], sp["font"], sp["size"]))
print("spans=%d" % cnt)
