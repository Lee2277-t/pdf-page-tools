# 旋转夹具：五页，覆盖 /Rotate 0 / 90 / 180 / 270 与一页竖版。
# 每页左下角一个黑色实心块（验「整页图形跟着转」）+ 左下 / 右上各一个能认出来的词
# （验「文字跟着转、一个字没丢」）。用 PyMuPDF 写，随同一份 oracle 记下 MuPDF
# 独立读出的转向、显示尺寸、词框与源页渲染哈希 —— 反查脚本拿它当裁判。
# 跑法：python tests/make_rotate.py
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
OUT = os.path.join(ROOT, "tests", "rotate")

PAGES = [
    {"w": 300, "h": 200, "rot": 0, "bl": "MARK-BL", "tr": "MARK-TR"},
    {"w": 300, "h": 200, "rot": 90, "bl": "PRE-NINETY", "tr": "TOP-NINETY"},
    {"w": 300, "h": 200, "rot": 180, "bl": "PRE-ONEEIGHTY", "tr": "TOP-ONEEIGHTY"},
    {"w": 300, "h": 200, "rot": 270, "bl": "PRE-TWOSEVENTY", "tr": "TOP-TWOSEVENTY"},
    {"w": 200, "h": 300, "rot": 0, "bl": "TALL-BL", "tr": "TALL-TR"},
]


def build(path):
    doc = pymupdf.open()
    for spec in PAGES:
        page = doc.new_page(width=spec["w"], height=spec["h"])
        # 左下角实心块：跟着页面转向走，反查用它判「整页图形没被重排」
        page.draw_rect(pymupdf.Rect(8, 8, 48, 48), color=None, fill=(0, 0, 0), width=0)
        page.insert_text((12, 62), spec["bl"], fontname="helv", fontsize=11, color=(0, 0, 0))
        page.insert_text((spec["w"] - 110, spec["h"] - 12), spec["tr"], fontname="helv", fontsize=11, color=(0, 0, 0))
        if spec["rot"]:
            page.set_rotation(spec["rot"])
    doc.save(path, garbage=3, deflate=True)
    doc.close()


def pix_hash(page):
    # 口径与 check_rotate.py 完全一致：72 dpi 灰度、无 alpha
    pix = page.get_pixmap(dpi=72, colorspace=pymupdf.csGRAY)
    return hashlib.sha256(pix.samples).hexdigest()


def oracle(path):
    doc = pymupdf.open(path)
    rows = []
    for i, page in enumerate(doc):
        words = page.get_text("words")
        want = [PAGES[i]["bl"], PAGES[i]["tr"]]
        rows.append({
            "page": i + 1,
            "rot": page.rotation,
            "w": round(page.rect.width, 3),
            "h": round(page.rect.height, 3),
            "words": [w[4] for w in words],
            "marks": [{
                "text": t,
                "rect": [round(v, 3) for v in next(w for w in words if w[4] == t)[:4]],
            } for t in want],
            "renderSha": pix_hash(page),
        })
    doc.close()
    return rows


def main():
    os.makedirs(OUT, exist_ok=True)
    src = os.path.join(OUT, "四向.pdf")
    build(src)
    rows = oracle(src)
    data = {
        "file": "四向.pdf",
        "sha256": hashlib.sha256(open(src, "rb").read()).hexdigest(),
        "pages": rows,
        "size": os.path.getsize(src),
    }
    with open(os.path.join(OUT, "oracle.json"), "w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False, indent=2)
    print("ROTATE_FIXTURE " + json.dumps({
        "file": src,
        "bytes": data["size"],
        "pages": len(rows),
        "rots": [r["rot"] for r in rows],
        "dims": [[r["w"], r["h"]] for r in rows],
        "marksOk": all(len(r["marks"]) == 2 for r in rows),
        "words": [len(r["words"]) for r in rows],
    }, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
