# 旋转页面的 MuPDF 反查：只看产物字节与 MuPDF 自己读出来的东西，不信引擎的报告。
# 验五件事：① 每页的 /Rotate 正好是「原件 + 要转的角度」；② 显示尺寸按转向换宽高；
# ③ 原词一个没丢、词框坐标与原件逐点一致（正文一个字节没挪）；④ 角上那块黑方块与
# 顶点词一起转到该去的角；⑤ 整页像素等于「原件把 /Rotate 改成这个值」的像素。
# 跑法：python tests/check_rotate.py
import hashlib
import json
import os
import sys

import numpy as np
import pymupdf

try:
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
except Exception:
    pass

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT = os.path.join(ROOT, "tests", "rotate", "out")
SRC = os.path.join(ROOT, "tests", "rotate", "四向.pdf")
DPI = 72

# 每份产物期望的转向：按「原件转向 + 这轮要做的操作」手算，不抄引擎报告
JOBS = {
    "全份90.pdf": [90, 180, 270, 0, 90],
    "全份180.pdf": [180, 270, 0, 90, 180],
    "选页90.pdf": [90, 90, 270, 270, 0],
    "设为0.pdf": [0, 0, 0, 0, 0],
    "设为270.pdf": [270, 270, 270, 270, 270],
    "负90.pdf": [270, 0, 90, 180, 270],
    "越界页.pdf": [90, 90, 180, 270, 0],
}

# PDF /Rotate 的显示口径：原件里那块方块在显示面上会落到哪个角（y 向下）
CORNER = {0: "TL", 90: "TR", 180: "BR", 270: "BL"}
OPP = {"TL": "BR", "TR": "BL", "BL": "TR", "BR": "TL"}

musts = []
rows = []


def must(name, ok, got=None):
    musts.append({"name": name, "ok": bool(ok), "got": got})


def near(a, b, tol=0.01):
    return abs(a - b) <= tol


def render_sha(page):
    return hashlib.sha256(page.get_pixmap(dpi=DPI, colorspace=pymupdf.csGRAY).samples).hexdigest()


def dark_corners(page):
    pm = page.get_pixmap(dpi=DPI, colorspace=pymupdf.csGRAY)
    a = np.frombuffer(pm.samples, dtype=np.uint8).reshape(pm.height, pm.width)
    w, h, s = pm.width, pm.height, 60
    boxes = {
        "TL": a[5:5 + s, 5:5 + s], "TR": a[5:5 + s, w - 5 - s:w - 5],
        "BL": a[h - 5 - s:h - 5, 5:5 + s], "BR": a[h - 5 - s:h - 5, w - 5 - s:w - 5],
    }
    return {k: int((v < 100).sum()) for k, v in boxes.items()}


def corner_of(page, rect):
    """把原件（未旋转坐标系）里的词框经 page.rotation_matrix 搬到显示面，看落在哪个角。"""
    m = page.rotation_matrix
    p0 = pymupdf.Point(rect[0], rect[3]) * m
    p1 = pymupdf.Point(rect[2], rect[1]) * m
    cx, cy = (p0.x + p1.x) / 2, (p0.y + p1.y) / 2
    return ("T" if cy < page.rect.height / 2 else "B") + ("L" if cx < page.rect.width / 2 else "R")


def unrot(oracle_page):
    """oracle 记的 w/h 是原件当时的显示尺寸；换回未旋转的纸张尺寸。"""
    w, h = oracle_page["w"], oracle_page["h"]
    return (h, w) if oracle_page["rot"] in (90, 270) else (w, h)


def main():
    oracle = json.load(open(os.path.join(ROOT, "tests", "rotate", "oracle.json"), encoding="utf-8"))
    src_sha = hashlib.sha256(open(SRC, "rb").read()).hexdigest()
    must("夹具未被改动（sha256 与 oracle 一致）", src_sha == oracle["sha256"], src_sha)

    produced = sorted(f for f in os.listdir(OUT) if f.endswith(".pdf")) if os.path.isdir(OUT) else []
    must("产物正好 7 份、干跑那份没落盘",
         produced == sorted(JOBS) and not os.path.exists(os.path.join(OUT, "干跑.pdf")), produced)

    for name, want_rots in JOBS.items():
        path = os.path.join(OUT, name)
        if not os.path.exists(path):
            must(f"{name}：产物存在", False, path)
            continue
        doc = pymupdf.open(path)
        got_rots = [p.rotation for p in doc]
        must(f"{name}：每页 /Rotate 是 {want_rots}", got_rots == want_rots, got_rots)

        page_rows, bad = [], []
        for i, page in enumerate(doc):
            o = oracle["pages"][i]
            rot = page.rotation
            uw, uh = unrot(o)
            want_disp = [uh, uw] if rot in (90, 270) else [uw, uh]
            disp = [round(page.rect.width, 3), round(page.rect.height, 3)]

            got_words = [w[4] for w in page.get_text("words")]
            words_ok = got_words == o["words"]
            if not words_ok:
                bad.append(f"p{i + 1} 词表 {got_words}")

            marks = {}
            for w in page.get_text("words"):
                if w[4] in (m["text"] for m in o["marks"]):
                    marks[w[4]] = [round(v, 3) for v in w[:4]]
            marks_ok = all(
                m["text"] in marks and all(near(a, b) for a, b in zip(marks[m["text"]], m["rect"]))
                for m in o["marks"])
            if not marks_ok:
                bad.append(f"p{i + 1} 词框 {marks}")

            size_ok = near(disp[0], want_disp[0], 0.01) and near(disp[1], want_disp[1], 0.01)
            if not size_ok:
                bad.append(f"p{i + 1} 显示尺寸 {disp} 期望 {want_disp}")

            dark = dark_corners(page)
            want_corner = CORNER[rot]
            dark_hit = max(dark, key=dark.get) if max(dark.values()) else None
            corner_ok = dark_hit == want_corner and dark[want_corner] > 800
            if not corner_ok:
                bad.append(f"p{i + 1} 方块落在 {dark_hit} 期望 {want_corner} {dark}")

            first, second = o["marks"][0], o["marks"][1]
            mark_corner = [corner_of(page, first["rect"]), corner_of(page, second["rect"])]
            marks_corner_ok = mark_corner == [want_corner, OPP[want_corner]]
            if not marks_corner_ok:
                bad.append(f"p{i + 1} 顶点词落在 {mark_corner} 期望 {[want_corner, OPP[want_corner]]}")

            # 整页像素：拿原件把 /Rotate 改成这个值再渲，必须逐字节相同
            s = pymupdf.open(SRC)
            s[i].set_rotation(rot)
            want_sha = render_sha(s[i])
            s.close()
            got_sha = render_sha(page)
            render_ok = got_sha == want_sha
            if not render_ok:
                bad.append(f"p{i + 1} 像素 {got_sha[:12]}≠{want_sha[:12]}")

            untouched = rot == o["rot"]
            same_as_oracle = (not untouched) or got_sha == o["renderSha"]
            if not same_as_oracle:
                bad.append(f"p{i + 1} 没选中的页像素变了")

            page_rows.append({
                "page": i + 1, "rot": rot, "wantRot": want_rots[i], "disp": disp, "wantDisp": want_disp,
                "wordsOk": words_ok, "marksOk": marks_ok, "corner": dark_hit, "wantCorner": want_corner,
                "markCorners": mark_corner, "dark": dark, "renderSha": got_sha, "untouched": untouched,
            })
        doc.close()
        rows.append({"file": name, "rots": got_rots, "wantRots": want_rots, "pages": page_rows})
        must(f"{name}：5 页的转向 / 显示尺寸 / 词表 / 词框 / 角 / 像素全对（5×6 项）", not bad, bad)

    # 选页那份：没选中的页与原件逐像素相同（转向没变、内容没动）
    sel = next((r for r in rows if r["file"] == "选页90.pdf"), None)
    if sel:
        got = {p["page"]: p["renderSha"] == oracle["pages"][p["page"] - 1]["renderSha"] for p in sel["pages"]}
        must("选页90.pdf：第 2/4/5 页与原件逐像素相同（没被顺手重排）",
             all(got[p] for p in (2, 4, 5)) and not got[1] and not got[3], got)

    now = hashlib.sha256(open(SRC, "rb").read()).hexdigest()
    must("整轮反查后源文件仍一个字节没动", now == oracle["sha256"], now)

    fails = [m for m in musts if not m["ok"]]
    out = {"ok": not fails, "jobs": len(rows), "pages": sum(len(r["pages"]) for r in rows),
           "must": len(musts), "rows": rows, "failed": fails}
    with open(os.path.join(ROOT, "tests", "rotate-check.json"), "w", encoding="utf-8") as f:
        json.dump(out, f, ensure_ascii=False, indent=2)
    print("CHECK " + json.dumps({
        "ok": not fails, "jobs": out["jobs"], "pages": out["pages"],
        "must": len(musts), "failed": [m["name"] + "=" + json.dumps(m["got"], ensure_ascii=False) for m in fails]
    }, ensure_ascii=False))
    return 0 if not fails else 1


if __name__ == "__main__":
    sys.exit(main())
