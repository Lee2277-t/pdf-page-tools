# 加页码的 MuPDF 反查：只看产物字节与 MuPDF 自己读出来的东西，不信引擎的报告。
# 验四件事：① 原词一个没丢、坐标与原件完全一致；② 页码是能取出来的真文字、字号 / 位置对得上；
# ③ 除页码那一小条，整页像素一个点都没变；④ 没选中的页整页逐像素相同。
# 跑法：python tests/check_pagenum.py
import json
import hashlib
import os
import sys

import numpy as np
import pymupdf

try:
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
except Exception:
    pass

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT = os.path.join(ROOT, "tests", "pagenum", "out")
SRC = os.path.join(ROOT, "tests", "pagenum", "四向.pdf")
DPI = 144

musts = []


def must(name, ok, got=None):
    musts.append({"name": name, "ok": bool(ok), "got": got})


def near(a, b, tol=0.01):
    return abs(a - b) <= tol


def words(page):
    return page.get_text("words")


def extras(page, orig):
    return [w for w in words(page) if w[4] != orig]


def span_size(page, text):
    d = page.get_text("dict")
    for b in d["blocks"]:
        for l in b.get("lines", []):
            for s in l.get("spans", []):
                if text in s["text"]:
                    return s["size"]
    return None


def pix(page):
    return page.get_pixmap(dpi=DPI, alpha=False)


def arr(p):
    return np.frombuffer(p.samples, dtype=np.uint8).reshape(p.height, p.width, p.n)[:, :, :3]


def band_px(page, rec, pad=3.0):
    """引擎报的页码显示坐标 → MuPDF 顶朝下的像素框（外扩 pad 磅）"""
    s = DPI / 72.0
    H = page.rect.height
    x0 = (rec["x"] - pad) * s
    x1 = (rec["x"] + rec["w"] + pad) * s
    y0 = (H - rec["y"] - rec["h"] * 1.15 - pad) * s
    y1 = (H - rec["y"] + rec["h"] * 0.35 + pad) * s
    return max(0, int(x0)), max(0, int(y0)), min(page.rect.width * s, int(x1) + 1), min(H * s, int(y1) + 1)


def w2d(w, page):
    """MuPDF 的词框在「未旋转的用户空间」（y 朝下）；换回引擎报的显示坐标（y 朝下）。
    /Rotate 90 的显示 x 轴对应用户 +y、显示 y 轴对应用户 −x，依此类推。"""
    cb = page.cropbox
    W, H, rot = cb.width, cb.height, page.rotation
    Dh = page.rect.height
    pts = []
    for mx, my in [(w[0], w[1]), (w[2], w[1]), (w[0], w[3]), (w[2], w[3])]:
        x, y = mx, H - my
        if rot == 0:
            ux, uy = x, y
        elif rot == 90:
            ux, uy = y, W - x
        elif rot == 180:
            ux, uy = W - x, H - y
        else:
            ux, uy = H - y, x
        pts.append((ux, Dh - uy))
    xs = [p[0] for p in pts]
    ys = [p[1] for p in pts]
    return min(xs), min(ys), max(xs), max(ys)


def census(page, orig):
    ex = extras(page, orig)
    return [w[4] for w in ex], ex


def main():
    oracle = json.load(open(os.path.join(ROOT, "tests", "pagenum", "oracle.json"), encoding="utf-8"))
    rep = json.load(open(os.path.join(ROOT, "tests", "pagenum-report.json"), encoding="utf-8"))
    src = pymupdf.open(SRC)
    rows = {r["job"]: r for r in rep["rows"]}
    src_pix = [arr(pix(p)) for p in src]

    # 每个产物：应有页码的页 → 该页的完整页码文字；None = 这一页不该多出任何字
    CASES = {
        "默认.pdf": {1: "1/5", 2: "2/5", 3: "3/5", 4: "4/5", 5: None},
        "左下起7.pdf": {1: "Page 7 of 5", 2: "Page 8 of 5", 3: "Page 9 of 5", 4: "Page 10 of 5", 5: None},
        "右上.pdf": {1: "1", 2: "2", 3: "3", 4: "4", 5: None},
        "选页.pdf": {1: None, 2: "10", 3: None, 4: "11", 5: None},
        "越界值.pdf": {1: "1", 2: "2", 3: "3", 4: "4", 5: None},
        "红色.pdf": {1: "1", 2: "2", 3: "3", 4: "4", 5: None},
    }

    total_out = 0
    for name, expect in CASES.items():
        path = os.path.join(OUT, name)
        must(f"{name}：产物存在", os.path.exists(path), path)
        if not os.path.exists(path):
            continue
        total_out += 1
        doc = pymupdf.open(path)
        row = rows[name]
        must(f"{name}：页数还是 {len(oracle['pages'])}", len(doc) == len(oracle["pages"]),
             [len(doc), len(oracle["pages"])])
        must(f"{name}：每页转向没被改动",
             all(p.rotation == oracle["pages"][i]["rot"] for i, p in enumerate(doc)),
             [p.rotation for p in doc])
        must(f"{name}：报告 drawn={row['drawn']} 与逐页应画数一致",
             row["drawn"] == sum(1 for v in expect.values() if v is not None), row["drawn"])

        for i, page in enumerate(doc):
            meta = oracle["pages"][i]
            orig = meta["word"]
            # ① 原词还在、坐标一个数都不差
            hit = [w for w in words(page) if w[4] == orig]
            must(f"{name} p{i+1}：原词「{orig}」还在且只出现一次", len(hit) == 1, len(hit))
            if hit and meta["rect"]:
                got = [round(v, 3) for v in hit[0][:4]]
                must(f"{name} p{i+1}：原词坐标与原件一致（差 ≤ 0.01 磅）",
                     all(near(a, b) for a, b in zip(got, meta["rect"])), [got, meta["rect"]])

            want = expect[i + 1]
            got_words, ex = census(page, orig)
            if want is None:
                must(f"{name} p{i+1}：没有多出任何字（这一页没选中 / 放不下）", not ex, got_words)
            else:
                must(f"{name} p{i+1}：页码能取出、文字是「{want}」",
                     " ".join(got_words) == want, got_words)

            # ③ 像素：除页码那一条，整页一个点没变
            a = src_pix[i]
            b = arr(pix(page))
            must(f"{name} p{i+1}：渲染尺寸与原件相同", a.shape == b.shape, [a.shape, b.shape])
            if a.shape != b.shape:
                continue
            mask = np.any(a != b, axis=2)
            if want is None:
                must(f"{name} p{i+1}：没加页码的页逐像素完全相同", int(mask.sum()) == 0, int(mask.sum()))
                continue
            rec = next((x for x in row["pages"] if x["page"] == i + 1), None)
            if not rec:
                must(f"{name} p{i+1}：报告里有这一页的落点", False, None)
                continue
            px0, py0, px1, py1 = band_px(page, rec)
            outside = mask.copy()
            outside[py0:py1, px0:px1] = False
            inside = int(mask.sum()) - int(outside.sum())
            must(f"{name} p{i+1}：页码框外零像素变化", int(outside.sum()) == 0, int(outside.sum()))
            must(f"{name} p{i+1}：页码框内确有像素变化（真画上去了）", inside > 10, inside)

            # ② 字号与落点（MuPDF 的 bbox，显示坐标）
            sz = span_size(page, want)
            must(f"{name} p{i+1}：字号 = {row['size']}（MuPDF 读 {sz}）",
                 sz is not None and near(sz, row["size"], 0.6), [sz, row["size"]])
            w = ex[0]
            bx0, by0, bx1, by1 = w2d(w[:4], page)
            W, H = page.rect.width, page.rect.height
            m = row["margin"]
            cx = (bx0 + bx1) / 2
            if name == "默认.pdf":
                must(f"{name} p{i+1}：底部居中（bbox 中心 ≈ 半宽）", near(cx, W / 2, 2.0), [cx, W / 2])
                must(f"{name} p{i+1}：贴着下边距（bbox 底 ≈ H − 28）", near(by1, H - m, 4.0), [by1, H - m])
            elif name == "左下起7.pdf":
                must(f"{name} p{i+1}：左对齐（bbox 左 ≈ 20 磅）", near(bx0, m, 2.0), [bx0, m])
                must(f"{name} p{i+1}：贴着下边距（bbox 底 ≈ H − 20）", near(by1, H - m, 4.0), [by1, H - m])
            elif name == "右上.pdf":
                must(f"{name} p{i+1}：右对齐（bbox 右 ≈ W − 36）", near(bx1, W - m, 2.0), [bx1, W - m])
                must(f"{name} p{i+1}：贴着上边距（bbox 顶 ≈ 36）", near(by0, m, 4.0), [by0, m])
            elif name == "红色.pdf":
                must(f"{name} p{i+1}：左上角（bbox 左 ≈ 28、顶 ≈ 28）",
                     near(bx0, m, 2.0) and near(by0, m, 4.0), [bx0, by0])

            if name == "红色.pdf":
                sub = b[py0:py1, px0:px1].astype(int)
                red = int(((sub[:, :, 0] > sub[:, :, 1] + 20) & (sub[:, :, 0] > sub[:, :, 2] + 20)).sum())
                must(f"{name} p{i+1}：页码真是红的（红通道占优的像素 {red} 个）", red > 20, red)

        doc.close()

    # 越界值：字号被夹到 6、边距落回 28，反查读出的字号也得是 6
    doc = pymupdf.open(os.path.join(OUT, "越界值.pdf"))
    must("越界值：MuPDF 读出的页码字号是 6 磅（和报告一致）", near(span_size(doc[0], "1") or 0, 6, 0.6),
         span_size(doc[0], "1"))
    doc.close()

    # ⑤ 页码标签（/PageLabels）：全由 MuPDF 自己读，不看引擎报告
    lp = os.path.join(OUT, "标签.pdf")
    if os.path.exists(lp):
        doc = pymupdf.open(lp)
        got = [p.get_label() for p in doc]
        spec = doc.get_page_labels()
        must("标签.pdf：MuPDF 读到的每页标签是 7～11", got == ["7", "8", "9", "10", "11"], got)
        must("标签.pdf：只有一条 /Nums（style D、起始 7、从第 0 页起）",
             len(spec) == 1 and spec[0].get("style") == "D" and spec[0].get("firstpagenum") == 7
             and spec[0].get("startpage") == 0, spec)
        must("标签.pdf：纸面文字还是 7～11（标签和纸面一致）",
             [" ".join(w[4] for w in extras(p, oracle["flat"]["words"][i])) for i, p in enumerate(doc)]
             == ["7", "8", "9", "10", "11"],
             [" ".join(w[4] for w in extras(p, oracle["flat"]["words"][i])) for i, p in enumerate(doc)])
        doc.close()
    else:
        must("标签.pdf：产物存在", False, lp)

    # 原件自带罗马数字标签：一个都不许覆盖
    lp = os.path.join(OUT, "原件有标签.pdf")
    if os.path.exists(lp):
        doc = pymupdf.open(lp)
        got = [p.get_label() for p in doc]
        must("原件有标签.pdf：原来的 i～v 一字不动", got == oracle["labeled"]["labels"], got)
        doc.close()
    else:
        must("原件有标签.pdf：产物存在", False, lp)

    # 没写标签的几份：MuPDF 读到的仍是默认物理页序
    for name in ["选页标签.pdf", "关标签.pdf", "默认.pdf", "左下起7.pdf", "右上.pdf", "选页.pdf"]:
        p = os.path.join(OUT, name)
        if not os.path.exists(p):
            must(f"{name}：产物存在", False, p)
            continue
        doc = pymupdf.open(p)
        got = [page.get_label() for page in doc]
        # 没有 /PageLabels 时 MuPDF 的 get_label() 一律给空串（阅读器这时按物理页序显示）
        must(f"{name}：没写 /PageLabels（MuPDF 读出来全是空标签）",
             got == [""] * len(doc) and len(doc.get_page_labels()) == 0, got)
        doc.close()

    # 选页那份：纸面上有 7/8/9，但没有标签 —— 编号只落在纸面，阅读器页码栏不动
    p = os.path.join(OUT, "选页标签.pdf")
    if os.path.exists(p):
        doc = pymupdf.open(p)
        got = [" ".join(w[4] for w in extras(page, oracle["flat"]["words"][i])) for i, page in enumerate(doc)]
        must("选页标签.pdf：第 1～3 页纸面是 7/8/9、后两页空白，标签仍未写",
             got == ["7", "8", "9", "", ""] and len(doc.get_page_labels()) == 0, got)
        doc.close()

    must("六份产物全部通过页数 / 转向检查", total_out == 6, total_out)
    now = hashlib.sha256(open(SRC, "rb").read()).hexdigest()
    must("源文件在整轮反查后一个字节没动", now == oracle["sha256"], [now, oracle["sha256"]])

    src.close()
    fails = [m for m in musts if not m["ok"]]
    out = {"ok": not fails, "jobs": total_out, "must": len(musts), "failed": fails}
    with open(os.path.join(ROOT, "tests", "pagenum-check.json"), "w", encoding="utf-8") as f:
        json.dump(out, f, ensure_ascii=False, indent=2)
    print("CHECK " + json.dumps({"ok": not fails, "jobs": total_out, "must": len(musts),
                                 "failed": fails}, ensure_ascii=False))
    return 0 if not fails else 1


if __name__ == "__main__":
    sys.exit(main())
