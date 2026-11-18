# -*- coding: utf-8 -*-
"""元数据清洗的反向核对：用 MuPDF 读 tests/meta/out/ 的产物，确认
  1) 文件能正常打开、页数不变、每页文字和原件一模一样（只动外壳）；
  2) 占位隐私字样在产物字节里彻底消失（UTF-8 与 UTF-16BE 两种编码都查）；
  3) 该留的东西确实留着（附件模式、中性署名、历史对象模式）。
跑法：python tests/check_meta.py （先跑 tests/probe_meta.cjs 生成产物）
"""
import os
import re
import sys
import binascii

sys.stdout.reconfigure(errors="replace")

import pymupdf

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SRC = os.path.join(ROOT, "tests", "meta")
OUT = os.path.join(SRC, "out")

AUTHOR = "占位作者"
TITLE = "占位标题"
SUBJECT = "占位主题"
KEYWORDS = "占位关键词"
CREATOR = "占位创建程序"
COMPANY = "占位单位"
PRODUCER = "占位生成程序"
ANNOT_AUTHOR = "占位批注人"
ATTACH_NAME = "占位附件.txt"
ATTACH_BODY = "占位附件内容"
XMP_MARK = "占位XMP标记"
XFA_MARK = "占位XFA标记"
NEUTRAL = "分页拆分工具"

SECRETS = [AUTHOR, TITLE, SUBJECT, KEYWORDS, CREATOR, COMPANY, PRODUCER,
           ANNOT_AUTHOR, ATTACH_NAME, ATTACH_BODY, XMP_MARK, XFA_MARK]


def hex_expand(s):
    """把 <feff…> 这类十六进制字面量摊平成可比对的文本。"""
    def rep(m):
        h = re.sub(r"[^0-9a-fA-F]", "", m.group(1))
        if len(h) % 2:
            return ""
        try:
            b = binascii.unhexlify(h)
        except Exception:
            return ""
        if b[:2] == b"\xfe\xff":
            return b[2:].decode("utf-16-be", "replace")
        return b.decode("latin1", "replace")
    return re.sub(r"<([0-9a-fA-F\s]+)>", rep, s)


def haystack(doc):
    """当前版本里所有对象（字典 + 解压缩后的流内容）拼成一坨文本。
    直接拿文件原始字节搜是不准的：产物整体走了压缩，字符串都藏在流里。"""
    parts = []
    for i in range(1, doc.xref_length()):
        try:
            parts.append(doc.xref_object(i, compressed=False))
        except Exception:
            continue
        try:
            if doc.xref_is_stream(i):
                st = doc.xref_stream(i)
                parts.append(st.decode("utf-8", "replace"))
                parts.append(st.decode("latin1", "replace"))
        except Exception:
            pass
    parts.append(str([doc.xref_get_key(-1, k) for k in ("Root", "Info", "ID", "Encrypt")]))
    return hex_expand("\n".join(parts))


def source_words(doc):
    return [doc[i].get_text() for i in range(doc.page_count)]


def check(name, source_name, allow=(), label=None):
    """返回该产物的问题列表（空=通过）。allow 允许保留的字样。"""
    problems = []
    path = os.path.join(OUT, name + ".pdf")
    if not os.path.exists(path):
        return ["产物不存在：" + name]
    srcp = os.path.join(SRC, source_name)
    d = pymupdf.open(path)
    s = pymupdf.open(srcp)
    if d.needs_pass:
        problems.append("产物被当成需要密码")
    if d.page_count != s.page_count:
        problems.append("页数变了：%d→%d" % (s.page_count, d.page_count))
    before, after = source_words(s), source_words(d)
    if before != after:
        problems.append("页面文字变了")
    hay = haystack(d)
    leaked = [w for w in SECRETS if w not in allow and w in hay]
    if leaked:
        problems.append("对象里仍能找到隐私字样：" + ",".join(leaked))
    missing = [w for w in allow if w not in hay]
    if missing:
        problems.append("勾了保留，这些却不见了：" + ",".join(missing))
    md = {k: v for k, v in d.metadata.items() if v}
    bad_md = [k for k, v in md.items() if any(w in str(v) for w in SECRETS if w not in allow)]
    if bad_md:
        problems.append("元数据仍有隐私字段：" + ",".join(bad_md))
    if d.embfile_count() and ATTACH_NAME not in allow:
        problems.append("附件没清掉")
    if ATTACH_NAME in allow and d.embfile_count() == 0:
        problems.append("勾了保留附件，附件却没了")
    for i in range(d.page_count):
        for a in d[i].annots():
            if a.info.get("title") and ANNOT_AUTHOR not in allow and a.info.get("title") == ANNOT_AUTHOR:
                problems.append("批注作者没清：" + str(a.info.get("title")))
    if label == "中性署名" and md.get("producer") != NEUTRAL:
        problems.append("中性署名没生效，producer=" + str(md.get("producer")))
    d.close()
    s.close()
    return problems


def revisions_of(name):
    raw = open(os.path.join(OUT, name + ".pdf"), "rb").read()
    return raw.count(b"startxref")


def main():
    cases = [
        ("带隐私信息__默认", "带隐私信息.pdf", (), "默认"),
        ("带隐私信息__留附件批注", "带隐私信息.pdf", (ATTACH_NAME, ATTACH_BODY, ANNOT_AUTHOR, XFA_MARK), "留附件"),
        ("带隐私信息__中性署名", "带隐私信息.pdf", (), "中性署名"),
        ("改过两版__默认", "改过两版.pdf", (), "默认"),
        ("改过两版__连历史", "改过两版.pdf", (), "连历史"),
        ("干净件__默认", "干净件.pdf", (), "默认"),
        ("带签名域__强清", "带签名域.pdf", (), "强清"),
    ]
    if not os.path.isdir(OUT):
        print("没有 tests/meta/out/，先跑 tests/probe_meta.cjs")
        return 1
    rows, fails = [], 0
    for name, src, allow, label in cases:
        probs = check(name, src, allow, label)
        rev = revisions_of(name) if os.path.exists(os.path.join(OUT, name + ".pdf")) else -1
        size = os.path.getsize(os.path.join(OUT, name + ".pdf"))
        srcsize = os.path.getsize(os.path.join(SRC, src))
        rows.append({"file": name, "startxref": rev, "bytes": size, "srcBytes": srcsize,
                     "problems": probs})
        if probs:
            fails += 1
            print("未通过", name, "→", "；".join(probs))
        else:
            print("通过", name, "（%d→%d 字节，%d 层）" % (srcsize, size, rev))

    # 增量历史：产物必须只剩一层 startxref
    for r in rows:
        if r["file"].startswith("改过两版") and r["startxref"] != 1:
            print("未通过", r["file"], "→ 增量层数不是 1（实为 %d）" % r["startxref"])
            fails += 1

    print("META_CHECK " + str({"cases": len(rows), "failed": fails}))
    return 1 if fails else 0


if __name__ == "__main__":
    sys.exit(main())
