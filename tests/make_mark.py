# -*- coding: utf-8 -*-
"""盖水印夹具：五页，每页专门试一种「平铺 / 单个水印」会撞上的情形。
   页 1 普通正文（A4 竖）——平铺与单个都往这页盖，也是「墨迹数与块数成正比」那条判据的基准页；
   页 2 整页 /Rotate 90（试显示方向：水印该在屏幕上读正，跟着页面一起歪就错了）；
   页 3 整页一张中灰图（底下不是白纸，半透明才判得出「真的画下来了」，也证明水印压在图片之上）；
   页 4 故意做小（120×80 磅）——字号稍大就该放不下，引擎要报「这一页没盖」而不是硬画到页外；
   页 5 普通正文——只勾别的页时，这页必须一个像素也不动。
   全部用占位字样，不含任何真实材料。
   跑法：python tests/make_mark.py"""
import json
import os
import fitz

ROOT = os.path.dirname(os.path.abspath(__file__))
OUT = os.path.join(ROOT, 'mark')
os.makedirs(OUT, exist_ok=True)
os.makedirs(os.path.join(OUT, 'out'), exist_ok=True)

W, H = 595, 842
GRAY = (160, 160, 160)
# 页 4 故意做小：24 磅字的水印条平铺开要 200 多磅宽，这一页怎么都放不下；
# 别贴着临界值出题，字体度量换台机器就会把「放不下」翻成「放得下」。
TINY = (120, 80)

P1_MARKS = ['SHU-NEI-1101', 'SHU-NEI-1102', 'SHU-NEI-1103']
P2_MARKS = ['XUAN-ZHUAN-2201']
P4_MARKS = ['XIAO-YE-4401']
P5_MARKS = ['WEI-GOU-5501', 'WEI-GOU-5502']
CJK = '示例正文一页'

# 水印图片夹具：深蓝底 + 两片浅色，压在中灰 160 上按 0.5 不透明度算出来是 93，
# 离「没画上」（160）与「画成实心」（26）都远，半透明那条判据才有量具可用。
LOGO_W, LOGO_H = 240, 90
LOGO_RGB = (0.10, 0.22, 0.55)
LOGO_LIGHT = (0.93, 0.95, 0.99)


def p(page, x, y, text, fontsize=11):
    page.insert_text((x, y), text, fontsize=fontsize, fontname='helv', color=(0, 0, 0))


def make_logos():
    """水印图片：带透明的 PNG、不带透明的 JPG、一张大的（试降采样）、一个不是图片的文件。
       只画占位色块，不含任何文字与真实材料。"""
    d = fitz.open()
    pg = d.new_page(width=LOGO_W, height=LOGO_H)
    pg.draw_rect(fitz.Rect(8, 8, LOGO_W - 8, LOGO_H - 8), color=None, fill=LOGO_RGB)
    pg.draw_circle(fitz.Point(60, LOGO_H / 2), 26, color=None, fill=LOGO_LIGHT)
    pg.draw_rect(fitz.Rect(100, LOGO_H / 2 - 14, LOGO_W - 18, LOGO_H / 2 + 14), color=None, fill=LOGO_LIGHT)
    pg.get_pixmap(alpha=True).save(os.path.join(OUT, 'logo.png'))
    d.close()

    d = fitz.open()
    pg = d.new_page(width=LOGO_W, height=LOGO_H)
    pg.draw_rect(fitz.Rect(0, 0, LOGO_W, LOGO_H), color=None, fill=(1, 1, 1))
    pg.draw_rect(fitz.Rect(8, 8, LOGO_W - 8, LOGO_H - 8), color=None, fill=LOGO_RGB)
    pg.draw_circle(fitz.Point(60, LOGO_H / 2), 26, color=None, fill=LOGO_LIGHT)
    pg.draw_rect(fitz.Rect(100, LOGO_H / 2 - 14, LOGO_W - 18, LOGO_H / 2 + 14), color=None, fill=LOGO_LIGHT)
    pg.get_pixmap().save(os.path.join(OUT, 'logo.jpg'))
    d.close()

    d = fitz.open()
    pg = d.new_page(width=1600, height=1200)
    pg.draw_rect(fitz.Rect(30, 30, 1570, 1170), color=None, fill=LOGO_RGB)
    pg.draw_circle(fitz.Point(400, 600), 300, color=None, fill=LOGO_LIGHT)
    pg.draw_rect(fitz.Rect(760, 480, 1500, 720), color=None, fill=LOGO_LIGHT)
    pg.get_pixmap(alpha=True).save(os.path.join(OUT, 'logo_big.png'))
    d.close()

    with open(os.path.join(OUT, 'notimage.txt'), 'w', encoding='utf-8') as f:
        f.write('这不是图片，只是一行占位文字\n')


def main():
    doc = fitz.open()

    # 页 1：普通正文
    pg = doc.new_page(width=W, height=H)
    for i, t in enumerate(P1_MARKS):
        p(pg, 72, 90 + i * 26, t)
    pg.insert_text((72, 200), CJK, fontsize=14, fontname='china-s', color=(0, 0, 0))

    # 页 2：整页 /Rotate 90
    pg2 = doc.new_page(width=W, height=H)
    p(pg2, 300, 120, P2_MARKS[0])            # 用户空间里的位置；MuPDF 渲染时按 /Rotate 转过来
    pg2.set_rotation(90)

    # 页 3：整页就是一张中灰图（必须铺满：insert_image 默认保持比例，正方形会被缩成中间一条，
    # 上下留白就没法判「半透明压在有颜色的底上」）
    pg3 = doc.new_page(width=W, height=H)
    pix = fitz.Pixmap(fitz.csRGB, fitz.IRect(0, 0, 200, 200))
    pix.set_rect(pix.irect, GRAY)
    pg3.insert_image(fitz.Rect(0, 0, W, H), pixmap=pix, keep_proportion=False)

    # 页 4：故意小，装不下就该说实话
    pg4 = doc.new_page(width=TINY[0], height=TINY[1])
    p(pg4, 20, 40, P4_MARKS[0])

    # 页 5：不勾的页
    pg5 = doc.new_page(width=W, height=H)
    for i, t in enumerate(P5_MARKS):
        p(pg5, 72, 120 + i * 26, t)

    path = os.path.join(OUT, '水印夹具.pdf')
    doc.save(path, deflate=True)
    doc.close()
    make_logos()

    meta = {
        'file': '水印夹具.pdf',
        'pages': [
            {'page': 1, 'w': W, 'h': H, 'rot': 0, 'image': False, 'marks': P1_MARKS + [CJK]},
            {'page': 2, 'w': W, 'h': H, 'rot': 90, 'image': False, 'marks': P2_MARKS},
            {'page': 3, 'w': W, 'h': H, 'rot': 0, 'image': True, 'marks': []},
            {'page': 4, 'w': TINY[0], 'h': TINY[1], 'rot': 0, 'image': False, 'marks': P4_MARKS},
            {'page': 5, 'w': W, 'h': H, 'rot': 0, 'image': False, 'marks': P5_MARKS},
        ],
        'gray': list(GRAY),
        'text': 'TESTMARK 占位水印',
        'img': {
            'file': 'logo.png', 'w': LOGO_W, 'h': LOGO_H,
            'rgb': [round(v * 255) for v in LOGO_RGB],
            'jpg': 'logo.jpg',
            'big': {'file': 'logo_big.png', 'w': 1600, 'h': 1200},
            'notimage': 'notimage.txt',
        },
    }
    with open(os.path.join(OUT, 'mark.json'), 'w', encoding='utf-8') as f:
        json.dump(meta, f, ensure_ascii=False)
    print('已写 %s（5 页，%s 字节）' % (path, os.path.getsize(path)))


if __name__ == '__main__':
    main()
