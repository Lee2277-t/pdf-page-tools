# -*- coding: utf-8 -*-
"""生成「不在正文里的字」夹具（全部占位文案）：批注正文、批注出现流、表单填写值、书签标题。

产物写到 tests/hidden/：
  带批注与表单.pdf —— 页1 正文有暗号 + 便签批注（/Contents 暗号）+ 弹出窗（/Popup，也带一份）
                       页2 浮字批注（/FreeText，字画在 /AP 流里）
                       页3 文本域（/V = 暗号）
                       书签两条标题带暗号
  只便签.pdf       —— 只有便签批注，正文一个暗号都没有（证明「正文没命中但隐藏内容有」这条路）
  扫描页.pdf       —— 整页就是一张图片（文字画进像素里，没有文字层）：抹字抹不到图里的字

用法：python tests/make_hidden.py
"""
import os
import sys

sys.stdout.reconfigure(errors="replace")

import pymupdf

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT = os.path.join(ROOT, "tests", "hidden")
os.makedirs(OUT, exist_ok=True)

MARK = "占位某某"
NOTE_BODY = MARK + "·批注正文"
FREE_BODY = MARK + "·浮字"
FIELD_NAME = "姓名"
FIELD_VALUE = MARK + "·表单值"
BOOK_TITLE = MARK + "·书签"


def hexs(s):
    return "<feff" + "".join("%04x" % ord(c) for c in s) + ">"


def base_doc(pages=3):
    doc = pymupdf.open()
    for i in range(pages):
        page = doc.new_page(width=595, height=842)
        text = "占位正文 第 %d 页" % (i + 1)
        if i == 0:
            text += "\n暗号在这里：" + MARK
        page.insert_text((72, 100), text, fontname="china-s", fontsize=14)
    return doc


def add_note(page):
    annot = page.add_text_annot(pymupdf.Point(300, 200), NOTE_BODY)
    annot.set_info(title="占位批注人", content=NOTE_BODY, subject="占位主题")
    annot.set_popup(pymupdf.Rect(320, 220, 520, 360))
    annot.update()
    return annot


def add_freetext(page):
    annot = page.add_freetext_annot(
        pymupdf.Rect(72, 400, 400, 430), FREE_BODY,
        fontsize=12, fontname="china-s", text_color=(0, 0, 0), align=0)
    annot.update(opacity=1.0)
    return annot


def add_widget(doc, page):
    w = pymupdf.Widget()
    w.field_type = pymupdf.PDF_WIDGET_TYPE_TEXT
    w.rect = pymupdf.IRect(72, 700, 320, 724)
    w.field_name = FIELD_NAME
    w.field_label = "占位标签"
    w.field_value = FIELD_VALUE
    w.field_font = "china-s"
    w.text_fontsize = 11
    page.add_widget(w)
    return w


def add_outline(doc):
    d = doc[0]
    doc.set_toc([[1, BOOK_TITLE + "一", 1], [1, "占位书签二", 1], [2, BOOK_TITLE + "二", 2]])


def save(doc, name):
    path = os.path.join(OUT, name)
    doc.save(path, garbage=3, deflate=True)
    print("写出", os.relpath(path, ROOT) if hasattr(os, "relpath") else os.path.relpath(path, ROOT),
          os.path.getsize(path), "字节")
    return path


def report(path):
    d = pymupdf.open(path)
    print("--- 结构核对", os.path.basename(path))
    for pno in range(len(d)):
        for a in d[pno].annots() or []:
            print("  页%d 批注 %s content=%r title=%r" % (
                pno + 1, a.type[1], a.info.get("content"), a.info.get("title")))
            print("     dict:", " ".join(d.xref_object(a.xref).split())[:300])
    for x in range(1, d.xref_length()):
        o = " ".join(d.xref_object(x).split())
        if "/Widget" in o or "/Outlines" in o or "/AcroForm" in o:
            print("  obj%d:" % x, o[:260])
    print("  书签:", d.get_toc())
    d.close()


def make_scan_page():
    """整页一张图片：带暗号的文字先画成像素，再贴进空白页——文字层里一个字都没有。"""
    tmp = pymupdf.open()
    pg = tmp.new_page(width=595, height=842)
    pg.insert_text((60, 120), "占位扫描件 第 1 页", fontname="china-s", fontsize=16)
    pg.insert_text((60, 170), "暗号：" + MARK, fontname="china-s", fontsize=16)
    png = pg.get_pixmap(dpi=150, colorspace=pymupdf.csGRAY).tobytes("png")
    tmp.close()
    doc = pymupdf.open()
    page = doc.new_page(width=595, height=842)
    page.insert_image(pymupdf.Rect(0, 0, 595, 842), stream=png)
    path = save(doc, "扫描页.pdf")
    chk = pymupdf.open(path)
    print("  文字层字符数:", len(chk[0].get_text().strip()), " 图片对象数:", len(chk[0].get_images(full=True)))
    chk.close()
    return path


def main():
    d = base_doc()
    add_note(d[0])
    add_freetext(d[1])
    add_widget(d, d[2])
    add_outline(d)
    p1 = save(d, "带批注与表单.pdf")
    report(p1)

    d2 = base_doc(2)
    add_note(d2[0])
    add_outline(d2)
    p2 = save(d2, "只便签.pdf")
    report(p2)

    make_scan_page()
    print("夹具就绪：", sorted(os.listdir(OUT)))


if __name__ == "__main__":
    main()
