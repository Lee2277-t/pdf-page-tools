# -*- coding: utf-8 -*-
"""拼图（N 合 1）夹具：六页，每页专门撞一种拼版会碰上的情形。
   页 1 普通 A4 竖页（未嵌入 Helvetica，正文 + 一块实心黑条，供像素对拍有墨可比）；
   页 2 存的是 842×595 的横页、整页 /Rotate 90 → 屏幕上是 595×842 的竖页（拼图必须自己把转向烘进矩阵）；
   页 3 CropBox ≠ MediaBox、而且原点不在 (0,0)（10,20 起）——摆位矩阵得先把原点挪回 0；
       另外有一行字故意画在 CropBox 外、MediaBox 内：取文取得到，渲染必须看不见（裁切得成立）；
   页 4 只有 120×80 磅的小页（拼进大格子只能靠放大，验证「等比不失真」而不是拉扁）；
   页 5 一整块深蓝底图 + 一行字（栅格内容的逐像素对拍）；
   页 6 普通 A4 竖页，带一个指向第 3 页的内部链接（拼版不许顺带把别的页拖进产物）；
   页 1 另有高亮、便签（带弹窗），页 6 另有一个表单控件——拼版该把高亮/便签/链接按同一比例搬走，
   弹窗与表单控件不搬，搬了几条、丢了几条都要照实报。
   全部用占位字样，不含任何真实材料。
   跑法：python tests/make_nup.py"""
import json
import os

import fitz

ROOT = os.path.dirname(os.path.abspath(__file__))
OUT = os.path.join(ROOT, 'nup')
os.makedirs(OUT, exist_ok=True)
os.makedirs(os.path.join(OUT, 'out'), exist_ok=True)

A4W, A4H = 595, 842
M1 = 'YE1-ZI-1101'
M1B = 'YE1-ZI-1102'
M2 = 'YE2-ZI-2201'
M2B = 'YE2-ZI-2202'
M3 = 'YE3-ZI-3301'
M3OUT = 'YE3-KUAI-WAI-3399'
M4 = 'YE4-ZI-4401'
M5 = 'YE5-ZI-5501'
M6 = 'YE6-ZI-6601'

# 页 3 的两个框（PDF 用户空间，左下原点、y 向上）：纸 620×880，看得见的那块 575×780、原点 (10,20)
P3_MEDIA = [10, 20, 630, 900]
P3_CROP = [10, 20, 585, 800]

# 每页「屏幕上」（MuPDF 取文/渲染那套坐标：CropBox 左上角原点、y 向下、单位 pt）该出现的位置。
# 页 2 给的是转过来之后的显示位置；页 3 给的是 CropBox 内的显示位置。
POS = {
    M1: (60, 90), M1B: (300, 700),
    M2: (70, 130), M2B: (330, 640),
    M3: (20, 40), M3OUT: (5, 810),          # M3OUT 按「CropBox 原点当 0」算，y 810 > 780 → 在框外
    M4: (12, 20), M5: (80, 120), M6: (60, 100),
}
# 页内的实心块（一律按「屏幕坐标」给：左上原点、y 向下，单位 pt；check 拿它对像素）
BLOCK = {1: (400, 60, 520, 84), 2: (75, 90, 195, 110), 3: (60, 200, 300, 240), 4: (6, 40, 114, 74)}


def txt(page, x, y, s, size=12):
    page.insert_text((x, y), s, fontsize=size, fontname='helv', color=(0, 0, 0))


def main():
    doc = fitz.open()

    # 页 1：普通正文 + 一块实心黑条
    p1 = doc.new_page(width=A4W, height=A4H)
    txt(p1, POS[M1][0], POS[M1][1], M1)
    txt(p1, POS[M1B][0], POS[M1B][1], M1B)
    b = BLOCK[1]
    p1.draw_rect(fitz.Rect(b[0], b[1], b[2], b[3]), color=None, fill=(0, 0, 0))
    # 页 1：高亮压在 M1 那行字上；便签带一个弹窗（拼版搬高亮与便签本体，弹窗不搬）
    hi = p1.add_highlight_annot(fitz.Rect(POS[M1][0] - 2, POS[M1][1] - 14,
                                          POS[M1][0] + 118, POS[M1][1] + 3))
    note = p1.add_text_annot(fitz.Point(500, 150), 'ZHANWEI-BEIZHU-8801', icon='Comment')
    note.set_popup(fitz.Rect(410, 170, 590, 250))

    # 页 2：存的横页 + /Rotate 90（屏幕上是竖页）。字画成「沿 +y 走」，整页顺时针转 90° 后正好读正。
    # 换算（与 make_area.py 同一套实测过的映射）：显示 x = 用户 y、显示 y（自上）= 用户 x。
    p2 = doc.new_page(width=842, height=595)
    p2.insert_font(fontname='helv')
    p2.insert_text((0, 0), ' ', fontsize=1)
    ops = []

    def rot_line(ux, uy, s, size=12):
        hx = ''.join('%02X' % c for c in s.encode('latin1'))
        ops.append('BT 0 1 -1 0 %d %d Tm /helv %d Tf <%s> Tj ET' % (ux, uy, size, hx))

    rot_line(POS[M2][1], POS[M2][0], M2)
    rot_line(POS[M2B][1], POS[M2B][0], M2B)
    bk = BLOCK[2]   # 屏幕 (x1,y1)-(x2,y2) → 用户空间：x 取 y1..y2、y 取 x1..x2（转 90° 那两条等式反解）
    ops.append('0 0 0 rg %d %d %d %d re f' % (bk[1], bk[0], bk[3] - bk[1], bk[2] - bk[0]))
    doc.update_stream(p2.get_contents()[0], '\n'.join(ops).encode('latin1'), new=True)
    p2.set_rotation(90)

    # 页 3：CropBox 与 MediaBox 不同、原点不在 (0,0)；内容整段自己写，坐标按 PDF 用户空间给
    p3 = doc.new_page(width=P3_CROP[2] - P3_CROP[0], height=P3_CROP[3] - P3_CROP[1])
    doc.xref_set_key(p3.xref, 'MediaBox', '[%d %d %d %d]' % tuple(P3_MEDIA))
    doc.xref_set_key(p3.xref, 'CropBox', '[%d %d %d %d]' % tuple(P3_CROP))
    p3 = doc[2]
    p3.insert_font(fontname='helv')
    p3.insert_text((0, 0), ' ', fontsize=1)
    ops3 = []

    def upos(dx, dy):
        """屏幕坐标（CropBox 左上原点、y 向下）→ 这一页 PDF 用户空间（原点 = CropBox 左下角）"""
        return (P3_CROP[0] + dx, P3_CROP[3] - dy)

    def line3(dx, dy, s, size=12):
        u = upos(dx, dy)
        ops3.append('BT /helv %d Tf %d %d Td (%s) Tj ET' % (size, u[0], u[1], s))

    line3(POS[M3][0], POS[M3][1], M3)
    line3(POS[M3OUT][0], POS[M3OUT][1], M3OUT)      # 在 CropBox 外：渲染必须看不见
    b3 = BLOCK[3]
    ua, ub = upos(b3[0], b3[1]), upos(b3[2], b3[3])
    ops3.append('0.8 0.8 0.8 rg %d %d %d %d re f' % (ua[0], ub[1], ub[0] - ua[0], ua[1] - ub[1]))
    doc.update_stream(p3.get_contents()[0], '\n'.join(ops3).encode('latin1'), new=True)

    # 页 4：120×80 的小页
    p4 = doc.new_page(width=120, height=80)
    txt(p4, POS[M4][0], POS[M4][1], M4, size=9)
    b4 = BLOCK[4]
    p4.draw_rect(fitz.Rect(b4[0], b4[1], b4[2], b4[3]), color=None, fill=(0.9, 0, 0))

    # 页 5：一整块深蓝底图 + 一行字
    p5 = doc.new_page(width=A4W, height=A4H)
    pix = fitz.Pixmap(fitz.csRGB, fitz.IRect(0, 0, 240, 340))
    pix.set_rect(pix.irect, (20, 40, 120))
    p5.insert_image(fitz.Rect(60, 60, 300, 400), pixmap=pix)
    txt(p5, POS[M5][0], POS[M5][1], M5)

    # 页 6：普通页 + 指向第 3 页的内部链接
    p6 = doc.new_page(width=A4W, height=A4H)
    txt(p6, POS[M6][0], POS[M6][1], M6)
    p6.insert_link({'kind': fitz.LINK_GOTO, 'from': fitz.Rect(POS[M6][0], POS[M6][1] - 12,
                                                             POS[M6][0] + 130, POS[M6][1] + 3),
                    'page': 2, 'to': fitz.Point(0, 0)})
    # 页 6：一个表单控件（拼版不搬，产物里连 /Widget 都不该有）
    wd = fitz.Widget()
    wd.field_type = fitz.PDF_WIDGET_TYPE_TEXT
    wd.field_name = 'ZHANWEI-FIELD-7701'
    wd.field_value = 'ZHANWEI-VALUE-7702'
    wd.rect = fitz.Rect(300, 700, 480, 726)
    wd.text_fontsize = 10
    p6.add_widget(wd)

    path1 = os.path.join(OUT, '拼图夹具.pdf')
    doc.save(path1, deflate=True)

    # 轮 25：另做一份「两页大图」——页面上铺一张 700×990 的确定性噪点图（JPEG 85），
    # 拼成一张纸后体积上万字节到几十万字节，用来量「每份产物不超过」到底压没压下去。
    # 图里的字是这条判据的锚：压体积只许换图，不许动字。
    import random
    iw, ih = 700, 990
    rnd = random.Random(20261028)
    noise = rnd.randbytes(iw * ih)
    samples = bytearray(iw * ih * 3)
    for yy in range(ih):
        row = yy * iw
        base = 40 + (yy * 140) // ih
        for xx in range(iw):
            k = row + xx
            n = noise[k] % 53 - 26
            v = (xx * 80) // iw + n
            samples[k * 3] = max(0, min(255, base + v))
            samples[k * 3 + 1] = max(0, min(255, 60 + v))
            samples[k * 3 + 2] = max(0, min(255, 120 + n))
    ipix = fitz.Pixmap(fitz.csRGB, iw, ih, bytes(samples), False)
    jpg = ipix.tobytes('jpeg', jpg_quality=85)

    def make_big(dest, force_rgb):
        """同一张 JPEG 铺满两页；force_rgb 时把色彩空间改写成 /DeviceRGB（扫描件常见写法）。"""
        big = fitz.open()
        for bi in (1, 2):
            bp = big.new_page(width=A4W, height=A4H)
            bp.insert_image(fitz.Rect(0, 0, A4W, A4H), stream=jpg, keep_proportion=False)
            txt(bp, 60, 90, 'TU%d-ZI-990%d' % (bi, bi))
        if force_rgb:
            # PyMuPDF 默认挂 /ICCBased；引擎的压缩只碰 8 位 DeviceRGB/DeviceGray（保守取舍），
            # 这里改成 /DeviceRGB，否则「压下去」这条量不到。
            for xi in range(1, big.xref_length()):
                try:
                    ob = big.xref_object(xi, compressed=False)
                except Exception:
                    continue
                if '/Subtype /Image' in ob:
                    big.xref_set_key(xi, 'ColorSpace', '/DeviceRGB')
        big.save(dest, deflate=True)
        big.close()

    path3 = os.path.join(OUT, '大图页.pdf')
    make_big(path3, True)
    # 轮 25 另留一份不换算色彩空间的：图挂 /ICCBased，压缩按规矩不冒险重压，
    # 用来量「压到最小还超上限」这条要如实说，不许假装达标。
    path4 = os.path.join(OUT, '大图页-ICC.pdf')
    make_big(path4, False)

    # 轮 26：命令行 --by-size 的正向夹具。上面那两份两页共用**同一个图片对象**
    # （PyMuPDF 按字节去重），单页拆出来仍带着整张 237 KB 图，任何目标体积都达不到；
    # 这一份两页各用一张不同的 480×680 图（各约 110 KB），0.2 MB 的目标才真能拆开。
    def jpeg_of(seed, w, h):
        r3 = random.Random(seed)
        nz = r3.randbytes(w * h)
        buf = bytearray(w * h * 3)
        for yy in range(h):
            row = yy * w
            base = 40 + (yy * 140) // h
            for xx in range(w):
                k = row + xx
                n = nz[k] % 53 - 26
                v = (xx * 80) // w + n
                buf[k * 3] = max(0, min(255, base + v))
                buf[k * 3 + 1] = max(0, min(255, 60 + v))
                buf[k * 3 + 2] = max(0, min(255, 120 + n))
        return fitz.Pixmap(fitz.csRGB, w, h, bytes(buf), False).tobytes('jpeg', jpg_quality=85)

    pair = fitz.open()
    for bi, jp in enumerate([jpeg_of(20261028, 480, 680), jpeg_of(20261029, 480, 680)], 1):
        bp = pair.new_page(width=A4W, height=A4H)
        bp.insert_image(fitz.Rect(0, 0, A4W, A4H), stream=jp, keep_proportion=False)
        txt(bp, 60, 90, 'PAIR%d-ZI-880%d' % (bi, bi))
    for xi in range(1, pair.xref_length()):
        try:
            ob = pair.xref_object(xi, compressed=False)
        except Exception:
            continue
        if '/Subtype /Image' in ob:
            pair.xref_set_key(xi, 'ColorSpace', '/DeviceRGB')
    path5 = os.path.join(OUT, '双大图页.pdf')
    pair.save(path5, deflate=True)
    pair.close()

    # 轮 23：同一份六页另存一份「带书签」的——页内容一字不差，只多一棵 /Outlines：
    # 一级「第一章」(p1) 下挂两个二级小节 (p2 / p6)，一级「第二章」(p4)，一级「附录」(p6)。
    # 拼图要把它翻成「这一页第一次落在的那一格」，没拼进来的那几页只留标题、不给落点。
    toc = [[1, '第一章', 1], [2, '1.1 小节', 2], [2, '1.2 小节', 6],
           [1, '第二章', 4], [1, '附录', 6]]
    bsrc = fitz.open(path1)
    bsrc.set_toc(toc)
    path2 = os.path.join(OUT, '带书签.pdf')
    bsrc.save(path2, deflate=True)
    bsrc.close()

    sizes = []
    for i, pg in enumerate(doc):
        sizes.append({'page': i + 1, 'rotation': pg.rotation,
                      'rect': [round(pg.rect.width, 2), round(pg.rect.height, 2)],
                      'cropbox': [round(v, 2) for v in pg.cropbox],
                      'mediabox': [round(v, 2) for v in pg.mediabox],
                      'links': len(pg.get_links()),
                      'annots': [a.type for a in pg.annots()] if pg.annots() else []})
    info = {'pages': doc.page_count, 'marks': [M1, M1B, M2, M2B, M3, M3OUT, M4, M5, M6],
            'outsideCrop': M3OUT, 'pos': {k: list(v) for k, v in POS.items()},
            'block': {str(k): list(v) for k, v in BLOCK.items()},
            'p3crop': P3_CROP, 'p3media': P3_MEDIA, 'sheet': sizes, 'bytes': os.path.getsize(path1),
            'toc': toc, 'bytesBookmarked': os.path.getsize(path2)}
    words = {}
    for i, pg in enumerate(doc):
        words[str(i + 1)] = [[round(v, 2) for v in wd[:4]] + [wd[4]] for wd in pg.get_text('words')]
    info['words'] = words
    doc.close()
    with open(os.path.join(OUT, 'nup.json'), 'w', encoding='utf-8') as f:
        json.dump(info, f, ensure_ascii=False, indent=1)
    print('已写 %s（%d 页，%d 字节）' % (path1, info['pages'], info['bytes']))
    print('已写 %s（%d 页，%d 字节，书签 %d 条）'
          % (path2, info['pages'], info['bytesBookmarked'], len(toc)))
    for s in sizes:
        print('  第 %d 页 rot=%s rect=%s crop=%s media=%s 链接=%d'
              % (s['page'], s['rotation'], s['rect'], s['cropbox'], s['mediabox'], s['links']))
    for k in [1, 2, 3]:
        print('  第 %d 页取文：%s' % (k, json.dumps(words[str(k)], ensure_ascii=False)))


if __name__ == '__main__':
    main()
