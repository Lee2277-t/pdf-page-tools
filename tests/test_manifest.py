# -*- coding: utf-8 -*-
"""拆分产物清单（manifest）验收：用 MuPDF 反查清单里的页数 / 页码范围 / 书签是否与落盘产物一致。

覆盖三种拆法（至少三类）：
  1. 按目录 / 书签拆：前置页、二级标题跟随、同页重复书签去重；
  2. 按固定页数拆（--every 2）：范围 1-2 / 3-4 / 5-6，默认在输出目录写 manifest.json；
  3. 按关键词拆：命中页各自成清单项、其余页合并，并核对字符级正文；
另外验一条批量：两个来源 --manifest 给目录时按来源分文件写，不互相覆盖。

跑法：python tests/test_manifest.py
"""
import hashlib
import json
import os
import shutil
import subprocess
import sys
from pathlib import Path

import pymupdf

ROOT = Path(__file__).resolve().parents[1]
ELECTRON = ROOT / "desktop" / "runtime" / "electron.exe"
CLI = ROOT / "desktop" / "cli.cjs"
TMP = ROOT / "tests" / "manifest"
OL = ROOT / "tests" / "outline" / "目录样本.pdf"
KW = ROOT / "tests" / "keyword" / "关键词样本.pdf"

ENV = os.environ.copy()
ENV["ELECTRON_RUN_AS_NODE"] = "1"

cases = []
fails = []


def must(name, cond, detail=""):
    cases.append(name)
    if not cond:
        fails.append({"case": name, "detail": str(detail)[:800]})


def run_cli(*args):
    p = subprocess.run(
        [str(ELECTRON), str(CLI)] + [str(a) for a in args],
        cwd=str(ROOT), capture_output=True, timeout=300, env=ENV
    )
    return (p.returncode,
            p.stdout.decode("utf-8", "replace"),
            p.stderr.decode("utf-8", "replace"))


def norm(s):
    return "".join((s or "").split())


def pdf_pages(path):
    with pymupdf.open(str(path)) as d:
        return d.page_count, [norm(p.get_text()) for p in d]


def parse_ranges(text):
    """把清单里的 '1-2,5' 还原成 [1,2,5]；只接受升序 / 单页，够本测试用。"""
    out = []
    for part in str(text or "").split(","):
        part = part.strip()
        if not part:
            continue
        if "-" in part:
            a, b = part.split("-", 1)
            out.extend(range(int(a), int(b) + 1))
        else:
            out.append(int(part))
    return out


def load_manifest(path):
    try:
        return json.loads(Path(path).read_text(encoding="utf-8"))
    except Exception as e:
        return {"__error__": "%s: %s" % (path, e)}


def check_manifest(label, out_dir, mpath, source, mode, total, expected):
    """expected: [(pageRange, pages, bookmark 或 None), ...]，顺序与清单一致。"""
    m = load_manifest(mpath)
    must(label + "：清单文件存在且是合法 JSON", "__error__" not in m, m.get("__error__"))
    if "__error__" in m:
        return
    must(label + "：source / splitMode / totalPages 对得上",
         m.get("source") == source and m.get("splitMode") == mode and m.get("totalPages") == total,
         {k: m.get(k) for k in ("source", "splitMode", "totalPages")})
    outs = m.get("outputs")
    must(label + "：清单项数与拆出的份数一致", isinstance(outs, list) and len(outs) == len(expected),
         [len(outs or []), len(expected)])
    if not isinstance(outs, list) or len(outs) != len(expected):
        return

    all_pages = []
    for i, (o, want) in enumerate(zip(outs, expected)):
        want_range, want_pages, want_bookmark = want
        must(label + "：第 %d 份 pageRange / pageCount 对得上" % (i + 1),
             o.get("pageRange") == want_range and o.get("pageCount") == len(want_pages)
             and parse_ranges(o.get("pageRange")) == want_pages,
             o)
        f = out_dir / str(o.get("file") or "")
        must(label + "：第 %d 份文件真存在" % (i + 1), f.is_file(), f)
        if f.is_file():
            n, texts = pdf_pages(f)
            must(label + "：第 %d 份 MuPDF 页数 = 清单 pageCount" % (i + 1),
                 n == o.get("pageCount"), [n, o.get("pageCount")])
            must(label + "：第 %d 份正文 = 原件的这几页" % (i + 1),
                 texts == [SRC_TEXT[p - 1] for p in want_pages], texts)
        if want_bookmark is not None:
            must(label + "：第 %d 份 bookmark 对得上" % (i + 1),
                 o.get("bookmark") == want_bookmark, o)
        else:
            must(label + "：第 %d 份不该有 bookmark 字段" % (i + 1), "bookmark" not in o, o)
        all_pages.extend(want_pages)

    must(label + "：各份页数相加 = totalPages", sum(o.get("pageCount") or 0 for o in outs) == total,
         sum(o.get("pageCount") or 0 for o in outs))
    must(label + "：清单覆盖原件的每一页且不重不漏",
         sorted(all_pages) == list(range(1, total + 1)), sorted(all_pages))


def main():
    global SRC_TEXT
    if not OL.exists() or not KW.exists():
        if not OL.exists():
            subprocess.run([sys.executable, str(ROOT / "tests" / "make_outline.py")],
                           cwd=str(ROOT), timeout=120)
        if not KW.exists():
            subprocess.run([sys.executable, str(ROOT / "tests" / "make_keyword.py")],
                           cwd=str(ROOT), timeout=120)
    for p in (ELECTRON, CLI, OL, KW):
        if not p.exists():
            print("缺少文件：" + str(p))
            return 2
    TMP.mkdir(parents=True, exist_ok=True)
    for name in ("bookmark", "every", "keyword", "batch", "batch-manifests", "bad"):
        shutil.rmtree(TMP / name, ignore_errors=True)

    sha_ol = hashlib.sha256(OL.read_bytes()).hexdigest()
    sha_kw = hashlib.sha256(KW.read_bytes()).hexdigest()
    _, SRC_TEXT = pdf_pages(OL)
    kw_text = pdf_pages(KW)[1]

    # 1) 按目录 / 书签拆：显式 --manifest 文件
    out1 = TMP / "bookmark"
    mf1 = TMP / "bookmark.json"
    code, out, err = run_cli("split", OL, "--by-bookmark", "--out", out1, "--manifest", mf1)
    must("按书签拆：退出码 0、清单落盘", code == 0 and mf1.is_file(), [code, out[-300:], err[-300:]])
    if code == 0 and mf1.is_file():
        # 第 1 页前置页；第 2-3 第一章；第 4-5 第二章；第 6 附录（同页重复书签被去重）
        check_manifest("按书签", out1, mf1, OL.name, "bookmark", 6, [
            ("1", [1], None),
            ("2-3", [2, 3], "占位第一章"),
            ("4-5", [4, 5], "占位第二章/甲:乙"),
            ("6", [6], "占位附录"),
        ])

    # 2) 按固定页数拆：不写 --manifest，默认落在 <out>/manifest.json
    out2 = TMP / "every"
    mf2 = out2 / "manifest.json"
    code, out, err = run_cli("split", OL, "--every", "2", "--out", out2)
    must("按页数拆：退出码 0、默认在输出目录写 manifest.json",
         code == 0 and mf2.is_file(), [code, out[-300:], err[-300:]])
    if code == 0 and mf2.is_file():
        check_manifest("按页数", out2, mf2, OL.name, "fixed", 6, [
            ("1-2", [1, 2], None),
            ("3-4", [3, 4], None),
            ("5-6", [5, 6], None),
        ])

    # 3) 按关键词拆：命中页各一份 + 其余页一份；逐份正文与清单页码范围一致
    out3 = TMP / "keyword"
    mf3 = TMP / "keyword.json"
    code, out, err = run_cli("split", KW, "--keyword", "INVOICE,CONTRACT", "--out", out3, "--manifest", mf3)
    must("按关键词拆：退出码 0、清单落盘", code == 0 and mf3.is_file(), [code, out[-300:], err[-300:]])
    if code == 0 and mf3.is_file():
        SRC_TEXT = kw_text
        check_manifest("按关键词", out3, mf3, KW.name, "keyword", 6, [
            ("2", [2], None),
            ("3", [3], None),
            ("5", [5], None),
            ("1,4,6", [1, 4, 6], None),
        ])

    # 4) 批量：--manifest 给目录，按来源分文件写，不互相覆盖
    out4 = TMP / "batch"
    mdir = TMP / "batch-manifests"
    mdir.mkdir(parents=True, exist_ok=True)
    code, out, err = run_cli("split", OL, KW, "--each", "--out", out4, "--manifest", str(mdir) + os.sep)
    m_ol = mdir / "目录样本_manifest.json"
    m_kw = mdir / "关键词样本_manifest.json"
    must("批量：退出码 0、两个来源的清单各写一份",
         code == 0 and m_ol.is_file() and m_kw.is_file(),
         [code, out[-300:], err[-300:], sorted(p.name for p in mdir.iterdir())])
    if m_ol.is_file():
        b = load_manifest(m_ol)
        must("批量：目录样本清单 6 份单页、totalPages=6",
             b.get("source") == OL.name and b.get("splitMode") == "every_one"
             and b.get("totalPages") == 6 and len(b.get("outputs") or []) == 6,
             {k: b.get(k) for k in ("source", "splitMode", "totalPages")})
        must("批量：目录样本清单范围 1..6 且每份 1 页",
             [o.get("pageRange") for o in b.get("outputs") or []] == [str(i) for i in range(1, 7)]
             and all(o.get("pageCount") == 1 for o in b.get("outputs") or []),
             b.get("outputs"))
    if m_kw.is_file():
        b = load_manifest(m_kw)
        must("批量：关键词样本清单 6 份单页、source 是关键词样本.pdf",
             b.get("source") == KW.name and b.get("totalPages") == 6
             and len(b.get("outputs") or []) == 6, b)

    # 5) 参数闸门：--manifest 只属于 split；批量时不能指向单个 .json
    code, out, err = run_cli("check", OL, "--manifest", TMP / "x.json")
    must("参数拦截：--manifest 用在 check 上 → 退出码 2", code == 2, [code, (out + err)[:300]])
    code, out, err = run_cli("split", OL, KW, "--each", "--out", TMP / "bad", "--manifest", TMP / "one.json")
    must("参数拦截：批量拆分 --manifest 指单个 .json → 退出码 2", code == 2, [code, (out + err)[:300]])

    must("按书签拆：源文件一个字节没动", hashlib.sha256(OL.read_bytes()).hexdigest() == sha_ol)
    must("按关键词拆：源文件一个字节没动", hashlib.sha256(KW.read_bytes()).hexdigest() == sha_kw)

    ok = not fails
    print("MANIFEST_TEST " + json.dumps({"ok": ok, "cases": len(cases), "failed": fails},
                                        ensure_ascii=False))
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
