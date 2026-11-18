# -*- coding: utf-8 -*-
"""拼图（N 合 1）MuPDF 反查：只把 tests/nup-report.json 里引擎自己报的格子坐标与缩放当「假设」，
   再用 MuPDF（独立 oracle，一行源码都不进本项目）从产物里实测：
     ① 张数 = 引擎报的张数 = ceil(挑的页数 / 每张格数)（勾了小册子时改为 页位数 / 每张格数），
        而且整份文件里只多这么多页对象；
     ② 每张纸的取文 = 那张上各源页取文的并集，逐字位置按「格子原点 + 缩放」推算，实测误差 ≤ 0.35 磅；
     ③ 逐格渲染像素与「源页按同一比例缩放后落在格子里」对拍，且必须明显好于「整格平移 3 磅」的对照
       （参考图按格子原点的小数部分对齐了像素相位，所以正常的格子实测平均差就是 0.04 以内；
        缩到短边不足 24 像素的格子除外：那时候一行字只有两三个像素高，残余抗锯齿差不是位置问题，
        这种格子只靠 ② 的逐字坐标判位置，并统计查了几格/豁免几格）；
     ④ 转 90° 的页在纸上读正（字框横宽竖窄），没烘转向的那一种假设差一个量级；
     ⑤ 格子外（边距、格距、居中留的空档）逐点采样必须纯白；
     ⑥ CropBox 外那行字（YE3-KUAI-WAI-3399）既不取得到也不渲得出；图片对象字节原样；
     ⑦ 批注与链接：该搬的按「格子原点+缩放」搬到纸上的格子里（类型、/Rect、/P 逐条对质），
        内部链接落到目标页所在那张纸、目标页没拼进来的留成死链；弹窗与表单控件一条都不许带；
        关掉批注闸门时产物里 0 条；同一页拼四格只抄一份正文、干跑不落盘、描边只加线；
     ⑧ 小册子：另写一套折叠模拟器（与引擎的配页公式互不通气），只吃「从产物上按纸的中线量出来的
        每面左右页码」，读回来的页序必须等于手工写死的 BOOKLET_WANT，且实测网格 = 引擎报的配页表、
        面上量到的页标记字样数 = 各页夹具标记数之和；
     ⑨ 整张纸统一缩放：同一张纸上各格报的 k 必须相等（实际摆位仍由 ② 与 ③ 管）；
     ⑩ 书签目录：产物 /Outlines 里每条书签的标题、落点纸与落点坐标（/XYZ）必须等于
        「这一页最早落在哪张纸、那一格左上角在哪」，差 > 0.5 磅就算指错；关掉开关时一条都不许有。
     ⑪ 每格原页码（可关，默认不开）：内容流里每格恰一条文字块（7 磅、浅灰、基线 = 格子底 + 2.5 磅），
        纸上取回来的字必须是 p.原页码、横向居中、落在格子底部 12 磅那条带里，总数 = 引擎报的处数；
        把 BT…ET 整块抽掉后，正文流必须与不带页码的那份逐字节相等（只加字、不动摆位）；
        格子小于 20×12 磅时引擎一格都不印，这一档单独有一份产物钉住。
   跑法：python tests/check_nup.py（先跑 tests/probe_nup.cjs 生成产物与报数）"""
import json
import math
import os
import re
import sys

import pymupdf

sys.stdout.reconfigure(errors="replace")

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
TESTS = os.path.join(ROOT, 'tests')
SRC = os.path.join(TESTS, 'nup', '拼图夹具.pdf')
OUT = os.path.join(TESTS, 'nup', 'out')
REP = os.path.join(TESTS, 'nup-report.json')
FIX = os.path.join(TESTS, 'nup', 'nup.json')

POS_TOL = 0.35      # 逐字位置容差（磅）：k 与矩阵都只留 4 位小数，实测误差在 0.03 以内
PIX_TOL = 0.5       # 逐格像素平均差容差（0-255）：参考图与产物对齐像素相位后，同机实测最差 0.04
SHIFT_PT = 3.0      # 对照：整格平移 3 磅，分必须明显变差
MIN_PIX = 24        # 一格的短边不足这么多像素时，逐像素平均差不再可信（见 check_pixels）
FLAT_PIX_TOL = 0.5  # 控件 /Rect 那一小块的像素平均差容差：压平版对源页 annots=True 实测 0.00
FLAT_MIN_PIX = 8    # 控件框短边不足这么多像素时只查「值在框里」，不查像素
TOC_TOL = 0.5       # 书签落点容差（磅）：坐标只留 4 位小数，实测差在 0.001 以内
OUTSIDE = 'YE3-KUAI-WAI-3399'   # 故意画在 CropBox 外的那行字

# ⑧ 骑马钉折完以后的读序，按「打印出来对着折」这件事本身写死在这里，不看引擎一行公式：
#    A4 六页凑成 8 个页位（尾巴两页白）；只挑一页时那一页是第 1 页位、其余三位白；
#    挑 3、1、5 这三页时页位就按挑的顺序排，第 4 位补白。
BOOKLET_WANT = {
    '小册子六页.pdf': [1, 2, 3, 4, 5, 6, 0, 0],
    '小册子A4横纸.pdf': [1, 2, 3, 4, 5, 6, 0, 0],
    '小册子钉回行列.pdf': [1, 2, 3, 4, 5, 6, 0, 0],
    '小册子只挑一页.pdf': [4, 0, 0, 0],
    '小册子乱序挑页.pdf': [3, 1, 5, 0],
    '小册子统一缩放.pdf': [1, 2, 3, 4, 5, 6, 0, 0],
    '页码小册子.pdf': [1, 2, 3, 4, 5, 6, 0, 0],
}

fails = []
notes = []


def ok(msg):
    print('  ✓ ' + msg)


def bad(msg):
    print('  ✗ ' + msg)
    fails.append(msg)


def disp_words(pg):
    """这一页「屏幕上」的字。MuPDF 对旋转页取文给的是未转的坐标，乘 rotation_matrix 才换到显示坐标。"""
    out = []
    for w in pg.get_text('words'):
        r = pymupdf.Rect(w[:4])
        if pg.rotation:
            r = r * pg.rotation_matrix
        r.normalize()
        out.append((w[4], r, pg.rotation))
    return out


def diff_pix(ref, got):
    """两张图左上角对齐、比较公共区域：各按自己的行宽取样。返回 (平均差, 墨点数1, 墨点数2)。"""
    w = min(ref.width, got.width)
    h = min(ref.height, got.height)
    a, b = ref.samples, got.samples
    w1, w2 = ref.width, got.width
    tot = ink1 = ink2 = 0
    for y in range(h):
        sa = y * w1 * 3
        sb = y * w2 * 3
        n = w * 3
        tot += sum(abs(x - z) for x, z in zip(a[sa:sa + n], b[sb:sb + n]))
        for i in range(0, n, 3):
            if a[sa + i] < 128 or a[sa + i + 1] < 128 or a[sa + i + 2] < 128:
                ink1 += 1
            if b[sb + i] < 128 or b[sb + i + 1] < 128 or b[sb + i + 2] < 128:
                ink2 += 1
    return tot / float(max(1, w * h * 3)), ink1, ink2


def box_rect(sheet, box, dx=0.0, dy=0.0, inset=0.0):
    """引擎报的格子框是 PDF 用户空间（左下原点、y 向上）；换成 MuPDF 的显示矩形（左上原点）。"""
    ox, oy, dw, dh = box
    top = sheet.rect.height - oy - dh
    return pymupdf.Rect(ox + inset + dx, top + inset + dy, ox + dw - inset + dx, top + dh - inset + dy)


def cell_pair(sheet, cell, srcpage, inset=0.0, annots=False):
    """(源页按 k 缩放的参考图, 这一格在纸上的实拍照, 平移对照)。
       描边版两边都往里缩 2 磅（纸上）再比：0.6 磅宽的框线压在格子边上、抗锯齿会往里渗出约 1 像素，
       不缩就把线算成「内容不一样」；缩的必须是纸上那 2 磅对应的源页那点，两边才对得齐。

       参考图必须与产物落在同一个「像素相位」上：格子的坐标带小数（如 x=587.8613），
       MuPDF 按取整后的像素原点裁图，产物里那格内容的相位就是 frac(原点)；
       参考图从源页 0 点开始画、相位是 0，于是同一行字会差出整整 1 个像素——
       小格子里这 1 像素就是 6 的平均差（实测 81×55 的格 6.29，逐字坐标却只差 0.009 磅）。
       把参考图的设备坐标整体平移 frac(原点) 再裁，两边相位就一致；对不上的那 1 像素才是真错位。"""
    g = geom_of(cell)
    ox, oy, dw, dh = cell['box']
    top = sheet.rect.height - oy - dh
    fx = ox - math.floor(ox)
    fy = top - math.floor(top)
    z = pymupdf.Matrix(cell['k'], cell['k']) * pymupdf.Matrix(1, 0, 0, 1, fx, fy)
    # 纸上缩进 inset 磅 = 源页上缩进 inset/k 磅（k≠1 时两边不能都按同一个数缩）
    si = inset / cell['k']
    # 批注另由 check_annots 结构对质；像素/出界这几条只比「正文」，
    # 免得高亮与便签图标把「格子外必须是白的」「逐格像素对拍」搅成两件事。
    ref = srcpage.get_pixmap(matrix=z, clip=pymupdf.Rect(si, si, g[0] - si, g[1] - si), annots=annots)
    got = sheet.get_pixmap(clip=box_rect(sheet, cell['box'], inset=inset), annots=False)
    shift = sheet.get_pixmap(clip=box_rect(sheet, cell['box'], dy=SHIFT_PT, inset=inset), annots=False)
    return ref, got, shift


def geom_of(cell):
    """这一格源页「屏幕上」多大 = 框的宽高 / 缩放比（引擎报的框就是按这个比例摆的）。"""
    return cell['box'][2] / cell['k'], cell['box'][3] / cell['k']


def white_outside_boxes(doc, row):
    """逐张纸按 3 磅网格采样：不落在任何一格内容框（描边版外扩 1.6 磅）里的点，必须纯白。
       印页码的那几份，格子下沿居中的那条小字带按设计就是墨迹（小页居中留白时它正落在白边里），
       这一条由 check_pagenums 逐处对质；采样时只把那条带让开，别处照旧一个点都不许脏。"""
    pad = 1.6 if row['border'] else 1.0
    numbering = bool((row.get('pageNum') or {}).get('on'))
    viol = samp = 0
    for c in range(1, doc.page_count + 1):
        pg = doc[c - 1]
        boxes = []
        for cc in row['cells']:
            if cc['sheet'] != c:
                continue
            r = box_rect(pg, cc['box'])
            boxes.append((r.x0 - pad, r.y0 - pad, r.x1 + pad, r.y1 + pad))
            if numbering and cc['cell'][2] >= NUM_MIN_W and cc['cell'][3] >= NUM_MIN_H:
                sr = box_rect(pg, cc['cell'])
                cx = (sr.x0 + sr.x1) / 2
                boxes.append((cx - 20, sr.y1 - 10, cx + 20, sr.y1 + 1))
        pix = pg.get_pixmap(matrix=pymupdf.Matrix(1, 1), annots=False)
        s = pix.samples
        for y in range(0, pix.height, 3):
            base = y * pix.width * 3
            for x in range(0, pix.width, 3):
                if any(b[0] <= x <= b[2] and b[1] <= y <= b[3] for b in boxes):
                    continue
                samp += 1
                o = base + x * 3
                if not (s[o] == 255 and s[o + 1] == 255 and s[o + 2] == 255):
                    viol += 1
    return viol, samp


NUM_RE = re.compile(r'^p\.\d+$')
NUM_MIN_W = 20.0    # 引擎的页码阈值：格子宽不到这么多磅就不印（与 nUp 里的判断同源，但这里只当预期用）
NUM_MIN_H = 12.0


def strip_text_blocks(cs):
    """把内容流里 BT…ET 整块抽掉，剩下的应该与「不带页码」那一份逐字节相等。"""
    out, inside = [], False
    for ln in cs.split('\n'):
        s = ln.strip()
        if s == 'BT':
            inside = True
            continue
        if s == 'ET':
            inside = False
            continue
        if not inside:
            out.append(ln)
    return '\n'.join(out)


def stream_stray_ops(doc, row):
    """每张纸的内容流必须只有 q / a b c d e f cm /名字 Do / Q（描边版再多几条 re S；
       印页码的那几份先把 BT…ET 整块摘掉——块里有什么由 check_pagenums 逐条对质）——
       这样「格子外不许有东西」是结构上的事实，不靠像素碰运气。"""
    bads = []
    numbering = bool((row.get('pageNum') or {}).get('on'))
    for i in range(doc.page_count):
        cs = doc[i].read_contents().decode('latin1')
        if numbering:
            cs = strip_text_blocks(cs)
        n_cells = sum(1 for c in row['cells'] if c['sheet'] == i + 1)
        n_flat = sum(int(c.get('flat') or 0) for c in row['cells'] if c['sheet'] == i + 1)
        for chunk in cs.split('Q'):
            for op in re.findall(r'(re|f|f\*|S|s|B|b|w|RG|rg|g|G|sh|Do|cm|Tj|BT)', chunk):
                if op == 'Do':
                    continue
                if row['border'] and op in ('re', 'S', 'w', 'RG'):
                    continue
                # 压平控件外观会多一条 `rect re W n`：框内是控件自己的 /Rect，由 check_flat 逐格对质
                if op == 're' and n_flat:
                    continue
                bads.append('第%d张 多出 %s' % (i + 1, op))
        if cs.count(' Do') != n_cells + n_flat:
            bads.append('第%d张 引用了 %d 次表单（格子 %d 个 + 压平控件 %d 条）'
                        % (i + 1, cs.count(' Do'), n_cells, n_flat))
    return '；'.join(bads[:4])


def file_image_streams(doc):
    """全文件扫 /Subtype /Image。不靠 Page.get_images：拼版把源页包进 Form XObject 里，
       12×12 那份上 get_images 漏报成 0 张，按它数会把「去重」错判成「丢图」。"""
    out = []
    for x in range(1, doc.xref_length()):
        try:
            t, v = doc.xref_get_key(x, 'Subtype')
        except Exception:
            continue
        if t == 'name' and v == '/Image':
            out.append(doc.xref_stream(x))
    return out


def cmp_images(doc, row, srcdoc, job):
    """源页里的图片对象必须原样进产物：字节一字不差（拼版不许重压图片）。

       数的是「不同的图片对象」，不是「贴着几格」：引擎把同一页只嵌一份表单，
       49 格里同一页出现 8 次、144 格里 24 次，图片也只该有一份——逐格数会误报。"""
    pages = sorted({c['page'] for c in row['cells']})
    want = sorted({srcdoc.xref_stream(im[0])
                   for pno in pages
                   for im in srcdoc[pno - 1].get_images(full=True)},
                  key=lambda s: (len(s), s))
    if not want:
        return
    have = sorted(set(file_image_streams(doc)), key=lambda s: (len(s), s))
    if len(have) != len(want):
        bad('%s：不同的图片对象 %d → %d（拼版不该增减图片）' % (job, len(want), len(have)))
        return
    same = sum(1 for a, b in zip(want, have) if a == b)
    if same == len(want):
        ok('%s：%d 个图片对象字节原样搬进拼版纸' % (job, len(want)))
    else:
        bad('%s：%d/%d 个图片对象字节被改过' % (job, same, len(want)))


def check_words(doc, row, src_words, job, widget_vals=()):
    """② 每张纸的取文必须正好是那一纸各源页取文的并集，位置按格子算；顺带查 ④ 比例与转正。"""
    maxerr = 0.0
    numbering = bool((row.get('pageNum') or {}).get('on'))
    # 压平版把控件的值印到了纸上：那几行字的字与位置由 check_flat 单独对质，这里不当成「多冒出来的字」
    flat_on = bool((row.get('flat') or {}).get('on'))
    by_sheet = {}
    for c in row['cells']:
        by_sheet.setdefault(c['sheet'], []).append(c)
    for si in range(1, doc.page_count + 1):
        sheet = doc[si - 1]
        got = disp_words(sheet)
        # 印了页码的那几份，纸上会多出 p.N 这种字：它不属于源页正文，单独由 check_pagenums 查
        if numbering:
            got = [w for w in got if not NUM_RE.match(w[0])]
        if flat_on and widget_vals:
            got = [w for w in got if w[0] not in widget_vals]
        used = set()
        for c in by_sheet.get(si, []):
            ox, oy, dw, dh = c['box']
            top = sheet.rect.height - oy - dh
            k = c['k']
            for txt, r, rot in src_words[c['page']]:
                ex = pymupdf.Rect(ox + r.x0 * k, top + r.y0 * k, ox + r.x1 * k, top + r.y1 * k)
                best, bj = None, -1
                for j, (t, g, _) in enumerate(got):
                    if j in used or t != txt:
                        continue
                    e = max(abs(g.x0 - ex.x0), abs(g.y0 - ex.y0), abs(g.x1 - ex.x1), abs(g.y1 - ex.y1))
                    if best is None or e < best:
                        best, bj = e, j
                if best is None:
                    bad('%s 第%d张：第 %d 页的「%s」没摆上去' % (job, si, c['page'], txt))
                    continue
                used.add(bj)
                maxerr = max(maxerr, best)
                src_ar = r.width / max(1e-6, r.height)
                got_ar = got[bj][1].width / max(1e-6, got[bj][1].height)
                if abs(got_ar - src_ar) > max(0.06, 0.06 * src_ar):
                    bad('%s 第%d张：「%s」比例被拉了（源 %.2f → 产物 %.2f）' % (job, si, txt, src_ar, got_ar))
                if rot == 90:
                    if got[bj][1].width <= got[bj][1].height:
                        bad('%s 第%d张：转 90° 的页在纸上还是竖着读（转向没烘进矩阵）' % (job, si, txt))
                    else:
                        notes.append('%s 第%d张「%s」：纸上 %.1f×%.1f（没烘转向会是 %.1f×%.1f，横竖比倒数）'
                                     % (job, si, txt, got[bj][1].width, got[bj][1].height, r.height, r.width))
        extra = len(got) - len(used)
        if extra:
            bad('%s 第%d张：多冒出 %d 个字（源里没有，格子外漏进来了）' % (job, si, extra))
    if maxerr <= POS_TOL:
        ok('%s：逐字位置与「格子原点+缩放」最大实测差 %.3f 磅（容差 %.2f），没有多出来的字' % (job, maxerr, POS_TOL))
    return maxerr


def check_pagenums(doc, row, job):
    """⑪ 每格原页码：内容流里逐处一条文字块（字号 7、浅灰、基线 = 格子底 + 2.5 磅），
       纸上取回来的字必须是 p.原页码、横向居中、落在格子底部 12 磅那条带里，且总数 = 引擎报的处数。
       这里只认「产物里量得出来的东西」：文字块给坐标，MuPDF 取文给字号与渲染位置。"""
    pn = row.get('pageNum') or {}
    if not pn.get('on'):
        return 0
    per = {}
    for c in row['cells']:
        per.setdefault(c['sheet'], []).append(c)
    errs, total, worst_y, worst_cx, worst_sz = [], 0, 0.0, 0.0, 0.0
    for si in range(1, doc.page_count + 1):
        page = doc[si - 1]
        cs = page.read_contents().decode('latin1')
        blocks = re.findall(r'BT(.*?)ET', cs, re.S)
        drawable = [c for c in per.get(si, [])
                    if c['cell'][2] >= NUM_MIN_W and c['cell'][3] >= NUM_MIN_H]
        if len(blocks) != len(drawable):
            errs.append('第%d张内容流 %d 个文字块（该印 %d 处）' % (si, len(blocks), len(drawable)))
        spans = []
        for blk in page.get_text('dict')['blocks']:
            for ln in blk.get('lines', []):
                for sp in ln.get('spans', []):
                    if NUM_RE.match(sp['text'].strip()):
                        spans.append(sp)
        if len(spans) != len(drawable):
            errs.append('第%d张纸上取到 %d 处页码字（该 %d 处）' % (si, len(spans), len(drawable)))
        used = set()
        for c in drawable:
            want = 'p.%d' % c['page']
            # 页码贴在「格子」的下沿居中（不是贴着缩放后那一页的边）：小页在格子里居中留白时，
            # 页码落在下面的白边里，一列格子的小字因此能排在一条线上
            ox, oy, dw, dh = c['cell']
            by1 = page.rect.height - oy          # 显示坐标里这一格的下边
            hits = [b for b in blocks if ('(%s) Tj' % want) in b]
            if len(hits) != 1:
                errs.append('第%d张「%s」的文字块 %d 个（应为 1）' % (si, want, len(hits)))
            else:
                b = hits[0]
                m = re.search(r'1 0 0 1 (-?[\d.]+) (-?[\d.]+) Tm', b)
                if not m:
                    errs.append('第%d张「%s」没有 Tm' % (si, want))
                else:
                    dy = abs(float(m.group(2)) - (oy + 2.5))
                    worst_y = max(worst_y, dy)
                    if dy > 0.01:
                        errs.append('第%d张「%s」基线 y=%.2f 应为 %.2f' % (si, want, float(m.group(2)), oy + 2.5))
                if ' 7 Tf' not in b:
                    errs.append('第%d张「%s」字号不是 7 磅' % (si, want))
                if '0.45 0.45 0.45 rg' not in b:
                    errs.append('第%d张「%s」不是浅灰' % (si, want))
            best, bj = None, -1
            for j, sp in enumerate(spans):
                if j in used or sp['text'].strip() != want:
                    continue
                r = pymupdf.Rect(sp['bbox'])
                cen = abs((r.x0 + r.x1) / 2 - (ox + dw / 2))
                if best is None or cen < best[0]:
                    best, bj = (cen, r, sp), j
            if best is None:
                errs.append('第%d张纸上取不到「%s」的字' % (si, want))
                continue
            used.add(bj)
            cen, r, sp = best
            total += 1
            worst_cx = max(worst_cx, cen)
            worst_sz = max(worst_sz, abs(sp['size'] - 7))
            if cen > 1.5:
                errs.append('第%d张「%s」横向没居中（差 %.2f 磅）' % (si, want, cen))
            if r.x0 < ox - 0.5 or r.x1 > ox + dw + 0.5:
                errs.append('第%d张「%s」跑出格子左右边' % (si, want))
            if r.y0 < by1 - 12 or r.y1 > by1 + 0.5:
                errs.append('第%d张「%s」不在格子底部 12 磅那条带里（%.1f..%.1f，格底 %.1f）'
                            % (si, want, r.y0, r.y1, by1))
            if abs(sp['size'] - 7) > 0.3:
                errs.append('第%d张「%s」纸上字号 %.2f（应 7）' % (si, want, sp['size']))
    if total != int(pn.get('drawn') or 0):
        errs.append('总共印了 %d 处、引擎报 %s 处' % (total, pn.get('drawn')))
    if not pn.get('drawn') and not pn.get('skipped'):
        errs.append('页码开关开着却一处没印、也没报跳过')
    if errs:
        bad('%s：%s' % (job, '；'.join(errs[:4])))
    else:
        ok('%s：%d 处页码逐处对质（基线最大差 %.2f 磅、横向最大偏 %.2f 磅、字号最大差 %.2f）'
           % (job, total, worst_y, worst_cx, worst_sz))
    return total


def check_pixels(doc, row, srcdoc, job):
    """③ 逐格像素对拍：源页按同一比例缩放渲染 vs 纸上这一格，必须明显好于平移 3 磅的对照。
       参考图按格子原点的小数部分平移过（见 cell_pair），两边落在同一像素相位上；
       短边不足 MIN_PIX 的格子不比对拍分——那种格子只有二十来个像素，一行字占两三个像素高，
       残余抗锯齿差（实测 22×16 的格 0.68）已经不是位置问题；它的位置照样由 ② 的逐字坐标（容差 0.35 磅）管着。"""
    worst = 0.0
    best_shift = 1e9
    gap = 0
    compared = 0
    tiny = []
    for c in row['cells']:
        # 这一格压平过控件外观时，参考图必须开 annots=True：屏幕上看到的那份就是纸上该有的那份
        far = bool((row.get('flat') or {}).get('on')) and int(c.get('flat') or 0) > 0
        ref, got, shift = cell_pair(doc[c['sheet'] - 1], c, srcdoc[c['page'] - 1],
                                    2.0 if row['border'] else 0.0, annots=far)
        if min(ref.width, ref.height, got.width, got.height) < MIN_PIX:
            tiny.append('第%d格/源%d页 %d×%d 像素' % (c['sheet'], c['page'], got.width, got.height))
            continue
        compared += 1
        mean, i1, i2 = diff_pix(ref, got)
        smean, _, _ = diff_pix(ref, shift)
        worst = max(worst, mean)
        best_shift = min(best_shift, smean)
        gap = max(gap, abs(i1 - i2))
        if mean > PIX_TOL:
            bad('%s 第%d格（源第%d页）：像素平均差 %.2f 超容差 %.1f' % (job, c['sheet'], c['page'], mean, PIX_TOL))
        if mean >= smean:
            bad('%s 第%d格（源第%d页）：对拍分不比「平移 %.0f 磅」的对照好（%.2f vs %.2f）——这一格位置对不上'
                % (job, c['sheet'], c['page'], SHIFT_PT, mean, smean))
    if compared:
        ok('%s：%d 格逐格像素对拍全过（最差 %.2f，对照最好也有 %.2f，墨点数最大差 %d）%s'
           % (job, compared, worst, best_shift, gap,
              '' if not tiny else '；跳过 %d 格太小的：%s' % (len(tiny), '、'.join(tiny))))
    else:
        notes.append('%s：%d 格全缩到不足 %d 像素（%s）——这份不做逐像素对拍，位置只靠逐字坐标查'
                     % (job, len(tiny), MIN_PIX, '、'.join(tiny)))
    return worst, best_shift, gap, compared, len(tiny)


def widget_rect(pg, wd):
    """控件 /Rect 换到「屏幕上」的坐标：MuPDF 给的是未转页空间，转过的页要乘 rotation_matrix。"""
    r = pymupdf.Rect(wd.rect)
    if pg.rotation:
        r = r * pg.rotation_matrix
    r.normalize()
    return r


def flat_pair(sheet, cell, srcpage, rect, annots, inset=0.0):
    """控件 /Rect 那一小块的参考图 vs 纸上实拍，相位与 cell_pair 同一套。
       inset 按纸上磅给（参考图那边除 k），描边的输入框才不会被 1 像素的边缘取整算成内容差。"""
    ox, oy, dw, dh = cell['box']
    top = sheet.rect.height - oy - dh
    fx = ox - math.floor(ox)
    fy = top - math.floor(top)
    k = cell['k']
    z = pymupdf.Matrix(k, k) * pymupdf.Matrix(1, 0, 0, 1, fx, fy)
    si = inset / k
    ref = srcpage.get_pixmap(matrix=z, clip=pymupdf.Rect(rect.x0 + si, rect.y0 + si,
                                                        rect.x1 - si, rect.y1 - si), annots=annots)
    got = sheet.get_pixmap(clip=pymupdf.Rect(ox + rect.x0 * k + inset, top + rect.y0 * k + inset,
                                             ox + rect.x1 * k - inset, top + rect.y1 * k - inset))
    return diff_pix(ref, got)[0]


def check_flat(doc, row, src, job, widget_vals):
    """⑫ 控件外观压平：源页「屏幕上看得见」的值必须印到纸上同一块地方。三条判据都不看引擎自己的说法：
         a) 控件 /Rect 那一小块，压平版必须等于源页开 annots=True 的参考（屏幕上那份就是纸上该有的那份），
            且明显好于 annots=False；关掉压平的那份正好反过来；
         b) 纸上取文：压平版每个控件实例取到一次值，关掉时一次都没有；
         c) 值那行字的框落在 /Rect 缩放后的那一块里，不贴格子左上角（外观矩阵漏乘的典型错法）。
       缩得太小的格子（字号不到 3 像素）只查 b 与 c，不查 a——那种尺寸下抗锯齿差已经不是位置问题。"""
    fl = row.get('flat')
    if not fl:
        return 0, 0.0
    on = bool(fl.get('on'))
    # 源页上的控件（值和矩形都从 MuPDF 独立取）：不给值的不算，没有外观的引擎会报 noAp
    wdg = []
    for i in range(src.page_count):
        pg = src[i]
        for wd in pg.widgets() or []:
            val = wd.field_value
            if isinstance(val, str) and val.strip():
                wdg.append((i + 1, val.strip(), widget_rect(pg, wd)))
    if not wdg:
        bad('%s：源页上一个带值的控件都没有，压平这条查不出东西' % job)
        return 0, 0.0
    by_sheet = {}
    for c in row['cells']:
        by_sheet.setdefault(c['sheet'], []).append(c)
    errs, checked, worst = [], 0, 0.0
    for si in range(1, doc.page_count + 1):
        sheet = doc[si - 1]
        words = disp_words(sheet)
        for pno, val, rect in wdg:
            cells = [c for c in by_sheet.get(si, []) if c['page'] == pno]
            if not cells:
                continue
            hits = [w for w in words if w[0] == val]
            want = len(cells) if on else 0
            if len(hits) != want:
                errs.append('第%d张「%s」取到 %d 处（应 %d 处）' % (si, val, len(hits), want))
            used = set()
            for c in cells:
                ox, oy, dw, dh = c['box']
                top = sheet.rect.height - oy - dh
                k = c['k']
                mx = pymupdf.Rect(ox + rect.x0 * k, top + rect.y0 * k, ox + rect.x1 * k, top + rect.y1 * k)
                eq_t = flat_pair(sheet, c, src[pno - 1], rect, True)
                eq_f = flat_pair(sheet, c, src[pno - 1], rect, False)
                good, other, tag = (eq_t, eq_f, 'annots=True') if on else (eq_f, eq_t, 'annots=False')
                big = min(mx.width, mx.height) >= FLAT_MIN_PIX
                if big and good > FLAT_PIX_TOL:
                    errs.append('第%d张 源第%d页控件区：与 %s 参考的平均差 %.2f 超容差 %.1f'
                                % (si, pno, tag, good, FLAT_PIX_TOL))
                if big and good * 3 > other:
                    errs.append('第%d张 源第%d页控件区：与「%s」参考分不开（%.2f vs %.2f）'
                                % (si, pno, 'annots=False' if on else 'annots=True', good, other))
                checked += 1
                worst = max(worst, good)
                if not on:
                    continue
                best, bj = None, -1
                for j, w in enumerate(hits):
                    if j in used:
                        continue
                    r = w[1]
                    if r.x0 >= mx.x0 - 1.0 and r.x1 <= mx.x1 + 1.0 and r.y0 >= mx.y0 - 1.0 and r.y1 <= mx.y1 + 1.0:
                        best, bj = r, j
                        break
                if best is None:
                    errs.append('第%d张「%s」不在控件 /Rect 缩放后的那一块里（应在 %.1f..%.1f × %.1f..%.1f）'
                                % (si, val, mx.x0, mx.x1, mx.y0, mx.y1))
                    continue
                used.add(bj)
    if errs:
        bad('%s：%s' % (job, '；'.join(errs[:4])))
    elif checked:
        ok('%s：%d 条控件外观逐条对质——%s，值都在 /Rect 框内%s'
           % (job, checked, '纸面与源页 annots=True 参考一致' if on else '值没印到纸上（与 annots=False 参考一致）',
              '' if not on else '，最差平均差 %.2f' % worst))
    return checked, worst


def fold_read(measured):
    """独立的折叠模拟：一张纸只折一道，所以纸上左右两栏各自成为一个叶子叠。
       右栏那一沓从外向内是开篇（第 1、2 页…），左栏那一沓从内向外是收尾；
       第 s 张纸（0 起）的正面是第 2s 面、反面是第 2s+1 面（双面 · 长边翻才不串面）。
       这里只吃「从产物上量出来的每面左右页码」，不吃引擎报的任何数。"""
    S = len(measured) // 2
    seq = []
    for s in range(S):
        seq.append(measured[2 * s][1])
        seq.append(measured[2 * s + 1][1])
    for s in range(S - 1, -1, -1):
        seq.append(measured[2 * s + 1][0])
        seq.append(measured[2 * s][0])
    return seq


def is_mark(txt):
    return txt.startswith('YE') and txt != OUTSIDE


def measure_faces(doc, job):
    """只用产物：把每一面上的字按纸的中线分成左半/右半，再由字样前缀 YE<页> 还原本面摆的是源第几页。
       引擎在报数里写「第 f 面左格 = 页位 末位−f」，这里把它自己的格子表丢一边，从纸上量出来对质。
       顺带把逐半页的字样数报回去——哪一格该有几个字，夹具里数得出来，少一个字就是没摆全。"""
    grid, nwords = [], 0
    for i in range(doc.page_count):
        mid = doc[i].rect.width / 2.0
        half = {0: [], 1: []}
        for txt, r, _rot in disp_words(doc[i]):
            if not is_mark(txt):
                continue
            nwords += 1
            m = int(txt[2])
            half[0 if (r.x0 + r.x1) / 2.0 < mid else 1].append(m)
        row = []
        for side in (0, 1):
            uniq = sorted(set(half[side]))
            if not half[side]:
                row.append(0)                      # 这一半一个字都没有 = 补的白页位
            elif len(uniq) > 1:
                bad('%s 第%d面：半页里混进了两页的字（%s）——分栏没分开' % (job, i + 1, uniq))
                row.append(uniq[0])
            else:
                row.append(uniq[0])
        grid.append(row)
    return grid, nwords


def check_booklet(doc, row, job, src_marks):
    """⑧ 小册子：面数 = 页位/格数、逐面实测网格 = 引擎报的配页表、实测折序 = 该折出来的读序、
       字样总数 = 各页夹具标记数之和（摆漏、摆重、把白页摆成有字，这里全都会露出来）。"""
    bk = row['booklet']
    if row['rows'] != 1 or row['cols'] != 2:
        bad('%s：勾了小册子却按 %s 行 %s 列摆（骑马钉只有一行两列折得出来）' % (job, row['rows'], row['cols']))
        return
    want = BOOKLET_WANT.get(job)
    if want is None:
        bad('%s：小册子产物没在 BOOKLET_WANT 里写死期望读序，这条等于没查' % job)
        return
    measured, nwords = measure_faces(doc, job)
    if len(measured) != bk['faces'] or len(measured) % 2:
        bad('%s：产物 %d 面 ≠ 引擎报 %d 面，或面数不是偶数（一张纸正反两面）' % (job, len(measured), bk['faces']))
        return
    if measured != bk['grid']:
        bad('%s：逐面实测 %s 与引擎报的配页表 %s 不符' % (job, measured, bk['grid']))
        return
    seq = fold_read(measured)
    if seq != want:
        bad('%s：折完读序实测 %s，应为 %s（按骑马钉该读出来的顺序）' % (job, seq, want))
        return
    expect_words = sum(len(src_marks[p]) for p in want if p)
    if nwords != expect_words:
        bad('%s：纸上量到 %d 个页标记字样，应为 %d（摆漏或摆重了）' % (job, nwords, expect_words))
        return
    land = doc[0].rect.width > doc[0].rect.height
    if land != (bk['flip'] == 'long'):
        bad('%s：纸实测 %s，翻转提示却给 %s（横纸才是长边翻）'
            % (job, '横' if land else '竖', bk['flip']))
        return
    if bk['blanks'] != sum(1 for p in seq if not p):
        bad('%s：引擎报补白 %d 格，实测折序里白页位有 %d 个' % (job, bk['blanks'], sum(1 for p in seq if not p)))
        return
    ok('%s：%d 面实测网格 = 报的 %s；模拟折叠读回 %s 正好是该读的顺序；量到 %d 个页标记字样不多不少（补白 %d 格、%s纸 → %s）'
       % (job, len(measured), bk['grid'], seq, nwords, bk['blanks'], '横' if land else '竖', bk['hint']))


def raw_annots(doc, i):
    """第 i 页 /Annots 里的每个批注 (subtype, xref)。
       不走 page.annots()：MuPDF 的迭代器不列 Widget 与 Popup，而「这两种必须没搬」正是要查的。"""
    import re
    raw = doc.xref_get_key(doc[i].xref, 'Annots')
    if raw[0] != 'array':
        return []
    out = []
    for ref in re.findall(r'(\d+) 0 R', raw[1]):
        x = int(ref)
        st = doc.xref_get_key(x, 'Subtype')
        out.append((st[1] if st[0] == 'name' else '?', x))
    return out


def annot_name(a):
    t = a.type
    return (t[1] if isinstance(t, tuple) else str(t)).lstrip('/')


def src_carry(pg):
    """源页上「该搬」的批注：高亮/便签这类标注 + 链接；Widget 与 Popup 不在此列。
       返回 [(subtype, 显示坐标 Rect)]。链接从 get_links() 取——MuPDF 的 annots() 不列 Link。"""
    out = []
    for a in pg.annots() or []:
        nm = annot_name(a)
        if nm in ('Widget', 'Popup'):
            continue
        out.append(('/' + nm, pymupdf.Rect(a.rect)))
    for l in pg.get_links() or []:
        out.append(('/Link', pymupdf.Rect(l['from'])))
    return out


def map_rect(r, cell, sheet_h):
    """源页显示坐标 → 纸上显示坐标：格子原点 + 缩放 k（与正文同一套摆位）。"""
    ox, oy, dw, dh = cell['box']
    top = sheet_h - oy - dh
    k = cell['k']
    return pymupdf.Rect(ox + r.x0 * k, top + r.y0 * k, ox + r.x1 * k, top + r.y1 * k)


def check_annots(d, row, src, job):
    """⑦ 批注与链接：清点类型与条数、逐条把 /Rect 折回「格子原点+缩放」、查 /P 与链接目标，
       再把弹窗/表单控件「一条都不许带」与「目标页没拼进来的链接留成死链」两条钉死。"""
    st = row.get('annots') or {}
    carried = int(st.get('carried') or 0)
    by_type = st.get('byType') or {}
    total = 0
    got_type = {}
    by_sheet = {}
    p_bad = []
    inert = 0
    live = {}
    for i in range(d.page_count):
        subs = raw_annots(d, i)
        for sub, x in subs:
            total += 1
            got_type[sub] = got_type.get(sub, 0) + 1
            if sub in ('/Widget', '/Popup'):
                continue
            rr = d.xref_get_key(x, 'Rect')
            try:
                u = pymupdf.Rect([float(v) for v in rr[1].strip('[]').split()])
            except Exception:
                p_bad.append('第%d张 %s 没有可读的 /Rect' % (i + 1, sub))
                continue
            # /Rect 里是 PDF 用户空间（左下原点、y 向上）；换成显示坐标（左上原点）再跟源页的 annot.rect 比
            r = pymupdf.Rect(u.x0, d[i].rect.height - u.y1, u.x1, d[i].rect.height - u.y0)
            by_sheet.setdefault(i + 1, []).append((sub, r))
            pv = d.xref_get_key(x, 'P')
            import re
            m = re.findall(r'(\d+) 0 R', pv[1]) if pv[0] == 'xref' else []
            if not m or int(m[0]) != d[i].xref:
                p_bad.append('第%d张 %s 的 /P 没指在这一页' % (i + 1, sub))
        live[i + 1] = [l.get('page') for l in (d[i].get_links() or []) if l.get('kind') == 1]
        for sub, x in subs:
            if sub == '/Link' and d.xref_get_key(x, 'Dest')[0] == 'null' and d.xref_get_key(x, 'A')[0] == 'null':
                inert += 1

    if st.get('on') is False:
        nl = sum(len(v) for v in live.values())
        if total or nl:
            bad('%s：关掉了批注，产物里却还有 %d 条批注 / %d 条活链接' % (job, total, nl))
        else:
            ok('%s：批注闸门关掉——产物里 0 条批注、0 条链接' % job)
        return

    if total != carried:
        bad('%s：产物里 %d 条批注，引擎报搬了 %d 条' % (job, total, carried))
        return
    if got_type.get('/Widget') or got_type.get('/Popup'):
        bad('%s：弹窗或表单控件被搬进来了（%s）——这两种明说不带' % (job, got_type))
        return
    if got_type != by_type:
        bad('%s：产物批注类型 %s 与引擎报的 %s 不符' % (job, got_type, by_type))
        return
    if d.xref_get_key(d.pdf_catalog(), 'AcroForm')[0] != 'null':
        bad('%s：拼版纸带上了 AcroForm（表单控件不该搬）' % job)
        return

    # 逐条把产物上的 /Rect 折回「格子原点 + 缩放」，与源页那一条对质（页面本身转过的暂不折算，
    # 本轮夹具里带批注的两页都不转；真转过的页由 check_words 那套摆位管着正文）
    exp = {}
    for c in row['cells']:
        if c.get('rot'):
            continue
        for sub, r in src_carry(src[c['page'] - 1]):
            exp.setdefault(c['sheet'], []).append((sub, map_rect(r, c, row['sheet'][1])))
    worst = 0.0
    matched = 0
    used = {}
    for sh, arr in by_sheet.items():
        cands = exp.get(sh, [])
        used[sh] = set()
        for sub, r in arr:
            best, bj = None, -1
            for j, (s2, e) in enumerate(cands):
                if j in used[sh] or s2 != sub:
                    continue
                v = max(abs(r.x0 - e.x0), abs(r.y0 - e.y0), abs(r.x1 - e.x1), abs(r.y1 - e.y1))
                if best is None or v < best:
                    best, bj = v, j
            if bj < 0:
                bad('%s 第%d张：%s 在源页上找不到对应的一条' % (job, sh, sub))
                continue
            used[sh].add(bj)
            matched += 1
            worst = max(worst, best)
            if best > 0.1:
                bad('%s 第%d张：%s 的 /Rect 偏了 %.3f 磅（源页那一条按格子折算过来才对）'
                    % (job, sh, sub, best))
    want_n = sum(len(v) for v in exp.values())
    if matched != want_n:
        bad('%s：应搬 %d 条、实际对上 %d 条（少了或重了）' % (job, want_n, matched))

    # 内部链接：落位条数 = 引擎报的；每一条的跳转目标必须是「目标页所在的那张纸」
    want_links = []
    for c in row['cells']:
        for l in src[c['page'] - 1].get_links() or []:
            if l.get('kind') != 1:
                continue
            tgt_cell = next((cc for cc in row['cells'] if cc['page'] == l.get('page', -9) + 1), None)
            if tgt_cell is not None:
                want_links.append((c['sheet'], tgt_cell['sheet'] - 1))
    got_links = [(sh, tgt) for sh, arr in live.items() for tgt in arr]
    if got_links != want_links:
        bad('%s：活链接实测 %s，应为 %s（跳到目标页所在的那张纸）' % (job, got_links, want_links))
    dropped = int(st.get('linksDropped') or 0)
    if inert != dropped:
        bad('%s：死链实测 %d 条，引擎报 %d 条（说丢了几条就得真丢几条）' % (job, inert, dropped))

    if p_bad:
        bad('%s：%s' % (job, '；'.join(p_bad[:3])))
    elif carried:
        ok('%s：%d 条批注按格子折算最大差 %.3f 磅（类型 %s）；活链接 %d 条全落到目标页那张纸；死链 %d 条与报数一致；弹窗/表单控件一条没带'
           % (job, matched, worst, '/'.join('%s×%d' % (k.lstrip('/'), v) for k, v in sorted(got_type.items())),
              len(got_links), inert))
    else:
        ok('%s：这几页没有可搬的批注（产物 0 条，弹窗/表单控件也没带）' % job)


def check_toc(d, row, job):
    """书签目录：不认引擎写的节点，直接从产物 /Outlines 读；落点坐标按「这一页缩放后的左上角」
       在显示坐标（左上原点、y 向下）里的位置核对——MuPDF 的 TOC 'to' 就是这一套。"""
    ol = row.get('outline') or {}
    items = d.get_toc(simple=False)
    if not ol.get('on'):
        if items:
            bad('%s：关了书签目录，产物里还有 %d 条' % (job, len(items)))
        else:
            ok('%s：书签目录按选择没生成（产物 0 条）' % job)
        return 0, 0.0
    want, seen, dup = [], set(), 0
    for c in row['cells']:
        if c['page'] in seen:
            dup += 1
            continue
        seen.add(c['page'])
        # MuPDF 的 to 是显示坐标：x 不变，y 从纸顶往下量
        want.append((c['page'], c['sheet'] - 1, c['box'][0],
                     row['sheet'][1] - (c['box'][1] + c['box'][3])))
    if len(items) != int(ol.get('items') or 0) or len(items) != len(want):
        bad('%s：书签实测 %d 条 / 引擎报 %s / 按格子推应为 %d 条'
            % (job, len(items), ol.get('items'), len(want)))
        return len(items), 0.0
    errs, worst = [], 0.0
    for i, (t, w) in enumerate(zip(items, want)):
        level, title, page1, dest = t[0], t[1], t[2], t[3]
        wp, wsheet, wx, wy = w
        if level != 1:
            errs.append('第%d条层级 %d（应平铺）' % (i + 1, level))
        if title != '第 %d 页' % wp:
            errs.append('第%d条标题「%s」应为「第 %d 页」' % (i + 1, title, wp))
        if page1 - 1 != wsheet:
            errs.append('第%d条落到第 %d 张、应为第 %d 张' % (i + 1, page1, wsheet + 1))
        if dest.get('kind') != 1:
            errs.append('第%d条落点类型 %s（应为 /XYZ=1）' % (i + 1, dest.get('kind')))
        to = dest.get('to')
        if to is None:
            errs.append('第%d条没有落点坐标' % (i + 1))
        else:
            dev = max(abs(to.x - wx), abs(to.y - wy))
            worst = max(worst, dev)
            if dev > TOC_TOL:
                errs.append('第%d条落点 (%.2f,%.2f) 应为 (%.2f,%.2f)，差 %.2f 磅'
                            % (i + 1, to.x, to.y, wx, wy, dev))
    if dup != int(ol.get('dup') or 0):
        errs.append('去重条数报 %s、按格子推应为 %d' % (ol.get('dup'), dup))
    if errs:
        bad('%s：%s' % (job, '；'.join(errs[:4])))
    else:
        ok('%s：%d 条书签逐条对得上（落点与页面左上角最大差 %.3f 磅；同页多格去重 %d 条）'
           % (job, len(items), worst, dup))
    return len(items), worst


def check_toc_source(d, row, job, spec):
    """沿用原件书签（轮 23）：不认引擎报的树，按夹具那份书签表**独立**推每条该落在哪：
       目标是「这一页第一次出现的那一格」，落点是这一页缩放后的左上角（/XYZ）。
       与引擎同一条丢法——没落点、没子书签、不是链接的节点不写；父节点有子书签时保留成
       点不动的分组标题（page=-1 / kind=0）。层级按树的深度对，标题逐字对。"""
    ol = row.get('outline') or {}
    items = d.get_toc(simple=False)
    first = {}
    for c in row['cells']:
        if c['page'] not in first:
            first[c['page']] = c
    root, stack = [], []
    for level, title, pno in spec:
        node = {'title': title, 'pno': pno, 'children': []}
        while stack and stack[-1][0] >= level:
            stack.pop()
        (stack[-1][1]['children'] if stack else root).append(node)
        stack.append((level, node))
    dropped = [0]

    def prune(nodes):
        kept = []
        for n in nodes:
            kids = prune(n['children'])
            c = first.get(n['pno'])
            if c is None:
                dropped[0] += 1
            if c is not None or kids:
                kept.append({'title': n['title'], 'cell': c, 'children': kids})
        return kept

    tree = prune(root)
    exp, mapped = [], [0]

    def walk(nodes, level):
        for n in nodes:
            if n['cell'] is not None:
                mapped[0] += 1
            exp.append((level, n['title'], n['cell']))
            walk(n['children'], level + 1)

    walk(tree, 1)
    if len(items) != len(exp) or int(ol.get('items') or 0) != len(exp):
        bad('%s：沿用书签实测 %d 条 / 引擎报 %s / 按夹具独立推应为 %d 条'
            % (job, len(items), ol.get('items'), len(exp)))
        return len(items), 0.0
    if int(ol.get('mapped') or 0) != mapped[0] or int(ol.get('dropped') or 0) != dropped[0]:
        bad('%s：沿用书签报「%s 条有落点 / %s 条没落点」，按夹具推应为 %d / %d'
            % (job, ol.get('mapped'), ol.get('dropped'), mapped[0], dropped[0]))
    errs, worst = [], 0.0
    sh = row['sheet'][1]
    for i, ((level, title, cell), t) in enumerate(zip(exp, items)):
        gotl, gott, page1, dest = t[0], t[1], t[2], t[3]
        if gotl != level:
            errs.append('第%d条层级 %d（原件是 %d）' % (i + 1, gotl, level))
        if gott != title:
            errs.append('第%d条标题「%s」应为「%s」' % (i + 1, gott, title))
        if cell is None:
            if page1 != -1 or (dest.get('kind') or 0) != 0:
                errs.append('第%d条应是点不动的分组标题（实测 page=%d / kind=%s）'
                            % (i + 1, page1, dest.get('kind')))
            continue
        if page1 != cell['sheet']:
            errs.append('第%d条落到第 %d 张、应为第 %d 张' % (i + 1, page1, cell['sheet']))
        if dest.get('kind') != 1:
            errs.append('第%d条落点类型 %s（应为 /XYZ=1）' % (i + 1, dest.get('kind')))
        to = dest.get('to')
        wx = cell['box'][0]
        wy = sh - (cell['box'][1] + cell['box'][3])
        if to is None:
            errs.append('第%d条没有落点坐标' % (i + 1))
        else:
            dev = max(abs(to.x - wx), abs(to.y - wy))
            worst = max(worst, dev)
            if dev > TOC_TOL:
                errs.append('第%d条落点 (%.2f,%.2f) 应为 (%.2f,%.2f)，差 %.2f 磅'
                            % (i + 1, to.x, to.y, wx, wy, dev))
    if errs:
        bad('%s：%s' % (job, '；'.join(errs[:4])))
    else:
        ok('%s：沿用原件书签 %d 条（%d 条有落点、%d 条指向没拼进来的页），层级/标题/目标张逐条对得上，'
           '落点与页面左上角最大差 %.3f 磅' % (job, len(items), mapped[0], dropped[0], worst))
    return len(items), worst


def main():
    if not os.path.exists(REP):
        bad('没找到 tests/nup-report.json——先跑 tests/probe_nup.cjs')
        sys.exit(1)
    rep = json.load(open(REP, encoding='utf-8'))
    fix = json.load(open(FIX, encoding='utf-8'))
    rows = {r['job']: r for r in rep['rows'] if r.get('job', '').endswith('.pdf') and r.get('bytes')}
    src = pymupdf.open(SRC)
    # MuPDF 取文会把表单控件的出现文字也算进来；拼版明说不搬控件，先把它从源页正文里剔掉，
    # 否则会冤枉产物「少了一个字」（控件在产物里确实不该有，见 check_annots 的 /Widget 一条）。
    widget_txt = set()
    for pg in src:
        for wd in pg.widgets() or []:
            if wd.field_value:
                widget_txt.add(wd.field_value)
    src_words = {i + 1: [w for w in disp_words(src[i]) if w[0] not in widget_txt]
                 for i in range(src.page_count)}
    src_marks = {p: [r for t, r, _ in ws if is_mark(t)] for p, ws in src_words.items()}
    print('拼图反查：%d 份产物，源 %d 页（夹具 %d 字节）' % (len(rows), src.page_count, fix['bytes']))

    g_pos = g_pix = g_gap = 0.0
    g_shift = 1e9
    g_cmp = g_tiny = 0
    g_num = 0
    g_flat = 0
    g_flatw = 0.0
    g_toc = 0
    g_tocw = 0.0
    for job in sorted(rows):
        row = rows[job]
        path = os.path.join(OUT, job)
        if not os.path.exists(path):
            bad('%s：报了产物却没落盘' % job)
            continue
        d = pymupdf.open(path)
        if row.get('booklet'):
            # 小册子的张数不是 ceil(页数/格数)：先把页位凑成 2×格数 的整数倍，尾巴补的白页也要占一张纸
            expect = int(row['booklet']['pad'] / float(row['per']))
            formula = 'pad %d/%d' % (row['booklet']['pad'], row['per'])
        else:
            expect = int(math.ceil(row['pagesIn'] / float(row['per'])))
            formula = 'ceil(%d/%d)' % (row['pagesIn'], row['per'])
        if d.page_count != row['sheets'] or d.page_count != expect:
            bad('%s：产物 %d 张 ≠ 引擎报 %d / 应为 %s=%d'
                % (job, d.page_count, row['sheets'], formula, expect))
        else:
            ok('%s：%d 页拼成 %d 张（= %s，不多不少）' % (job, row['pagesIn'], d.page_count, formula))

        page_objs = 0
        for x in range(1, d.xref_length()):
            o = d.xref_object(x, compressed=True)
            if '/Type/Page/' in o or o.rstrip().endswith('/Type/Page>'):
                page_objs += 1
        if page_objs != d.page_count:
            bad('%s：文件里 %d 个页对象、产物只有 %d 张（把没挑的页也抄进来了）' % (job, page_objs, d.page_count))

        for i in range(d.page_count):
            mb, cb = d[i].mediabox, d[i].cropbox
            if abs(mb.width - row['sheet'][0]) > 0.01 or abs(mb.height - row['sheet'][1]) > 0.01:
                bad('%s 第%d张：纸 %.2f×%.2f 与报的 %s 不符'
                    % (job, i + 1, mb.width, mb.height, row['sheet']))
            if abs(cb.x0 - mb.x0) > 0.01 or abs(cb.y1 - mb.y1) > 0.01:
                bad('%s 第%d张：CropBox 与 MediaBox 不一致' % (job, i + 1))
            if d[i].rotation:
                bad('%s 第%d张：拼版纸自己还带着 /Rotate' % (job, i + 1))
        if page_objs == d.page_count:
            ok('%s：%d 张纸尺寸与裁剪框都对；没夹带没挑的页' % (job, d.page_count))
        check_annots(d, row, src, job)
        if (row.get('outline') or {}).get('mode') == 'source':
            nt, wt = check_toc_source(d, row, job, fix.get('toc') or [])
        else:
            nt, wt = check_toc(d, row, job)
        g_toc += nt
        g_tocw = max(g_tocw, wt)

        g_pos = max(g_pos, check_words(d, row, src_words, job, widget_txt))
        # ⑫ 控件外观压平：屏幕上看得见的值必须印到纸上的同一块地方
        fc, fw = check_flat(d, row, src, job, widget_txt)
        g_flat += fc
        g_flatw = max(g_flatw, fw)
        # ⑪ 每格原页码：纸上多出来的就是这行小字，逐处对质它的字、位置与字号
        g_num += check_pagenums(d, row, job)
        # ⑨ 整张纸统一缩放：同一张纸上每一格报的 k 必须相等（引擎自己说统一了，产物也只能按这个数摆）；
        #    摆得对不对由上面的逐字坐标与逐格像素管，这里只钉「同一张纸上没有第二个倍率」
        if row.get('uniform'):
            per_k = {}
            for c in row['cells']:
                per_k.setdefault(c['sheet'], []).append(c['k'])
            mixed = ['第%d张 %s' % (sh, '/'.join(str(k) for k in ks))
                     for sh, ks in sorted(per_k.items()) if len(set(ks)) > 1]
            if mixed:
                bad('%s：勾了统一缩放，同一张纸上却还有两个倍率：%s' % (job, '；'.join(mixed)))
            else:
                ok('%s：统一缩放成立——%d 张纸上每格共用一个 k（%s）'
                   % (job, len(per_k), '/'.join('%.4f' % v[0] for _, v in sorted(per_k.items()))))
        if (row.get('pageNum') or {}).get('on'):
            # 印了页码的这几分不逐像素对拍：格子里本来就多了一行小字，
            # 「正文没动」改由「把 BT…ET 抽掉后与不带页码那份逐字节相等」那条查（见文件末尾）
            notes.append('%s：印了页码，逐格像素对拍跳过（多出的墨迹就是页码；正文改用抽掉文字块后逐字节对拍）' % job)
        else:
            w, sh, gp, nc, nt = check_pixels(d, row, src, job)
            g_pix, g_shift, g_gap = max(g_pix, w), min(g_shift, sh), max(g_gap, gp)
            g_cmp, g_tiny = g_cmp + nc, g_tiny + nt

        # 纸上的内容流只准有「摆这一格」那几条指令：外面有任何一笔都是引擎自己画的，当场抓住
        stray = stream_stray_ops(d, row)
        if stray:
            bad('%s：%s 在格子外画了东西（内容流里有多余指令）' % (job, stray))
        viol, samp = white_outside_boxes(d, row)
        if viol:
            bad('%s：格子外 %d/%d 个采样点不是白的（边距/格距被画脏了）' % (job, viol, samp))
        elif samp < 200:
            bad('%s：格子外只采到 %d 个点，这条查不出东西' % (job, samp))
        else:
            ok('%s：格子外 %d 个采样点全是纯白（边距、格距、居中留的空档都干净）' % (job, samp))
        cmp_images(d, row, src, job)
        if row.get('booklet'):
            check_booklet(d, row, job, src_marks)
        d.close()

    # ⑥ CropBox 外的字：既不能取得到（取文查），也不能落到格子里（逐格像素对拍查——
    #    参考图是 MuPDF 按 CropBox 裁过的，多画一行字就会把这一格的对拍分拉高）
    leaked_w = []
    for job in sorted(rows):
        d = pymupdf.open(os.path.join(OUT, job))
        for i in range(d.page_count):
            for w in d[i].get_text('words'):
                if w[4] == OUTSIDE:
                    leaked_w.append('%s/%d' % (job, i + 1))
        d.close()
    if leaked_w:
        bad('%s（CropBox 外的字）漏进了产物：%s' % (OUTSIDE, leaked_w))
    else:
        ok('%s（源第 3 页 CropBox 外的字）在 %d 份产物里一个都没出现——裁切真成立' % (OUTSIDE, len(rows)))

    # 干跑不落盘
    dry = [r['job'] for r in rep['rows'] if r['job'].endswith('.pdf') and not r.get('bytes')]
    leaked = [j for j in dry if os.path.exists(os.path.join(OUT, j))]
    if leaked:
        bad('干跑却落了盘：%s' % leaked)
    else:
        ok('干跑（%s）没写出任何文件' % '、'.join(dry))

    # 同一页拼四格：正文只抄一份
    dup = rows.get('重复同一页.pdf')
    if dup:
        d = pymupdf.open(os.path.join(OUT, '重复同一页.pdf'))
        refs, names, dos = set(), set(), 0
        for i in range(d.page_count):
            cs = d[i].read_contents().decode('latin1')
            dos += cs.count(' Do')
            for xo in d[i].get_xobjects():
                refs.add(xo[0])
                names.add(xo[1])
        d.close()
        if len(refs) == 1 and dos == dup['placed'] and len(names) == dup['placed']:
            ok('同一页拼 %d 格：表单对象只有 1 份（xref %d），被引用 %d 次、资源里 %d 个别名——字体没被抄 %d 遍'
               % (dos, list(refs)[0], dos, len(names), dos))
        else:
            bad('同一页拼 4 格：表单 %d 份 / 别名 %d 个 / 引用 %d 次（应为 1 份 / %d 个 / %d 次）'
                % (len(refs), len(names), dos, dup['placed'], dup['placed']))
    else:
        bad('没有「重复同一页.pdf」产物，去重这条查不了')

    # 描边只加线、不动内容
    if '四合一描边.pdf' in rows and '四合一.pdf' in rows:
        b1 = pymupdf.open(os.path.join(OUT, '四合一.pdf'))
        b2 = pymupdf.open(os.path.join(OUT, '四合一描边.pdf'))
        worst_in = 0.0
        stroked = 0
        for c in rows['四合一描边.pdf']['cells']:
            s1, s2 = b1[c['sheet'] - 1], b2[c['sheet'] - 1]
            m, _, _ = diff_pix(s1.get_pixmap(clip=box_rect(s1, c['box'], inset=3.0), annots=False),
                               s2.get_pixmap(clip=box_rect(s2, c['box'], inset=3.0), annots=False))
            worst_in = max(worst_in, m)
            r = box_rect(s2, c['box'])
            edge = s2.get_pixmap(clip=pymupdf.Rect(r.x0 + 2, r.y0 - 1.0, r.x1 - 2, r.y0 + 1.0))
            dark = sum(1 for x in range(edge.width) if min(edge.pixel(x, edge.height // 2)) < 200)
            if dark > edge.width * 0.5:
                stroked += 1
        b1.close()
        b2.close()
        if worst_in < 0.2 and stroked == len(rows['四合一描边.pdf']['cells']):
            ok('描边版：%d 格上边都画到了线，格子内部与不描边版逐像素一样（最大平均差 %.3f）' % (stroked, worst_in))
        else:
            bad('描边版：内部最大差 %.2f（应 <0.2）、画到线的格 %d/%d'
                % (worst_in, stroked, len(rows['四合一描边.pdf']['cells'])))

    # 页码只加字：把 BT…ET 整块抽掉以后，正文流必须与不带页码的那份逐字节相等——
    # 摆位一个字节都不许因为多印了一行字而变（对照份：关书签 / 小册子六页，版式相同）
    for numjob, basejob in (('页码二合一.pdf', '关书签.pdf'), ('页码小册子.pdf', '小册子六页.pdf')):
        if numjob in rows and basejob in rows:
            a = pymupdf.open(os.path.join(OUT, numjob))
            b = pymupdf.open(os.path.join(OUT, basejob))
            same_pages = a.page_count == b.page_count
            diff_sheet = -1
            if same_pages:
                for i in range(a.page_count):
                    # 表单资源名带的是逐次生成的唯一后缀（/PTpg-9750469207、/PTap-2000805986），
                    # 名字本身不承载版式，归一化掉再比；cm 里的摆位矩阵、Do 的次数与顺序仍然逐字节对质
                    ga = re.sub(r'/PT(?:pg|ap)-\d+', '/PTX',
                                strip_text_blocks(a[i].read_contents().decode('latin1')))
                    gb = re.sub(r'/PT(?:pg|ap)-\d+', '/PTX', b[i].read_contents().decode('latin1'))
                    if ga != gb:
                        diff_sheet = i + 1
                        break
            a.close()
            b.close()
            if same_pages and diff_sheet < 0:
                ok('%s：抽掉页码文字块后，%d 张纸的正文流与「%s」逐字节相等（摆位没被页码动过）'
                   % (numjob, rows[numjob]['sheets'], basejob))
            else:
                bad('%s：抽掉页码后正文流仍与「%s」不同（第 %d 张）' % (numjob, basejob, diff_sheet))
        else:
            bad('缺少 %s 或对照 %s，页码只加字这条查不了' % (numjob, basejob))

    # 页码的底线：两份带页码的产物该有 12 处（6+6），一处都没查等于没查
    if g_num < 12:
        bad('页码只查到 %d 处（底线 12 处）' % g_num)
    else:
        ok('页码共查 %d 处（每格一条，字、字号、居中与底部带逐处对质）' % g_num)

    # 压平这条的底线：两份作业各 1 条控件外观（压平 / 不压平），少一份就等于没查
    if g_flat < 2:
        bad('控件外观只查了 %d 条（底线 2 条：压平一份、不压平一份）' % g_flat)
    else:
        ok('控件外观共查 %d 条（压平版纸面 = 屏幕那份、不压平版值确实没印；最差平均差 %.2f）'
           % (g_flat, g_flatw))

    # 书签目录的底线：查的条数太少就等于没查（一份 6 页的拼版该有 6 条，29 份产物加上
    # 「沿用原件书签」那几份的一百三十条；少一批作业就会跌破 125，这条底线当场响）
    if g_toc < 125 or g_tocw > TOC_TOL:
        bad('书签目录只查到 %d 条、落点最大差 %.2f 磅（底线查 125 条 / 差 ≤ %.1f 磅）'
            % (g_toc, g_tocw, TOC_TOL))
    else:
        ok('书签目录共查 %d 条，落点与页面左上角最大差 %.3f 磅（关掉开关那份 0 条也对得上）'
           % (g_toc, g_tocw))

    # 「太小的格子不比像素」这条豁免本身也要有上限：查得越来越少就等于没查（本轮实测 83 查 / 1 豁免）
    if g_cmp < 80 or g_tiny > 1:
        bad('逐格像素对拍只查了 %d 格、豁免了 %d 格（底线查 80 / 至多豁免 1）——这条查得不够，别当它过了'
            % (g_cmp, g_tiny))
    else:
        ok('逐格像素对拍共查 %d 格、豁免 %d 格（不足 %d 像素见方，位置由逐字坐标 %.3f 磅那条管）'
           % (g_cmp, g_tiny, MIN_PIX, g_pos))

    print('实测汇总：逐字位置最大差 %.3f 磅｜逐格像素最差平均差 %.2f｜平移对照最好也有 %.2f｜墨点数最大差 %d'
          '｜逐格对拍查 %d 格、豁免 %d 格｜书签 %d 条（最大差 %.3f 磅）｜页码 %d 处｜控件外观 %d 条（最差 %.2f）'
          % (g_pos, g_pix, g_shift, g_gap, g_cmp, g_tiny, g_toc, g_tocw, g_num, g_flat, g_flatw))
    for n in notes[:6]:
        print('  · ' + n)
    print('CHECK ' + json.dumps({'ok': not fails, 'jobs': len(rows), 'failed': fails}, ensure_ascii=False))
    src.close()
    sys.exit(1 if fails else 0)


if __name__ == '__main__':
    main()
