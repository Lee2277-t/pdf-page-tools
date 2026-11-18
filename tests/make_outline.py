# 命令行「按书签拆」的夹具（轮 46）：两级目录 + 前置页 + 同一页挂两条同级书签 + 带非法字符的标题。
# 只造结构不做美化；正文每页一行 "PAGE-N"，方便 MuPDF 反查产物到底是哪几页。
# 跑法：python tests/make_outline.py
from pathlib import Path

import pymupdf

OUT = Path(__file__).resolve().parent / "outline"


def build(path, pages, toc):
    d = pymupdf.open()
    for i in range(pages):
        p = d.new_page(width=595, height=842)
        p.insert_text((72, 100), "PAGE-%d" % (i + 1), fontsize=24)
    if toc:
        d.set_toc(toc)
    d.save(str(path))
    info = d.get_toc()
    d.close()
    print("  %s：%d 页 / %d 字节 / 书签 %s" % (path.name, pages, path.stat().st_size, info))


def main():
    OUT.mkdir(parents=True, exist_ok=True)
    # 第 1 页是前置页（没有书签）；第 5 页故意不挂书签，跟着第二章一起走；第 6 页挂两条同级书签
    toc = [
        [1, "占位第一章", 2],
        [2, "占位第一节", 3],
        [1, "占位第二章/甲:乙", 4],
        [1, "占位附录", 6],
        [1, "占位附录副本", 6],
    ]
    build(OUT / "目录样本.pdf", 6, toc)
    build(OUT / "无目录.pdf", 2, None)


if __name__ == "__main__":
    main()
