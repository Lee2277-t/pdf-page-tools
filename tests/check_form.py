# -*- coding: utf-8 -*-
"""表单字段读写的反向核对：用 MuPDF（第三方引擎，不是我们自己那套解码）读 tests/form/out/ 的产物，
回答三个问题——
  1) 填进去的值，第三方到底读不读得到？（widget.field_value + 字段字典里的原始 /V 双口径）
  2) 没让动的字段一个都没动；只读、签名字段绝不变。
  3) 「填表不改版式」是不是真的：逐页 /Contents 原始字节必须与原件完全一致，
     没被改写的那些控件，其外观流 /AP 也必须逐字节一致。
另外钉住：NeedAppearances 由 false 变 true、XFA 副本默认留着（只有明确勾了才删）、
MuPDF 重绘后的页面文字里新值出现、旧值消失。
跑法：先 python tests/make_form.py && ELECTRON_RUN_AS_NODE=1 ./desktop/runtime/electron.exe tests/probe_form.cjs
     再 python tests/check_form.py
"""
import json
import os
import re
import sys

sys.stdout.reconfigure(errors="replace")

import pymupdf

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT = os.path.join(ROOT, "tests", "form", "out")
REPORT = os.path.join(ROOT, "tests", "form-report.json")

fails = []


def bad(msg):
    fails.append(msg)
    print("  ✗ " + msg)


def p(path):
    return pymupdf.open(os.path.join(ROOT, path))


def decode_pdf_string(lit):
    """把字典里取出来的字符串字面量解成文字：带 BOM 的 UTF-16 / 无 BOM 的 UTF-8（MuPDF 写 /T 就这个）/
    单字节 latin1（老文件），三种都要认。"""
    b = bytes.fromhex(lit) if re.fullmatch(r"[0-9A-Fa-f\s]+", lit) else None
    if b is None:
        return None
    if b[:2] in (b"\xfe\xff", b"\xff\xfe"):
        return b.decode("utf-16", "replace")
    try:
        return b.decode("utf-8")
    except UnicodeDecodeError:
        return b.decode("latin-1", "replace")


def field_index(doc):
    """{全名: [(xref, 归一化后的 /V 值列表)]}，按字段字典（父级，带 /FT）来收，不看控件。"""
    texts = {}
    for x in range(1, doc.xref_length()):
        try:
            o = doc.xref_object(x) or ""
        except Exception:
            continue
        if "/FT" not in o or "/T" not in o:
            continue
        nm = re.search(r"/T\s*(<([0-9A-Fa-f\s]+)>|\(((?:\\.|[^()\\])*)\))", o)
        if not nm:
            continue
        raw = nm.group(2) or ""
        name = decode_pdf_string(raw) if nm.group(2) else unescape(nm.group(3) or "")
        if not name:
            continue
        parent = re.search(r"/Parent\s+(\d+)\s+0\s+R", o)
        pn = ""
        if parent:
            px = int(parent.group(1))
            po = " ".join((doc.xref_object(px) or "").split())
            m = re.search(r"/T\s*(?:<([0-9A-Fa-f\s]+)>)", po)
            if m:
                pn = (decode_pdf_string(m.group(1)) or "") + "."
        vm = re.search(r"/V\s*(\[[^\]]*\]|<([0-9A-Fa-f\s]+)>|\(((?:\\.|[^()\\])*)\)|/[A-Za-z0-9_#]+)", o)
        vals = []
        if vm:
            whole = vm.group(1)
            if whole and whole.startswith("["):
                for h in re.findall(r"<([0-9A-Fa-f\s]+)>", whole):
                    d = decode_pdf_string(h)
                    if d:
                        vals.append(d)
                for lit in re.findall(r"\(((?:\\.|[^()\\])*)\)", whole):
                    vals.append(unescape(lit))
                for n in re.findall(r"/([A-Za-z0-9_]+(?:#[0-9A-Fa-f]{2})+|[A-Za-z0-9_]+)", whole):
                    vals.append(unescape_name(n))
            elif vm.group(2):
                d = decode_pdf_string(vm.group(2))
                if d:
                    vals.append(d)
            elif vm.group(3) is not None:
                vals.append(unescape(vm.group(3)))
            else:
                vals.append(unescape_name(whole[1:]))
        full = pn + name
        texts.setdefault(full, []).append((x, vals))
    return texts


def unescape(s):
    s = re.sub(r"\\([0-7]{1,3})", lambda m: chr(int(m.group(1), 8)), s)
    return re.sub(r"\\([nrtbf()\\])", lambda m: {"n": "\n", "r": "\r", "b": "\b", "f": "\f",
                 "t": "\t", "(": "(", ")": ")", "\\": "\\"}[m.group(1)], s)


def unescape_name(n):
    """PDF 名字里的 #xx 是字节转义（MuPDF 把「女」这个勾选状态写成 /#E5#A5#B3）。"""
    if "#" not in n:
        return n
    try:
        b = bytearray()
        i = 0
        while i < len(n):
            if n[i] == "#" and i + 2 < len(n):
                b.append(int(n[i + 1:i + 3], 16))
                i += 3
            else:
                b.extend(n[i].encode("latin-1"))
                i += 1
        u = bytes(b)
        try:
            return u.decode("utf-8")
        except UnicodeDecodeError:
            return u.decode("utf-16-be", "replace")
    except Exception:
        return n


def widget_values(doc):
    out = {}
    for i in range(doc.page_count):
        for w in doc[i].widgets() or []:
            if not w.field_name:
                continue
            v = w.field_value
            if isinstance(v, (list, tuple)):
                v = "、".join(str(x) for x in v)
            out.setdefault(w.field_name, []).append("" if v is None else str(v))
    return out


def contents_raw(doc):
    res = []
    for i in range(doc.page_count):
        res.append(tuple(doc.xref_stream(x) for x in doc[i].get_contents()))
    return res


def ap_raw(doc):
    """控件外观流的原始字节，按「字段全名#控件序号」归集，用来证明没改的控件外观一字节没动。"""
    res = {}
    for i in range(doc.page_count):
        for k, w in enumerate(doc[i].widgets() or []):
            x = w.xref
            o = " ".join((doc.xref_object(x) or "").split())
            m = re.search(r"/AP\s*<<\s*/N\s+(\d+)\s+0\s+R", o)
            if not m:
                continue
            key = "%s#%d" % (w.field_name or "?", k)
            try:
                res[key] = (doc.xref_stream(int(m.group(1))), o)
            except Exception:
                res[key] = (b"", o)
    return res


def catalog_text(doc):
    return " ".join((doc.xref_object(doc.pdf_catalog()) or "").split())


def acro_text(doc, cat):
    m = re.search(r"/AcroForm\s*<<", cat)
    if not m:
        return ""
    depth, i = 0, m.end() - 1
    while i < len(cat):
        if cat[i] == "<":
            depth += 1
        elif cat[i] == ">":
            depth -= 1
            if depth == 0:
                return cat[m.start():i + 1]
        i += 1
    return cat[m.start():]


def norm(s):
    return re.sub(r"\s+", "", str(s or "")).lower()


def check_job(row, words_expect):
    job, src = row["job"], row["src"]
    ds, do = p(src), p(os.path.join(OUT, job))
    wrote = {r["name"]: r for r in row["rows"]}
    print("— %s（源 %s：写 %d 处、需重绘 %d 个、拒 %d 条）" % (job, src,
          row["changed"], row["repaint"], len(row["rejected"])))
    if ds.page_count != do.page_count:
        bad("%s 页数变了 %d→%d" % (job, ds.page_count, do.page_count))
        ds.close(); do.close(); return
    cs, co = contents_raw(ds), contents_raw(do)
    if cs != co:
        bad("%s 有页的内容流被改过（填表绝不该动版面）：%s" % (job,
            [i + 1 for i in range(len(cs)) if cs[i] != co[i]]))
    else:
        print("  ✓ 逐页 /Contents 原始字节与原件完全一致（%d 页一行代码都没动）" % len(cs))

    fs, fo = field_index(ds), field_index(do)
    vs, vo = widget_values(ds), widget_values(do)
    if set(fo) != set(fs):
        bad("%s 字段名集合变了：%s" % (job, sorted(set(fo) ^ set(fs))))

    # 1) 请求写进去的，MuPDF 两种口径都要读得到
    for name, r in wrote.items():
        want = norm(r["to"])
        got = [norm(v) for _, vals in fo.get(name, []) for v in vals]
        kids = [norm(v) for v in vo.get(name, [])]
        if want == "off":
            ok_parent = all(g in ("off", "") for g in got) or not got
            ok_kid = all(k in ("off", "") for k in kids) or not kids
        elif r["type"] == "Ch" and "、" in r["to"]:
            multi = [v for _, vals in fo.get(name, []) for v in vals]
            ok_parent = sorted(norm(x) for x in multi) == sorted(norm(x) for x in r["to"].split("、"))
            ok_kid = True
        else:
            ok_parent = want in got
            ok_kid = want in kids
        if not ok_parent:
            bad("%s 字段「%s」要写成 %r，第三方从字段字典读到 %r" % (job, name, r["to"], got))
        if not ok_kid:
            bad("%s 字段「%s」控件口径读到 %r，看不出已经变成 %r" % (job, name, vo.get(name), r["to"]))

    # 2) 没让动的字段，值必须与原件逐字一致
    for name in sorted(set(fs) | set(fo)):
        if name in wrote:
            continue
        a = [v for _, vals in fs.get(name, []) for v in vals]
        b = [v for _, vals in fo.get(name, []) for v in vals]
        if [norm(x) for x in a] != [norm(x) for x in b]:
            bad("%s 没请求「%s」，值却从 %r 变成 %r" % (job, name, a, b))
    for name in ("占位编号", "占位签名"):
        if name in wrote:
            bad("%s 作业里不该出现 %s" % (job, name))
        elif name in vo and [v for v in vo[name] if v not in ("", "Off")]:
            if name == "占位签名":
                bad("%s 签名字段被写进了值：%r" % (job, vo[name]))

    # 3) 没改的控件，外观流字节必须与原件一致；改过的也只该是 /AS，不是 /AP
    aps, apo = ap_raw(ds), ap_raw(do)
    if set(aps) != set(apo):
        bad("%s 控件外观流的存在性变了：%s" % (job, sorted(set(aps) ^ set(apo))))
    moved = []
    for k in set(aps) & set(apo):
        if aps[k][0] != apo[k][0]:
            moved.append(k)
    if moved:
        bad("%s 有控件的外观流被改写：%s" % (job, moved))
    else:
        print("  ✓ 所有控件 /AP 外观流逐字节与原件一致（本引擎只改值，不重画纸面）")

    # 4) MuPDF 按 NeedAppearances 重绘后，新值要画得出来、旧值要没了
    txt = "\n".join(do[i].get_text("text") for i in range(do.page_count))
    for name, want, gone in words_expect:
        if want and norm(want) not in norm(txt):
            bad("%s 重绘后的页面文字里找不到新值「%s」（字段 %s）" % (job, want, name))
        if gone and norm(gone) in norm(txt):
            bad("%s 重绘后旧值「%s」还画在纸上（字段 %s）" % (job, gone, name))

    cat = acro_text(do, catalog_text(do))
    if row["changed"] and "/NeedAppearances true" not in cat:
        bad("%s 改了值却没置 NeedAppearances：%s" % (job, cat[:160]))
    has_xfa = "/XFA" in acro_text(do, catalog_text(do))
    if job == "留着XFA.pdf" and not has_xfa:
        bad("留着XFA.pdf 明明没勾「删 XFA」，产物里的 XFA 副本却没了")
    if job == "删掉XFA.pdf":
        if has_xfa:
            bad("删掉XFA.pdf 勾了删除，XFA 副本还在")
        elif len(field_index(do)) < 9:
            bad("删掉XFA.pdf 删 XFA 时把字段也带没了：%d 条" % len(field_index(do)))
        else:
            print("  ✓ XFA 副本按勾选删掉，%d 条 AcroForm 字段仍读得出" % len(field_index(do)))
    ds.close()
    do.close()


def main():
    rep = json.load(open(REPORT, encoding="utf-8"))
    rows = rep["rows"]
    jobs = [r for r in rows if r["job"].endswith(".pdf") and r["bytes"]]
    print("表单读写核对：%d 份产物" % len(jobs))

    expect = {
        "全类填.pdf": [("占位姓名", "占位乙", "占位甲"), ("占位城市", "北京", "上海"),
                       ("占位地址.市", "占位市改", ""), ("占位备注", "占位第二行", "占位第一行")],
        "取消勾选.pdf": [("占位姓名", "占位乙", "占位甲"), ("占位城市", "北京", "")],
        "留着XFA.pdf": [("占位姓名", "占位丙", "占位甲")],
        "删掉XFA.pdf": [("占位姓名", "占位丙", "占位甲")],
    }
    for row in jobs:
        check_job(row, expect.get(row["job"], []))

    # 无表单的对照件：不该被任何作业碰过，且 MuPDF 也读不出字段
    plain = p("tests/form/无表单.pdf")
    if widget_values(plain):
        bad("无表单.pdf 竟读出了控件：%r" % widget_values(plain))
    plain.close()

    if not fails:
        print("全部吻合")
    sys.exit(1 if fails else 0)


if __name__ == "__main__":
    main()
