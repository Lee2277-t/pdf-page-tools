# -*- coding: utf-8 -*-
"""隐藏内容抹字的反向核对：用 MuPDF（第三方引擎，不是我们自己那套解码）读 tests/hidden/out/ 的产物，
确认「页面上看不见的那些地方」到底还剩几处读得出来。查六个藏字位：
  1) 逐页文字（get_text 会连批注/控件的出现层一起读出来）
  2) 批注字典里的正文/主题/名字（/Contents /Subject /TU）
  3) 表单控件的填写值（widget.field_value）
  4) 书签标题（get_toc）
  5) 所有对象字典里的字符串值（含 UTF-16 十六进制写法，绕过「只查语义层」的盲区）
  6) 所有流的原始字节（按 UTF-16BE 查，能抓到出现流里没抹干净的码位）
另外钉住三件事：页数没变、除暗号外没删别的字、被抹的那几页像素确实少墨了。
跑法：python tests/check_hidden.py （先跑 tests/probe_hidden.cjs 生成产物）
"""
import json
import os
import re
import sys

sys.stdout.reconfigure(errors="replace")

import pymupdf

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT = os.path.join(ROOT, "tests", "hidden", "out")
REPORT = os.path.join(ROOT, "tests", "hidden-report.json")

fails = []


def bad(msg):
    fails.append(msg)
    print("  ✗ " + msg)


def strip_ws(s):
    return re.sub(r"\s+", "", s or "")


def pdf_unescape(s):
    return re.sub(r"\\([0-7]{1,3})", lambda m: chr(int(m.group(1), 8)),
                  re.sub(r"\\([nrtbf()\\])", lambda m: {"n": "\n", "r": "\r", "b": "\b",
                  "f": "\f", "t": "\t", "(": "(", ")": ")", "\\": "\\"}[m.group(1)], s))


def decode_hex_run(h):
    try:
        b = bytes.fromhex(re.sub(r"\s", "", h))
    except ValueError:
        return ""
    if b[:2] in (b"\xfe\xff", b"\xff\xfe"):
        try:
            return b.decode("utf-16")
        except Exception:
            return ""
    return b.decode("latin-1", "replace")


def scan(doc, mark):
    """返回 [(藏字位, 位置, 原文片段)]，一个都不放过。"""
    found = []
    for p in range(doc.page_count):
        page = doc[p]
        t = page.get_text("text")
        if mark in t:
            found.append(("页面文字", "第%d页" % (p + 1), snippet(t, mark)))
        for a in page.annots() or []:
            info = a.info or {}
            for k in ("content", "subject", "name"):
                v = info.get(k) or ""
                if mark in v:
                    found.append(("批注" + k, "第%d页" % (p + 1), snippet(v, mark)))
        for w in page.widgets() or []:
            if mark in (w.field_value or ""):
                found.append(("表单填写值", "第%d页 %s" % (p + 1, w.field_name), snippet(w.field_value, mark)))
    for lv, title, pg in doc.get_toc():
        if mark in (title or ""):
            found.append(("书签标题", "%s级→第%d页" % (lv, pg), snippet(title, mark)))
    for x in range(1, doc.xref_length()):
        try:
            o = doc.xref_object(x)
        except Exception:
            continue
        for h in re.findall(r"<([0-9A-Fa-f\s]+)>", o or ""):
            d = decode_hex_run(h)
            if mark in d:
                found.append(("对象字典", "对象%d" % x, snippet(d, mark)))
        for lit in re.findall(r"\(((?:\\.|[^()\\])*)\)", o or ""):
            d = pdf_unescape(lit)
            if mark in d:
                found.append(("对象字典", "对象%d" % x, snippet(d, mark)))
        if doc.xref_is_stream(x):
            try:
                raw = doc.xref_stream(x)
            except Exception:
                continue
            if mark.encode("utf-16-be") in raw:
                found.append(("流字节", "对象%d" % x, mark))
    return found


def snippet(text, mark):
    i = text.find(mark)
    return text[max(0, i - 6):i + len(mark) + 6].replace("\n", " ")


def ink(page):
    pm = page.get_pixmap(dpi=72)
    try:
        from PIL import Image
        g = Image.frombytes("RGB", (pm.width, pm.height), pm.samples).convert("L")
        return sum(g.histogram()[:235])
    except Exception:
        n = 0
        for y in range(pm.height):
            for x in range(pm.width):
                r, gv, b = pm.pixel(x, y)
                if r + gv + b < 700:
                    n += 1
        return n


def only_deletions(tag, ds, do, words):
    """逐页只许删：删掉的片段必须和暗号有关，别的字一个都不许少。"""
    import difflib
    ws = [strip_ws(w).lower() for w in words]
    for p in range(ds.page_count):
        a = strip_ws(ds[p].get_text("text")).lower()
        b = strip_ws(do[p].get_text("text")).lower()
        for act, i1, i2, j1, j2 in difflib.SequenceMatcher(None, a, b, autojunk=False).get_opcodes():
            if act == "equal":
                continue
            if act != "delete":
                bad("%s 第%d页除了删字还动了别的（%s：%r→%r）" % (tag, p + 1, act, a[i1:i2], b[j1:j2]))
                return
            seg = a[i1:i2]
            if seg and not any(seg in w or w in seg for w in ws):
                bad("%s 第%d页删掉了不该删的片段：%r" % (tag, p + 1, a[i1:i2]))
                return


def main():
    rep = json.load(open(REPORT, encoding="utf-8"))
    mark = rep["mark"]
    rows = rep["rows"]
    src_of = {r["job"]: os.path.join(ROOT, r["src"]) for r in rows}
    print("隐藏内容抹字核对：%d 份产物，暗号「%s」" % (len(rows), mark))

    expect_clean = {"全份抹.pdf", "只便签.pdf"}
    expect_leak = {"关掉隐藏层.pdf"}
    page1_only = "只第1页.pdf"
    expect_same = "不存在的词.pdf"
    scan_job = "扫描页.pdf"

    for row in rows:
        job = row["job"]
        ds = pymupdf.open(src_of[job])
        do = pymupdf.open(os.path.join(OUT, job))
        print("— %s（源：%s，引擎报命中 %d 处、隐藏层抹掉 %d 处、出现流 %d/%d 段）"
              % (job, os.path.relpath(src_of[job], ROOT), row["hitsTotal"],
                 row["hidden"]["cleared"], row["hidden"]["apStreams"], row["hidden"]["apScanned"]))
        if ds.page_count != do.page_count:
            bad("%s 页数变了：%d→%d" % (job, ds.page_count, do.page_count))
            ds.close(); do.close(); continue
        only_deletions(job, ds, do, [mark])

        left = scan(do, mark)
        cats = {}
        for c in left:
            cats.setdefault(c[0], []).append(c)
        if job in expect_clean:
            if left:
                bad("%s 还藏着 %d 处：%s" % (job, len(left),
                    "；".join("%s×%d(%s)" % (k, len(v), v[0][1]) for k, v in cats.items())))
            else:
                print("  ✓ 六个藏字位全查了：字典、流字节、页面文字、批注、表单值、书签，一处不剩")
        elif job in expect_leak:
            hidden_cats = [k for k in cats if k != "页面文字"]
            if not hidden_cats:
                bad("%s 关了隐藏层反而全干净了，A/B 对照失效" % job)
            else:
                print("  · 对照组（隐藏层关着）还剩 %d 处：%s" % (len(left),
                      "；".join("%s×%d" % (k, len(v)) for k, v in cats.items())))
            if "页面文字" in cats and cats["页面文字"][0][1] == "第1页":
                bad("%s 正文第1页的暗号没抹掉（隐藏层不该影响正文）" % job)
        elif job == page1_only:
            on1 = [c for c in left if c[1].startswith("第1页")]
            if on1:
                bad("%s 只抹第1页，第1页却还剩 %d 处：%s" % (job, len(on1), on1[:3]))
            if not left:
                bad("%s 只抹第1页却全份都干净了，说明越界动了别的页" % job)
            else:
                print("  · 第1页干净，其余 %d 处按勾选留在别的页/无页对象上（引擎报 %d 处归不到页没动）"
                      % (len(left), row["hidden"]["noPage"]))
        elif job == expect_same:
            base = scan(ds, mark)
            if len(left) != len(base):
                bad("%s 查无此词，藏字位数却从 %d 变成 %d" % (job, len(base), len(left)))
            else:
                print("  · 一个词都没命中，藏字位 %d 处原样保留（没误删）" % len(left))
        elif job == scan_job:
            pic = row.get("imageOnly") or []
            if [x["page"] for x in pic] != [1]:
                bad("%s 引擎没把整页图片认出来（imageOnly=%r），界面就没法提醒「图里的字抹不到」" % (job, pic))
            elif not pic[0].get("images"):
                bad("%s 认出了图片页却报 0 张图片" % job)
            else:
                print("  · 引擎认出第1页是纯图片页（%d 张图、0 个显示文字的操作）" % pic[0]["images"])
            if ds[0].get_text().strip():
                bad("%s 夹具不对：原本就有文字层，测不出「图里的字」" % job)
            if left:
                bad("%s 产物里还查得到暗号 %d 处（扫的是六个藏字位，不该有）" % (job, len(left)))
            a = ds[0].get_pixmap(dpi=72).samples
            b = do[0].get_pixmap(dpi=72).samples
            if a != b:
                bad("%s 产物第1页的像素变了——图片页本来就不该被改" % job)
            else:
                print("  · 产物第1页逐像素与原件相同：抹字没碰图片（图里的暗号原样还在，界面必须这么说）")

        # 像素：出现流被抹过的那几页，墨要变少但版面不能空
        if row["hidden"]["apStreams"] and job in expect_clean:
            for p in range(do.page_count):
                a, b = ink(ds[p]), ink(do[p])
                if a == b:
                    continue
                if b == 0 or b * 4 < a:
                    bad("%s 第%d页墨迹 %d→%d，删过头或整页空了" % (job, p + 1, a, b))
                else:
                    print("  · 第%d页墨迹 %d→%d（藏着的字画不出来了，版式还在）" % (p + 1, a, b))
        ds.close()
        do.close()

    if not fails:
        print("全部吻合")
    sys.exit(1 if fails else 0)


if __name__ == "__main__":
    main()
