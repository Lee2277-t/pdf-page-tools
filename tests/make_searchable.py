"""生成可搜索 PDF 的扫描输入、模拟 OCR 和免系统字体的 TTF。"""
import json
from pathlib import Path

import pymupdf as fitz
from fontTools.fontBuilder import FontBuilder
from fontTools.pens.ttGlyphPen import TTGlyphPen


OUT = Path(__file__).resolve().parent / "searchable"
A4 = (595, 842)
FIXTURES = {
    "扫描单栏.pdf": [
        (0, False, [(64, 100, "扫描文件测试"), (64, 139, "中文文字可以搜索"),
                    (64, 178, "编号 PDF 2026")]),
        (0, False, [(64, 100, "这是单栏第二页"), (64, 139, "识别结果可以复制")]),
    ],
    "扫描双栏.pdf": [
        (0, False, [(64, 100, "左栏第一行"), (64, 139, "左栏第二行文字"),
                    (332, 100, "右栏第一行"), (332, 139, "右栏第二行文字")]),
    ],
    "旋转页.pdf": [
        (90, False, [(112, 97, "旋转页面第一行"), (112, 142, "搜索坐标随页面旋转")]),
    ],
    "已有文字层.pdf": [
        (0, True, [(64, 100, "原页已有文字"), (64, 139, "原有文字保持原样")]),
        (0, False, [(64, 100, "本页仍是扫描图"), (64, 139, "给这一页追加文字")]),
    ],
}


def make_font(path):
    chars = set(" 0123456789天地玄黄宇宙洪荒𠀀")
    for pages in FIXTURES.values():
        for _, _, lines in pages:
            for _, _, text in lines:
                chars.update(text)
    order = {ord(char): f"uni{ord(char):04X}" for char in sorted(chars)}
    names = [".notdef", *order.values()]
    outlines, metrics = {}, {}
    for name in names:
        pen = TTGlyphPen(None)
        if name != "uni0020":
            pen.moveTo((80, 0))
            pen.lineTo((820, 0))
            pen.lineTo((820, 760))
            pen.lineTo((80, 760))
            pen.closePath()
        outlines[name] = pen.glyph()
        metrics[name] = (300, 0) if name == "uni0020" else (1000, 80)
    builder = FontBuilder(1000, isTTF=True)
    builder.setupGlyphOrder(names)
    builder.setupCharacterMap(order)
    builder.setupGlyf(outlines)
    builder.setupHorizontalMetrics(metrics)
    builder.setupHorizontalHeader(ascent=850, descent=-150)
    builder.setupNameTable({"familyName": "TestCJK", "styleName": "Regular", "psName": "TestCJK-Regular"})
    builder.setupOS2(sTypoAscender=850, sTypoDescender=-150, usWinAscent=850, usWinDescent=150)
    builder.setupPost()
    # 固定字体时钟和 PDF 的 ID 策略，重跑时比较的是字节，不只是版面。
    builder.font.recalcTimestamp = False
    builder.font["head"].created = builder.font["head"].modified = 3800000000
    builder.save(path)


def make_fixture(name, specs):
    ocr_pages, expected_pages = [], []
    with fitz.open() as doc:
        for index, (rotation, native_text, rows) in enumerate(specs, 1):
            width, height = A4[::-1] if rotation in (90, 270) else A4
            with fitz.open() as source:
                original = source.new_page(width=width, height=height)
                # MuPDF 自带 CJK 字体用于印出原扫描图，测试嵌入字体单独在上面制作。
                for x, baseline, text in rows:
                    original.insert_text((x, baseline), text, fontname="china-s", fontsize=18)
                lines = []
                for i, (_, _, text) in enumerate(rows):
                    (rect,) = original.search_for(text)
                    lines.append({"text": text, "x": round(rect.x0, 4), "y": round(height - rect.y1, 4),
                                  "w": round(rect.width, 4), "h": round(rect.height, 4),
                                  "confidence": round(0.94 - i * 0.01, 2)})
                if native_text:
                    doc.insert_pdf(source)
                else:
                    zoom = 200 / 72
                    scan = original.get_pixmap(matrix=fitz.Matrix(zoom, zoom).prerotate(-rotation))
                    scanned = doc.new_page(width=A4[0], height=A4[1])
                    scanned.insert_image(scanned.rect, stream=scan.tobytes("png"))
                    scanned.set_rotation(rotation)
            dims = {"page": index, "width": width, "height": height}
            ocr_pages.append({"fixture": name, **dims, "lines": lines})
            # expected 里连坐标一起写，oracle 才能验「搜索命中框和 OCR 框有交叠」而不是只验命中。
            expected_pages.append({**dims, "rot": rotation, "lines": [dict(line) for line in lines]})
        doc.save(OUT / name, garbage=3, deflate=True, no_new_id=True)
    return ocr_pages, expected_pages


def main():
    (OUT / "fonts").mkdir(parents=True, exist_ok=True)
    make_font(OUT / "fonts" / "TestCJK.ttf")
    ocr, expected = [], {}
    for name, specs in FIXTURES.items():
        pages, expected_pages = make_fixture(name, specs)
        ocr.extend(pages)
        expected[name] = {"pages": expected_pages}
    for name, content in [("ocr.json", {"pages": ocr}), ("expected.json", {"fixtures": expected})]:
        (OUT / name).write_text(json.dumps(content, ensure_ascii=False, indent=2) + "\n", encoding="utf-8", newline="\n")
    print(f"SEARCHABLE_FIXTURES {len(expected)} PDFs, {len(ocr)} pages, TestCJK.ttf")


if __name__ == "__main__":
    main()
