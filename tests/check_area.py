#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""区域抹字的反向核对：用 MuPDF（第三方引擎，不是我们自己那套解码）读 tests/area/out/ 的产物，确认
  1) 圈里的字真读不出来了——判据由 MuPDF 自己按「字方块与圈相交」给出，不采信引擎的算法；
  2) 圈外的字一个都没少，而且位置一个都没动（逐词矩形比对，防「顺手挪版式」）；
  3) 引擎报的条数与 MuPDF 独立数出来的相交条数逐页吻合（少报、多报都算不老实）；
  4) 圈内像素确实是一整块填充色；没圈的页逐像素与原件一致；
  5) 图只是被盖住：图片对象字节不变、张数不变。
跑法：python tests/check_area.py （先跑 tests/probe_area.cjs 生成产物）
"""
import json
import os
import sys

sys.stdout.reconfigure(errors="replace")

import pymupdf

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SRC = os.path.join(ROOT, "tests", "area", "圈区域.pdf")
OUT = os.path.join(ROOT, "tests", "area", "out")
REPORT = os.path.join(ROOT, "tests", "area-report.json")

AREA = (60, 60, 300, 120)          # 显示坐标：原点左上角、y 向下、单位 pt
BLACK = (0, 0, 0)
WHITE = (1, 1, 1)
RED = (1, 0, 0)

fails = []


def bad(msg):
    fails.append(msg)
    print("  ✗ " + msg)


def ok(msg):
    print("  · " + msg)


def words_of(page):
    """取「显示出来后」的字方块：先把 /Rotate 烘进内容再读，坐标系就和圈选块一致了。"""
    page.remove_rotation()
    out = {}
    for w in page.get_text("words"):
        out.setdefault(w[4], []).append(pymupdf.Rect(w[:4]))
    return out


def per_page(row):
    d = {}
    if row.get("perPage"):
        for part in row["perPage"].split(","):
            p, rc = part.split(":")
            d[int(p)] = int(rc.split("/")[0])
    return d


def check_job(name, areas, row, allowed_gone=()):
    """areas = [(页, x, y, w, h, 颜色 0..1)]；row = 探针里那一行的引擎计数"""
    ds, do = pymupdf.open(SRC), pymupdf.open(os.path.join(OUT, name))
    if do.page_count != ds.page_count:
        bad("%s 页数变了（%d→%d）" % (name, ds.page_count, do.page_count))
        return
    engine = per_page(row)
    rects_by_page, cols_by_page = {}, {}
    for a in areas:
        rects_by_page.setdefault(a[0], []).append(pymupdf.Rect(a[1], a[2], a[1] + a[3], a[2] + a[4]))
        cols_by_page.setdefault(a[0], []).append(a[5])
    gone_total = kept_total = 0
    for pno in range(1, ds.page_count + 1):
        ws, wo = words_of(ds[pno - 1]), words_of(do[pno - 1])
        rs = rects_by_page.get(pno, [])
        gone = [t for t in ws if t not in wo]
        hit = sorted([t for t in ws if any(r.intersects(ws[t][0]) for r in rs)])
        for t in hit:
            if t not in gone:
                bad("%s 第%d页「%s」在圈里却还读得出来（漏抹）" % (name, pno, t))
        for t in gone:
            if t not in hit and t not in allowed_gone:
                bad("%s 第%d页「%s」没被圈到（也不是关键词要的），却被抹了" % (name, pno, t))
        for t in ws:
            if t in wo and wo[t] != ws[t]:
                bad("%s 第%d页「%s」位置动了：%s→%s" % (name, pno, t, ws[t], wo[t]))
        if engine.get(pno, 0) != len(hit):
            bad("%s 第%d页引擎报 %s 条，MuPDF 按相交独立数出 %d 条" % (name, pno, engine.get(pno, 0), len(hit)))
        gone_total += len(gone)
        kept_total += len(ws) - len(gone)
        for r, col in zip(rs, cols_by_page.get(pno, [])):
            inset = pymupdf.Rect(r.x0 + 4, r.y0 + 4, r.x1 - 4, r.y1 - 4)
            pix = do[pno - 1].get_pixmap(dpi=72, clip=inset)
            seen = {}
            for y in range(pix.height):
                for x in range(pix.width):
                    seen[pix.pixel(x, y)] = seen.get(pix.pixel(x, y), 0) + 1
            want = tuple(int(round(c * 255)) for c in col)
            if len(seen) != 1 or max(seen, key=seen.get) != want:
                bad("%s 第%d页圈内不是纯色 %s（实际 %s）" % (name, pno, want, sorted(seen)[:3]))
        # 整页没圈、也没关键词要的：像素必须与原件一张不差
        if not rs and pno not in allowed_pages_kw(ds, name):
            if ds[pno - 1].get_pixmap(dpi=72).tobytes("png") != do[pno - 1].get_pixmap(dpi=72).tobytes("png"):
                bad("%s 第%d页没圈任何东西，像素却变了" % (name, pno))
    if row.get("left", 0) or row.get("leftNoPos", 0):
        bad("%s 引擎自查块里还剩 %s 条（读不出位置的 %s 条）" % (name, row.get("left"), row.get("leftNoPos")))
    ok("%s：抹掉 %d 个词、原样留 %d 个词，逐页条数与 MuPDF 的相交判据吻合" % (name, gone_total, kept_total))
    ds.close()
    do.close()


KW_PAGES = {"纯关键词.pdf": {2}, "又圈又删词.pdf": {2}}


def allowed_pages_kw(ds, name):
    """关键词那一趟会改的那几页：不做整页像素比对（另有 tests/check_redact.py 管那条路）"""
    return KW_PAGES.get(name, set())


def main():
    if not os.path.isfile(REPORT):
        bad("没有 %s，先跑 tests/probe_area.cjs" % REPORT)
        sys.exit(1)
    rep = json.load(open(REPORT, encoding="utf-8"))
    rows = {r["job"]: r for r in rep["rows"]}
    for r in rep["must"]:
        if not r["ok"]:
            bad("探针自检没过：%s（实际 %s）" % (r["name"], r["got"]))

    # 三种颜色各钉一条色路：黑（0 0 0 rg，前三页那些块）、白（1 1 1 rg，第 4 页压在图片上的那块）、
    # 红（1 0 0 rg，一页两块的第二个块）。白只有盖在图片上才判得出——黑字删完只剩空白纸，那种块
    # 「盖了」和「没盖」数出来都是白，等于没判；图片底下的像素本来不是白，一数就知道有没有画下来。
    all4 = [(p, AREA[0], AREA[1], AREA[2], AREA[3], WHITE if p == 4 else BLACK) for p in (1, 2, 3, 4)]
    check_job("全圈四页.pdf", all4, rows["全圈四页.pdf"])
    check_job("只圈模板页.pdf", [(2, AREA[0], AREA[1], AREA[2], AREA[3], BLACK)], rows["只圈模板页.pdf"])
    check_job("只圈旋转页.pdf", [(3, AREA[0], AREA[1], AREA[2], AREA[3], BLACK)], rows["只圈旋转页.pdf"])
    check_job("圈住空白.pdf", [(1, 60, 400, 200, 60, BLACK)], rows["圈住空白.pdf"])
    check_job("卡着边界.pdf", [(2, AREA[0], AREA[1], AREA[2], AREA[3], BLACK)], rows["卡着边界.pdf"])
    check_job("一页两块.pdf",
              [(1, AREA[0], AREA[1], AREA[2], AREA[3], BLACK), (1, 60, 240, 120, 30, RED)],
              rows["一页两块.pdf"])
    check_job("收不了的圈.pdf", [(1, AREA[0], AREA[1], AREA[2], AREA[3], BLACK)], rows["收不了的圈.pdf"])
    check_job("页号超了.pdf", [], rows["页号超了.pdf"])
    check_job("没勾这页.pdf", [], rows["没勾这页.pdf"])
    check_job("纯关键词.pdf", [], rows["纯关键词.pdf"], allowed_gone=("MOBANZHONG4455",))
    check_job("又圈又删词.pdf", all4, rows["又圈又删词.pdf"], allowed_gone=("MOBANZHONG4455",))

    # 图片只被盖住：对象字节与张数都得原样
    d0, d1 = pymupdf.open(SRC), pymupdf.open(os.path.join(OUT, "全圈四页.pdf"))
    i0, i1 = d0[3].get_images(full=True), d1[3].get_images(full=True)
    if len(i0) != len(i1) or len(i1) != 1:
        bad("第4页图片张数变了（%d→%d）" % (len(i0), len(i1)))
    elif d0.xref_stream(i0[0][0]) != d1.xref_stream(i1[0][0]):
        bad("第4页图片对象字节变了")
    else:
        ok("第4页图片：张数与字节原样（引擎报 imgCover=%s，只是被色块盖住）" % rows["全圈四页.pdf"].get("imgCover"))
    if not rows["全圈四页.pdf"].get("imgCover"):
        bad("引擎没把「块里有图、只是盖住」报出来")
    d0.close()
    d1.close()

    for r in rep["rows"]:
        if r["job"] == "干跑不落盘.pdf" and r["bytes"]:
            bad("干跑却落了盘")
    print("CHECK " + json.dumps({"ok": not fails, "cases": len(KW_PAGES) + 9, "failed": fails}, ensure_ascii=False))
    sys.exit(1 if fails else 0)


if __name__ == "__main__":
    main()
