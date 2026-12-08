# -*- coding: utf-8 -*-
"""生成测试夹具：多页 PDF（带书签+关键词）、Word（带分页符/标题/表格/图片）、PPT（多版式+备注+图片）
再用本机 Word/PowerPoint COM 另存一次，让 docx 里出现 w:lastRenderedPageBreak（真实分页信息）。"""
import os, sys, subprocess, json, shutil

BASE = os.path.dirname(os.path.abspath(__file__))
FIX = os.path.join(os.path.dirname(BASE), 'fixtures')
os.makedirs(FIX, exist_ok=True)

# PDF 夹具要有一份「整份内嵌」的中文字体，字体瘦身用例（tests/probe_subset.cjs）才有东西可瘦。
# 优先用本机微软雅黑；Windows 之外没有就退回 PyMuPDF 内置 china-s，该用例会如实报「没嵌字体」。
CJK_FONT = os.path.join(os.environ.get('WINDIR', r'C:\Windows'), 'Fonts', 'msyh.ttc')
if not os.path.exists(CJK_FONT):
    CJK_FONT = os.path.join(os.environ.get('WINDIR', r'C:\Windows'), 'Fonts', 'msyh.ttf')
HAVE_CJK_FONT = os.path.exists(CJK_FONT)
CJK_NAME = 'msyh' if HAVE_CJK_FONT else 'china-s'

import fitz  # PyMuPDF
from PIL import Image, ImageDraw
from docx import Document
from docx.shared import Pt, Inches, RGBColor
from docx.enum.text import WD_BREAK
import pptx
from pptx import Presentation
from pptx.util import Inches as PInches

def make_img(path, text, w=900, h=600, color=(240, 244, 250)):
    im = Image.new('RGB', (w, h), color)
    d = ImageDraw.Draw(im)
    d.rectangle([10, 10, w - 10, h - 10], outline=(60, 90, 140), width=4)
    d.text((40, 40), text, fill=(20, 30, 50))
    im.save(path)
    return path

# ---------------- PDF ----------------
def make_pdf():
    doc = fitz.open()
    chapters = {1: '封面与声明', 3: '第一章 项目背景', 8: '第二章 采购凭证', 15: '第三章 验收与发票', 21: '附录 影像资料'}
    pages = 26
    for i in range(pages):
        p = doc.new_page(width=595, height=842)
        head = ''
        for k, v in chapters.items():
            if k == i + 1:
                head = v
        title = head or ('正文第 %d 页' % (i + 1))
        if HAVE_CJK_FONT:
            p.insert_font(fontname=CJK_NAME, fontfile=CJK_FONT)
        else:
            p.insert_font()
        p.insert_text((60, 80), title, fontsize=18, fontname=CJK_NAME)
        body = '这是用于测试的第 %d 页内容。项目编号 A-2026-%03d，经办人张三。' % (i + 1, i + 1)
        for line in range(12):
            p.insert_text((60, 140 + line * 28), body, fontsize=11, fontname=CJK_NAME)
        if i + 1 == 10:
            p.insert_text((60, 500), '发票号码 08812345 金额 ￥12,600.00', fontsize=14, fontname=CJK_NAME)
        if i + 1 == 17:
            p.insert_text((60, 500), '验收单 已确认 签收人：李四', fontsize=14, fontname=CJK_NAME)
        if i + 1 == 22:
            img = make_img(os.path.join(FIX, '_stamp.png'), '凭证影像 %d' % (i + 1))
            p.insert_image(fitz.Rect(60, 520, 400, 780), filename=img)
        if i + 1 == 25:
            pass  # 接近空白页
    toc = [[1, chapters[k], k] for k in sorted(chapters)]
    doc.set_toc(toc)
    out = os.path.join(FIX, '审计证据汇编.pdf')
    doc.save(out, garbage=3, deflate=True)
    doc.close()
    os.remove(os.path.join(FIX, '_stamp.png'))
    return out, pages

# ---------------- DOCX ----------------
def make_docx():
    d = Document()
    d.add_heading('某信息化项目验收资料汇编', 0)
    img = make_img(os.path.join(FIX, '_cover.png'), '资料封面')
    d.add_picture(img, width=Inches(4))
    d.add_paragraph('编制单位：某某科技有限公司    编制日期：2026-10-20')
    for sec in range(1, 6):
        d.add_heading('第 %d 章 章节标题' % sec, level=1)
        d.add_paragraph('本章说明：本章用于测试按标题与分页符拆分的行为。')
        for para in range(8):
            d.add_paragraph('正文段落 %d-%d：Lorem ipsum 中文正文内容，包含项目编号 A-2026-%02d，'
                            '用于填充页面以便产生跨页排版。' % (sec, para, sec * 10 + para))
        if sec == 2:
            t = d.add_table(rows=22, cols=3)
            t.style = 'Table Grid'
            for r in range(22):
                cells = t.rows[r].cells
                cells[0].text = '行 %d' % (r + 1)
                cells[1].text = '凭证号 V-%04d' % (1000 + r)
                cells[2].text = '金额 %d.00' % (100 + r)
        if sec == 3:
            p = d.add_paragraph()
            p.add_run().add_break(WD_BREAK.PAGE)
            d.add_heading('发票与收款凭证', level=2)
            d.add_paragraph('发票号码 08812345，金额 ￥12,600.00，收款方：某某科技有限公司。')
        if sec == 4:
            d.add_page_break()
            d.add_heading('验收单', level=2)
            d.add_paragraph('验收结论：合格。签收人：李四。日期：2026-10-22。')
            img2 = make_img(os.path.join(FIX, '_sign.png'), '签收单扫描件')
            d.add_picture(img2, width=Inches(3))
    d.add_heading('附录 影像资料', level=1)
    d.add_paragraph('附录内容，含照片与聊天记录截图说明。')
    out = os.path.join(FIX, '验收资料.docx')
    d.save(out)
    for f in ('_cover.png', '_sign.png'):
        fp = os.path.join(FIX, f)
        if os.path.exists(fp):
            os.remove(fp)
    return out

# ---------------- PPTX ----------------
def make_pptx():
    prs = Presentation()
    prs.slide_width = PInches(13.333)
    prs.slide_height = PInches(7.5)
    blank_like = prs.slide_layouts[5]
    title_layout = prs.slide_layouts[0]
    for i in range(14):
        if i == 0:
            s = prs.slides.add_slide(title_layout)
            s.shapes.title.text = '项目汇报'
            s.placeholders[1].text = '2026 年 10 月'
        else:
            s = prs.slides.add_slide(blank_like)
            tb = s.shapes.add_textbox(PInches(0.6), PInches(0.4), PInches(11), PInches(1.1))
            tb.text_frame.text = '第 %d 页 标题文字' % (i + 1)
            for j in range(4):
                b = s.shapes.add_textbox(PInches(0.6), PInches(1.6 + j * 0.9), PInches(10), PInches(0.8))
                b.text_frame.text = '要点 %d.%d：进度、风险、下一期计划、预算执行情况说明。' % (i + 1, j + 1)
            if i % 4 == 1:
                img = make_img(os.path.join(FIX, '_p%d.png' % i), '示意图 %d' % (i + 1), 800, 400)
                s.shapes.add_picture(img, PInches(8.4), PInches(3.2), width=PInches(4))
                os.remove(img)
        if i % 3 == 0:
            s.notes_slide.notes_text_frame.text = '备注 %d：这里是需要口头补充的细节。' % (i + 1)
    out = os.path.join(FIX, '项目汇报.pptx')
    prs.save(out)
    return out

# ---------------- 用 Office 另存，注入真实分页信息 ----------------
# 注意：必须以可写方式打开再 Save()，只读打开调 Save 会弹「另存副本」对话框把 COM 卡死
PS = r'''
$ErrorActionPreference = 'Stop'
$fix = '%s'
$out = @()
$w = New-Object -ComObject Word.Application
$w.Visible = $false
$w.DisplayAlerts = 0
try {
  $doc = $w.Documents.Open((Join-Path $fix '验收资料.docx'))
  $pages = $doc.ComputeStatistics(2)
  $doc.Repaginate()
  $pages2 = $doc.ComputeStatistics(2)
  $doc.Save()
  $doc.Close($false)
  $out += "WORD_PAGES=$pages2"
} finally {
  $w.Quit()
  [void][System.Runtime.InteropServices.Marshal]::ReleaseComObject($w)
}
$p = New-Object -ComObject PowerPoint.Application
try {
  $pres = $p.Presentations.Open((Join-Path $fix '项目汇报.pptx'), $false, $false, $false)
  $n = $pres.Slides.Count
  $pres.Save()
  $pres.Close()
  $out += "PPT_SLIDES=$n"
} finally {
  $p.Quit()
  [void][System.Runtime.InteropServices.Marshal]::ReleaseComObject($p)
}
$out -join "`n"
''' % FIX.replace('\\', '\\\\')

def office_resave(timeout=150):
    p = os.path.join(FIX, '_resave.ps1')
    with open(p, 'w', encoding='utf-8-sig') as f:
        f.write(PS)
    try:
        r = subprocess.run(['powershell', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', p],
                           capture_output=True, text=True, encoding='utf-8', timeout=timeout)
        print('[office]', (r.stdout or '').strip(), (r.stderr or '').strip()[:300])
    except subprocess.TimeoutExpired:
        print('[office] 超时，清理残留进程')
        subprocess.run(['powershell', '-NoProfile', '-Command',
                        'Get-Process WINWORD,POWERPNT -ErrorAction SilentlyContinue | Stop-Process -Force'])
        r = None
    pages = slides = None
    if r:
        for line in (r.stdout or '').splitlines():
            if line.startswith('WORD_PAGES='):
                pages = int(line.split('=')[1])
            if line.startswith('PPT_SLIDES='):
                slides = int(line.split('=')[1])
    if os.path.exists(p):
        os.remove(p)
    return pages, slides

if __name__ == '__main__':
    only_resave = '--resave' in sys.argv
    if only_resave:
        word_pages, ppt_slides = office_resave()
        print(json.dumps({'docx_word_pages': word_pages, 'pptx_slides': ppt_slides}, ensure_ascii=False))
        sys.exit(0)
    pdf, npages = make_pdf()
    docx = make_docx()
    pptx_path = make_pptx()
    word_pages, ppt_slides = office_resave()
    meta = {
        'pdf': os.path.basename(pdf), 'pdf_pages': npages,
        'docx': os.path.basename(docx), 'docx_word_pages': word_pages,
        'pptx': os.path.basename(pptx_path), 'pptx_slides': ppt_slides or 14,
    }
    with open(os.path.join(FIX, 'meta.json'), 'w', encoding='utf-8') as f:
        json.dump(meta, f, ensure_ascii=False, indent=2)
    print(json.dumps(meta, ensure_ascii=False))
    for k in ('审计证据汇编.pdf', '验收资料.docx', '项目汇报.pptx'):
        fp = os.path.join(FIX, k)
        print(k, os.path.getsize(fp), 'bytes')
