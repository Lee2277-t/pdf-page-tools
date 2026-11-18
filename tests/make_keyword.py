# 命令行「按关键词拆」的夹具（轮 47）：只造文字层，不美化。
# 关键词样本：6 页，第 2 / 3 页各含 INVOICE / CONTRACT，第 5 页把 INVOICE 拆成
# "IN VOICE"（验两边都去空白再比），其余页是干扰页。
# 无文字：纯色块页，没有文字层，用来验「扫描件如实拒绝、不做 OCR」。
# 跑法：python tests/make_keyword.py
from pathlib import Path

import pymupdf

OUT = Path(__file__).resolve().parent / "keyword"

PAGES = [
    "PAGE-1 ORDINARY",
    "PAGE-2 INVOICE 2024",
    "PAGE-3 CONTRACT ALPHA",
    "PAGE-4 ORDINARY",
    "PAGE-5 IN VOICE SPLIT",
    "PAGE-6 ORDINARY",
]


def build_text(path):
    d = pymupdf.open()
    for line in PAGES:
        p = d.new_page(width=595, height=842)
        p.insert_text((72, 100), line, fontsize=24)
    d.save(str(path))
    d.close()
    print("  %s：%d 页 / %d 字节" % (path.name, len(PAGES), path.stat().st_size))


def build_blank(path):
    d = pymupdf.open()
    for i in range(2):
        p = d.new_page(width=595, height=842)
        p.draw_rect(pymupdf.Rect(80, 80, 500, 700), color=None, fill=(0.86, 0.86, 0.86))
    d.save(str(path))
    d.close()
    print("  %s：2 页 / %d 字节（无文字层）" % (path.name, path.stat().st_size))


def main():
    OUT.mkdir(parents=True, exist_ok=True)
    build_text(OUT / "关键词样本.pdf")
    build_blank(OUT / "无文字.pdf")


if __name__ == "__main__":
    main()
