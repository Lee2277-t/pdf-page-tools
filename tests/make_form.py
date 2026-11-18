# -*- coding: utf-8 -*-
"""生成表单夹具（全部占位文案，不含任何真实个人信息），供 tests/probe_form.cjs 与
tests/check_form.py 使用。

产物写到 tests/form/：
  问卷.pdf        页1：文本 / 多行文本 / 只读文本 / 复选框 / 单选组 / 下拉框 / 列表框（值已预填中文）
                  页2：父子字段「占位地址.市 / .省」（值挂父、/P 挂子）+ 一个签名字段
  问卷带XFA.pdf   同一份，另在 AcroForm 上挂一条假 XFA 副本（template + data 两个通道）
  无表单.pdf      对照组：有中文正文，但从头就没有 AcroForm

写这份夹具时踩到的两条规矩（都是 MuPDF 自己写出来的结构，引擎侧必须照此处理）：
  1. 字段名 /T 被 MuPDF 写成**没有 BOM 的 UTF-8 十六进制串**（<E58DA0…>），而填写值 /V
     写成带 BOM 的 UTF-16BE（<FEFF5360…>）——同一份文件里两套编码，解码必须都认。
  2. 单选组的状态名是**非 ASCII 的 PDF name**（/#E7#94#B7）；pdf-lib 的 PDFName / PDFString
     构造时会按 latin1 截断中文，所以引擎侧只能用「复用文件里已有对象」的写法。

用法：python tests/make_form.py
"""
import os
import sys

sys.stdout.reconfigure(errors="replace")

import pymupdf

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT = os.path.join(ROOT, "tests", "form")
os.makedirs(OUT, exist_ok=True)

TEXT = pymupdf.PDF_WIDGET_TYPE_TEXT
CHECK = pymupdf.PDF_WIDGET_TYPE_CHECKBOX
RADIO = pymupdf.PDF_WIDGET_TYPE_RADIOBUTTON
COMBO = pymupdf.PDF_WIDGET_TYPE_COMBOBOX
LIST = pymupdf.PDF_WIDGET_TYPE_LISTBOX
SIGN = pymupdf.PDF_WIDGET_TYPE_SIGNATURE

F_READ_ONLY = 1 << 1      # /Ff bit 1：只读
F_MULTISELECT = 1 << 22   # 列表框多选
F_MULTILINE = 1 << 12     # 文本域多行


def mk(page, ft, name, val=None, rect=(72, 700, 300, 724), flags=None, choices=None, on=None):
    w = pymupdf.Widget()
    w.field_type = ft
    w.field_name = name
    w.rect = pymupdf.IRect(*rect)
    if val is not None:
        w.field_value = val
    if flags is not None:
        w.field_flags = flags
    if choices is not None:
        w.choice_values = choices
    if on is not None:
        w.on_state = on
    page.add_widget(w)
    return w


def build():
    doc = pymupdf.open()
    doc.new_page(width=595, height=842)
    doc.new_page(width=595, height=842)
    # 连续两次 new_page() 之后，第一次拿到的 Page 句柄会失效（PyMuPDF 2.0 的 parent 变 None），
    # 所以页面一律用 doc[i] 重新取。
    p1, p2 = doc[0], doc[1]
    p1.insert_text((72, 120), "占位问卷：请填写以下各项（本文件由测试脚本生成）",
                   fontname="china-s", fontsize=14)
    p2.insert_text((72, 120), "占位问卷第二页：地址与签名", fontname="china-s", fontsize=14)

    mk(p1, TEXT, "占位姓名", "占位甲")
    mk(p1, TEXT, "占位备注", "占位第一行", rect=(72, 640, 380, 700), flags=F_MULTILINE)
    mk(p1, TEXT, "占位编号", "SN-0001", rect=(72, 600, 300, 624), flags=F_READ_ONLY)
    mk(p1, CHECK, "占位同意", False, rect=(72, 560, 92, 580), on="是")
    mk(p1, RADIO, "占位性别", "男", rect=(72, 520, 92, 540), on="男")
    mk(p1, RADIO, "占位性别", "女", rect=(122, 520, 142, 540), on="女")
    mk(p1, COMBO, "占位城市", "上海", rect=(72, 480, 220, 504), choices=["北京", "上海", "深圳"])
    mk(p1, LIST, "占位爱好", "读书", rect=(72, 400, 220, 470), flags=F_MULTISELECT,
       choices=["读书", "跑步", "下棋"])
    mk(p2, TEXT, "占位地址.市", "占位市", rect=(72, 700, 260, 724))
    mk(p2, TEXT, "占位地址.省", "占位省", rect=(72, 660, 260, 684))
    mk(p2, SIGN, "占位签名", rect=(72, 560, 300, 640))
    return doc


def save(doc, name):
    path = os.path.join(OUT, name)
    doc.save(path, garbage=3, deflate=True)
    doc.close()
    return path


def add_xfa(src, dst):
    """在 AcroForm 字典上补一条假 XFA（两个 XML 流通道），只用于测「有 XFA 副本」这条路。"""
    d = pymupdf.open(src)
    cat = d.pdf_catalog()
    acro = d.xref_get_key(cat, "AcroForm")[1]
    x1 = d.get_new_xref()
    d.update_object(x1, "<</Type/XObject/Subtype/XML/Length 33>>")
    d.update_stream(x1, b'<?xml version="1.0"?><xfa:template/>')
    x2 = d.get_new_xref()
    d.update_object(x2, "<</Type/XObject/Subtype/XML/Length 30>>")
    d.update_stream(x2, b'<?xml version="1.0"?><xfa:data/>')
    d.xref_set_key(cat, "AcroForm", acro[:-2] + " /XFA [(template) %d 0 R (data) %d 0 R]>>" % (x1, x2))
    path = save(d, dst)
    chk = pymupdf.open(path)
    ok = "XFA" in chk.xref_get_key(chk.pdf_catalog(), "AcroForm")[1]
    chk.close()
    if not ok:
        raise SystemExit("XFA 副本没挂上：%s" % path)
    return path


def build_plain(dst):
    """对照组：一份只有中文正文、完全没有 AcroForm 的件。"""
    d = pymupdf.open()
    p = d.new_page(width=595, height=842)
    p.insert_text((72, 120), "占位正文：这份没有表单字段", fontname="china-s", fontsize=14)
    return save(d, dst)


def main():
    names = {}
    doc = build()
    p1 = save(doc, "问卷.pdf")
    n = 0
    d = pymupdf.open(p1)
    for pno in range(len(d)):
        for w in d[pno].widgets() or []:
            n += 1
    d.close()
    names["问卷.pdf"] = (os.path.getsize(p1), n)
    p2 = add_xfa(p1, "问卷带XFA.pdf")
    names["问卷带XFA.pdf"] = (os.path.getsize(p2), None)
    p3 = build_plain("无表单.pdf")
    names["无表单.pdf"] = (os.path.getsize(p3), 0)

    print("表单夹具：")
    for k, (size, cnt) in names.items():
        print("  %s  %d 字节  字段/控件数=%s" % (k, size, cnt))
    d = pymupdf.open(p1)
    print("  AcroForm：", " ".join(d.xref_get_key(d.pdf_catalog(), "AcroForm")[1].split())[:160])
    for pno in range(len(d)):
        for w in d[pno].widgets() or []:
            print("   页%d %-14s %-12s 值=%r 标志=%s 选项=%s" % (
                pno + 1, w.field_name, w.field_type_string, w.field_value,
                w.field_flags, w.choice_values))
    d.close()
    print("OK")


if __name__ == "__main__":
    main()
