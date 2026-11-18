# -*- coding: utf-8 -*-
"""区域抹字夹具：四页，每页专门试一种「按坐标圈一块」会撞上的情形。
   页 1 直书正文（框内的 / 跨边界的 / 框外的）——用未嵌入的 Helvetica，故意走「读不出字宽表、按整 em 估」那一路；
   页 2 同样的字放进 Form XObject 里摆进框内（试 BBox 摆放矩阵）——用嵌入的等宽 TrueType，试 /W 精确字宽；
   页 3 整页 /Rotate 90（试显示坐标 → 用户空间的换算）；
   页 4 框内一张图 + 框外一行字（图只能被盖住，不能假装删掉）。
   全部用占位字样，不含任何真实材料。
   跑法：python tests/make_area.py"""
import os
import fitz

ROOT = os.path.dirname(os.path.abspath(__file__))
OUT = os.path.join(ROOT, 'area')
os.makedirs(OUT, exist_ok=True)
os.makedirs(os.path.join(OUT, 'out'), exist_ok=True)

W, H = 595, 842
IN_MARK = 'JIANGNEI-7788'
CROSS_MARK = 'KUABIANJIE-6611'
OUT_MARK = 'QUANWAI-5522'
OUT_X_MARK = 'KENGTI-5533'
FORM_MARK = 'MOBANZINEI4433'
FORM_BELOW_MARK = 'MOBANZHONG4455'
FORM_OUT_MARK = 'MOBANAIWAI4477'
ROT_IN_MARK = 'XUANZHUAN3344'
ROT_OUT_MARK = 'XUANZHUANWAI3355'
IMG_PAGE_MARK = 'TUPIAN-ZI-2255'

# 圈的就是这一块：显示坐标（原点在左上角、y 向下、单位 pt）
AREA = (60, 60, 300, 120)


def p(page, x, y, text, fontsize=11):
    """未嵌入的 Helvetica：PDF 里没有 /Widths，引擎只能按整 em 估。坐标按 PyMuPDF（左上原点）给。"""
    page.insert_text((x, y), text, fontsize=fontsize, fontname='helv', color=(0, 0, 0))


def emb(page, x, y, text, fontsize=11):
    """嵌入的等宽 TrueType：会带 /W 或 /DW，引擎读到的是真字宽。"""
    try:
        font = fitz.Font(fontfile='C:/Windows/Fonts/tahoma.ttf')
    except Exception:
        font = fitz.Font('cjk')
    tw = fitz.TextWriter(page.rect)
    tw.append((x, y), text, font=font, fontsize=fontsize)
    tw.write_text(page)
    return font.name


def main():
    doc = fitz.open()

    # 页 1：直书正文
    pg = doc.new_page(width=W, height=H)
    p(pg, 72, 100, IN_MARK)                 # 框内
    p(pg, 72, 178, CROSS_MARK)              # 底线跨在框的下边界上 → 整条删
    p(pg, 72, 260, OUT_MARK)                # 框外（下方）→ 必须原样留着
    p(pg, 420, 100, OUT_X_MARK)             # 同一行高度、但 x 在框右外侧 → 必须留着

    # 页 2：字画在 Form XObject 里，整块摆得比圈选区宽/高，让框切过模板
    src = fitz.open()
    sp = src.new_page(width=300, height=120)
    emb(sp, 10, 40, FORM_MARK)              # 换算后落在圈内
    emb(sp, 10, 110, FORM_BELOW_MARK)       # 换算后 y 在圈下方 → 必须留着
    emb(sp, 195, 40, FORM_OUT_MARK)         # 换算后 x 在圈右外 → 必须留着
    pg2 = doc.new_page(width=W, height=H)
    # 摆放：源页 300x120 缩放 1.667 倍摆进 x 60..560、显示 y 60..260
    pg2.show_pdf_page(fitz.Rect(60, 60, 560, 260), src, 0)
    src.close()
    p(pg2, 420, 700, 'ZHENGWEN-9911')       # 页正文里框外的字，不该被碰

    # 页 3：整页 /Rotate 90，字画成「显示出来是正的」——所以用户空间里它沿 +y 走
    # 换算（MuPDF 用 remove_rotation 后的取文坐标实测过）：显示 x = 用户 y、显示 y = 用户 x
    pg3 = doc.new_page(width=W, height=H)
    pg3.insert_font(fontname='helv')          # 只把字体挂进 /Resources
    pg3.insert_text((0, 0), ' ', fontsize=1)  # 先逼出一个内容流对象，下面整段换成自己写的
    ops = []

    def rot_line(ux, uy, text):
        hx = ''.join('%02X' % b for b in text.encode('latin1'))
        # Tm 只做旋转（单位方块），字号仍由 /helv 11 Tf 给；把 11 写进 Tm 会变成 121pt 大字
        ops.append('BT 0 1 -1 0 %d %d Tm /helv 11 Tf <%s> Tj ET' % (ux, uy, hx))

    rot_line(140, 80, ROT_IN_MARK)             # → 显示 (x 80, y 140) 落在圈内
    rot_line(140, 500, ROT_OUT_MARK)           # → 显示 x 500 → 圈右外
    rot_line(400, 140, 'BUZAI-KUAI-9922')      # → 显示 y 400 → 圈下方
    doc.update_stream(pg3.get_contents()[0], '\n'.join(ops).encode('latin1'), new=True)
    pg3.set_rotation(90)

    # 页 4：圈内一张图 + 框外一行字
    pg4 = doc.new_page(width=W, height=H)
    pix = fitz.Pixmap(fitz.csRGB, fitz.IRect(0, 0, 180, 90))
    pix.set_rect(pix.irect, (40, 60, 90))
    pg4.insert_image(fitz.Rect(90, 80, 270, 170), pixmap=pix)
    p(pg4, 72, 140, IMG_PAGE_MARK)          # 与图重叠、也在圈内 → 该被删掉
    p(pg4, 420, 700, 'ZAI-KUAI-WAI-9933')

    path1 = os.path.join(OUT, '圈区域.pdf')
    try:
        doc.subset_fonts()
    except Exception:
        pass
    doc.save(path1, deflate=True)
    doc.close()
    print('已写 %s（4 页，%s 字节）；圈选块 = 显示坐标 %s' % (path1, os.path.getsize(path1), str(AREA)))
    with open(os.path.join(OUT, 'area.json'), 'w', encoding='utf-8') as f:
        f.write('{"area":%s,"pages":[%s]}' % (str(list(AREA)), json_marks()))


def json_marks():
    q = ', '.join('"%s"' % m for m in [IN_MARK, CROSS_MARK, OUT_MARK, OUT_X_MARK,
                                        FORM_MARK, FORM_BELOW_MARK, FORM_OUT_MARK,
                                        ROT_IN_MARK, ROT_OUT_MARK, IMG_PAGE_MARK])
    return q


if __name__ == '__main__':
    main()
