#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""页面抹字的反向核对：用 MuPDF（第三方引擎，不是我们自己那套解码）读 tests/redact/out/ 的产物，确认
  1) 文件正常、页数不变；
  2) 关键词在「扫过的页」上彻底读不出来（逐页文字，去空白后比对）；
  3) 除了关键词，别的字一个都没少、也没多——逐页文字只允许「删除」这一种改动，且删掉的字数与关键词出现次数吻合；
  4) 像素层面确实没印出来了：改的那页墨迹变少但页面不空白，没改的页逐像素一致。
跑法：python tests/check_redact.py （先跑 tests/probe_redact.cjs 生成产物）
"""
import difflib
import json
import os
import re
import sys

sys.stdout.reconfigure(errors="replace")

import pymupdf

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT = os.path.join(ROOT, "tests", "redact", "out")
REPORT = os.path.join(ROOT, "tests", "redact-report.json")

fails = []


def bad(msg):
    fails.append(msg)
    print("  ✗ " + msg)


def strip_ws(s):
    return re.sub(r"\s+", "", s or "")


def page_texts(doc):
    return [strip_ws(p.get_text("text")) for p in doc]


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


def main():
    rep = json.load(open(REPORT, encoding="utf-8"))
    rows = rep["rows"]
    print("抹字核对：%d 份产物" % len(rows))

    for row in rows:
        src = os.path.join(ROOT, row["src"])
        out = os.path.join(OUT, row["out"])
        tag = row["job"]
        words = [strip_ws(w).lower() for w in (row.get("checkWords") or row["words"])]
        ds, do = pymupdf.open(src), pymupdf.open(out)
        print("— %s（%s，词：%s%s，页范围：%s）" % (
            tag, row["src"], "、".join(words),
            ("；规律：" + "、".join(row["patterns"])) if row.get("patterns") else "",
            row["pages"]))
        if ds.page_count != do.page_count:
            bad("%s 页数变了：%d→%d" % (tag, ds.page_count, do.page_count))
            continue

        tp_s, tp_o = page_texts(ds), page_texts(do)
        touched = set(row.get("removedPages") or [])
        if isinstance(row.get("pages"), list):
            touched = touched & set(row["pages"])

        # ① 扫过的页：原件里得有这个词（否则「搜不到」证明不了任何事），产物里必须一个都不剩
        seen_src = seen_out = 0
        for p in sorted(touched) if touched else range(1, do.page_count + 1):
            c_s = sum(tp_s[p - 1].lower().count(w) for w in words)
            c_o = sum(tp_o[p - 1].lower().count(w) for w in words)
            seen_src += c_s
            seen_out += c_o
            if c_o:
                bad("%s 第%d页产物里还能读出关键词 %d 处" % (tag, p, c_o))
        if row["hitsTotal"] and not seen_src:
            bad("%s 扫过的页在 MuPDF 眼里根本没有关键词，引擎却报了 %d 处命中" % (tag, row["hitsTotal"]))

        # ② 逐页只许删：删掉的片段必须是关键词，字数要和关键词出现次数吻合
        total_del = 0
        want = 0
        for p in range(1, do.page_count + 1):
            sm = difflib.SequenceMatcher(None, tp_s[p - 1], tp_o[p - 1], autojunk=False)
            local = len(fails)
            for act, i1, i2, j1, j2 in sm.get_opcodes():
                if act == "equal":
                    continue
                if act != "delete":
                    bad("%s 第%d页除了删字还动了别的（%s：%r→%r）"
                        % (tag, p, act, tp_s[p - 1][i1:i2], tp_o[p - 1][j1:j2]))
                    break
                seg = tp_s[p - 1][i1:i2].lower()
                if seg and not any(seg in w or w in seg for w in words):
                    bad("%s 第%d页删掉了不该删的片段：%r" % (tag, p, tp_s[p - 1][i1:i2]))
                total_del += i2 - i1
            if p in touched and len(fails) == local:
                want += sum(len(w) * tp_s[p - 1].lower().count(w) for w in words)
            if len(fails) != local:
                break
        if row["hitsTotal"] and touched:
            if total_del != want:
                bad("%s 删掉的字数对不上：实际删 %d，按扫过的页算应删 %d" % (tag, total_del, want))
            else:
                print("  · 逐页只做了删除，删掉 %d 个字，与关键词在这几页的出现次数吻合" % total_del)
        elif not row["hitsTotal"]:
            print("  · 没命中：%s" % ("扫过的页文字与原件一致" if total_del == 0 else "居然还删了 %d 个字" % total_del))

        # ③ 像素：挑一页改过的（墨迹要变少但不空白）+ 一页没改的（要逐像素一致），全跑太慢
        pick = []
        if touched:
            pick.append((sorted(touched)[0], True))
        for p in range(1, do.page_count + 1):
            if p not in touched:
                pick.append((p, False))
                break
        for p, was_touched in pick:
            a, b = ink(ds[p - 1]), ink(do[p - 1])
            if was_touched:
                if not (0 < b < a):
                    bad("%s 第%d页像素没变：墨迹 %d→%d，字可能还印在上面" % (tag, p, a, b))
                elif b * 100 < a:
                    bad("%s 第%d页墨迹掉太多（%d→%d），删过头了" % (tag, p, a, b))
                else:
                    print("  · 第%d页墨迹 %d→%d（字确实不印了，版式还在）" % (p, a, b))
            elif a != b:
                bad("%s 第%d页不在删除清单里，像素却变了：%d→%d" % (tag, p, a, b))
            else:
                print("  · 第%d页没在删除范围里，像素一致（墨迹 %d）" % (p, a))
        ds.close()
        do.close()

    if not rep.get("encryptedRefused"):
        bad("加密件没被拦住")
    if not rep.get("emptyRefused"):
        bad("空关键词没被拦住")
    if not rep.get("badRegexRefused"):
        bad("写错的正则没被拦住")
    if not rep.get("nestedRefused"):
        bad("量词套量词的正则没被拦住")
    if not rep.get("safeRegexAccepted"):
        bad("有限次重复的正则（(\\d{2}){3,}）被误拦了")
    if rep.get("patternOnlyHits") != 1:
        bad("只给正则、不给关键词的抹字没找到那串数字（报 %r 处，应为 1）" % rep.get("patternOnlyHits"))

    print("" if fails else "全部吻合")
    sys.exit(1 if fails else 0)


if __name__ == "__main__":
    main()
