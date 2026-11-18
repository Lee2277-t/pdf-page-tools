# -*- coding: utf-8 -*-
"""生成元数据清洗用的夹具（全部是占位文案，不含任何真实信息）。

产物写到 tests/meta/：
  带隐私信息.pdf   —— /Info 全字段 + XMP 流 + 1 个附件 + 带作者的批注 + 表单 XFA 副本
  改过两版.pdf     —— 增量更新两层（历史版本里有一行旧文字）
  带签名域.pdf     —— 签名域 widget（/FT /Sig）+ AcroForm /SigFlags 3，用来验证「带签名默认拒绝」
  干净件.pdf       —— 不写任何文档信息，用来验证「本来就没写」这条分支

用法：python tests/make_meta.py
"""
import os
import sys

sys.stdout.reconfigure(errors="replace")

import pymupdf

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT = os.path.join(ROOT, "tests", "meta")
os.makedirs(OUT, exist_ok=True)

AUTHOR = "占位作者"
TITLE = "占位标题"
SUBJECT = "占位主题"
KEYWORDS = "占位关键词"
CREATOR = "占位创建程序"
COMPANY = "占位单位"
ANNOT_AUTHOR = "占位批注人"
ANNOT_BODY = "占位批注正文"
ATTACH_NAME = "占位附件.txt"
ATTACH_BODY = "占位附件内容".encode("utf-8")
XMP_MARK = "占位XMP标记"
XFA_MARK = "占位XFA标记"
OLD_TEXT = "占位旧版本第4行"
NEW_TEXT = "占位新版本正文"

XMP = (
    '<?xpacket begin="﻿" id="W5M0MpCehiHzreSzNTczkc9d"?>'
    '<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF '
    'xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">'
    '<rdf:Description xmlns:dc="http://purl.org/dc/elements/1.1/" '
    'dc:creator="{}"/>'
    '<rdf:Description xmlns:pdf="http://ns.adobe.com/pdf/1.3/" pdf:Author="{}"/>'
    '<rdf:Description xmlns:mark="urn:mark/" mark:Value="{}"/>'
    "</rdf:RDF></x:xmpmeta><?xpacket end=\"w\"?>"
).format(AUTHOR, AUTHOR, XMP_MARK).encode("utf-8")

XFA = (
    '<?xml version="1.0"?><xdp:xdp xmlns:xdp="http://ns.adobe.com/xdp/"'
    ' xmlns:x="adobe:ns:meta/"><template>{}</template></xdp:xdp>'
).format(XFA_MARK).encode("utf-8")


def base_doc(lines=None):
    doc = pymupdf.open()
    for i in range(3):
        page = doc.new_page(width=595, height=842)
        text = "占位正文 第 %d 页" % (i + 1)
        if lines and i == 0:
            text += "\n" + lines
        page.insert_text((72, 100), text, fontname="china-s", fontsize=14)
    return doc


def attach_xmp_and_xfa(doc):
    xref = doc.get_new_xref()
    doc.update_object(xref, "<< /Type /Metadata /Subtype /XML /Length %d >>" % len(XMP))
    doc.update_stream(xref, XMP)
    doc.xref_set_key(doc.pdf_catalog(), "Metadata", "%d 0 R" % xref)

    xref2 = doc.get_new_xref()
    doc.update_object(xref2, "<< /Length %d >>" % len(XFA))
    doc.update_stream(xref2, XFA)
    xref3 = doc.get_new_xref()
    doc.update_object(xref3, "<< /Fields [] /XFA %d 0 R >>" % xref2)
    doc.xref_set_key(doc.pdf_catalog(), "AcroForm", "%d 0 R" % xref3)


def heavy_metadata(doc):
    doc.set_metadata({
        "title": TITLE, "author": AUTHOR, "subject": SUBJECT, "keywords": KEYWORDS,
        "creator": CREATOR, "producer": "占位生成程序",
        "creationDate": "D:20260101083000+08'00'", "modDate": "D:20260102093000+08'00'",
        "format": "PDF 1.7",
    })


def add_custom_info_field(name):
    """往 /Info 里塞一个非标准字段（很多单位模板会写「单位／科室」这类）。
    /Info 是保存时才生成的，所以只能存完再回炉改一次。"""
    path = os.path.join(OUT, name)
    tmp = os.path.join(OUT, "_info.pdf")
    d = pymupdf.open(path)
    hexval = "<feff" + "".join("%04x" % ord(c) for c in COMPANY) + ">"
    info = int(d.xref_get_key(-1, "Info")[1].split()[0])
    d.xref_set_key(info, "Company", hexval)
    d.save(tmp, garbage=3, deflate=True)
    d.close()
    os.replace(tmp, path)
    print("补写自定义字段 /Company →", os.path.relpath(path, ROOT))


def pdfdate(s):
  return "<feff" + "".join("%04x" % ord(c) for c in s) + ">"


def add_annot(doc):
    page = doc[0]
    annot = page.add_text_annot(pymupdf.Point(400, 120), ANNOT_BODY)
    annot.set_info(title=ANNOT_AUTHOR, content=ANNOT_BODY)
    annot.update()
    doc.xref_set_key(annot.xref, "M", pdfdate("D:20260103101010"))


def add_attachment(doc):
    doc.embfile_add(ATTACH_NAME, ATTACH_BODY, filename=ATTACH_NAME,
                    ufilename=ATTACH_NAME, desc="占位描述")


def save(doc, name, **kw):
    path = os.path.join(OUT, name)
    doc.save(path, garbage=3, deflate=True, **kw)
    print("写出", os.path.relpath(path, ROOT), os.path.getsize(path), "字节")
    return path


def main():
    # 1) 带隐私信息：/Info + XMP + 附件 + 批注作者 + XFA
    d = base_doc()
    heavy_metadata(d)
    add_annot(d)
    add_attachment(d)
    attach_xmp_and_xfa(d)
    save(d, "带隐私信息.pdf")
    add_custom_info_field("带隐私信息.pdf")

    # 2) 改过两版：先存一版含旧文字，再从磁盘重新打开、增量改写一行新文字
    d2 = base_doc(lines=OLD_TEXT)
    heavy_metadata(d2)
    tmp = os.path.join(OUT, "_inc.pdf")
    d2.save(tmp)
    d2.close()
    d2 = pymupdf.open(tmp)
    d2[0].insert_text((72, 130), NEW_TEXT, fontname="china-s", fontsize=14)
    d2.save(tmp, incremental=True, encryption=pymupdf.PDF_ENCRYPT_KEEP)
    d2.close()
    final = os.path.join(OUT, "改过两版.pdf")
    if os.path.exists(final):
        os.remove(final)
    os.rename(tmp, final)
    print("写出", "tests/meta/改过两版.pdf", os.path.getsize(final), "字节")

    # 3) 带签名域：把批注改成正规的签名 widget，并把 AcroForm 标成已签
    d3 = base_doc()
    heavy_metadata(d3)
    w = d3[0].add_text_annot(pymupdf.Point(80, 600), "占位签名域")
    w.set_info(title=ANNOT_AUTHOR, content="占位签名域")
    w.update()
    xref = w.xref
    d3.xref_set_key(xref, "Subtype", "/Widget")
    d3.xref_set_key(xref, "FT", "/Sig")
    d3.xref_set_key(xref, "T", "(sig1)")
    d3.xref_set_key(xref, "Rect", "[80 600 200 640]")
    d3.xref_set_key(xref, "P", "1 0 R")
    acro = d3.get_new_xref()
    d3.update_object(acro, "<< /SigFlags 3 /Fields [%d 0 R] >>" % xref)
    d3.xref_set_key(d3.pdf_catalog(), "AcroForm", "%d 0 R" % acro)
    save(d3, "带签名域.pdf")

    # 4) 干净件：不写任何文档信息
    d4 = base_doc()
    save(d4, "干净件.pdf", preserve_metadata=False)

    print("夹具就绪：", sorted(os.listdir(OUT)))


if __name__ == "__main__":
    main()
