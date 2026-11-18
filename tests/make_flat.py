# -*- coding: utf-8 -*-
"""生成「表单压平」夹具（全部占位文案，不含任何真实个人信息），供 tests/probe_flat.cjs
与 tests/check_flat.py 使用。

产物写到 tests/flat/：
  可压平.pdf        2 页、8 个控件（文本 / 多行 / 已勾 / 未勾 / 单选组 / 下拉 / 列表），
                    NeedAppearances=false、没有签名字段——这是唯一一份能被压平的件
  缺外观的控件.pdf   从「可压平」删掉一个控件的 /AP，压平必须拒绝（画不出来就会丢值）
  要重绘的.pdf       把 NeedAppearances 改成 true，压平必须拒绝（现成外观可能是旧值）
  带签名.pdf        从「可压平」加一个签名字段，压平必须拒绝（会让签名失效）
对照件直接用 tests/form/ 里已有的：问卷带XFA.pdf（XFA 拒绝）、无表单.pdf（没字段）。

为什么另做一份而不是直接改 tests/form/问卷.pdf：那份带着签名字段与 /SigFlags 3，
本来就该被拒绝——它是「拒绝路径」的夹具，不是「能压平」的夹具。两份分开，
判据才不会互相顶。

用法：python tests/make_flat.py
"""
import os
import sys

sys.stdout.reconfigure(errors="replace")

import pymupdf

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT = os.path.join(ROOT, "tests", "flat")
os.makedirs(OUT, exist_ok=True)

TEXT = pymupdf.PDF_WIDGET_TYPE_TEXT
CHECK = pymupdf.PDF_WIDGET_TYPE_CHECKBOX
RADIO = pymupdf.PDF_WIDGET_TYPE_RADIOBUTTON
COMBO = pymupdf.PDF_WIDGET_TYPE_COMBOBOX
LIST = pymupdf.PDF_WIDGET_TYPE_LISTBOX
SIGN = pymupdf.PDF_WIDGET_TYPE_SIGNATURE

F_MULTILINE = 1 << 12
F_MULTISELECT = 1 << 22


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
    p1, p2 = doc[0], doc[1]
    p1.insert_text((72, 120), "占位表单第一页：请核对以下各项（本文件由测试脚本生成）",
                   fontname="china-s", fontsize=14)
    p2.insert_text((72, 120), "占位表单第二页：地址与勾选", fontname="china-s", fontsize=14)

    mk(p1, TEXT, "占位姓名", "占位甲", rect=(72, 700, 320, 724))
    mk(p1, TEXT, "占位备注", "占位第一行", rect=(72, 620, 380, 690), flags=F_MULTILINE)
    mk(p1, CHECK, "占位已勾", True, rect=(72, 580, 92, 600), on="是")
    mk(p1, RADIO, "占位性别", "男", rect=(72, 540, 92, 560), on="男")
    mk(p1, RADIO, "占位性别", "女", rect=(122, 540, 142, 560), on="女")
    mk(p1, COMBO, "占位城市", "上海", rect=(72, 500, 220, 524), choices=["北京", "上海", "深圳"])
    mk(p2, TEXT, "占位地址.市", "占位市", rect=(72, 700, 260, 724))
    mk(p2, CHECK, "占位未勾", False, rect=(72, 660, 92, 680), on="是")
    mk(p2, LIST, "占位爱好", "读书", rect=(72, 560, 220, 640), flags=F_MULTISELECT,
       choices=["读书", "跑步", "下棋"])
    return doc


def save(doc, name):
    path = os.path.join(OUT, name)
    doc.save(path, garbage=3, deflate=True)
    doc.close()
    return path


def widget_xrefs(path):
    d = pymupdf.open(path)
    out = []
    for pno in range(len(d)):
        for w in d[pno].widgets() or []:
            out.append((pno + 1, w.xref, w.field_name, w.field_type_string,
                        w.field_value, d.xref_get_key(w.xref, "AP")))
    d.close()
    return out


def strip_ap(src, dst):
    """删掉一个控件的 /AP（不删批注本身），模拟「画不出来的控件」。"""
    d = pymupdf.open(src)
    hit = None
    for pno in range(len(d)):
        for w in d[pno].widgets() or []:
            if w.field_name == "占位城市":
                hit = w.xref
                break
        if hit:
            break
    if not hit:
        raise SystemExit("没找到「占位城市」这个控件")
    d.xref_set_key(hit, "AP", "null")
    path = save(d, dst)
    chk = pymupdf.open(path)
    if chk.xref_get_key(hit, "AP")[0] != "null":
        raise SystemExit("AP 没删掉：%s" % path)
    chk.close()
    return path


def set_need(src, dst, value):
    """把 AcroForm 上的 /NeedAppearances 改成指定值（MuPDF 存盘时会自己写成 true，
    「可压平」那份必须显式改回 false，否则会被压平的闸门拦下）。"""
    import re
    d = pymupdf.open(src)
    cat = d.pdf_catalog()
    acro = d.xref_get_key(cat, "AcroForm")[1]
    want = "true" if value else "false"
    if "NeedAppearances" in acro:
        acro = re.sub(r"/NeedAppearances\s+(true|false)", "/NeedAppearances " + want, acro)
    else:
        acro = acro[:-2] + " /NeedAppearances " + want + ">>"
    d.xref_set_key(cat, "AcroForm", acro)
    path = save(d, dst)
    chk = pymupdf.open(path)
    got = chk.xref_get_key(chk.pdf_catalog(), "AcroForm")[1]
    chk.close()
    if "/NeedAppearances " + want not in got:
        raise SystemExit("NeedAppearances 没改成 %s：%s" % (want, path))
    return path


def add_signature(src, dst):
    d = pymupdf.open(src)
    w = pymupdf.Widget()
    w.field_type = SIGN
    w.field_name = "占位签名"
    w.rect = pymupdf.IRect(72, 480, 300, 540)
    d[1].add_widget(w)
    path = save(d, dst)
    chk = pymupdf.open(path)
    ok = any(x.field_type_string == "Signature" for x in (chk[1].widgets() or []))
    chk.close()
    if not ok:
        raise SystemExit("签名字段没加上：%s" % path)
    return path


def main():
    raw = save(build(), "_原始.pdf")
    p1 = set_need(raw, "可压平.pdf", False)
    os.remove(raw)
    rows = widget_xrefs(p1)
    p2 = strip_ap(p1, "缺外观的控件.pdf")
    p3 = set_need(p1, "要重绘的.pdf", True)
    p4 = add_signature(p1, "带签名.pdf")

    print("表单压平夹具：")
    for name, path in [("可压平.pdf", p1), ("缺外观的控件.pdf", p2),
                       ("要重绘的.pdf", p3), ("带签名.pdf", p4)]:
        print("  %-16s %d 字节" % (name, os.path.getsize(path)))
    print("  可压平.pdf 的控件：")
    for pno, xref, name, kind, val, ap in rows:
        print("    页%d xref=%d %-12s %-12s 值=%r AP=%s" % (pno, xref, name, kind, val, ap[0]))
    acro = pymupdf.open(p1)
    print("  AcroForm：", " ".join(acro.xref_get_key(acro.pdf_catalog(), "AcroForm")[1].split())[:200])
    acro.close()
    print("OK")


if __name__ == "__main__":
    main()
