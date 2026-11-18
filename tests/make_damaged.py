# -*- coding: utf-8 -*-
"""生成人为损坏的 PDF，用来量化「损坏文件修复」这一项与顶尖工具的差距。

底稿全部来自 fixtures/ 里的合成夹具，不碰任何真实文件。
输出目录：tests/damaged/
"""
import os
import re
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
BASE = os.path.join(ROOT, 'fixtures', 'enc_base.pdf')
OUT = os.path.join(ROOT, 'tests', 'damaged')

os.makedirs(OUT, exist_ok=True)
src = open(BASE, 'rb').read()


def put(name, data):
    path = os.path.join(OUT, name)
    with open(path, 'wb') as f:
        f.write(data)
    return name, len(data), path


def startxref_offset(b):
    m = re.search(rb'startxref\s+(\d+)\s+%%EOF\s*$', b)
    if not m:
        raise SystemExit('底稿里没有标准 startxref/%%EOF 结构')
    return m


def shift_xref_offsets(b, delta):
    """把 xref 表里所有 in-use 条目的字节偏移整体挪错 delta"""
    m = startxref_offset(b)
    off = int(m.group(1))
    tail = b[off:]
    def fix(mm):
        n = int(mm.group(1)) + delta
        return ('%010d' % n).encode() + mm.group(2)
    fixed = re.sub(rb'(?m)^(\d{10})((?: \d{5} n )?$)', fix, tail)
    return b[:off] + fixed


made = []

# 1. startxref 指错位置（差 41 字节）
m = startxref_offset(src)
old = int(m.group(1))
b = src[:m.start(1)] + str(old + 41).encode() + src[m.end(1):]
made.append(put('d1_startxref_off.pdf', b))

# 2. 整张 xref 表的对象偏移全部偏移 3 字节
made.append(put('d2_xref_offsets.pdf', shift_xref_offsets(src, 3)))

# 3. 文件尾被截掉一截（trailer / startxref 一起没了）
made.append(put('d3_tail_cut.pdf', src[:-130]))

# 4. 文件头之前塞了 300 字节垃圾（下载/邮件附件常见）
made.append(put('d4_junk_head.pdf', b'\x00' * 120 + b'--boundary--\r\nSome junk\r\n' + b' ' * 168 + src))

# 5. 丢掉 %%EOF
made.append(put('d5_no_eof.pdf', re.sub(rb'%%EOF\s*$', b'', src)))

# 6. 只有 xref 条目标记被改成「空闲」（偏移其实还在）
m = startxref_offset(src)
off = int(m.group(1))
tail = src[off:]
lines = tail.split(b'\n')
for i, ln in enumerate(lines):
    if re.match(rb'^\d{10} \d{5} n $', ln):
        lines[i] = ln[:-2] + b'f '
        break
made.append(put('d6_entry_free.pdf', src[:off] + b'\n'.join(lines)))

# 7. trailer 里的 /Root 被改名（页树引用丢失）
made.append(put('d7_root_renamed.pdf', re.sub(rb'/Root \d+ 0 R', b'/Ro0t 1 0 R', src)))

# 8. 对象流 + xref 流的写法（MuPDF 默认产物），再把 startxref 挪错
try:
    import fitz
    doc = fitz.open(BASE)
    xs_path = os.path.join(OUT, 'd8_xref_stream.pdf')
    try:
        doc.save(xs_path, garbage=4, deflate=True, use_objstms=1)
    except TypeError:
        doc.save(xs_path, garbage=4, deflate=True)
    doc.close()
    raw = open(xs_path, 'rb').read()
    mm = re.search(rb'startxref\s+(\d+)\s+%%EOF\s*$', raw)
    if mm:
        raw = raw[:mm.start(1)] + str(int(mm.group(1)) + 7).encode() + raw[mm.end(1):]
    made.append(('d8_xref_stream.pdf', len(raw), xs_path))
    with open(xs_path, 'wb') as f:
        f.write(raw)
except Exception as e:
    print('跳过 xref 流样本：', e)

print('底稿 %d 字节，生成 %d 个损坏样本：' % (len(src), len(made)))
for name, size, path in made:
    print('  %-22s %7d  %s' % (name, size, path))
