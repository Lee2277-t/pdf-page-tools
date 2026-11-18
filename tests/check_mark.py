#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""盖水印的反向核对：用 MuPDF（第三方引擎，不是我们自己那套）读 tests/mark/out/ 的产物，确认
  1) 正文一个字没动——逐页取文（词 + 矩形）与原件一模一样。这是水印最强的一条判据：
     谁要是把水印写成文字、或者顺手重排了内容流，这一条当场红；
  2) 没勾的页逐像素与原件一致（dpi=72 全等），放不下的那一页也不许被硬画；
  3) 引擎报的每页块数不是自说自话：把变化像素按行 / 列投影切带，带数相乘必须等于引擎报的块数；
     再用「同一字号下一块墨 vs 八块墨」的墨迹比把块数钉死；
  4) 半透明真是半透明——压在整页中灰图上的那块，最暗像素必须严格介于水着色与底色之间；
  5) 旋转页显示方向读正：旋转页上那一块的变化外框在屏幕上应该是横的（宽 > 高），
     跟着页面一起躺倒就判失败；
  6) 只多该多的图片对象：新增加的图片数必须等于引擎报的 imageObjects（每种页面转向一张），
     原件那张图的字节一个不改；
  7) 干跑不落盘。
   注：判「这个像素被画上了」要跨过 12 级门槛（见 is_diff）——页面上多了一张带 alpha 的图之后
   MuPDF 换一条合成路径，正文的抗锯齿灰度在 0.5 倍缩放下整体差 ±1 级，那不是水印画上了。
跑法：python tests/check_mark.py （先跑 tests/electron-app 的 PT_MODE=markengine 生成产物）
"""
import hashlib
import json
import os
import re
import sys

sys.stdout.reconfigure(errors="replace")

import pymupdf

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SRC = os.path.join(ROOT, "tests", "mark", "水印夹具.pdf")
OUT = os.path.join(ROOT, "tests", "mark", "out")
REPORT = os.path.join(ROOT, "tests", "mark-report.json")

DPI = 36                      # 分析用：1 像素 = 2 磅，够切带、够量位置，又一页只有 12 万像素
PT_PER_PX = 72.0 / DPI
TOL = 12                      # 「这个像素变了」的门槛（灰度级），见 changed() 的注释
fails = []
cases = 0


def bad(msg):
    fails.append(msg)
    print("  ✗ " + msg)


def ok(msg):
    global cases
    cases += 1
    print("  · " + msg)


def pm(page, dpi=DPI):
    return page.get_pixmap(dpi=dpi)


def words(page):
    """逐词 + 词矩形；两边都按同一种取法（不碰 /Rotate），所以口径自洽"""
    return sorted((w[4], round(w[0], 1), round(w[1], 1), round(w[2], 1), round(w[3], 1))
                  for w in page.get_text("words"))


def is_diff(sa, sb, j):
    """一个像素算不算「被画上了水印」。
       门槛不是放水：往页面上加一张带 alpha 的图之后，MuPDF 换了一条合成路径，正文的抗锯齿
       灰度在 0.5 倍缩放下会整体差 ±1 级（实测 143→144、250→251 这种），那不是水印；
       而水印的墨是 0.5 不透明度压出来的，最小也差上百级，隔得远。"""
    return (abs(sa[j] - sb[j]) >= TOL or abs(sa[j + 1] - sb[j + 1]) >= TOL
            or abs(sa[j + 2] - sb[j + 2]) >= TOL)


def changed(pa, pb):
    """两张同尺寸位图的差异像素：返回（个数, 变化外框（磅，显示坐标原点左上）, 行带, 列带）"""
    if (pa.width, pa.height) != (pb.width, pb.height):
        return None
    n, w, h = pa.n, pa.width, pa.height
    sa, sb = pa.samples, pb.samples
    cnt, rows, cols = 0, [False] * h, [False] * w
    x0 = y0 = 1 << 30
    x1 = y1 = -1
    for i in range(w * h):
        j = i * n
        if is_diff(sa, sb, j):
            cnt += 1
            x, y = i % w, i // w
            if x < x0: x0 = x
            if y < y0: y0 = y
            if x > x1: x1 = x
            if y > y1: y1 = y
            rows[y] = True
            cols[x] = True
    if not cnt:
        return 0, None, [], []
    box = (x0 * PT_PER_PX, y0 * PT_PER_PX, (x1 + 1) * PT_PER_PX, (y1 + 1) * PT_PER_PX)
    return cnt, box, bands(rows), bands(cols)


def bands(mask):
    """把投影切成带：相邻带之间至少要有 6 磅的空档才算两块（水印的间距是 24 磅）"""
    gap = 6.0 / PT_PER_PX
    out, start, prev = [], None, None
    for i, v in enumerate(mask):
        if not v:
            continue
        if start is None:
            start = prev = i
        elif i - prev > gap:
            out.append((start, prev))
            start = i
        prev = i
    if start is not None:
        out.append((start, prev))
    return out


def identical(ds, do, pno):
    a, b = pm(ds[pno - 1], 72), pm(do[pno - 1], 72)
    return bytes(a.samples) == bytes(b.samples)


def image_hashes(doc):
    """文档里的主图（按原始字节哈希，一张透明 PNG 算一张）。
       两个坑：1) 判 Subtype 得用 xref_get_key 而不是拿字符串找 "/Subtype /Image"——
       MuPDF 把字典打出来是 "/Subtype/Image"（中间没空格），而且取键取到的值带斜杠（'/Image'），
       照抄书面写法会一张都数不到；
       2) pdf-lib 把带透明的 PNG 拆成「彩色图 + DeviceGray 的 /SMask」两个图片对象，
       只数没被别人当蒙版用的那张，才对得上引擎报的「嵌了几张图」。"""
    def get(xref, key):
        try:
            kind, val = doc.xref_get_key(xref, key)
        except Exception:
            return None, ""
        return kind, (val or "").strip()

    def ref_of(xref, key):
        kind, val = get(xref, key)
        if kind in ("xref", "ref") and val.split(" ")[0].lstrip("-").isdigit():
            return int(val.split(" ")[0])
        return None

    masked = set(x for x in range(1, doc.xref_length())
                 if ref_of(x, "SMask") is not None)
    out = set()
    for xref in range(1, doc.xref_length()):
        kind, val = get(xref, "Subtype")
        if kind != "name" or val.lstrip("/") != "Image" or xref in masked:
            continue
        data = doc.xref_stream_raw(xref) or b""
        sm = ref_of(xref, "SMask")
        if sm:
            data += (doc.xref_stream_raw(sm) or b"")
        out.add(hashlib.md5(data).hexdigest())
    return out


def image_dims(doc):
    """同 image_hashes，但记下每张主图的像素尺寸：图片水印的「认图」就靠这对数
       （按字节哈希归并，SMask 一起算，免得把蒙版当成另一张图）。"""
    def get(xref, key):
        try:
            kind, val = doc.xref_get_key(xref, key)
        except Exception:
            return None, ""
        return kind, (val or "").strip()

    def ref_of(xref, key):
        kind, val = get(xref, key)
        if kind in ("xref", "ref") and val.split(" ")[0].lstrip("-").isdigit():
            return int(val.split(" ")[0])
        return None

    masked = set(x for x in range(1, doc.xref_length())
                 if ref_of(x, "SMask") is not None)
    out = {}
    for xref in range(1, doc.xref_length()):
        kind, val = get(xref, "Subtype")
        if kind != "name" or val.lstrip("/") != "Image" or xref in masked:
            continue
        data = doc.xref_stream_raw(xref) or b""
        sm = ref_of(xref, "SMask")
        if sm:
            data += (doc.xref_stream_raw(sm) or b"")
        try:
            w = int(float(get(xref, "Width")[1] or 0))
            h = int(float(get(xref, "Height")[1] or 0))
        except ValueError:
            w = h = 0
        out[hashlib.md5(data).hexdigest()] = (w, h)
    return out


def text_core(pix, thr=60):
    """原图里「整块都被字盖住」的像素：自己与周围 8 个邻居都够黑（返回样本下标）。
       判「水印垫在字下面」就量这些像素——它们必须还是原来的黑；抗锯齿边缘不算，
       因为页面上多一张带 alpha 的图之后，MuPDF 换一条合成路径，边缘本就会差 ±1 级。"""
    w, h, n, s = pix.width, pix.height, pix.n, pix.samples
    step = 3 if n >= 3 else 1
    dark = bytearray(w * h)
    for i in range(w * h):
        j = i * n
        if max(s[j:j + step]) < thr:
            dark[i] = 1
    out = []
    for y in range(1, h - 1):
        row = y * w
        for x in range(1, w - 1):
            i = row + x
            if (dark[i] and dark[i - 1] and dark[i + 1] and dark[i - w] and dark[i + w]
                    and dark[i - w - 1] and dark[i - w + 1] and dark[i + w - 1] and dark[i + w + 1]):
                out.append(i * n)
    return out


def core_diff(pa, pb, idx):
    """在一组「字芯」像素上比较两张位图：返回（差 ≥ TOL 的个数, 最大差几级）"""
    step = 3 if pa.n >= 3 else 1
    sa, sb = pa.samples, pb.samples
    cnt, mx = 0, 0
    for j in idx:
        d = max(abs(sa[j + k] - sb[j + k]) for k in range(step))
        if d > mx:
            mx = d
        if d >= TOL:
            cnt += 1
    return cnt, mx


def content_refs(doc, pno):
    """这一页 /Contents 是几条间接流（返回键类型与按顺序的流对象号）。
       pdf-lib 的 drawImage 往原有流末尾追加，所以「条数」不变；
       背景层是自己拼一条新流插到最前面，所以条数 +1、第一条就是它。"""
    kind, val = doc.xref_get_key(doc[pno - 1].xref, "Contents")
    return kind, [int(x) for x in re.findall(r"(\d+)\s+0\s+R", val or "")]


def page_image_dims(doc, pno):
    """这一页资源里挂着的图片（字节哈希 → 像素尺寸）。
       逐页变化的判据是「每一页挂的图不一样」，所以必须按页取，不能拿整份去重后的集合。"""
    out = {}
    for img in doc[pno - 1].get_images(full=True):
        xref, w, h = img[0], img[2], img[3]
        data = doc.xref_stream_raw(xref) or b""
        try:
            kind, val = doc.xref_get_key(xref, "SMask")
        except Exception:
            kind, val = None, ""
        if kind in ("xref", "ref") and (val or "").split(" ")[0].lstrip("-").isdigit():
            data += doc.xref_stream_raw(int(val.split(" ")[0])) or b""
        out[hashlib.md5(data).hexdigest()] = (w, h)
    return out


def main():
    if not os.path.isfile(REPORT):
        bad("没有 %s，先跑 PT_MODE=markengine" % REPORT)
        sys.exit(1)
    rep = json.load(open(REPORT, encoding="utf-8"))
    rows = {r["job"]: r for r in rep["rows"]}
    for r in rep["must"]:
        if not r["ok"]:
            bad("探针自检没过：%s（实际 %s）" % (r["name"], r["got"]))

    d0 = pymupdf.open(SRC)
    base_words = [words(d0[p]) for p in range(d0.page_count)]
    base_imgs = image_hashes(d0)
    dw = [d0[p].rect.width for p in range(d0.page_count)]
    dh = [d0[p].rect.height for p in range(d0.page_count)]

    # ---- 1) 正文取文一模一样（所有产物）：水印只加不改，这一条最硬 ----
    made = [n for n in sorted(os.listdir(OUT)) if n.endswith(".pdf")]
    for name in made:
        d1 = pymupdf.open(os.path.join(OUT, name))
        if d1.page_count != d0.page_count:
            bad("%s 页数变了（%d→%d）" % (name, d0.page_count, d1.page_count))
            d1.close()
            continue
        for p in range(d0.page_count):
            if words(d1[p]) != base_words[p]:
                bad("%s 第%d页正文取文变了——水印不该动正文一个字" % (name, p + 1))
        d1.close()
    ok("%d 份产物逐页取文与原件一模一样（页 %d、正文没被碰）" % (len(made), d0.page_count))

    # ---- 2) 没勾的页 / 放不下的页逐像素一致 ----
    d1 = pymupdf.open(os.path.join(OUT, "只勾第1页.pdf"))
    dirty = [p for p in range(2, 6) if not identical(d0, d1, p)]
    if dirty:
        bad("只勾第1页，第%s页像素却变了" % ",".join(str(p) for p in dirty))
    else:
        ok("只勾第1页：第 2~5 页逐像素与原件一致（dpi=72 全等）")
    if changed(pm(d0[0]), pm(d1[0]))[0] <= 0:
        bad("只勾第1页：第 1 页一个像素也没变，水印根本没画")
    else:
        ok("只勾第1页：第 1 页确实画出了变化（引擎报 %s 块）" % rows["只勾第1页.pdf"]["perPageTiles"][0]["tiles"])
    d1.close()

    d1 = pymupdf.open(os.path.join(OUT, "只勾旋转页单个.pdf"))
    dirty = [p + 1 for p in range(5) if p != 1 and not identical(d0, d1, p + 1)]
    if dirty:
        bad("只勾第2页（旋转页），第%s页像素却变了" % ",".join(str(p) for p in dirty))
    else:
        ok("只勾旋转页：其余四页逐像素一致")
    d1.close()

    d1 = pymupdf.open(os.path.join(OUT, "全太大.pdf"))
    dirty = [p + 1 for p in range(5) if not identical(d0, d1, p + 1)]
    if dirty:
        bad("放不下还硬画：第%s页被改了" % ",".join(str(p) for p in dirty))
    else:
        ok("字号 300 全页放不下：五页逐像素与原件一致（引擎报 tooBig=%s、placed=%s）"
           % (rows["全太大.pdf"]["tooBig"], rows["全太大.pdf"]["placed"]))
    d1.close()

    d1 = pymupdf.open(os.path.join(OUT, "同尺寸单个居中.pdf"))
    if not identical(d0, d1, 4):
        bad("同尺寸单个居中：第 4 页（太小放不下）像素变了")
    else:
        ok("同尺寸单个居中：太小的第 4 页一个像素没动")
    d1.close()

    # ---- 3) 块数不是自说自话：行带 × 列带 == 引擎报的块数；墨迹比 == 块数比 ----
    d1 = pymupdf.open(os.path.join(OUT, "平铺全五页.pdf"))
    tiles = {x["page"]: x["tiles"] for x in rows["平铺全五页.pdf"]["perPageTiles"]}
    ink1 = {}
    for p in (1, 2, 3, 5):
        st = changed(pm(d0[p - 1]), pm(d1[p - 1]))
        if st is None or st[0] <= 0:
            bad("平铺：第%d页没画出任何变化" % p)
            continue
        cnt, box, rb, cb = st
        ink1[p] = cnt
        if len(rb) * len(cb) != tiles[p]:
            bad("平铺：第%d页引擎报 %d 块，MuPDF 按行带 %d × 列带 %d 独立数出 %d 块"
                % (p, tiles[p], len(rb), len(cb), len(rb) * len(cb)))
        else:
            ok("平铺：第%d页 %d 块（行带 %d × 列带 %d）与 MuPDF 独立数出的吻合" % (p, tiles[p], len(rb), len(cb)))
    d1.close()

    d1 = pymupdf.open(os.path.join(OUT, "同尺寸单个居中.pdf"))
    single = changed(pm(d0[0]), pm(d1[0]))[0]
    if not single:
        bad("同尺寸单个居中：第 1 页没有变化，墨迹基准取不到")
    else:
        ratio = ink1.get(1, 0) / float(single)
        if abs(ratio - tiles[1]) / tiles[1] > 0.1:
            bad("墨迹比不吻合：第1页平铺 %d 像素 / 单个 %d 像素 = %.2f，引擎报 %d 块"
                % (ink1.get(1, 0), single, ratio, tiles[1]))
        else:
            ok("墨迹比吻合：平铺 %d 块 ≈ 单个的 %.2f 倍（同一张水印条、同一字号）" % (tiles[1], ratio))
    d1.close()

    # ---- 4) 半透明：压在整页中灰图上的那块必须「透」 ----
    d1 = pymupdf.open(os.path.join(OUT, "只勾图片页平铺.pdf"))
    row = rows["只勾图片页平铺.pdf"]
    op = float(row["opacity"])
    rgb = int(str(row["color"]).split(",")[0])
    base = json.load(open(os.path.join(ROOT, "tests", "mark", "mark.json"), encoding="utf-8"))["gray"][0]
    want = op * rgb + (1 - op) * base          # 该画成什么色：墨色与底色按不透明度加权
    p3 = pm(d0[2])
    vmin0, vmax0 = min(p3.samples), max(p3.samples)
    p3o = pm(d1[2])
    vmin1 = min(p3o.samples)
    st = changed(pm(d0[2]), p3o)
    if vmax0 - vmin0 > 2:
        bad("夹具第 3 页不是整页均色（%d~%d），半透明判据的前提没了" % (vmin0, vmax0))
    elif st[0] <= 0:
        bad("图片页一个像素也没变，水印没画上去")
    elif abs(vmin1 - want) > 12:
        bad("第3页最暗像素 %d：不透明度 %.2f 的 %d 灰墨压在中灰 %d 上，该是 %.0f（±12）"
            % (vmin1, op, rgb, base, want))
    elif vmin1 >= base - 2:
        bad("第3页最暗还是 %d（底色 %d）——水印等于没画" % (vmin1, base))
    elif vmin1 <= rgb + 2:
        bad("第3页最暗 %d 已经贴近墨色 %d——画成了实心，不透明度没生效" % (vmin1, rgb))
    else:
        ok("半透明吻合：中灰 %d 上压不透明度 %.2f 的 %d 灰字，最暗 %d（算出来 %.0f，既没停在底色也没画成实心）"
           % (base, op, rgb, vmin1, want))
    d1.close()

    # ---- 5) 旋转页显示方向读正 ----
    d1 = pymupdf.open(os.path.join(OUT, "只勾旋转页单个.pdf"))
    st = changed(pm(d0[1]), pm(d1[1]))
    strip_w = rows["只勾旋转页单个.pdf"]["stripW"]
    strip_h = rows["只勾旋转页单个.pdf"]["stripH"]
    if not st or not st[1]:
        bad("旋转页没画出变化，方向判据取不到")
    else:
        box = st[1]
        w, h = box[2] - box[0], box[3] - box[1]
        if w <= h:
            bad("旋转页那一块在屏幕上是竖的（%.0f×%.0f）——水印跟着页面躺倒了" % (w, h))
        else:
            want = strip_w / strip_h
            if abs(w / h - want) / want > 0.35:
                bad("旋转页变化外框 %.0f×%.0f（宽高比 %.2f）与水印条 %.0f×%.0f（%.2f）差太远"
                    % (w, h, w / h, strip_w, strip_h, want))
            else:
                ok("旋转页显示方向读正：屏幕上是横的 %.0f×%.0f，宽高比与水印条吻合（%.2f vs %.2f）"
                   % (w, h, w / h, want))
    d1.close()

    # ---- 6) 左上 / 右下各在其角（pos 那套 y 向上的换算） ----
    # 量的对象得说清楚：条子的外框比上面的字大一圈（rasterStrip 左右各留 0.2 字号的空白，
    # 字本身只占条高的一半），所以判据是「墨必须落在按边距算出来的那块框里，并且贴到该贴的那个角」，
    # 而不是「墨的外框等于放置框」——后者会误判成没贴边。
    d1 = pymupdf.open(os.path.join(OUT, "单个左上第1页.pdf"))
    tl = changed(pm(d0[0]), pm(d1[0]))[1]
    d1.close()
    d1 = pymupdf.open(os.path.join(OUT, "单个右下第1页.pdf"))
    br = changed(pm(d0[0]), pm(d1[0]))[1]
    d1.close()
    if not tl or not br:
        bad("左上或右下没画出变化")
    else:
        row = rows["单个左上第1页.pdf"]
        margin = row["margin"]
        sw, sh = row["stripW"], row["stripH"]
        slack = 0.35 * row["size"] + 6        # 墨离条子边缘最远能到多少（留白 + 半个字高）
        W, H = dw[0], dh[0]

        def corner(box, want, tag):
            """want = (锚点边距算出的放置框, 墨该落在哪一半)"""
            px0, py0, px1, py1 = want
            if not (px0 - 2 <= box[0] and box[2] <= px1 + 2 and py0 - 2 <= box[1] and box[3] <= py1 + 2):
                return "%s 的墨跑出了按边距算出来的那块框：墨 %s，框 %s" % (tag, str(box), str(want))
            near_x = (box[0] - px0) if tag == "左上" else (px1 - box[2])
            near_y = (box[1] - py0) if tag == "左上" else (py1 - box[3])
            if near_x > slack or near_y > slack:
                return "%s 的墨没贴到角：离角横 %.0f 磅、纵 %.0f 磅（条子留白最多 %.0f 磅）" % (tag, near_x, near_y, slack)
            cx, cy = (box[0] + box[2]) / 2.0, (box[1] + box[3]) / 2.0
            if (cx > W / 2 or cy > H / 2) if tag == "左上" else (cx < W / 2 or cy < H / 2):
                return "%s 的墨中心落到了别半个页面：中心 (%.0f, %.0f)、页面 %.0f×%.0f" % (tag, cx, cy, W, H)
            return None

        e = corner(tl, (margin, margin, margin + sw, margin + sh), "左上") or \
            corner(br, (W - margin - sw, H - margin - sh, W - margin, H - margin), "右下")
        if e:
            bad(e)
        elif tl == br:
            bad("左上与右下量到同一块墨：%s——pos 没起作用" % str(tl))
        else:
            ok("四角定位对：左上墨 %s 落在框 (%.0f,%.0f,%.0f,%.0f) 的左上角、右下墨 %s 落在右下角落（页 %.0f×%.0f、边距 %s 磅）"
               % (tuple(round(v, 1) for v in tl), margin, margin, margin + sw, margin + sh,
                  tuple(round(v, 1) for v in br), W, H, margin))

    # ---- 7) 只多该多的图片对象 ----
    for name, want in [("平铺全五页.pdf", 2), ("只勾第1页.pdf", 1), ("只勾旋转页单个.pdf", 1),
                       ("全太大.pdf", 0), ("只勾图片页平铺.pdf", 1),
                       ("图片平铺全五页.pdf", 2), ("图片单个右下第1页.pdf", 1),
                       ("图片只勾旋转页.pdf", 1), ("图片太大放不下.pdf", 0),
                       ("图片JPEG.pdf", 1), ("大图降采样.pdf", 1),
                       ("背景层平铺.pdf", 2), ("背景层压在字上.pdf", 1),
                       ("前景压在字上.pdf", 1), ("背景层逐页变化.pdf", 4)]:
        d1 = pymupdf.open(os.path.join(OUT, name))
        new = image_hashes(d1) - base_imgs
        gone = base_imgs - image_hashes(d1)
        got = len(new)
        engine = rows[name]["imageObjects"]
        if got != want or engine != want:
            bad("%s 新增图片对象 %d 个（引擎报 %d），期望 %d 个" % (name, got, engine, want))
        elif gone:
            bad("%s 原件的图丢了 %d 张" % (name, len(gone)))
        else:
            ok("%s 只多 %d 个图片对象（每种页面转向一张，原件那张字节没动）" % (name, got))
        d1.close()

    # ---- 8) 图片水印：换一种墨，判据一样硬 ----
    meta = json.load(open(os.path.join(ROOT, "tests", "mark", "mark.json"), encoding="utf-8"))
    # 8a) 产物里新增的那张图，像素尺寸得与引擎烘出来的逐张吻合——「认图」不只认「页上有图」
    d1 = pymupdf.open(os.path.join(OUT, "图片平铺全五页.pdf"))
    row = rows["图片平铺全五页.pdf"]
    base_dims = image_dims(d0)
    new_dims = image_dims(d1)
    added = sorted(new_dims[k] for k in set(new_dims) - set(base_dims))
    want_dims = sorted((x["pxW"], x["pxH"]) for x in row["rasters"])
    if added != want_dims:
        bad("图片平铺：产物里新增图片的像素尺寸 %s 与引擎烘出来的 %s 对不上" % (added, want_dims))
    else:
        ok("图片平铺：新增 %d 张图，像素尺寸 %s 与引擎烘出来的（每种转向一张）逐张吻合" % (len(added), added))
    if set(base_dims) - set(new_dims):
        bad("图片平铺：原件里的图丢了 %d 张" % len(set(base_dims) - set(new_dims)))
    if not identical(d0, d1, 4):
        bad("图片水印：第 4 页放不下，像素却变了")
    else:
        ok("图片水印：放不下的第 4 页逐像素与原件一致")

    # 8b) 平铺块数：还是拿 MuPDF 自己切带数，不信引擎报的数
    tiles = {x["page"]: x["tiles"] for x in row["perPageTiles"]}
    st = changed(pm(d0[0]), pm(d1[0]))
    if not st or st[0] <= 0:
        bad("图片平铺：第 1 页没画出任何变化")
    elif len(st[2]) * len(st[3]) != tiles[1]:
        bad("图片平铺：第 1 页引擎报 %d 块，MuPDF 按行带 %d × 列带 %d 数出 %d 块"
            % (tiles[1], len(st[2]), len(st[3]), len(st[2]) * len(st[3])))
    else:
        ok("图片平铺：第 1 页 %d 块（行带 %d × 列带 %d）与 MuPDF 独立数出的吻合"
           % (tiles[1], len(st[2]), len(st[3])))

    # 8c) 半透明：深蓝 logo 压在整页中灰上，最暗像素该是「墨色与底色按不透明度加权」
    op = float(row["opacity"])
    rgb = int(meta["img"]["rgb"][0])
    base = int(meta["gray"][0])
    want = op * rgb + (1 - op) * base
    vmin1 = min(pm(d1[2]).samples)
    if abs(vmin1 - want) > 12:
        bad("图片水印第 3 页最暗像素 %d：0.5 不透明度的 %d 蓝压在中灰 %d 上，该是 %.0f（±12）"
            % (vmin1, rgb, base, want))
    elif vmin1 >= base - 2:
        bad("图片水印第 3 页最暗还是 %d（底色 %d）——图等于没画" % (vmin1, base))
    elif vmin1 <= rgb + 2:
        bad("图片水印第 3 页最暗 %d 已经贴近原色 %d——画成了实心，不透明度没生效" % (vmin1, rgb))
    else:
        ok("图片水印半透明吻合：中灰 %d 上压不透明度 %.2f 的深蓝，最暗 %d（算出来 %.0f）"
           % (base, op, vmin1, want))
    d1.close()

    # 8d) 旋转页：屏幕上那块该是横的，且宽高比与「显示方向上的占位」吻合
    d1 = pymupdf.open(os.path.join(OUT, "图片只勾旋转页.pdf"))
    row = rows["图片只勾旋转页.pdf"]
    st = changed(pm(d0[1]), pm(d1[1]))
    if not st or not st[1]:
        bad("图片旋转页没画出变化")
    else:
        box = st[1]
        w, h = box[2] - box[0], box[3] - box[1]
        want_ratio = row["stripW"] / row["stripH"]
        if w <= h:
            bad("图片旋转页那一块在屏幕上是竖的（%.0f×%.0f）——图跟着页面躺倒了" % (w, h))
        elif abs(w / h - want_ratio) / want_ratio > 0.35:
            bad("图片旋转页变化外框 %.0f×%.0f（%.2f）与占位 %.0f×%.0f（%.2f）差太远"
                % (w, h, w / h, row["stripW"], row["stripH"], want_ratio))
        else:
            ok("图片旋转页显示方向读正：屏幕上是横的 %.0f×%.0f（宽高比 %.2f vs %.2f）"
               % (w, h, w / h, want_ratio))
    d1.close()

    # 8e) 右下角那一块：墨要落在按边距算出来的框里、并贴到右下角
    d1 = pymupdf.open(os.path.join(OUT, "图片单个右下第1页.pdf"))
    row = rows["图片单个右下第1页.pdf"]
    st = changed(pm(d0[0]), pm(d1[0]))
    d1.close()
    if not st or not st[1]:
        bad("图片单个右下：没画出变化")
    else:
        box = st[1]
        margin, sw, sh = row["margin"], row["stripW"], row["stripH"]
        W, H = dw[0], dh[0]
        px0, py0, px1, py1 = W - margin - sw, H - margin - sh, W - margin, H - margin
        if not (px0 - 2 <= box[0] and box[2] <= px1 + 2 and py0 - 2 <= box[1] and box[3] <= py1 + 2):
            bad("图片单个右下：墨 %s 跑出了按边距算出来的框 (%.0f,%.0f,%.0f,%.0f)" % (str(box), px0, py0, px1, py1))
        elif (px1 - box[2]) > 6 or (py1 - box[3]) > 6:
            bad("图片单个右下：墨没贴到角（离右 %.0f 磅、离下 %.0f 磅）" % (px1 - box[2], py1 - box[3]))
        else:
            ok("图片单个右下：墨 %s 落在 (%.0f,%.0f,%.0f,%.0f) 并贴住右下角"
               % (tuple(round(v, 1) for v in box), px0, py0, px1, py1))

    # 8f) 大图：产物里那张图的像素是降采样后的，不是源图的 1600×1200
    d1 = pymupdf.open(os.path.join(OUT, "大图降采样.pdf"))
    row = rows["大图降采样.pdf"]
    new_dims = image_dims(d1)
    added = sorted(new_dims[k] for k in set(new_dims) - set(base_dims))
    d1.close()
    big = meta["img"]["big"]
    if added != [(row["pxW"], row["pxH"])]:
        bad("大图：产物里的图片尺寸 %s 与引擎报的 %s 对不上" % (added, [row["pxW"], row["pxH"]]))
    elif added[0] == (big["w"], big["h"]):
        bad("大图：把源图 %s 原样嵌进去了，没降采样" % (added[0],))
    else:
        ok("大图降采样：源图 %d×%d → 产物里 %d×%d（%.1f KB）"
           % (big["w"], big["h"], added[0][0], added[0][1], row["pngKb"]))

    # ---- 9) 逐页变化：每一页挂的图必须不一样，且尺寸就是这一页那个写法烘出来的 ----
    d1 = pymupdf.open(os.path.join(OUT, "逐页变化页码.pdf"))
    vp_row = rows["逐页变化页码.pdf"]
    by_text = {v["text"]: v for v in vp_row["variants"]}
    seen = {}
    for pt in vp_row["perPageTiles"]:
        p = pt["page"]
        fresh = {k: v for k, v in page_image_dims(d1, p).items() if k not in base_dims}
        if not pt["tiles"]:
            if fresh:
                bad("逐页变化：第%d页放不下，却还是嵌了 %d 张图" % (p, len(fresh)))
            elif not identical(d0, d1, p):
                bad("逐页变化：第%d页放不下，像素却变了" % p)
            continue
        if not fresh:
            bad("逐页变化：第%d页没多出图片对象（水印没贴上去）" % p)
            continue
        v = by_text.get(pt["text"] or "")
        if not v:
            bad("逐页变化：第%d页报的「%s」在 variants 里找不到" % (p, pt["text"]))
            continue
        want = (v["pxW"], v["pxH"])
        if want not in fresh.values():
            bad("逐页变化：第%d页挂的图 %s 与这一页该有的 %s 对不上（不像这一页那张）"
                % (p, sorted(fresh.values()), want))
            continue
        for h in fresh:
            if h in seen:
                bad("逐页变化：第%d页与第%d页挂的是同一张图（页码没跟着走）" % (seen[h], p))
            seen[h] = p
        if changed(pm(d0[p - 1]), pm(d1[p - 1]))[0] <= 0:
            bad("逐页变化：第%d页一个像素也没变" % p)
    if len(seen) != vp_row["imageObjects"]:
        bad("逐页变化：产物里逐页新增的图 %d 张，引擎报 %d 张" % (len(seen), vp_row["imageObjects"]))
    else:
        ok("逐页变化：画上的 %d 页各挂各的图（共 %d 张、互不相同），尺寸与这一页写法对得上；放不下那页没动"
           % (len(seen), len(seen)))
    d1.close()

    # 10) 逐页变化 + 单个：两页两张不同尺寸的图（旋转页那张是转置的）
    d1 = pymupdf.open(os.path.join(OUT, "逐页变化单个.pdf"))
    vs_row = rows["逐页变化单个.pdf"]
    got1 = {k: v for k, v in page_image_dims(d1, 1).items() if k not in base_dims}
    got2 = {k: v for k, v in page_image_dims(d1, 2).items() if k not in base_dims}
    d1.close()
    want = [(v["pxW"], v["pxH"]) for v in vs_row["variants"]]
    if len(got1) != 1 or len(got2) != 1:
        bad("逐页变化单个：第 1 / 2 页新增的图不是各 1 张（%d / %d）" % (len(got1), len(got2)))
    elif list(got1)[0] == list(got2)[0]:
        bad("逐页变化单个：两页挂的是同一张图（页码没跟着走）")
    elif list(got1.values())[0] != want[0] or list(got2.values())[0] != want[1]:
        bad("逐页变化单个：两页的图尺寸 %s / %s 与 variants %s 对不上"
            % (list(got1.values()), list(got2.values()), want))
    else:
        ok("逐页变化单个：第 1 页 %s、第 2 页 %s（旋转页是转置那张），两张不是同一张"
           % (want[0], want[1]))

    # 11) 没写占位符：还是整份一张（不能凭空变成逐页）
    d1 = pymupdf.open(os.path.join(OUT, "没写占位符就不逐页.pdf"))
    flat_row = rows["没写占位符就不逐页.pdf"]
    flat_added = set(image_dims(d1)) - set(base_dims)
    d1.close()
    if len(flat_added) != flat_row["imageObjects"]:
        bad("没写占位符：产物里新增的图 %d 张，引擎报 %d 张" % (len(flat_added), flat_row["imageObjects"]))
    elif len(flat_added) >= vp_row["imageObjects"]:
        bad("没写占位符却按页烘了：%d 张（逐页那份是 %d 张）" % (len(flat_added), vp_row["imageObjects"]))
    else:
        ok("没写占位符还是整份一张：新增 %d 张（逐页那份新增 %d 张）"
           % (len(flat_added), vp_row["imageObjects"]))

    # ---- 12) 背景层：垫在正文下面，正文一个字芯都不许被挡 ----
    # 12a) 同一块水印、同一个位置，只差叠放次序：前景版把字盖灰，背景版的字芯该原样。
    #      用 216 dpi 取位图：11 磅字的字干才够宽，数得出「3×3 邻域全黑」的字芯
    #      （144 dpi 只剩 5 个，216 dpi 有 961 个；量具得先立得住）。
    d1 = pymupdf.open(os.path.join(OUT, "背景层压在字上.pdf"))
    d2 = pymupdf.open(os.path.join(OUT, "前景压在字上.pdf"))
    p0 = pm(d0[0], 216)
    pbg = pm(d1[0], 216)
    pfg = pm(d2[0], 216)
    core = text_core(p0)
    if len(core) < 200:
        bad("第 1 页「整块被字盖住」的字芯只有 %d 个，背景层判据没有量具" % len(core))
    else:
        cbg, mbg = core_diff(p0, pbg, core)
        cfg, mfg = core_diff(p0, pfg, core)
        if cbg > len(core) * 0.01 or mbg > 6:
            bad("背景层还是挡了字：%d/%d 个字芯像素变了（最大差 %d 级）" % (cbg, len(core), mbg))
        else:
            ok("背景层没挡字：%d 个字芯像素与原件一致（变了 %d 个、最大差 %d 级）"
               % (len(core), cbg, mbg))
        if cfg < 50 or mfg < 40:
            bad("前景版却没盖到字上（变了 %d 个、最大差 %d 级）——「垫在下面」就没有对照"
                % (cfg, mfg))
        else:
            ok("前景版对照成立：同一位置盖灰了 %d 个字芯像素（最大差 %d 级）" % (cfg, mfg))
    st_bg = changed(pm(d0[0]), pm(d1[0]))
    st_fg = changed(pm(d0[0]), pm(d2[0]))
    if not st_bg or st_bg[0] <= 0:
        bad("背景层第 1 页一个像素也没变——水印没画")
    else:
        ok("背景层第 1 页确实画上了（%d 个像素变化）" % st_bg[0])
    if st_bg and st_fg and st_bg[1] and st_fg[1]:
        dev = max(abs(a - b) for a, b in zip(st_bg[1], st_fg[1]))
        if dev > 3:
            bad("背景层与前景版的墨不在同一块位置：%s vs %s" % (str(st_bg[1]), str(st_fg[1])))
        else:
            ok("背景层与前景版的墨落在同一块（外框最大差 %.1f 磅，只差叠放次序）" % dev)
    d1.close()
    d2.close()

    # 12b) 叠放次序在文件结构里也看得见：同一条「画水印」的流，背景版排在 /Contents
    #      最前面（先画），前景版排在最后面（后画）。判据不认绝对条数（pdf-lib 会在
    #      两侧各包一层 q / Q 流），只认这条 Do 流的位置——它才是「谁压谁」的证据。
    _, refs0 = content_refs(d0, 1)

    def mark_at(doc, refs):
        for i, r in enumerate(refs):
            s = doc.xref_stream(r) or b""
            if b" Do" in s:
                return i, s
        return None, b""

    d1 = pymupdf.open(os.path.join(OUT, "背景层压在字上.pdf"))
    _, refs_bg = content_refs(d1, 1)
    i_bg, s_bg = mark_at(d1, refs_bg)
    d1.close()
    d2 = pymupdf.open(os.path.join(OUT, "前景压在字上.pdf"))
    _, refs_fg = content_refs(d2, 1)
    i_fg, s_fg = mark_at(d2, refs_fg)
    d2.close()
    if i_bg != 0:
        bad("背景版的画图流不在 /Contents 最前面（在第 %s 条，共 %d 条）——没垫在正文下面"
            % (i_bg, len(refs_bg)))
    elif b" cm" not in s_bg:
        bad("插在最前面的那条流没做 q/cm/Do 摆放：%r" % s_bg[:80])
    elif b"Tj" in s_bg or b"TJ" in s_bg or b"BT" in s_bg:
        bad("垫底流里混进了文字操作符——不该自己造正文")
    else:
        ok("背景层结构对：画水印那条流在 /Contents 第 1 条（原件 %d 条 → 背景版 %d 条），只有 q/cm/Do、无文字操作"
           % (len(refs0), len(refs_bg)))
    if i_fg != len(refs_fg) - 1:
        bad("前景版的画图流该在 /Contents 最后面（第 %s 条，共 %d 条）" % (i_fg, len(refs_fg)))
    elif b" cm" not in s_fg or b"Tj" in s_fg or b"TJ" in s_fg or b"BT" in s_fg:
        bad("前景版的画图流内容不对：%r" % s_fg[:80])
    else:
        ok("前景版对照成立：同一条 Do 流排在 /Contents 最后一条——叠放次序由「插在哪」决定，不靠渲染器猜")

    # 12c) 背景层 + 逐页变化：规则不因叠放次序而变——四页各挂各的图
    d1 = pymupdf.open(os.path.join(OUT, "背景层逐页变化.pdf"))
    bgv = rows["背景层逐页变化.pdf"]
    seen = {}
    for pt in bgv["perPageTiles"]:
        fresh = {k: v for k, v in page_image_dims(d1, pt["page"]).items() if k not in base_dims}
        if pt["tiles"] and len(fresh) == 1:
            seen[next(iter(fresh))] = pt["page"]
        elif pt["tiles"]:
            bad("背景层逐页变化：第%d页盖了 %d 块，却挂了 %d 张新图" % (pt["page"], pt["tiles"], len(fresh)))
    d1.close()
    if len(seen) != 4 or len(seen) != bgv["imageObjects"]:
        bad("背景层逐页变化：四页各一张，实际 %d 张（引擎报 %d）" % (len(seen), bgv["imageObjects"]))
    else:
        ok("背景层逐页变化：%d 页各挂各的图（%d 张互不相同），与前景版规则一致"
           % (len(seen), len(seen)))

    # 12d) 垫在整页不透明图下面 = 看不见。这是诚实边界，不假装画上了。
    d1 = pymupdf.open(os.path.join(OUT, "背景层平铺.pdf"))
    st3 = changed(pm(d0[2]), pm(d1[2]))
    d1.close()
    if not st3 or st3[0] != 0:
        bad("背景层：第 3 页是整页不透明图，垫在下面的水印不可能露出来，却量到 %s 个变化像素"
            % (st3[0] if st3 else "读不出"))
    else:
        ok("背景层压在整页不透明图上：第 3 页逐像素与原件一致——垫在下面就是看不见（如实）")

    # ---- 13) 干跑不落盘 ----
    for ghost in ("干跑不落盘.pdf", "图片干跑.pdf", "背景层干跑.pdf"):
        if ghost in os.listdir(OUT):
            bad("干跑却落了盘：%s" % ghost)
    ok("干跑不落盘（文字、图片、背景层三种干跑，产物目录里都没有）")

    d0.close()
    print("MARKCHECK " + json.dumps({"ok": not fails, "cases": cases, "failed": fails}, ensure_ascii=False))
    sys.exit(1 if fails else 0)


if __name__ == "__main__":
    main()
