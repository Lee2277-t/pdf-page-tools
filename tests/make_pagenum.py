# 加页码夹具：五页，前四页覆盖 /Rotate 0 / 90 / 180 / 270，各写一个能认出来的原词；
# 第五页只有 60×40 磅，用来验「这么小的页放不下页码就如实跳过」。
# 用 PyMuPDF 写（和引擎无关），随同一份 oracle 记下 MuPDF 独立读出的原词与坐标、
# 页面显示尺寸与转向 —— 反查脚本拿它当裁判。
# 跑法：python tests/make_pagenum.py
import hashlib
import json
import os
import sys

import pymupdf

try:
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
except Exception:
    pass

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT = os.path.join(ROOT, "tests", "pagenum")

PAGES = [
    {"w": 595, "h": 842, "rot": 0, "word": "ORIGIN-ZERO", "pos": (72, 120)},
    {"w": 842, "h": 595, "rot": 90, "word": "ORIGIN-NINETY", "pos": (72, 120)},
    {"w": 595, "h": 842, "rot": 180, "word": "ORIGIN-ONEEIGHTY", "pos": (72, 120)},
    {"w": 595, "h": 842, "rot": 270, "word": "ORIGIN-TWOSEVENTY", "pos": (72, 120)},
    {"w": 60, "h": 40, "rot": 0, "word": "TINY", "pos": (4, 18)},
]

# 平页夹具：五页都是 595×842，没有放不下的小页 —— 用来验「整份都加 + 起始号≠1 → 写页码标签」
FLAT_WORDS = ["FLAT-ONE", "FLAT-TWO", "FLAT-THREE", "FLAT-FOUR", "FLAT-FIVE"]


def build(path):
    doc = pymupdf.open()
    for spec in PAGES:
        page = doc.new_page(width=spec["w"], height=spec["h"])
        page.insert_text(spec["pos"], spec["word"], fontname="helv", fontsize=14, color=(0, 0, 0))
        if spec["rot"]:
            page.set_rotation(spec["rot"])
    doc.save(path, garbage=3, deflate=True)
    doc.close()


def build_flat(path):
    doc = pymupdf.open()
    for i, word in enumerate(FLAT_WORDS):
        page = doc.new_page(width=595, height=842)
        page.insert_text((72, 120), word, fontname="helv", fontsize=14, color=(0, 0, 0))
    doc.save(path, garbage=3, deflate=True)
    doc.close()


def build_labeled(path):
    """原件自带罗马数字页码标签（前言那种写法）：i～v。加页码时不该覆盖它。"""
    doc = pymupdf.open()
    for i, word in enumerate(FLAT_WORDS):
        page = doc.new_page(width=595, height=842)
        page.insert_text((72, 120), word, fontname="helv", fontsize=14, color=(0, 0, 0))
    doc.set_page_labels([{"startpage": 0, "prefix": "", "style": "r", "firstpagenum": 1}])
    doc.save(path, garbage=3, deflate=True)
    doc.close()


def oracle(path):
    doc = pymupdf.open(path)
    rows = []
    for i, page in enumerate(doc):
        words = page.get_text("words")
        hit = [w for w in words if w[4] == PAGES[i]["word"]]
        rows.append({
            "page": i + 1,
            "rot": page.rotation,
            "w": round(page.rect.width, 3),
            "h": round(page.rect.height, 3),
            "word": PAGES[i]["word"],
            "rect": [round(v, 3) for v in hit[0][:4]] if hit else None,
            "words": [w[4] for w in words],
        })
    doc.close()
    return rows


def main():
    os.makedirs(OUT, exist_ok=True)
    src = os.path.join(OUT, "四向.pdf")
    build(src)
    rows = oracle(src)
    flat = os.path.join(OUT, "平页.pdf")
    build_flat(flat)
    labeled = os.path.join(OUT, "罗马页.pdf")
    build_labeled(labeled)
    with pymupdf.open(labeled) as d:
        labeled_labels = [p.get_label() for p in d]
    with pymupdf.open(flat) as d:
        flat_words = [p.get_text("text").strip() for p in d]
    data = {
        "file": "四向.pdf",
        "sha256": hashlib.sha256(open(src, "rb").read()).hexdigest(),
        "pages": rows,
        "tinyPage": 5,
        "flat": {
            "file": "平页.pdf",
            "sha256": hashlib.sha256(open(flat, "rb").read()).hexdigest(),
            "pages": len(flat_words),
            "words": flat_words,
        },
        "labeled": {
            "file": "罗马页.pdf",
            "sha256": hashlib.sha256(open(labeled, "rb").read()).hexdigest(),
            "pages": len(labeled_labels),
            "labels": labeled_labels,
        },
    }
    with open(os.path.join(OUT, "oracle.json"), "w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False, indent=2)
    print("PAGENUM_FIXTURE " + json.dumps({
        "file": src,
        "pages": len(rows),
        "rots": [r["rot"] for r in rows],
        "dims": [[r["w"], r["h"]] for r in rows],
        "wordsOk": all(r["rect"] for r in rows),
        "flatPages": len(flat_words),
        "labeledLabels": labeled_labels,
    }, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
