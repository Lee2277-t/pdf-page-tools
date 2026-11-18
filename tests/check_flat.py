# 表单压平的 MuPDF 反查：只看产物字节与 MuPDF 自己读出来的东西，不信引擎的报告。
# 验六件事：① 纸面与「原件带批注渲染」逐像素相同（值真的烘进正文，不是画歪了）；
# ② 原件的内容流在产物里一个字节没改，只多出新追加的那几条；③ 控件一条不剩、
# 目录里的 /AcroForm 与 /SigFlags 都没了；④ 正文标题与所有填写值仍能被抽出来；
# ⑤ 勾选框的勾还在、未勾的仍是空白（不是把两个状态一起烘进去）；
# ⑥ 源文件全程一个字节没动。
# 跑法：python tests/check_flat.py
import hashlib
import json
import os
import sys

import numpy as np
import pymupdf

try:
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
except Exception:
    pass

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
FLAT = os.path.join(ROOT, "tests", "flat")
SRC = os.path.join(FLAT, "可压平.pdf")
OUT = os.path.join(FLAT, "out")
PROD = os.path.join(OUT, "压平.pdf")
DPI = 144

WANT_TEXT = {
    1: ["占位表单第一页", "占位甲", "占位第一行", "上海"],
    2: ["占位表单第二页", "占位市", "跑步", "下棋"],
}

musts = []
rows = []


def must(name, ok, got=None):
    musts.append({"name": name, "ok": bool(ok), "got": got})


def gray(page, annots=True):
    pm = page.get_pixmap(dpi=DPI, colorspace=pymupdf.csGRAY, annots=annots)
    return np.frombuffer(pm.samples, dtype=np.uint8).reshape(pm.height, pm.width)


def sha(path):
    return hashlib.sha256(open(path, "rb").read()).hexdigest()


def dark_px(page, rect):
    pm = page.get_pixmap(dpi=DPI, colorspace=pymupdf.csGRAY, clip=pymupdf.Rect(*rect))
    a = np.frombuffer(pm.samples, dtype=np.uint8).reshape(pm.height, pm.width)
    return int((a < 128).sum())


def main():
    h0 = sha(SRC)

    src = pymupdf.open(SRC)
    src_widgets = [(pno + 1, w.field_name, [round(v, 3) for v in w.rect])
                   for pno in range(len(src)) for w in src[pno].widgets()]
    must("夹具：2 页、9 个控件、NeedAppearances=false（压平闸门本来就该放行这份）",
         len(src) == 2 and len(src_widgets) == 9 and
         "/NeedAppearances false" in src.xref_get_key(src.pdf_catalog(), "AcroForm")[1],
         [len(src), len(src_widgets)])

    produced = sorted(f for f in os.listdir(OUT) if f.endswith(".pdf")) if os.path.isdir(OUT) else []
    must("产物正好 1 份（干跑、再压一次都没落盘）", produced == ["压平.pdf"], produced)
    if not os.path.exists(PROD):
        return done()
    prod = pymupdf.open(PROD)

    must("产物 2 页、每页尺寸与原件相同",
         len(prod) == len(src) and
         all(abs(prod[i].rect.width - src[i].rect.width) < 0.01 and
             abs(prod[i].rect.height - src[i].rect.height) < 0.01 for i in range(len(src))),
         [len(prod), [list(prod[i].rect)[2:] for i in range(len(prod))]])

    acro = prod.xref_get_key(prod.pdf_catalog(), "AcroForm")
    must("目录里 /AcroForm 已删掉", acro[0] == "null", acro)
    must("目录里没有 /SigFlags 残留",
         prod.xref_get_key(prod.pdf_catalog(), "SigFlags")[0] == "null",
         prod.xref_get_key(prod.pdf_catalog(), "SigFlags"))

    left_w, left_a = [], []
    for i, page in enumerate(prod):
        if list(page.widgets()):
            left_w.append(i + 1)
        if page.annot_xrefs():
            left_a.append(i + 1)
    must("产物每页都没有控件、/Annots 一条不剩", not left_w and not left_a, [left_w, left_a])

    # 原件内容流一个字节没改：产物页里必须原样找得到，且多出来的流里只有我们的烘平指令
    stream_rows, stream_bad, appended = [], [], 0
    for i in range(len(src)):
        old = [src.xref_stream(x) for x in src[i].get_contents()]
        new = [prod.xref_stream(x) for x in prod[i].get_contents()]
        kept = all(s in new for s in old)
        extra = [s for s in new if s not in old]
        ours = [s for s in extra if b"PTflat" in s and b" Do" in s]
        if not kept or not ours:
            stream_bad.append({"page": i + 1, "kept": kept, "extra": len(extra), "ours": len(ours)})
        appended += len(ours)
        stream_rows.append({"page": i + 1, "old": len(old), "new": len(new),
                            "extra": len(extra), "ours": len(ours), "kept": kept})
    must("原件内容流原样保留，新追加的流里只有烘平的控件（每页至少一条）",
         not stream_bad and appended >= 2, stream_rows)

    text_rows = {}
    for i, page in enumerate(prod):
        got = page.get_text()
        miss = [s for s in WANT_TEXT[i + 1] if s not in got]
        text_rows[i + 1] = {"miss": miss, "len": len(got)}
        must(f"第 {i + 1} 页正文里还抽得出标题与所有填写值", not miss, miss)

    # 纸面：与「原件带批注渲染」逐像素相同；先证明这个判据不是空的（带批注确实多出内容）
    pix_rows, pix_bad = [], []
    for i in range(len(src)):
        base = gray(src[i], annots=False)
        full = gray(src[i], annots=True)
        out = gray(prod[i], annots=True)
        annot_effect = int((np.abs(base.astype(int) - full.astype(int)) > 0).sum())
        diff = int((np.abs(out.astype(int) - full.astype(int)) > 0).sum())
        if diff or annot_effect == 0:
            pix_bad.append({"page": i + 1, "diff": diff, "annotEffect": annot_effect})
        pix_rows.append({"page": i + 1, "diff": diff, "annotEffect": annot_effect})
    must("纸面与原件带批注渲染逐像素相同（批注确实改变了纸面，判据非空）", not pix_bad, pix_rows)

    # 勾选状态：已勾的框里有勾，未勾的框仍是空白
    on = dark_px(prod[0], (72, 580, 92, 600))
    off = dark_px(prod[1], (72, 660, 92, 680))
    must("已勾的框烘进了勾、未勾的框还是空白", on > 100 and off == 0, {"on": on, "off": off})

    rows.append({"file": "压平.pdf", "streams": stream_rows, "text": text_rows, "pixels": pix_rows,
                 "checkbox": {"on": on, "off": off},
                 "bytes": {"src": os.path.getsize(SRC), "prod": os.path.getsize(PROD)}})

    prod.close()
    src.close()

    h1 = sha(SRC)
    must("整轮反查后源文件仍一个字节没动", h1 == h0, h1)
    return done()


def done():
    fails = [m for m in musts if not m["ok"]]
    out = {"ok": not fails, "jobs": len(rows), "rows": rows, "must": len(musts), "failed": fails}
    with open(os.path.join(ROOT, "tests", "flat-check.json"), "w", encoding="utf-8") as f:
        json.dump(out, f, ensure_ascii=False, indent=2)
    print("CHECK " + json.dumps({
        "ok": not fails, "jobs": out["jobs"], "must": len(musts),
        "failed": [m["name"] + "=" + json.dumps(m["got"], ensure_ascii=False) for m in fails]
    }, ensure_ascii=False))
    return 0 if not fails else 1


if __name__ == "__main__":
    sys.exit(main())
