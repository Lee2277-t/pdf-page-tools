# 两版对比（diff）夹具：全部从同一份基线的字节派生，没动过的页面保持原样，
# 这样“第几页变了”是被构造出来的事实，不是生成器随手一跑出来的巧合。
# 跑法：python tests/make_diff.py
import shutil
from pathlib import Path

import pymupdf

ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT / "tests" / "diff"

META = {
    "title": "占位合同 第一版",
    "author": "占位作者",
    "subject": "占位主题",
    "keywords": "占位,关键词",
    "creator": "占位生成器",
    "producer": "占位工具",
    "creationDate": "D:20240101090000Z",
    "modDate": "D:20240101090000Z",
}


def gray_png(level, size=48):
    pix = pymupdf.Pixmap(pymupdf.csRGB, pymupdf.IRect(0, 0, size, size), 0)
    pix.clear_with(level)
    return pix.tobytes("png")


def build_base():
    d = pymupdf.open()
    p1 = d.new_page(width=595, height=842)
    p1.insert_text((72, 100), "PLACEHOLDER CONTRACT PARTY A", fontsize=16, fontname="helv")
    p1.insert_text((72, 140), "第一条 甲方：占位公司A", fontsize=14, fontname="china-s")

    p2 = d.new_page(width=595, height=842)
    p2.insert_text((72, 120), "SECTION TWO PLACEHOLDER BODY", fontsize=14, fontname="helv")
    p2.add_highlight_annot(pymupdf.Rect(70, 100, 320, 130))

    p3 = d.new_page(width=595, height=842)
    p3.insert_image(pymupdf.Rect(60, 60, 320, 320), stream=gray_png(48))

    d.set_metadata(META)
    d.set_toc([[1, "占位第一章", 1], [2, "占位第一节", 2]])
    return d.tobytes(garbage=0, deflate=True, no_new_id=True)


def replaced_text(base):
    d = pymupdf.open("pdf", base)
    done = []
    for x in d[0].get_contents():
        s = d.xref_stream(x)
        if b"PARTY A" in s:
            d.update_stream(x, s.replace(b"PARTY A", b"PARTY B"))
            done.append(x)
    if not done:
        # 十六进制串写法：PLACEHOLDER CONTRACT PARTY A 的 ASCII 十六进制
        hexed = b"PLACEHOLDER CONTRACT PARTY A".hex().encode()
        for x in d[0].get_contents():
            s = d.xref_stream(x)
            if hexed in s.lower():
                lo = s.lower()
                at = lo.index(hexed)
                nb = b"PARTY B".hex().encode()
                # 长度必须一致：PARTY A / PARTY B 都是 7 字节，十六进制串也等长
                s = s[:at] + nb + s[at + len(hexed):]
                d.update_stream(x, s)
                done.append(x)
    if not done:
        raise SystemExit("找不到第 1 页的 PARTY A 字样，夹具没改成")
    return d.tobytes(garbage=0, deflate=True, no_new_id=True)


def main():
    OUT.mkdir(parents=True, exist_ok=True)
    base = build_base()
    (OUT / "基线.pdf").write_bytes(base)
    (OUT / "相同副本.pdf").write_bytes(base)

    d = pymupdf.open("pdf", base)
    # 只改宽度、不改高度：高度一变，正文里靠上的那行会被新页面裁掉，
    # MuPDF 取文就跟着少一行，那测的就不是“版式变了”而是“字被裁了”
    d[0].set_mediabox(pymupdf.Rect(0, 0, 500, 842))
    (OUT / "版式变了.pdf").write_bytes(d.tobytes(garbage=0, deflate=True, no_new_id=True))

    (OUT / "文字改了.pdf").write_bytes(replaced_text(base))

    d = pymupdf.open("pdf", base)
    p4 = d.new_page(width=595, height=842)
    p4.insert_text((72, 100), "FOURTH PAGE PLACEHOLDER", fontsize=14, fontname="helv")
    (OUT / "多了页.pdf").write_bytes(d.tobytes(garbage=0, deflate=True, no_new_id=True))

    d = pymupdf.open("pdf", base)
    d.delete_page(2)
    (OUT / "少了页.pdf").write_bytes(d.tobytes(garbage=0, deflate=True, no_new_id=True))

    d = pymupdf.open("pdf", base)
    d.delete_page(2)
    p3 = d.new_page(width=595, height=842)
    p3.insert_image(pymupdf.Rect(60, 60, 320, 320), stream=gray_png(200))
    (OUT / "只有图变了.pdf").write_bytes(d.tobytes(garbage=0, deflate=True, no_new_id=True))

    # 内容流字节变了、纸面上的字与位置都没变（多一层空的 q/Q）：
    # 引擎应判 sameText，而不是 same——“流变了但纸面没变”与“纸面变了”必须分得开。
    d = pymupdf.open("pdf", base)
    for x in d[0].get_contents():
        d.update_stream(x, b"q Q\n" + d.xref_stream(x))
    (OUT / "流变了字没变.pdf").write_bytes(d.tobytes(garbage=0, deflate=True, no_new_id=True))

    # 第 1 页多贴一张小图：字没变、图数变了 → objects（不是 text）
    d = pymupdf.open("pdf", base)
    d[0].insert_image(pymupdf.Rect(400, 500, 460, 560), stream=gray_png(120, size=16))
    (OUT / "图形变了.pdf").write_bytes(d.tobytes(garbage=0, deflate=True, no_new_id=True))

    # 裁边（只改 CropBox，纸面内容一个字节没动）：两侧尺寸不同，像素比对要能比
    # 「共同可见区」，而不是整页不比。裁掉右边 60 磅、下边 60 磅。
    d = pymupdf.open("pdf", base)
    for page in d:
        page.set_cropbox(pymupdf.Rect(0, 0, 535, 782))
    (OUT / "裁了边.pdf").write_bytes(d.tobytes(garbage=0, deflate=True, no_new_id=True))

    # 裁了边又把第 3 页那张图换了：共同可见区里确实变了，必须报非零像素差。
    d = pymupdf.open("pdf", (OUT / "只有图变了.pdf").read_bytes())
    for page in d:
        page.set_cropbox(pymupdf.Rect(0, 0, 535, 782))
    (OUT / "裁了边改了图.pdf").write_bytes(d.tobytes(garbage=0, deflate=True, no_new_id=True))

    d = pymupdf.open("pdf", base)
    m = dict(META)
    m["title"] = "占位合同 第二版"
    d.set_metadata(m)
    (OUT / "元数据变了.pdf").write_bytes(d.tobytes(garbage=0, deflate=True, no_new_id=True))

    d = pymupdf.open("pdf", base)
    d.set_toc([[1, "占位第一章", 1], [2, "占位第二节（改过）", 3]])
    (OUT / "书签变了.pdf").write_bytes(d.tobytes(garbage=0, deflate=True, no_new_id=True))

    # —— 页序对齐：中间插 / 删 / 换序。不做对齐的话，插入页之后的每一页都会被
    # 误报成“文字变了”，换序会被报成“多一页 + 少一页”。
    d = pymupdf.open("pdf", base)
    p = d.new_page(width=595, height=842, pno=1)
    p.insert_text((72, 100), "INSERTED PAGE PLACEHOLDER", fontsize=14, fontname="helv")
    (OUT / "中间插页.pdf").write_bytes(d.tobytes(garbage=0, deflate=True, no_new_id=True))

    d = pymupdf.open("pdf", base)
    d.delete_page(1)
    (OUT / "中间删页.pdf").write_bytes(d.tobytes(garbage=0, deflate=True, no_new_id=True))

    # 既插页又改字：第 1 页 PARTY A→PARTY B，同时在第 2 页前插一张新页。
    # 两件事必须各报各的：1 页 text + 1 页 added，而不是把插入页当成“改过的第 1 页”。
    d = pymupdf.open("pdf", replaced_text(base))
    p = d.new_page(width=595, height=842, pno=1)
    p.insert_text((72, 100), "INSERTED PAGE PLACEHOLDER", fontsize=14, fontname="helv")
    (OUT / "插页并改字.pdf").write_bytes(d.tobytes(garbage=0, deflate=True, no_new_id=True))

    # 换序：第 1、2 页对调。内容一字没改，只是位置变了。
    d = pymupdf.open("pdf", base)
    d.move_page(1, 0)
    (OUT / "换序.pdf").write_bytes(d.tobytes(garbage=0, deflate=True, no_new_id=True))

    # 文字一个不差、只是整行挪了位置（第 2 页从 (72,722) 挪到 (84,710)）：
    # 取文相同、只有文本矩阵变了 → 引擎应判 textMoved 并报最大偏移，
    # 不能与“重存改了绘制指令、纸面没动”的 sameText 混成一档。
    d = pymupdf.open("pdf", base)
    hit = []
    for x in d[1].get_contents():
        s = d.xref_stream(x)
        if b"1 0 0 1 72 722 Tm" in s:
            d.update_stream(x, s.replace(b"1 0 0 1 72 722 Tm", b"1 0 0 1 84 710 Tm"))
            hit.append(x)
    if not hit:
        raise SystemExit("第 2 页找不到 72 722 Tm，挪字夹具没造出来")
    moved = d.tobytes(garbage=0, deflate=True, no_new_id=True)
    # 写盘前自检：MuPDF 取文一字不差，词的框整体挪约 17 磅（12 横 + 12 纵）
    base_doc = pymupdf.open("pdf", base)
    moved_doc = pymupdf.open("pdf", moved)
    wa = [w[4] for w in base_doc[1].get_text("words")]
    wb = [w[4] for w in moved_doc[1].get_text("words")]
    if wa != wb:
        raise SystemExit("挪字夹具的文字变了，夹具不成立")
    ba = base_doc[1].get_text("words")[0]
    bb = moved_doc[1].get_text("words")[0]
    shift = ((ba[0] - bb[0]) ** 2 + (ba[1] - bb[1]) ** 2) ** 0.5
    if not (16.0 <= shift <= 18.0):
        raise SystemExit("挪字夹具的位移不是约 17 磅：%.2f" % shift)
    (OUT / "文字挪了.pdf").write_bytes(moved)

    d = pymupdf.open("pdf", base)
    d.save(str(OUT / "加密基线.pdf"), encryption=pymupdf.PDF_ENCRYPT_AES_256,
           user_pw="open", owner_pw="owner", no_new_id=True)

    # 只印中文的一页：量“CID 字体带 /ToUnicode 时读不读得出”
    d = pymupdf.open()
    p = d.new_page(width=595, height=842)
    p.insert_text((72, 100), "这一页只有中文字 占位内容", fontsize=16, fontname="china-s")
    d.set_metadata(META)
    cn = d.tobytes(garbage=0, deflate=True, no_new_id=True)
    (OUT / "只有中文.pdf").write_bytes(cn)

    # 同上一页，但把 Type0 字体的编码从 /UniGB-UTF16-H 换成 /Identity-H：
    # 没有 /ToUnicode、编码又不是 UTF-16 直读，真实世界里这种 CID 文件不少。
    # 引擎应当如实报“读不出”，而不是拿乱码去比。
    d = pymupdf.open("pdf", cn)
    hit = []
    for x in range(1, d.xref_length()):
        try:
            if d.xref_get_key(x, "Subtype")[1] != "/Type0":
                continue
        except Exception:
            continue
        d.xref_set_key(x, "Encoding", "/Identity-H")
        hit.append(x)
    if not hit:
        raise SystemExit("这份中文夹具里找不到 Type0 字体，缺表夹具没造出来")
    (OUT / "只有中文缺表.pdf").write_bytes(d.tobytes(garbage=0, deflate=True, no_new_id=True))

    print("DIFF_FIXTURES " + str(OUT))


if __name__ == "__main__":
    main()
