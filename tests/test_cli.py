# 命令行入口验收：用 MuPDF 当独立裁判，验「一条命令 + 一个目录」真能出对的东西。
# 只看退出码和引擎自报的数字是不够的——产物页数、每页文字、目录批量、加密解锁、
# 损坏件回捞、覆盖语义、参数拦截，都要从落盘的文件上反查回来。
# 跑法：python tests/test_cli.py
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
from pathlib import Path

import pymupdf

ROOT = Path(__file__).resolve().parents[1]
ELECTRON = ROOT / "desktop" / "runtime" / "electron.exe"
CLI = ROOT / "desktop" / "cli.cjs"
TMP = ROOT / "tests" / "cli"
IN = TMP / "in"
OUT = TMP / "out"
SRC = ROOT / "tests" / "nup" / "拼图夹具.pdf"
BIG = ROOT / "tests" / "nup" / "大图页.pdf"
PAIR = ROOT / "tests" / "nup" / "双大图页.pdf"
DAM = ROOT / "tests" / "damaged" / "d3_tail_cut.pdf"
ENC = ROOT / "fixtures" / "enc_aes_128.pdf"
DIFF = ROOT / "tests" / "diff"
REPORT = ROOT / "tests" / "cli-report.json"
ATT = ROOT / "tests" / "attach"
OL = ROOT / "tests" / "outline"
OLF = OL / "目录样本.pdf"
OLN = OL / "无目录.pdf"
KW = ROOT / "tests" / "keyword"
KWF = KW / "关键词样本.pdf"
KWN = KW / "无文字.pdf"

ENV = os.environ.copy()
ENV["ELECTRON_RUN_AS_NODE"] = "1"

SIZE_RE = re.compile(r"_第(\d+)(?:-(\d+))?页\.pdf$")

cases = []
fails = []


def must(name, cond, detail=""):
    cases.append(name)
    if not cond:
        fails.append({"case": name, "detail": str(detail)[:600]})


def run_cli(*args):
    p = subprocess.run(
        [str(ELECTRON), str(CLI)] + [str(a) for a in args],
        cwd=str(ROOT), capture_output=True, timeout=300, env=ENV
    )
    out = p.stdout.decode("utf-8", "replace")
    err = p.stderr.decode("utf-8", "replace")
    return p.returncode, out, err


def run_json(*args):
    code, out, err = run_cli(*(list(args) + ["--json"]))
    rep = None
    try:
        rep = json.loads(out)
    except Exception:
        rep = None
    return code, rep, out + err


def norm(s):
    return "".join((s or "").split())


def page_texts(path):
    with pymupdf.open(str(path)) as d:
        return [norm(p.get_text()) for p in d]


def page_count(path):
    with pymupdf.open(str(path)) as d:
        return d.page_count


def rects(path):
    with pymupdf.open(str(path)) as d:
        return [tuple(round(v, 2) for v in p.rect) for p in d]


def toc_of(path):
    with pymupdf.open(str(path)) as d:
        return [[t[0], t[1], t[2]] for t in d.get_toc()]


def names(rep):
    return sorted(o["name"] for o in (rep or {}).get("outputs", []))


def first_error(rep):
    for f in (rep or {}).get("files", []):
        if f.get("error"):
            return f["error"]
    return (rep or {}).get("mergeError") or ""


def f0_over(rep):
    """--by-size 拆不到目标的那些份（引擎已交出，只是超了）。"""
    files = (rep or {}).get("files") or []
    return (files[0].get("over") if files else None) or []


def main():
    if not (BIG.exists() and PAIR.exists()):
        subprocess.run([sys.executable, str(ROOT / "tests" / "make_nup.py")], cwd=str(ROOT), timeout=300)
    if (not (DIFF / "基线.pdf").exists() or not (DIFF / "图形变了.pdf").exists()
            or not (DIFF / "文字挪了.pdf").exists()):
        subprocess.run([sys.executable, str(ROOT / "tests" / "make_diff.py")], cwd=str(ROOT), timeout=300)
    if not (ATT / "附件样本.pdf").exists() or not (ATT / "无附件.pdf").exists():
        subprocess.run([sys.executable, str(ROOT / "tests" / "make_attach.py")], cwd=str(ROOT), timeout=300)
    if not OLF.exists() or not OLN.exists():
        subprocess.run([sys.executable, str(ROOT / "tests" / "make_outline.py")], cwd=str(ROOT), timeout=300)
    if not KWF.exists() or not KWN.exists():
        subprocess.run([sys.executable, str(ROOT / "tests" / "make_keyword.py")], cwd=str(ROOT), timeout=300)
    if not (ROOT / "tests" / "form" / "无表单.pdf").exists():
        subprocess.run([sys.executable, str(ROOT / "tests" / "make_form.py")], cwd=str(ROOT), timeout=300)
    for p in (ELECTRON, CLI, SRC, BIG, PAIR, DAM, ENC, OLF, OLN, KWF, KWN):
        if not p.exists():
            print("缺少文件：" + str(p))
            return 2
    shutil.rmtree(TMP, ignore_errors=True)
    IN.mkdir(parents=True)
    OUT.mkdir(parents=True)
    shutil.copy(SRC, IN / "甲组材料.pdf")
    shutil.copy(SRC, IN / "乙组材料.pdf")

    src = page_texts(SRC)
    must("夹具是 6 页、每页都有字", len(src) == 6 and all(src), len(src))

    # A. 结构体检：好件要判健康，坏件要判可修复
    code, rep, log = run_json("check", SRC)
    f0 = (rep or {}).get("files", [{}])[0]
    must("check 好件：退出码 0", code == 0, log)
    must("check 好件：6 页 · 健康 · 无错误",
         f0.get("pages") == 6 and f0.get("level") == "健康" and not f0.get("errors"), f0)

    code, rep, log = run_json("check", DAM)
    f0 = (rep or {}).get("files", [{}])[0]
    must("check 坏件：退出码 1", code == 1, log)
    must("check 坏件：判「可修复」且如实标失败",
         f0.get("level") == "可修复" and f0.get("ok") is False and len(f0.get("errors") or []) >= 1, f0)

    # B. 拆分：每 2 页一份
    code, rep, log = run_json("split", SRC, "--every", "2", "--out", OUT)
    got = names(rep)
    expect = ["拼图夹具_第1-2页.pdf", "拼图夹具_第3-4页.pdf", "拼图夹具_第5-6页.pdf"]
    must("split --every 2：退出码 0、3 份、名字对得上", code == 0 and got == expect, [code, got, log])
    if got == expect:
        for i, n in enumerate(got):
            path = OUT / n
            must("split 第 %d 份：MuPDF 读回 2 页" % (i + 1), page_count(path) == 2, n)
            must("split 第 %d 份：文字与该页段逐字一致" % (i + 1),
                 page_texts(path) == src[i * 2:i * 2 + 2], n)
            must("split 第 %d 份：页面尺寸与原件一致" % (i + 1),
                 rects(path) == rects(SRC)[i * 2:i * 2 + 2], [rects(path), rects(SRC)])

    # C. 拆分：分号分段（每段一份）+ 末页记号
    OUT2 = TMP / "out2"
    code, rep, log = run_json("split", SRC, "--pages", "1-3;5", "--out", OUT2)
    got = names(rep)
    must("split --pages 1-3;5：两份、名字保序",
         code == 0 and got == ["拼图夹具_第1-3页.pdf", "拼图夹具_第5页.pdf"], [code, got, log])
    if len(got) == 2:
        must("split 分号段：第一份 3 页、文字是 1-3 页",
             page_texts(OUT2 / got[0]) == src[0:3], got[0])
        must("split 分号段：第二份 1 页、文字是第 5 页",
             page_texts(OUT2 / got[1]) == [src[4]], got[1])
    code, rep, log = run_json("split", SRC, "--pages", "z", "--out", OUT2)
    must("split --pages z：只出末页那一份",
         code == 0 and names(rep) == ["拼图夹具_第6页.pdf"], [code, names(rep), log])

    # C2. 按大小拆（正向）：两页各一张不同的图（228,538 字节）→ 0.2 MB 真能拆开，
    #     每份不超目标、页数不丢、页框不变。
    OUTS = TMP / "outsize"
    code, rep, log = run_json("split", PAIR, "--by-size", "0.2", "--out", OUTS)
    got = names(rep)
    must("split --by-size 0.2：退出码 0、两份", code == 0 and len(got) == 2, [code, got, log])
    if len(got) == 2:
        got = sorted(got, key=lambda n: int(SIZE_RE.search(n).group(1)))
        sizes = [(OUTS / n).stat().st_size for n in got]
        must("split --by-size 0.2：每份都不超过 0.2 MB",
             all(s <= int(0.2 * 1024 * 1024) for s in sizes), sizes)
        must("split --by-size 0.2：页数不丢（各 1 页）",
             [page_count(OUTS / n) for n in got] == [1, 1], got)
        must("split --by-size 0.2：页框与原件一致",
             [rects(OUTS / n)[0] for n in got] == rects(PAIR), got)
        must("split --by-size 0.2：报告里没有「拆不下去」的份",
             not f0_over(rep), (rep or {}).get("files"))

    # C2b. 切不动的件必须如实说：大图页两页共用同一张 237 KB 图，单页拆出来仍超目标。
    #      照规定交出产物（不丢页），但报告要点名、控制台要打 WARN——不许假装达标。
    OUTS2 = TMP / "outsize2"
    RP2 = TMP / "bysize-report.json"
    code, out, err = run_cli("split", BIG, "--by-size", "0.2", "--out", OUTS2, "--report", RP2)
    log = out + err
    try:
        rep = json.loads(RP2.read_text(encoding="utf-8"))
    except Exception:
        rep = None
    over = f0_over(rep)
    parts = sorted(OUTS2.glob("*.pdf")) if OUTS2.exists() else []
    must("split --by-size 切不动：退出码 0、两份照交（不许因为超了就丢页）",
         code == 0 and len(parts) == 2, [code, [p.name for p in parts], log[-200:]])
    must("split --by-size 切不动：报告 over 点名两份、字节数都大于目标",
         len(over) == 2 and all(o.get("bytes", 0) > int(0.2 * 1024 * 1024) for o in over), over)
    must("split --by-size 切不动：控制台必须出现 WARN 与「没拆到 0.2 MB 以内」",
         "WARN" in log and "没拆到 0.2 MB 以内" in log, log[-400:])


    # C3. 按书签拆（轮 46）：两级目录 + 第 1 页无书签（前置页）+ 第 6 页挂两条同级书签
    #     （要去重）+ 标题带路径非法字符（要被收成安全名）。
    #     夹具：6 页；一级书签 第一章→2 / 第二章:甲:乙→4 / 附录→6 / 附录副本→6，
    #     二级书签 第一节→3。判据不只看引擎自报，用 MuPDF 独立读每份的目录与正文。
    sha_before = hashlib.sha256(OLF.read_bytes()).hexdigest()
    OUTB = TMP / "outb"
    code, rep, log = run_json("split", OLF, "--by-bookmark", "--out", OUTB)
    got = names(rep)
    want = ["目录样本_01_前置页.pdf", "目录样本_02_占位第一章.pdf",
            "目录样本_03_占位第二章_甲_乙.pdf", "目录样本_04_占位附录.pdf"]
    must("split --by-bookmark：退出码 0、4 份、名字按阅读顺序且标题收成安全名",
         code == 0 and got == want, [code, got, log])
    f0 = (rep or {}).get("files", [{}])[0]
    must("split --by-bookmark：报告写清 read 5 条 / 用 3 条 / 同页去重 1 条",
         f0.get("outline") == {"level": 1, "count": 5, "used": 3, "skippedSamePage": 1},
         f0.get("outline"))
    ol_src = page_texts(OLF)
    if got == want:
        must("split --by-bookmark：四份页数 1/2/2/1",
             [page_count(OUTB / n) for n in got] == [1, 2, 2, 1], got)
        must("split --by-bookmark：逐份正文是原件对应页段（前置页 1、第一二章 2-3/4-5、附录 6）",
             [page_texts(OUTB / n) for n in want]
             == [ol_src[0:1], ol_src[1:3], ol_src[3:5], ol_src[5:6]], "页段不一致")
        must("split --by-bookmark：目录跟着搬——前置页无书签、二级标题随页段落进本份、各段落到对应页",
             [toc_of(OUTB / n) for n in want] == [
                 [], [[1, "占位第一章", 1], [2, "占位第一节", 2]],
                 [[1, "占位第二章/甲:乙", 1]],
                 [[1, "占位附录", 1], [1, "占位附录副本", 1]]],
             [toc_of(OUTB / n) for n in want])

    # 二级：第一节单独成段，共 5 份；同页两条同级书签仍然只算第一个落点
    OUTB2 = TMP / "outb2"
    code, rep, log = run_json("split", OLF, "--by-bookmark", "--level", "2", "--out", OUTB2)
    got2 = names(rep)
    want2 = ["目录样本_01_前置页.pdf", "目录样本_02_占位第一章.pdf", "目录样本_03_占位第一节.pdf",
             "目录样本_04_占位第二章_甲_乙.pdf", "目录样本_05_占位附录.pdf"]
    f0 = (rep or {}).get("files", [{}])[0]
    must("split --by-bookmark --level 2：5 份、第 2 级标题也成段",
         code == 0 and got2 == want2, [code, got2, log])
    must("split --by-bookmark --level 2：报告读 5 条 / 用 4 条 / 同页去重 1 条",
         f0.get("outline") == {"level": 2, "count": 5, "used": 4, "skippedSamePage": 1},
         f0.get("outline"))
    if got2 == want2:
        must("split --by-bookmark --level 2：页数 1/1/1/2/1、第二节所在份是孤页",
             [page_count(OUTB2 / n) for n in got2] == [1, 1, 1, 2, 1],
             [page_count(OUTB2 / n) for n in got2])

    # 没有书签的件：要拒、要说明读到几条，不许产出半份东西
    OUTB3 = TMP / "outb3"
    code, rep, log = run_json("split", OLN, "--by-bookmark", "--out", OUTB3)
    must("split --by-bookmark 无书签：退出码 1、说明「没有第 1 级目录」",
         code == 1 and "没有第 1 级目录" in first_error(rep), [code, first_error(rep)])
    left = sorted(p.name for p in OUTB3.glob("*.pdf")) if OUTB3.exists() else []
    must("split --by-bookmark 无书签：一份 PDF 都没落", not left, left)

    # 干跑：名字 / 页段算得出来，但目录都不建
    OUTB4 = TMP / "outb4"
    code, rep, log = run_json("split", OLF, "--by-bookmark", "--dry-run", "--out", OUTB4)
    planned = (rep or {}).get("planned") or []
    must("split --by-bookmark --dry-run：报出 4 份名字与页段、不碰磁盘",
         code == 0 and [p["name"] for p in planned] == want
         and [tuple(p.get("pages") or []) for p in planned] == [(1,), (2, 3), (4, 5), (6,)]
         and not OUTB4.exists(),
         [code, planned, OUTB4])

    must("split --by-bookmark：源文件一个字节没动",
         hashlib.sha256(OLF.read_bytes()).hexdigest() == sha_before, OLF)

    # C4. 按关键词拆（轮 47）：只认文字层，命中页各成一份、其余页合成一份。
    #     夹具 6 页：第 2 页 INVOICE、第 3 页 CONTRACT、第 5 页写成 "IN VOICE"
    #     （验两边都去空白再比）；命中的页号与正文一律用 MuPDF 从落盘文件反查。
    sha_kw = hashlib.sha256(KWF.read_bytes()).hexdigest()
    OUTK = TMP / "outk"
    code, rep, log = run_json("split", KWF, "--keyword", "INVOICE,CONTRACT", "--out", OUTK)
    got = names(rep)
    want = ["关键词样本_其余页.pdf", "关键词样本_第2页_命中.pdf",
            "关键词样本_第3页_命中.pdf", "关键词样本_第5页_命中.pdf"]
    must("split --keyword：退出码 0、命中页各一份 + 其余页一份", code == 0 and got == want, [code, got, log])
    f0 = (rep or {}).get("files", [{}])[0]
    must("split --keyword：报告写清关键词 / 命中页 / 其余页数",
         f0.get("keyword") == {"keywords": ["INVOICE", "CONTRACT"], "hitPages": [2, 3, 5], "restPages": 3},
         f0.get("keyword"))
    kw_src = page_texts(KWF)
    if got == want:
        must("split --keyword：其余页 3 页、三份命中件各 1 页",
             [page_count(OUTK / n) for n in got] == [3, 1, 1, 1], got)
        must("split --keyword：MuPDF 读回正文，拆开写的 IN VOICE 也算命中",
             [page_texts(OUTK / n) for n in got]
             == [[kw_src[0], kw_src[3], kw_src[5]], kw_src[1:2], kw_src[2:3], kw_src[4:5]],
             "页段不一致")

    # 干跑：名字 / 页段算得出来，目录都不建
    OUTK2 = TMP / "outk2"
    code, rep, log = run_json("split", KWF, "--keyword", "INVOICE", "--dry-run", "--out", OUTK2)
    planned = (rep or {}).get("planned") or []
    must("split --keyword --dry-run：报出 3 份名字与页段、不碰磁盘",
         code == 0 and [p["name"] for p in planned]
         == ["关键词样本_第2页_命中.pdf", "关键词样本_第5页_命中.pdf", "关键词样本_其余页.pdf"]
         and [tuple(p.get("pages") or []) for p in planned] == [(2,), (5,), (1, 3, 4, 6)]
         and not OUTK2.exists(),
         [code, planned, OUTK2])

    # 小写关键词不命中大写正文：区分大小写（和界面一致），别静默给一份空结果
    OUTK3 = TMP / "outk3"
    code, rep, log = run_json("split", KWF, "--keyword", "contract", "--out", OUTK3)
    err = first_error(rep)
    must("split --keyword：区分大小写（小写 contract 不命中）→ 退出 1、说明没命中",
         code == 1 and "没有页面命中" in err and "contract" in err, [code, err])
    left = sorted(p.name for p in OUTK3.glob("*.pdf")) if OUTK3.exists() else []
    must("split --keyword 没命中：一份 PDF 都没落", not left, left)

    # 扫描件（无文字层）：命令行不做 OCR，要如实拒绝并指路桌面版
    OUTK4 = TMP / "outk4"
    code, rep, log = run_json("split", KWN, "--keyword", "INVOICE", "--out", OUTK4)
    err = first_error(rep)
    must("split --keyword 扫描件：退出码 1、说明没有文字层且指向桌面版 OCR",
         code == 1 and "没有文字层" in err and "OCR" in err, [code, err])
    left = sorted(p.name for p in OUTK4.glob("*.pdf")) if OUTK4.exists() else []
    must("split --keyword 扫描件：一份 PDF 都没落", not left, left)

    must("split --keyword：源文件一个字节没动",
         hashlib.sha256(KWF.read_bytes()).hexdigest() == sha_kw, KWF)

    OUT3 = TMP / "out3"
    code, rep, log = run_json("split", IN, "--each", "--out", OUT3)
    got = names(rep)
    stems = set(n.split("_第")[0] for n in got)
    must("目录批量：8 页输入变 12 份单页、两个来源都在",
         code == 0 and len(got) == 12 and stems == {"甲组材料", "乙组材料"}, [code, len(got), stems, log])
    if len(got) == 12:
        bad = [n for n in got if page_count(OUT3 / n) != 1]
        must("目录批量：每份都只 1 页", not bad, bad)

    # E. 合并：页序要对；书签三档至少钉住「有 / 无」两头
    part = OUT / "拼图夹具_第5-6页.pdf"
    code, rep, log = run_json("merge", SRC, part, "--out", OUT, "--name", "合订本")
    merged = OUT / "合订本.pdf"
    must("merge：退出码 0、文件名用 --name", code == 0 and merged.exists(), [code, log])
    if merged.exists():
        must("merge：8 页、顺序是原件 6 页再接后 2 页",
             page_texts(merged) == src + src[4:6], page_texts(merged))

    bm = ROOT / "tests" / "nup" / "带书签.pdf"
    code, rep, log = run_json("merge", bm, part, "--out", OUT, "--name", "带目录")
    withdir = OUT / "带目录.pdf"
    must("merge 默认档：退出码 0、产物在", code == 0 and withdir.exists(), [code, log])
    if withdir.exists():
        with pymupdf.open(str(withdir)) as d:
            toc = d.get_toc()
        must("merge 默认档：按文件建出目录（1 个分组 + 5 条原书签）",
             [t[1] for t in toc] == ["带书签", "第一章", "1.1 小节", "1.2 小节", "第二章", "附录"]
             and [t[0] for t in toc] == [1, 2, 3, 3, 2, 2], toc)

    code, rep, log = run_json("merge", bm, part, "--out", OUT, "--name", "合订本无目录", "--bookmark", "none")
    nodir = OUT / "合订本无目录.pdf"
    must("merge --bookmark none：出得来、页数不变",
         code == 0 and nodir.exists() and page_count(nodir) == 8, [code, log])
    if nodir.exists():
        with pymupdf.open(str(nodir)) as d:
            must("merge --bookmark none：产物确实没有目录", d.get_toc() == [], d.get_toc())

    # F. 重排：3,1,2
    code, rep, log = run_json("arrange", SRC, "--order", "3,1,2", "--out", OUT)
    arr = OUT / "拼图夹具_整理.pdf"
    must("arrange：退出码 0、产物 3 页、顺序是 3→1→2",
         code == 0 and arr.exists() and page_texts(arr) == [src[2], src[0], src[1]], [code, log])

    # G. 拼图：2 合 1
    code, rep, log = run_json("nup", SRC, "--rows", "2", "--cols", "1", "--out", OUT)
    nup = OUT / "拼图夹具_拼图2x1.pdf"
    must("nup：退出码 0、报告 3 张纸 / 6 页全放下",
         code == 0 and (rep or {}).get("files", [{}])[0].get("nup", {}).get("sheets") == 3
         and (rep or {}).get("files", [{}])[0].get("nup", {}).get("placed") == 6, [code, log])
    if nup.exists():
        must("nup：MuPDF 读回 3 张纸", page_count(nup) == 3, page_count(nup))
        marks = ["YE1", "YE2", "YE3", "YE4", "YE5", "YE6"]
        got = "".join(page_texts(nup))
        must("nup：六页的字都在产物里", all(m in got for m in marks), got[:200])
        must("nup：纸与原件第一页一样大（595×842）",
             all(r[2:] == (595.0, 842.0) for r in rects(nup)), rects(nup))
        with pymupdf.open(str(nup)) as d:
            per = ["".join(norm(p.get_text())) for p in d]
        must("nup：每张纸正好两页的字（不重不漏）",
             [sum(1 for m in marks if m in per[i]) for i in range(3)] == [2, 2, 2], per)

    # H. 干跑：报数但不落盘。OUT 里已有同名产物，干跑也做落盘预检（轮 28 统一口径），
    #    所以要 --force 才放行；放行后仍然一个文件都不写、旧产物一个字节不动。
    before = set(os.listdir(OUT))
    mtime_nup = (OUT / "拼图夹具_拼图2x1.pdf").stat().st_mtime_ns
    code, rep, log = run_json("nup", SRC, "--rows", "2", "--cols", "1", "--dry-run", "--force", "--out", OUT)
    after = set(os.listdir(OUT))
    ent = (rep or {}).get("files", [{}])[0]
    planned = (rep or {}).get("planned") or []
    must("nup --dry-run：退出码 0、3 张纸、一个文件不落",
         code == 0 and ent.get("nup", {}).get("sheets") == 3 and before == after, [code, ent, log])
    must("nup --dry-run：也报出产物名、旧产物没被重写",
         [p["name"] for p in planned] == ["拼图夹具_拼图2x1.pdf"]
         and mtime_nup == (OUT / "拼图夹具_拼图2x1.pdf").stat().st_mtime_ns, planned)

    # H3. 干跑扩到 split / arrange / merge（轮 28）：名字 / 页数 / 体积算得出来，但目录都不建
    OUTDRY = TMP / "out-dry"
    code, rep, log = run_json("split", SRC, "--each", "--dry-run", "--out", OUTDRY)
    planned = (rep or {}).get("planned") or []
    got = sorted((p["name"], tuple(p.get("pages") or [])) for p in planned)
    want = [("拼图夹具_第%d页.pdf" % i, (i,)) for i in range(1, 7)]
    must("split --dry-run：退出码 0、报出 6 份单页的名字 / 页数 / 体积",
         code == 0 and (rep or {}).get("dryRun") is True and got == want
         and all((p.get("bytes") or 0) > 0 for p in planned),
         [code, planned, log])
    must("split --dry-run：输出目录都没建出来（不碰磁盘）", not OUTDRY.exists(), OUTDRY)
    code, rep, log = run_json("split", SRC, "--each", "--out", OUTDRY)
    must("split 真跑：干跑报的名字逐份落盘、都是 1 页",
         code == 0 and len(names(rep)) == 6 and all(page_count(OUTDRY / n) == 1 for n in names(rep)),
         [code, names(rep), log])

    # 干跑做的是真跑那套预检：同名已存在要拦下，--force 放行但依旧不写
    mtime_arr = (OUT / "拼图夹具_整理.pdf").stat().st_mtime_ns
    code, rep, log = run_json("arrange", SRC, "--order", "2,1", "--dry-run", "--out", OUT)
    must("arrange --dry-run 撞到同名：退出码 1、写明产物已存在",
         code == 1 and "产物已存在" in first_error(rep), [code, first_error(rep)])
    code, rep, log = run_json("arrange", SRC, "--order", "2,1", "--dry-run", "--force", "--out", OUT)
    planned = (rep or {}).get("planned") or []
    must("arrange --dry-run --force：退出码 0、报 planned、旧产物没被重写",
         code == 0 and [p["name"] for p in planned] == ["拼图夹具_整理.pdf"]
         and planned[0].get("pages") == [2, 1]
         and mtime_arr == (OUT / "拼图夹具_整理.pdf").stat().st_mtime_ns, [code, planned])

    code, rep, log = run_json("merge", SRC, part, "--name", "干跑合订本", "--dry-run", "--out", OUT)
    planned = (rep or {}).get("planned") or []
    must("merge --dry-run：退出码 0、8 页一个产物名、不落盘",
         code == 0 and [p["name"] for p in planned] == ["干跑合订本.pdf"]
         and planned[0].get("pages") == 8 and (planned[0].get("bytes") or 0) > 0
         and not (OUT / "干跑合订本.pdf").exists(), [code, planned, log])

    # H2. 7×7 = 49 格：轮 27 撤掉了旧的「每纸最多 48 格」上限，命令行填得进去就得拼得出来
    code, rep, log = run_json("nup", SRC, "--rows", "7", "--cols", "7", "--out", OUT)
    nup7 = OUT / "拼图夹具_拼图7x7.pdf"
    ent = (rep or {}).get("files", [{}])[0]
    must("nup 7×7：退出码 0、每纸 7×7 = 49 格、6 页拼成 1 张",
         code == 0 and ent.get("nup", {}).get("rows") == 7 and ent.get("nup", {}).get("cols") == 7
         and ent.get("nup", {}).get("sheets") == 1
         and ent.get("nup", {}).get("placed") == 6, [code, log])
    if nup7.exists():
        got7 = "".join(page_texts(nup7))
        must("nup 7×7：MuPDF 读回 1 张纸、六页的字都在",
             page_count(nup7) == 1 and all(m in got7 for m in ("YE1", "YE2", "YE3", "YE4", "YE5", "YE6")),
             [page_count(nup7), got7[:200]])

    # I. 覆盖语义：默认拒绝，--force 才盖
    code, rep, log = run_json("split", SRC, "--every", "2", "--out", OUT)
    must("已存在产物：默认拦下（退出码 1、写明产物已存在）",
         code == 1 and "产物已存在" in first_error(rep), [code, first_error(rep)])
    code, rep, log = run_json("split", SRC, "--every", "2", "--out", OUT, "--force")
    must("已存在产物：--force 覆盖后成功", code == 0 and (rep or {}).get("ok") is True, [code, log])

    # J. 参数拦截：用错的、缺的、越界的，都要在碰文件之前退 2
    bads = [
        (("split", SRC, "--out", OUT), "split 没选拆分方式"),
        (("split", SRC, "--every", "2"), "split 没给 --out"),
        (("split", SRC, "--every", "2", "--out", OUT, "--name", "x"), "--name 用在 split 上"),
        (("check", SRC, "--out", OUT), "check 带 --out"),
        (("split", SRC, "--every", "0", "--out", OUT), "--every 0"),
        (("split", SRC, "--by-size", "0.05", "--out", OUT), "--by-size 低于 0.1"),
        (("nup", SRC, "--rows", "13", "--out", OUT), "--rows 越界"),
        (("check", SRC, "--dry-run"), "--dry-run 用在 check 上"),
        (("arrange", SRC, "--out", OUT), "arrange 没给 --order"),
        (("split", OLF, "--by-bookmark", "--pages", "1", "--out", OUT), "--by-bookmark 与 --pages 同时给"),
        (("split", OLF, "--by-bookmark", "--level", "0", "--out", OUT), "--level 0"),
        (("split", OLF, "--level", "2", "--out", OUT), "--level 没跟 --by-bookmark"),
        (("split", KWF, "--keyword", "INVOICE", "--pages", "1", "--out", OUT), "--keyword 与 --pages 同时给"),
        (("split", KWF, "--keyword", "INVOICE", "--level", "2", "--out", OUT), "--level 跟 --keyword"),
        (("split", KWF, "--keyword", ",;，；", "--out", OUT), "--keyword 只有分隔符"),
        (("check", KWF, "--keyword", "INVOICE"), "--keyword 用在 check 上"),
    ]
    for args, why in bads:
        code, out, err = run_cli(*args)
        must("参数拦截：" + why + " → 退出码 2", code == 2, [code, (out + err)[:200]])

    # K. 加密件：不给密码要拒，给了要能拆
    OUTE = TMP / "oute"
    code, rep, log = run_json("split", ENC, "--each", "--out", OUTE)
    must("加密件没给密码：退出码 1、说明要 --password",
         code == 1 and "需要打开密码" in first_error(rep), [code, first_error(rep)])
    must("加密件没给密码：一份产物都没落", not OUTE.exists() or not os.listdir(OUTE), OUTE)
    code, rep, log = run_json("split", ENC, "--each", "--out", OUTE, "--password", "open123")
    must("加密件给对密码：退出码 0、6 份单页",
         code == 0 and len(names(rep)) == 6 and all(page_count(OUTE / n) == 1 for n in names(rep)),
         [code, names(rep), log])

    # L. 损坏件：结构坏了也要能拆出可读的 6 页
    OUTD = TMP / "outd"
    code, rep, log = run_json("split", DAM, "--every", "50", "--out", OUTD)
    got = names(rep)
    must("损坏件：退出码 0、出 1 份 6 页", code == 0 and len(got) == 1 and page_count(OUTD / got[0]) == 6,
         [code, got, log])
    if got:
        must("损坏件：产物六页的字与坏件读出来的一致",
             page_texts(OUTD / got[0]) == page_texts(DAM), [page_texts(OUTD / got[0]), page_texts(DAM)])

    # M. 报告文件：机器可读、不夹带密码
    rp = TMP / "报告.json"
    code, out, err = run_cli("split", ENC, "--each", "--out", TMP / "outr", "--password", "open123",
                             "--report", rp, "--quiet")
    must("--report：跑成功并写出文件", code == 0 and rp.exists(), [code, out, err])
    if rp.exists():
        raw = rp.read_text(encoding="utf-8")
        d = json.loads(raw)
        must("--report：ok/cmd/options 都在，且没有 password 字段与口令原文",
             d.get("ok") is True and d.get("cmd") == "split" and "options" in d
             and "password" not in d.get("options", {}) and "open123" not in raw,
             list(d.keys()))

    # N. 启动器：双击 bat 也走同一条入口
    bat = ROOT / "desktop" / "命令行版.bat"
    raw = bat.read_bytes() if bat.exists() else b""
    must("命令行版.bat：存在、设了 node 模式、用 CRLF",
         b"ELECTRON_RUN_AS_NODE=1" in raw and b"cli.cjs" in raw and b"\r\n" in raw, bat)

    # O. 两版对比（diff）：只读；默认「比出差别」也算正常跑完，--strict 才退 1
    B = DIFF / "基线.pdf"
    code, rep, log = run_json("diff", B, B)
    d = (rep or {}).get("diff") or {}
    must("diff 同一份：退出码 0、same=true、3 页全同",
         code == 0 and rep.get("same") is True and d.get("counts", {}).get("same") == 3,
         [code, d.get("counts"), log])
    must("diff 同一份：元数据 / 书签 / 表单都判相同",
         d.get("meta", {}).get("same") is True and d.get("outline", {}).get("same") is True
         and d.get("forms", {}).get("same") is True,
         [d.get("meta"), d.get("outline"), d.get("forms")])
    must("diff 基线：helv 没有对照表、按 WinAnsi 猜字，approx 如实记 2 页",
         d.get("approx") == {"a": 2, "b": 2}, d.get("approx"))

    code, rep, log = run_json("diff", B, DIFF / "相同副本.pdf")
    must("diff 字节相同的副本：退出码 0、same=true", code == 0 and rep.get("same") is True, [code, log])

    code, rep, log = run_json("diff", B, DIFF / "文字改了.pdf")
    d = (rep or {}).get("diff") or {}
    pages = d.get("pages") or []
    st = {p["page"]: p["status"] for p in pages}
    must("diff 改字：退出码 0、same=false、只有第 1 页是 text",
         code == 0 and rep.get("same") is False and d.get("counts", {}).get("text") == 1
         and st == {1: "text", 2: "same", 3: "same"}, [code, st, log])
    if pages:
        must("diff 改字：摘录里旧的是 PARTY A、新的是 PARTY B",
             "PARTY A" in pages[0]["a"]["text"] and "PARTY B" in pages[0]["b"]["text"], pages[0])
    ta, tb = page_texts(DIFF / "文字改了.pdf"), page_texts(B)
    must("diff 改字：MuPDF 反查也只有第 1 页取文不同",
         ta[0] != tb[0] and ta[1] == tb[1] and ta[2] == tb[2], [ta, tb])

    code, rep, log = run_json("diff", B, DIFF / "版式变了.pdf")
    d = (rep or {}).get("diff") or {}
    st = {p["page"]: p["status"] for p in (d.get("pages") or [])}
    must("diff 改版式：第 1 页 geometry、其余相同，MuPDF 取文没变",
         code == 0 and st == {1: "geometry", 2: "same", 3: "same"}
         and page_texts(DIFF / "版式变了.pdf") == page_texts(B), [code, st])
    if (d.get("pages") or []):
        must("diff 改版式：旧 595x842 → 新 500x842",
             (d["pages"][0]["a"]["w"], d["pages"][0]["a"]["h"]) == (595, 842)
             and (d["pages"][0]["b"]["w"], d["pages"][0]["b"]["h"]) == (500, 842),
             d["pages"][0])

    code, rep, log = run_json("diff", B, DIFF / "多了页.pdf")
    d = (rep or {}).get("diff") or {}
    must("diff 多一页：counts.added=1、第二份 4 页、前 3 页相同",
         code == 0 and d.get("counts", {}).get("added") == 1
         and (rep.get("files") or [{}, {}])[1].get("pages") == 4
         and [p["status"] for p in d.get("pages") or []][:3] == ["same"] * 3, d.get("counts"))

    code, rep, log = run_json("diff", B, DIFF / "少了页.pdf")
    d = (rep or {}).get("diff") or {}
    must("diff 少一页：counts.removed=1、第 3 页标 removed 且 b=null",
         code == 0 and d.get("counts", {}).get("removed") == 1
         and d["pages"][2]["status"] == "removed" and d["pages"][2]["b"] is None, d.get("counts"))

    # O2. 页序对齐：中间插 / 删 / 换序。不做对齐的话，插入页之后每一页都会被误报成 text
    code, rep, log = run_json("diff", B, DIFF / "中间插页.pdf")
    d = (rep or {}).get("diff") or {}
    st = [(p["status"], p.get("aPage"), p.get("bPage")) for p in d.get("pages") or []]
    must("diff 中间插页：新版第 2 页 added、后 2 页配回原页（aPage/bPage 各后移 1）、0 页误报 text",
         code == 0 and st == [("same", 1, 1), ("added", None, 2), ("same", 2, 3), ("same", 3, 4)]
         and d.get("counts", {}).get("text") == 0
         and d.get("align", {}).get("shifted") == 2, [code, st, d.get("counts"), d.get("align")])
    ta, tb = page_texts(B), page_texts(DIFF / "中间插页.pdf")
    must("diff 中间插页：MuPDF 反查证实新版第 3、4 页的字就是旧版第 2、3 页",
         tb[2] == ta[1] and tb[3] == ta[2] and tb[1] != ta[1], [ta, tb])

    code, rep, log = run_json("diff", B, DIFF / "中间删页.pdf")
    d = (rep or {}).get("diff") or {}
    st = [(p["status"], p.get("aPage"), p.get("bPage")) for p in d.get("pages") or []]
    must("diff 中间删页：旧版第 2 页 removed、后 1 页配回原页、0 页误报 text",
         code == 0 and st == [("same", 1, 1), ("removed", 2, None), ("same", 3, 2)]
         and d.get("counts", {}).get("text") == 0, [code, st, d.get("counts")])

    code, rep, log = run_json("diff", B, DIFF / "插页并改字.pdf")
    d = (rep or {}).get("diff") or {}
    pg = d.get("pages") or []
    st = [(p["status"], p.get("aPage"), p.get("bPage")) for p in pg]
    must("diff 插页并改字：改字仍配在旧第 1 页（text）、插入页单独 added，两件事不串",
         code == 0 and st == [("text", 1, 1), ("added", None, 2), ("same", 2, 3), ("same", 3, 4)]
         and "PARTY B" in pg[0]["b"]["text"], [code, st, pg[:2]])

    code, rep, log = run_json("diff", B, DIFF / "换序.pdf")
    d = (rep or {}).get("diff") or {}
    pg = d.get("pages") or []
    must("diff 换序：第 1、2 页对调判 1 页 moved + 1 页同内容挪位，不报成「多一页 + 少一页」",
         code == 0 and d.get("counts", {}).get("moved") == 1
         and d.get("counts", {}).get("added") == 0 and d.get("counts", {}).get("removed") == 0
         and d.get("counts", {}).get("same") == 2
         and (pg[0]["status"], pg[0]["aPage"], pg[0]["bPage"]) == ("moved", 1, 2)
         and (pg[1]["status"], pg[1]["aPage"], pg[1]["bPage"]) == ("same", 2, 1),
         [code, d.get("counts"), pg])

    code, rep, log = run_json("diff", B, DIFF / "相同副本.pdf")
    d = (rep or {}).get("diff") or {}
    must("diff 对齐：字节相同的副本不报挪位（shifted=0、逐页 aPage==bPage==page）",
         code == 0 and d.get("align", {}).get("shifted") == 0
         and all(p["aPage"] == p["page"] == p["bPage"] for p in d.get("pages") or []),
         d.get("align"))

    code, rep, log = run_json("diff", B, DIFF / "只有图变了.pdf")
    d = (rep or {}).get("diff") or {}
    p3 = (d.get("pages") or [{}, {}, {}])[2]
    must("diff 换图：第 3 页 imageOnly（说不出像素差）、前 2 页相同、same=false",
         code == 0 and p3.get("status") == "imageOnly" and p3.get("a", {}).get("images") == 1
         and p3.get("b", {}).get("images") == 1 and rep.get("same") is False, p3)

    code, rep, log = run_json("diff", B, DIFF / "流变了字没变.pdf")
    d = (rep or {}).get("diff") or {}
    st = {p["page"]: p["status"] for p in (d.get("pages") or [])}
    must("diff 流变了字没变：第 1 页判 sameText、same=false（流字节变了不等于纸面变了）",
         code == 0 and st == {1: "sameText", 2: "same", 3: "same"}
         and rep.get("same") is False
         and page_texts(DIFF / "流变了字没变.pdf") == page_texts(B), [code, st])

    # 字一个没变、只是挪了位置：这是读者能看见的差别，不能笼统算成 sameText
    def page_words(path, pno=1):
        with pymupdf.open(str(path)) as d:
            return [tuple(round(v, 2) for v in w[:4]) + (w[4],) for w in d[pno].get_text("words")]

    code, rep, log = run_json("diff", B, DIFF / "文字挪了.pdf")
    d = (rep or {}).get("diff") or {}
    st = {p["page"]: p["status"] for p in (d.get("pages") or [])}
    p2 = (d.get("pages") or [{}, {}])[1]
    mv = p2.get("moved") or {}
    must("diff 文字挪了：第 2 页判 textMoved（不是 sameText）、counts.textMoved=1、same=false",
         code == 0 and st == {1: "same", 2: "textMoved", 3: "same"}
         and d.get("counts", {}).get("textMoved") == 1 and rep.get("same") is False,
         [code, st, d.get("counts")])
    must("diff 文字挪了：位移报约 17 磅、1 处（0.5 磅以内的抖动不算挪）",
         abs((mv.get("max") or 0) - 17) <= 0.5 and mv.get("runs") == 1, mv)
    wa, wb = page_words(DIFF / "文字挪了.pdf"), page_words(B)
    shift = ((wb[0][0] - wa[0][0]) ** 2 + (wb[0][1] - wa[0][1]) ** 2) ** 0.5
    must("文字挪了前提（MuPDF）：第 2 页词一字不差、首词框挪了 16–18 磅",
         [w[4] for w in wa] == [w[4] for w in wb] and 16.0 <= shift <= 18.0,
         [len(wa), round(shift, 2)])
    code, out, err = run_cli("diff", B, DIFF / "文字挪了.pdf")
    must("命令行文字输出：挪字页写「位置挪了」并带出磅数",
         code == 0 and "位置挪了" in out and "最大挪 17 磅" in out, [code, (out + err)[-300:]])
    code, out, err = run_cli("diff", B, DIFF / "文字挪了.pdf", "--strict")
    must("diff --strict 只挪了字：退出码 1（字没变，但两份不是一样）",
         code == 1, [code, (out + err)[-200:]])

    code, rep, log = run_json("diff", B, DIFF / "图形变了.pdf")
    d = (rep or {}).get("diff") or {}
    p1 = (d.get("pages") or [{}])[0]
    must("diff 多贴一张图：第 1 页判 objects（图数 0→1）、取文没变",
         code == 0 and p1.get("status") == "objects"
         and p1["a"]["images"] == 0 and p1["b"]["images"] == 1
         and page_texts(DIFF / "图形变了.pdf") == page_texts(B), p1)

    # 像素比对的夹具前提：界面里那两条判据（纸面一样 / 像素差）得由 MuPDF 独立钉住，
    # 不能只信引擎自己渲染出来的数字。
    def page_rgb(path, pno=0, dpi=96):
        d = pymupdf.open(path)
        pix = d[pno].get_pixmap(dpi=dpi, alpha=False)
        out = (pix.width, pix.height, pix.samples)
        d.close()
        return out

    base_px = page_rgb(B)
    same_px = page_rgb(DIFF / "流变了字没变.pdf")
    must("像素前提（MuPDF）：流变了字没变与基线逐像素相同",
         base_px[0] == same_px[0] and base_px[1] == same_px[1] and base_px[2] == same_px[2],
         [base_px[:2], same_px[:2]])
    gr_px = page_rgb(DIFF / "图形变了.pdf")
    diff_n = 0
    for i in range(0, len(base_px[2]), 3):
        if max(abs(base_px[2][i] - gr_px[2][i]),
               abs(base_px[2][i + 1] - gr_px[2][i + 1]),
               abs(base_px[2][i + 2] - gr_px[2][i + 2])) > 16:
            diff_n += 1
    must("像素前提（MuPDF）：多贴一张图与基线确有像素差（容差 16）",
         gr_px[0] == base_px[0] and gr_px[1] == base_px[1] and diff_n >= 100,
         [gr_px[:2], diff_n])
    must("命令行没有画布：diff 报告里不带 pixel（像素比对只在界面里做）",
         "pixel" not in (rep.get("diff") or {}), sorted((rep.get("diff") or {}).keys()))

    code, rep, log = run_json("diff", B, DIFF / "元数据变了.pdf")
    d = (rep or {}).get("diff") or {}
    must("diff 改元数据：meta.same=false、只列出 title、逐页仍相同",
         code == 0 and d.get("meta", {}).get("same") is False
         and [x["key"] for x in d["meta"]["diffs"]] == ["title"]
         and d.get("counts", {}).get("same") == 3, d.get("meta"))

    code, rep, log = run_json("diff", B, DIFF / "书签变了.pdf")
    d = (rep or {}).get("diff") or {}
    must("diff 改书签：outline.same=false、是第 2 条、页号按 1 基报",
         code == 0 and d.get("outline", {}).get("same") is False
         and d["outline"]["diffs"] == [{"at": 2, "a": "占位第一节@2", "b": "占位第二节（改过）@3"}],
         d.get("outline"))

    code, rep, log = run_json("diff", DIFF / "只有中文.pdf", DIFF / "只有中文.pdf")
    d = (rep or {}).get("diff") or {}
    must("diff 中文页（UniGB-UTF16-H）：读得出 13 个字、same=true",
         code == 0 and rep.get("same") is True and d["pages"][0]["a"]["chars"] == 13, d.get("pages"))

    code, rep, log = run_json("diff", DIFF / "只有中文缺表.pdf", DIFF / "只有中文缺表.pdf")
    d = (rep or {}).get("diff") or {}
    must("diff 缺对照表的 CID 字体：判 unreadable、same=false（读不出就不说一样）",
         code == 0 and d.get("counts", {}).get("unreadable") == 1 and rep.get("same") is False
         and "ToUnicode" in d["pages"][0]["a"]["why"][0], d.get("pages"))

    code, rep, log = run_json("diff", B, DIFF / "加密基线.pdf", "--password", "open")
    must("diff 加密件 + --password：解锁后判相同、第二份 note 是「已解锁」",
         code == 0 and rep.get("same") is True
         and (rep.get("files") or [{}, {}])[1].get("note") == "已解锁",
         [code, rep.get("same"), (rep.get("files") or [{}, {}])[1]])

    code, rep, log = run_json("diff", B, DIFF / "加密基线.pdf")
    must("diff 加密件没给密码：退出码 1、说明要 --password",
         code == 1 and "需要打开密码" in (rep or {}).get("diffError", ""), [code, (rep or {}).get("diffError")])
    code, rep, log = run_json("diff", B, DIFF / "加密基线.pdf", "--password", "nope")
    must("diff 加密件错密码：退出码 1、说明密码不对",
         code == 1 and "密码不对" in (rep or {}).get("diffError", ""), [code, (rep or {}).get("diffError")])

    code, out, err = run_cli("diff", B, DIFF / "文字改了.pdf", "--strict")
    must("diff --strict 有差别：退出码 1", code == 1, [code, (out + err)[-200:]])
    code, out, err = run_cli("diff", B, B, "--strict")
    must("diff --strict 完全一样：退出码 0", code == 0, [code, (out + err)[-200:]])
    code, out, err = run_cli("diff", B, B, "--quiet")
    must("diff 普通输出：最后一行 CLI {... \"same\":true}",
         "CLI {" in out and '"same":true' in out.replace(" ", ""), out[-300:])

    h0 = hashlib.sha256(B.read_bytes()).hexdigest()
    run_cli("diff", B, DIFF / "文字改了.pdf")
    must("diff 只读：源文件 sha256 不变", h0 == hashlib.sha256(B.read_bytes()).hexdigest(), h0)

    rp = TMP / "diff报告.json"
    code, out, err = run_cli("diff", B, DIFF / "文字改了.pdf", "--report", rp, "--quiet")
    raw = rp.read_text(encoding="utf-8") if rp.exists() else ""
    must("diff --report：写出 JSON、带 same / diff 字段、不夹带口令",
         code == 0 and rp.exists() and '"same"' in raw and '"diff"' in raw and '"password"' not in raw,
         [code, out, err])

    for args, why in [
        (("diff", B), "diff 只给一个文件"),
        (("diff", B, B, B), "diff 给三个文件"),
        (("diff", B, B, "--out", OUT), "diff 带 --out"),
        (("diff", B, B, "--dry-run"), "--dry-run 用在 diff 上"),
        (("diff", B, B, "--bookmark", "flat"), "--bookmark 用在 diff 上"),
    ]:
        code, out, err = run_cli(*args)
        must("参数拦截：" + why + " → 退出码 2", code == 2, [code, (out + err)[:200]])

    # P. 内嵌附件（attachments）：默认只读列清单；--out 才解出来，字节拿 MuPDF 反查
    oracle = json.loads((ROOT / "tests" / "attach-oracle.json").read_text(encoding="utf-8"))
    APR = ATT / "附件样本.pdf"
    h_att = hashlib.sha256(APR.read_bytes()).hexdigest()
    exp = {f["name"]: f for f in oracle["files"] + oracle["extras"]}
    rev = {v: k for k, v in oracle["expectSafe"].items()}

    def item_of(rep):
        return ((rep or {}).get("files") or [{}])[0]

    code, rep, log = run_json("attachments", APR)
    f0 = item_of(rep)
    items = f0.get("items") or []
    must("附件只读列清单：退出码 0、6 个附件（名字树 4 + /AF 1 + 批注 1）、名字与 MuPDF 独立读的一致",
         code == 0 and f0.get("attachments") == oracle["countAll"] == 6
         and sorted(i["name"] for i in items) == sorted(exp), [code, f0, log])
    must("附件只读列清单：每个大小与 MuPDF 报的 size 一致、且不去解内容（ok=null）",
         len(items) == 6 and all(i["size"] == exp[i["name"]]["size"] and i["ok"] is None for i in items),
         [(i["name"], i["size"], i["ok"]) for i in items])
    must("附件清单：/AF 与页面批注两处也列出来、来源逐条标清（目录与页面 /AF 同指一个 spec 只算一条）",
         f0.get("sources") == {"names": 4, "af": 1, "annot": 1}
         and sorted((i["name"], i["source"]) for i in items if i["source"] != "names")
         == sorted((e["name"], e["source"]) for e in oracle["extras"])
         and oracle["afRefs"] == 2, [f0.get("sources"), [(i["name"], i["source"]) for i in items]])
    must("附件清单：/AF 与批注附件的描述与 MuPDF 原始对象读出的一致",
         all(next(i for i in items if i["name"] == e["name"])["desc"] == e["desc"]
             for e in oracle["extras"]), oracle["extras"])
    must("附件只读列清单：..\\..\\ 收成安全名、描述从 /Desc 读到",
         [i["safe"] for i in items if i["name"] == oracle["escName"]] == [oracle["expectSafe"][oracle["escName"]]]
         and [i["desc"] for i in items if i["name"] == "说明.txt"] == ["占位说明文档"], items)
    must("附件只读列清单：不指定 --out 时一个文件都不写", not (TMP / "att-out").exists(), TMP / "att-out")

    ATP = TMP / "att-out"
    code, rep, log = run_json("attachments", APR, "--out", ATP)
    got = names(rep)
    readable_names = ["说明.txt", "数据.bin", oracle["escName"]] + [e["name"] for e in oracle["extras"]]
    must("附件 --out：退出码 0、5 个能解的落盘、ASCII85 那条如实跳过",
         code == 0 and got == sorted(oracle["expectSafe"][n] for n in readable_names)
         and item_of(rep).get("readable") == 5, [code, got, log])
    must("附件 --out：/AF 与批注那两份也落盘，来源与 sha256 对得上",
         sorted(i["safe"] for i in (item_of(rep).get("items") or [])
                if i.get("source") != "names" and i.get("ok")) == sorted(e["name"] for e in oracle["extras"])
         and all(hashlib.sha256((ATP / e["name"]).read_bytes()).hexdigest() == e["sha256"]
                 for e in oracle["extras"]), [i for i in (item_of(rep).get("items") or []) if i.get("source") != "names"])
    must("附件 --out：落盘字节的 sha256 与 MuPDF 独立取出的逐个相同",
         all(hashlib.sha256((ATP / n).read_bytes()).hexdigest() == exp[rev[n]]["sha256"] for n in got), got)
    must("附件 --out：落盘字节数也与 MuPDF 报的一致（不靠引擎自报）",
         all((ATP / n).stat().st_size == exp[rev[n]]["size"] for n in got),
         [(n, (ATP / n).stat().st_size) for n in got])
    bad = [i for i in (item_of(rep).get("items") or []) if i.get("ok") is False]
    must("附件 --out：ASCII85 那条写出 filter / why，且没被当成空文件落盘",
         len(bad) == 1 and bad[0]["name"] == oracle["badName"]
         and bad[0]["filter"] == "ASCII85Decode" and "只解 FlateDecode" in (bad[0].get("why") or "")
         and not (ATP / oracle["expectSafe"][oracle["badName"]]).exists(), bad)
    must("附件 --out：带 ../ 的文件名被收进输出目录，没有越界写入",
         not (TMP / "逃逸.txt").exists() and not (ROOT / "逃逸.txt").exists()
         and (ATP / oracle["expectSafe"][oracle["escName"]]).exists(), sorted(p.name for p in ATP.iterdir()))

    code, rep, log = run_json("attachments", APR, "--out", ATP)
    must("附件 --out：同名已存在默认拒绝、退出码 1",
         code == 1 and "产物已存在" in first_error(rep), [code, first_error(rep)])
    code, out, err = run_cli("attachments", APR, "--out", ATP, "--force")
    must("附件 --out --force：覆盖成功、退出码 0", code == 0, [code, (out + err)[-200:]])

    ATD = TMP / "att-dry"
    code, rep, log = run_json("attachments", APR, "--out", ATD, "--dry-run")
    planned = (rep or {}).get("planned") or []
    must("附件 --dry-run：算出 5 个产物名与体积、输出目录一个都不建",
         code == 0 and sorted(p["name"] for p in planned) == got and not ATD.exists(), [code, planned, ATD.exists()])
    must("附件 --dry-run：体积与 MuPDF 报的一致",
         all(p["bytes"] == exp[rev[p["name"]]]["size"] for p in planned), planned)

    ATB = TMP / "att-in"
    ATBO = TMP / "att-batch"
    ATB.mkdir(parents=True, exist_ok=True)
    shutil.copy(APR, ATB / "甲.pdf")
    shutil.copy(APR, ATB / "乙.pdf")
    code, rep, log = run_json("attachments", ATB, "--out", ATBO)
    bnames = names(rep)
    must("附件批量：两份 PDF 的附件各加来源前缀、互不覆盖（10 个）",
         code == 0 and len(bnames) == 10
         and all(n.startswith("甲_") or n.startswith("乙_") for n in bnames), [code, bnames, log])
    must("附件批量：每一份的字节都与 MuPDF 独立取出的相同",
         all(hashlib.sha256((ATBO / n).read_bytes()).hexdigest() == exp[rev[n.split("_", 1)[1]]]["sha256"]
             for n in bnames if n.split("_", 1)[1] in rev), bnames)

    code, rep, log = run_json("attachments", ATT / "无附件.pdf")
    must("没有附件的件：退出码 0、count=0、不硬凑条目",
         code == 0 and item_of(rep).get("attachments") == 0 and not (item_of(rep).get("items")),
         [code, item_of(rep)])
    code, out, err = run_cli("attachments", ATT / "无附件.pdf", "--out", TMP / "att-empty")
    must("没有附件的件 --out：退出码 0、0 个产物",
         code == 0 and '"outputs":0' in out.replace(" ", ""), [code, out[-200:]])

    code, rep, log = run_json("attachments", ENC)
    must("附件加密件没给密码：退出码 1、说明要 --password",
         code == 1 and "需要打开密码" in first_error(rep), [code, first_error(rep)])
    code, rep, log = run_json("attachments", ENC, "--password", "open123")
    must("附件加密件给对密码：退出码 0、0 个附件",
         code == 0 and item_of(rep).get("attachments") == 0, [code, item_of(rep)])

    for args, why in [
        (("attachments", APR, "--force"), "attachments 没给 --out 却带 --force"),
        (("attachments", APR, "--dry-run"), "attachments 没给 --out 却带 --dry-run"),
        (("attachments", APR, "--out", ATP, "--pages", "1-2"), "--pages 用在 attachments 上"),
        (("attachments", APR, "--out", ATP, "--name", "x"), "--name 用在 attachments 上"),
    ]:
        code, out, err = run_cli(*args)
        must("参数拦截：" + why + " → 退出码 2", code == 2, [code, (out + err)[:200]])

    must("附件命令只读：源文件 sha256 不变", h_att == hashlib.sha256(APR.read_bytes()).hexdigest(), h_att)

    # P2. 按名字删附件：三处入口一起断，文件字节真回收，留下的附件与正文不变
    def mu_files(path):
        def fix(s):
            try:
                return s.encode("latin1").decode("utf-8")
            except (UnicodeEncodeError, UnicodeDecodeError):
                return s
        with pymupdf.open(str(path)) as d:
            return {fix(n): d.embfile_get(n) for n in d.embfile_names()}

    def mu_has_body(path, needle):
        with pymupdf.open(str(path)) as d:
            for x in range(1, d.xref_length()):
                try:
                    s = d.xref_stream(x)
                except Exception:
                    continue
                if s and needle in s:
                    return True
        return False

    def mu_af(path):
        with pymupdf.open(str(path)) as d:
            return (d.xref_get_key(d.pdf_catalog(), "AF")[0],
                    d.xref_get_key(d[0].xref, "AF")[0],
                    [a.type[0] for a in (d[0].annots() or [])])

    T_BODY = "占位附件内容".encode("utf-8")
    PAF_BODY = "页面级 /AF 关联文件".encode("utf-8")
    AN_BODY = "批注附件：".encode("utf-8")
    ESC_BODY = "越界测试：文件必须落在输出目录里面。".encode("utf-8")
    BIN_BODY = bytes(range(256)) * 64
    orig_texts = page_texts(APR)

    ATR = TMP / "att-remove"
    shutil.rmtree(ATR, ignore_errors=True)
    for d in ("att-case", "att-match", "att-annot", "att-all", "att-remove-dry", "att-remove-empty"):
        shutil.rmtree(TMP / d, ignore_errors=True)
    code, rep, log = run_json("attachments", APR, "--remove", "说明.txt,page-af.txt", "--out", ATR)
    f0 = item_of(rep)
    rp = ATR / "附件样本_附件已删.pdf"
    must("附件删除：退出码 0、按逗号删两个、产物名 _附件已删.pdf",
         code == 0 and f0.get("removedCount") == 2 and names(rep) == ["附件样本_附件已删.pdf"] and rp.exists(),
         [code, f0.get("removedCount"), names(rep), log[-200:]])
    must("附件删除：报告说清删了谁、从哪来（名字树 + /AF）",
         sorted((x["name"], x["sources"][0]) for x in (f0.get("removed") or []))
         == [("page-af.txt", "af"), ("说明.txt", "names")], f0.get("removed"))
    kept_mu = mu_files(rp)
    kept_names = [n for n in exp if n not in ("说明.txt", "page-af.txt", "annot-note.txt")]
    must("附件删除：MuPDF 名字树只剩 3 个，名字与原始夹具一致（批注附件不在名字树里）",
         sorted(kept_mu) == sorted(kept_names), sorted(kept_mu))
    must("附件删除：留下的附件字节 sha256 与 MuPDF 原读数完全一致",
         all(hashlib.sha256(kept_mu[n]).hexdigest() == exp[n]["sha256"] for n in kept_mu),
         [(n, hashlib.sha256(kept_mu[n]).hexdigest(), exp[n]["sha256"]) for n in kept_mu])
    must("附件删除：删掉的两条内容在解压后的所有流里都找不到（不是只摘名字）",
         not mu_has_body(rp, T_BODY) and not mu_has_body(rp, PAF_BODY), [mu_has_body(rp, T_BODY), mu_has_body(rp, PAF_BODY)])
    must("附件删除：页数、每页文字与原件完全一致",
         page_count(rp) == 2 and page_texts(rp) == orig_texts, [page_count(rp), page_texts(rp), orig_texts])
    af_cat, af_p1, atypes = mu_af(rp)
    must("附件删除：目录与第 1 页的 /AF 都清空，批注附件仍在（没误删别的出处）",
         af_cat == "null" and af_p1 == "null" and 17 in atypes, [af_cat, af_p1, atypes])
    must("附件删除：源文件 sha256 不变", h_att == hashlib.sha256(APR.read_bytes()).hexdigest(), h_att)

    code, rep, log = run_json("attachments", APR, "--remove", "说明.txt", "--out", ATR)
    must("附件删除：产物已存在默认拒绝、退出码 1",
         code == 1 and "产物已存在" in first_error(rep), [code, first_error(rep)])
    code, out, err = run_cli("attachments", APR, "--remove", "说明.txt", "--out", ATR, "--force")
    must("附件删除 --force：覆盖成功、退出码 0", code == 0, [code, (out + err)[-200:]])

    ATC = TMP / "att-case"
    code, rep, log = run_json("attachments", APR, "--remove", "数据.BIN", "--out", ATC)
    must("附件删除：名字不分大小写（数据.BIN 命中 数据.bin）",
         code == 0 and item_of(rep).get("removedCount") == 1
         and "数据.bin" not in mu_files(ATC / "附件样本_附件已删.pdf"),
         [code, item_of(rep).get("removed"), sorted(mu_files(ATC / "附件样本_附件已删.pdf"))])

    ATM = TMP / "att-match"
    code, rep, log = run_json("attachments", APR, "--remove", "_.._逃逸.txt", "--out", ATM)
    must("附件删除：用清单里的安全名也能命中带 ../ 的原名",
         code == 0 and item_of(rep).get("removedCount") == 1
         and oracle["escName"] not in mu_files(ATM / "附件样本_附件已删.pdf"),
         [code, item_of(rep).get("removed"), sorted(mu_files(ATM / "附件样本_附件已删.pdf"))])

    ATN = TMP / "att-annot"
    code, rep, log = run_json("attachments", APR, "--remove", "annot-note.txt", "--out", ATN)
    _, _, atypes_n = mu_af(ATN / "附件样本_附件已删.pdf")
    must("附件删除：删批注挂的附件会把 FileAttachment 批注整条摘掉",
         code == 0 and item_of(rep).get("removedCount") == 1 and 17 not in atypes_n, [code, atypes_n])
    must("附件删除：批注附件删了、页面级 /AF 还在（两处互不牵连）",
         mu_af(ATN / "附件样本_附件已删.pdf")[1] != "null" and not mu_has_body(ATN / "附件样本_附件已删.pdf", AN_BODY),
         mu_af(ATN / "附件样本_附件已删.pdf"))

    ATA = TMP / "att-all"
    code, rep, log = run_json("attachments", APR, "--remove-all", "--out", ATA)
    ra = ATA / "附件样本_附件已删.pdf"
    af_cat_a, af_p1_a, atypes_a = mu_af(ra)
    must("附件全删：退出码 0、删 6 个、MuPDF 读到的附件归零",
         code == 0 and item_of(rep).get("removedCount") == 6 and not mu_files(ra), [code, item_of(rep).get("removedCount"), mu_files(ra)])
    must("附件全删：/AF、FileAttachment 批注、四段内容全部消失",
         af_cat_a == "null" and af_p1_a == "null" and 17 not in atypes_a
         and not any(mu_has_body(ra, b) for b in (T_BODY, PAF_BODY, AN_BODY, ESC_BODY, BIN_BODY)),
         [af_cat_a, af_p1_a, atypes_a,
          [mu_has_body(ra, b) for b in (T_BODY, PAF_BODY, AN_BODY, ESC_BODY, BIN_BODY)]])
    must("附件全删：正文 2 页与原件一致、产物体积明显小于原件",
         page_count(ra) == 2 and page_texts(ra) == orig_texts and ra.stat().st_size < APR.stat().st_size,
         [page_count(ra), ra.stat().st_size, APR.stat().st_size])

    ATD2 = TMP / "att-remove-dry"
    code, rep, log = run_json("attachments", APR, "--remove-all", "--out", ATD2, "--dry-run")
    planned2 = (rep or {}).get("planned") or []
    must("附件删除 --dry-run：算出 1 个产物与真实体积、输出目录一个都不建",
         code == 0 and len(planned2) == 1 and planned2[0]["bytes"] == ra.stat().st_size and not ATD2.exists(),
         [code, planned2, ATD2.exists(), ra.stat().st_size])

    code, rep, log = run_json("attachments", APR, "--remove", "不存在.txt", "--out", ATR)
    must("附件删除：名字没对上 → 退出码 1、一个文件都不写",
         code == 1 and "没对上任何附件" in first_error(rep) and (rep or {}).get("outputs") == [],
         [code, first_error(rep)])

    ATE = TMP / "att-remove-empty"
    code, rep, log = run_json("attachments", ATT / "无附件.pdf", "--remove-all", "--out", ATE)
    must("没有附件的件全删：退出码 0、0 个产物、不硬造文件",
         code == 0 and (rep or {}).get("outputs") == [] and not (ATE.exists() and any(ATE.iterdir())),
         [code, (rep or {}).get("outputs"), list(ATE.iterdir()) if ATE.exists() else []])

    code, rep, log = run_json("attachments", ENC, "--remove-all", "--out", ATE)
    must("附件删除加密件没给密码：退出码 1、说明要 --password",
         code == 1 and "需要打开密码" in first_error(rep), [code, first_error(rep)])
    code, rep, log = run_json("attachments", ENC, "--password", "open123", "--remove-all", "--out", ATE)
    must("附件删除加密件给对密码：退出码 0、0 个附件、不写文件",
         code == 0 and item_of(rep).get("attachments") == 0 and (rep or {}).get("outputs") == [],
         [code, item_of(rep), (rep or {}).get("outputs")])

    ATRB = TMP / "att-remove-batch"
    ATRBI = TMP / "att-remove-batch-in"
    shutil.rmtree(ATRBI, ignore_errors=True)
    ATRBI.mkdir(parents=True, exist_ok=True)
    shutil.copy(APR, ATRBI / "甲.pdf")
    shutil.copy(APR, ATRBI / "乙.pdf")
    code, rep, log = run_json("attachments", ATRBI, "--remove", "说明.txt", "--out", ATRB)
    must("附件删除批量：两份各出一个 _附件已删.pdf，互不覆盖",
         code == 0 and sorted(names(rep)) == sorted(["甲_附件已删.pdf", "乙_附件已删.pdf"]), [code, names(rep)])

    for args, why in [
        (("attachments", APR, "--remove", "说明.txt"), "删附件没给 --out"),
        (("attachments", APR, "--remove-all", "--out", ATR, "--remove", "x"), "--remove 和 --remove-all 同时给"),
        (("attachments", APR, "--remove", "  ", "--out", ATR), "--remove 是空白"),
        (("attachments", APR, "--remove", "x", "--out", ATR, "--pages", "1-2"), "--remove 配 --pages"),
        (("split", APR, "--remove", "x", "--out", ATR), "--remove 用在 split 上"),
    ]:
        code, out, err = run_cli(*args)
        must("参数拦截：" + why + " → 退出码 2", code == 2, [code, (out + err)[:200]])

    # Q. 加页码（pagenum）：页码是能取出来的真文字，原词与页面转向一个都没动
    PN = ROOT / "tests" / "pagenum" / "四向.pdf"
    if not PN.exists():
        subprocess.run([sys.executable, str(ROOT / "tests" / "make_pagenum.py")], cwd=str(ROOT), timeout=120)
    h_pn = hashlib.sha256(PN.read_bytes()).hexdigest()
    PNO = TMP / "pn-out"
    code, rep, log = run_json("pagenum", PN, "--out", PNO, "--format", "{n}/{total}")
    must("加页码：退出码 0、产物名 _已加页码.pdf",
         code == 0 and names(rep) == ["四向_已加页码.pdf"], [code, names(rep), log[-200:]])
    it = item_of(rep)
    must("加页码：5 页里画上 4 个、60×40 那页如实跳过",
         it.get("pagenum", {}).get("drawn") == 4 and it.get("pagenum", {}).get("skipped") == 1
         and not it.get("skippedPages") == [], [it.get("pagenum"), it.get("skippedPages")])
    outp = PNO / "四向_已加页码.pdf"
    with pymupdf.open(str(outp)) as d:
        rots = [p.rotation for p in d]
        tx = page_texts(outp)
    must("加页码：页数 / 转向原样保留（0/90/180/270/0）",
         len(tx) == 5 and rots == [0, 90, 180, 270, 0], [len(tx), rots])
    must("加页码：第 1、4 页取出 1/5 与 4/5，原词都在",
         "1/5" in norm(tx[0]) and "ORIGIN-ZERO" in tx[0]
         and "4/5" in norm(tx[3]) and "ORIGIN-TWOSEVENTY" in tx[3], tx)
    must("加页码：放不下的第 5 页不多一个字", tx[4] == "TINY", tx[4])
    must("加页码：源文件 sha256 不变", h_pn == hashlib.sha256(PN.read_bytes()).hexdigest(), h_pn)

    PNO2 = TMP / "pn-fmt"
    code, rep, log = run_json("pagenum", PN, "--out", PNO2,
                              "--format", "Page {n} of {total}", "--start", "5",
                              "--position", "br", "--size", "12", "--margin", "24")
    tx2 = page_texts(PNO2 / "四向_已加页码.pdf")
    must("加页码：前后缀 / 起始号 / 字号 / 边距都生效（Page 5 of 5 … Page 8 of 5）",
         code == 0 and "Page5of5" in norm(tx2[0]) and "Page8of5" in norm(tx2[3]), tx2)
    it2 = item_of(rep)
    must("加页码：报告里的 format / position / size / margin / start 与命令行一致",
         it2.get("pagenum", {}).get("format") == "Page {n} of {total}"
         and it2.get("pagenum", {}).get("position") == "br"
         and it2.get("pagenum", {}).get("size") == 12
         and it2.get("pagenum", {}).get("margin") == 24
         and it2.get("pagenum", {}).get("start") == 5, it2.get("pagenum"))

    PNO3 = TMP / "pn-sub"
    code, rep, log = run_json("pagenum", PN, "--out", PNO3, "--format", "{n}",
                              "--pages", "2,4", "--start", "10")
    tx3 = page_texts(PNO3 / "四向_已加页码.pdf")
    must("加页码 --pages 2,4：只有第 2、4 页多出 10 / 11，其余页原样",
         code == 0 and tx3[0] == "ORIGIN-ZERO" and tx3[2] == "ORIGIN-ONEEIGHTY"
         and tx3[4] == "TINY" and "10" in norm(tx3[1]) and "11" in norm(tx3[3]), tx3)
    must("加页码 --pages：报告里 drawn=2、selected=2",
         item_of(rep).get("pagenum", {}).get("drawn") == 2
         and item_of(rep).get("pagenum", {}).get("selected") == 2 if item_of(rep).get("pagenum") else False,
         item_of(rep).get("pagenum"))

    PND = TMP / "pn-dry"
    code, rep, log = run_json("pagenum", PN, "--out", PND, "--dry-run")
    must("加页码 --dry-run：算出 1 个产物名、页面数对、输出目录一个都不建",
         code == 0 and len((rep or {}).get("planned") or []) == 1
         and (rep or {}).get("planned")[0]["name"] == "四向_已加页码.pdf"
         and not PND.exists(), [code, (rep or {}).get("planned"), PND.exists()])

    code, rep, log = run_json("pagenum", PN, "--out", PNO)
    must("加页码：同名已存在默认拒绝、退出码 1", code == 1 and "产物已存在" in first_error(rep),
         [code, first_error(rep)])
    code, out, err = run_cli("pagenum", PN, "--out", PNO, "--force")
    must("加页码 --force：覆盖成功、退出码 0", code == 0, [code, (out + err)[-200:]])

    for args, why in [
        (("pagenum", PN, "--out", PNO, "--format", "第 {n} 页"), "中文模板"),
        (("pagenum", PN, "--out", PNO, "--format", "Page"), "模板里没有 {n}"),
        (("pagenum", PN, "--out", PNO, "--position", "mm"), "不认识的 --position"),
        (("pagenum", PN, "--out", PNO, "--size", "40"), "字号超出 6～36"),
        (("pagenum", PN, "--out", PNO, "--rows", "2"), "--rows 用在 pagenum 上"),
        (("pagenum", PN, "--out", PNO, "--gap", "5"), "--gap 用在 pagenum 上"),
        (("split", PN, "--out", PNO, "--no-labels"), "--no-labels 用在 split 上"),
        (("pagenum", PN), "pagenum 没给 --out"),
    ]:
        code, out, err = run_cli(*args)
        must("参数拦截：" + why + " → 退出码 2", code == 2, [code, (out + err)[:200]])

    code, rep, log = run_json("pagenum", ENC, "--out", TMP / "pn-enc")
    must("加页码：加密件没给密码 → 退出码 1、说明要 --password",
         code == 1 and "需要打开密码" in first_error(rep), [code, first_error(rep)])

    out = None
    code, out, err = run_cli("pagenum", PN, "--out", TMP / "pn-text")
    must("加页码：普通输出写着「加了 4 个页码」", code == 0 and "加了 4 个页码" in out, (out or "")[-200:])

    # Q2. 页码标签（/PageLabels）：条件写、--no-labels 关掉、报告里带 labels
    PNF = ROOT / "tests" / "pagenum" / "平页.pdf"
    PNL = TMP / "pn-labels"
    code, rep, log = run_json("pagenum", PNF, "--out", PNL, "--format", "{n}", "--start", "7")
    itl = item_of(rep)
    with pymupdf.open(str(PNL / "平页_已加页码.pdf")) as d:
        lab = [p.get_label() for p in d]
        spec = d.get_page_labels()
    must("加页码：整份 + 起始 7 → 真写 /PageLabels（MuPDF 读 7～11）",
         code == 0 and lab == ["7", "8", "9", "10", "11"] and len(spec) == 1, [code, lab, spec])
    must("加页码：报告里 labels.written=true、count=1、首 7 末 11、check.labels.ok",
         itl.get("pagenum", {}).get("labels", {}).get("written") is True
         and itl.get("pagenum", {}).get("labels", {}).get("count") == 1
         and itl.get("pagenum", {}).get("labels", {}).get("first") == "7"
         and itl.get("pagenum", {}).get("labels", {}).get("last") == "11"
         and (itl.get("check") or {}).get("labels", {}).get("ok") is True,
         [itl.get("pagenum", {}).get("labels"), itl.get("check")])

    PNL2 = TMP / "pn-nolabels"
    code, out, err = run_cli("pagenum", PNF, "--out", PNL2, "--format", "{n}", "--start", "7", "--no-labels")
    with pymupdf.open(str(PNL2 / "平页_已加页码.pdf")) as d:
        lab2 = [p.get_label() for p in d]
        spec2 = d.get_page_labels()
    must("加页码 --no-labels：纸面页码照加，/PageLabels 一条不写",
         code == 0 and lab2 == [""] * 5 and not spec2, [code, lab2, spec2])
    must("加页码 --no-labels：命令行说明页码标签没写（按设置）",
         code == 0 and "页码标签没写" in (out or "") and "按设置" in (out or ""), (out or "")[-300:])

    PNL3 = TMP / "pn-partial"
    code, rep, log = run_json("pagenum", PNF, "--out", PNL3, "--format", "{n}", "--start", "7", "--pages", "1-3")
    with pymupdf.open(str(PNL3 / "平页_已加页码.pdf")) as d:
        spec3 = d.get_page_labels()
    must("加页码 --pages：只勾部分页 → 标签不写（免得页码栏只对一半）",
         code == 0 and not spec3
         and item_of(rep).get("pagenum", {}).get("labels", {}).get("written") is False
         and "部分页" in item_of(rep).get("pagenum", {}).get("labels", {}).get("why", ""),
         [spec3, item_of(rep).get("pagenum", {}).get("labels")])

    # R. 转方向（rotate）：只改每页 /Rotate，正文与文字一个字节不动
    PR = ROOT / "tests" / "rotate" / "四向.pdf"
    if not PR.exists():
        subprocess.run([sys.executable, str(ROOT / "tests" / "make_rotate.py")], cwd=str(ROOT), timeout=120)
    h_pr = hashlib.sha256(PR.read_bytes()).hexdigest()
    src_texts = page_texts(PR)
    ROT = TMP / "rot-out"
    code, rep, log = run_json("rotate", PR, "--out", ROT, "--angle", "90")
    must("转方向：退出码 0、产物名 _已旋转.pdf",
         code == 0 and names(rep) == ["四向_已旋转.pdf"], [code, names(rep), log[-200:]])
    rp = ROT / "四向_已旋转.pdf"
    with pymupdf.open(str(rp)) as d:
        rots = [p.rotation for p in d]
        dims = [[round(p.rect.width), round(p.rect.height)] for p in d]
        tx = [p.get_text("text") for p in d]
    must("转方向 --angle 90：每页在原件基础上 +90（0/90/180/270/0 → 90/180/270/0/90）",
         rots == [90, 180, 270, 0, 90], rots)
    must("转方向：显示宽高按转向互换（第 2 页 200×300、第 3 页 300×200）",
         dims == [[200, 300], [300, 200], [200, 300], [300, 200], [300, 200]], dims)
    must("转方向：五页的原词一个没变", [norm(t) for t in tx] == src_texts, [tx, src_texts])
    rit = item_of(rep)
    must("转方向：报告里 angle=90 / mode=add / changed=5 / unchanged=0 / 自查 0 坏页",
         rit.get("rotate", {}).get("angle") == 90 and rit.get("rotate", {}).get("mode") == "add"
         and rit.get("rotate", {}).get("changed") == 5 and rit.get("rotate", {}).get("unchanged") == 0
         and (rit.get("check") or {}).get("rotBad") == 0 and (rit.get("check") or {}).get("contentBad") == 0,
         [rit.get("rotate"), rit.get("check")])

    ROT2 = TMP / "rot-set"
    code, rep, log = run_json("rotate", PR, "--out", ROT2, "--angle", "0", "--mode", "set")
    with pymupdf.open(str(ROT2 / "四向_已旋转.pdf")) as d:
        rots2 = [p.rotation for p in d]
    must("转方向 --mode set --angle 0：全复位成 0（动 3 页、2 页本来就没转）",
         rots2 == [0] * 5 and item_of(rep).get("rotate", {}).get("changed") == 3
         and item_of(rep).get("rotate", {}).get("unchanged") == 2,
         [rots2, item_of(rep).get("rotate")])

    ROT3 = TMP / "rot-sel"
    code, rep, log = run_json("rotate", PR, "--out", ROT3, "--angle", "90", "--pages", "1,3")
    with pymupdf.open(str(ROT3 / "四向_已旋转.pdf")) as d:
        rots3 = [p.rotation for p in d]
    must("转方向 --pages 1,3：只改这两页（90 / 270），其余页原样",
         rots3 == [90, 90, 270, 270, 0] and item_of(rep).get("rotate", {}).get("changed") == 2, rots3)
    must("转方向：报告的 pages 逐页记了转前 / 转后",
         [(p.get("page"), p.get("before"), p.get("after"))
          for p in (item_of(rep).get("rotate", {}).get("pages") or [])] == [(1, 0, 90), (3, 180, 270)],
         item_of(rep).get("rotate", {}).get("pages"))

    ROT4 = TMP / "rot-neg"
    code, rep, log = run_json("rotate", PR, "--out", ROT4, "--angle", "-90")
    with pymupdf.open(str(ROT4 / "四向_已旋转.pdf")) as d:
        rots4 = [p.rotation for p in d]
    must("转方向 --angle -90：归一到 270 再转（→ 270/0/90/180/270）",
         rots4 == [270, 0, 90, 180, 270] and item_of(rep).get("rotate", {}).get("angle") == 270, rots4)
    must("转方向：源文件 sha256 不变", h_pr == hashlib.sha256(PR.read_bytes()).hexdigest(), h_pr)

    ROTD = TMP / "rot-dry"
    code, rep, log = run_json("rotate", PR, "--out", ROTD, "--angle", "90", "--dry-run")
    must("转方向 --dry-run：算出 1 个产物名、不建目录、不落盘",
         code == 0 and len((rep or {}).get("planned") or []) == 1
         and (rep or {}).get("planned")[0]["name"] == "四向_已旋转.pdf" and not ROTD.exists(),
         [code, (rep or {}).get("planned"), ROTD.exists()])

    code, rep, log = run_json("rotate", PR, "--out", ROT, "--angle", "90")
    must("转方向：同名已存在默认拒绝、退出码 1", code == 1 and "产物已存在" in first_error(rep),
         [code, first_error(rep)])
    code, out, err = run_cli("rotate", PR, "--out", ROT, "--angle", "90", "--force")
    must("转方向 --force：覆盖成功、退出码 0", code == 0, [code, (out + err)[-200:]])

    code, rep, log = run_json("rotate", PR, "--out", TMP / "rot-noop",
                              "--angle", "90", "--mode", "set", "--pages", "2")
    must("转方向：选中的页本来就是这个方向 → 退出码 1、如实说没可改的",
         code == 1 and "本来就是这个方向" in first_error(rep), [code, first_error(rep)])

    for args, why in [
        (("rotate", PR, "--out", ROT), "没给 --angle"),
        (("rotate", PR, "--out", ROT, "--angle", "45"), "角度不是 90 的整数倍"),
        (("rotate", PR, "--out", ROT, "--angle", "0"), "add 方式转 0°"),
        (("rotate", PR, "--out", ROT, "--angle", "90", "--mode", "zz"), "不认识的 --mode"),
        (("rotate", PR, "--out", ROT, "--angle", "90", "--format", "{n}"), "--format 用在 rotate 上"),
        (("rotate", PR, "--out", ROT, "--angle", "90", "--no-labels"), "--no-labels 用在 rotate 上"),
        (("rotate", PR, "--angle", "90"), "rotate 没给 --out"),
    ]:
        code, out, err = run_cli(*args)
        must("参数拦截：" + why + " → 退出码 2", code == 2, [code, (out + err)[:200]])

    code, rep, log = run_json("rotate", ENC, "--out", TMP / "rot-enc", "--angle", "90")
    must("转方向：加密件没给密码 → 退出码 1、说明要 --password",
         code == 1 and "需要打开密码" in first_error(rep), [code, first_error(rep)])

    out = None
    code, out, err = run_cli("rotate", PR, "--out", TMP / "rot-text", "--angle", "180")
    must("转方向：普通输出写着「转了 5 页」并写明怎么转的",
         code == 0 and "转了 5 页" in out and "再转 180°" in out, (out or "")[-200:])

    # S. 压平表单（flatten）：值烘进纸面、控件删掉；签名 / XFA / 待重绘的件拒绝
    FLAT = ROOT / "tests" / "flat"
    PF = FLAT / "可压平.pdf"
    if not PF.exists():
        subprocess.run([sys.executable, str(ROOT / "tests" / "make_flat.py")], cwd=str(ROOT), timeout=120)
    h_pf = hashlib.sha256(PF.read_bytes()).hexdigest()
    FL = TMP / "flat"
    code, rep, log = run_json("flatten", PF, "--out", FL)
    must("压平表单：退出码 0、产物名 _表单已压平.pdf",
         code == 0 and names(rep) == ["可压平_表单已压平.pdf"], [code, names(rep), log[-200:]])
    fp = FL / "可压平_表单已压平.pdf"
    with pymupdf.open(str(fp)) as d:
        f_count = d.page_count
        f_widgets = sum(len(list(p.widgets())) for p in d)
        f_annots = sum(len(p.annot_xrefs()) for p in d)
        f_acro = d.xref_get_key(d.pdf_catalog(), "AcroForm")[0]
        f_text = norm("".join(p.get_text() for p in d))
    must("压平表单产物：2 页、控件 0、批注 0、AcroForm 已删",
         f_count == 2 and f_widgets == 0 and f_annots == 0 and f_acro == "null",
         [f_count, f_widgets, f_annots, f_acro])
    must("压平表单产物：正文里还抽得出所有填写值",
         all(s in f_text for s in ("占位甲", "占位第一行", "上海", "占位市", "跑步", "下棋")), f_text[:200])
    fit = item_of(rep)
    must("压平表单：报告 9 个控件、drawn=9、自查通过、回收了对象",
         fit.get("flatten", {}).get("total") == 9 and fit.get("flatten", {}).get("drawn") == 9
         and (fit.get("check") or {}).get("ok") is True
         and (fit.get("flatten", {}).get("purged") or 0) > 0,
         [fit.get("flatten"), fit.get("check")])
    must("压平表单：源文件 sha256 不变", h_pf == hashlib.sha256(PF.read_bytes()).hexdigest(), h_pf)

    FLD = TMP / "flat-dry"
    code, rep, log = run_json("flatten", PF, "--out", FLD, "--dry-run")
    must("压平表单 --dry-run：算出 1 个产物名、不建目录、不落盘",
         code == 0 and len((rep or {}).get("planned") or []) == 1
         and (rep or {}).get("planned")[0]["name"] == "可压平_表单已压平.pdf" and not FLD.exists(),
         [code, (rep or {}).get("planned"), FLD.exists()])

    for fname, why in [("带签名.pdf", "有签名字段"), ("要重绘的.pdf", "NeedAppearances"),
                       ("缺外观的控件.pdf", "控件缺外观流"),
                       ("../form/问卷带XFA.pdf", "带 XFA")]:
        code, rep, log = run_json("flatten", FLAT / fname, "--out", TMP / "flat-no")
        must("压平表单拒绝：" + why + " → 退出码 1、理由写在报告里",
             code == 1 and first_error(rep), [code, first_error(rep)])

    code, rep, log = run_json("flatten", ROOT / "tests" / "form" / "无表单.pdf", "--out", TMP / "flat-none")
    must("压平表单：没有表单字段的件 → 退出码 0、不产文件、如实说明",
         code == 0 and not names(rep)
         and "没有表单字段" in ((rep or {}).get("files", [{}])[0].get("skipped") or ""),
         [code, names(rep), (rep or {}).get("files")])

    code, rep, log = run_json("flatten", fp, "--out", TMP / "flat-twice")
    must("压平表单：产物再压一次 → 退出码 0、不产文件（不会多出空副本）",
         code == 0 and not names(rep), [code, names(rep)])

    code, rep, log = run_json("flatten", PF, "--out", FL)
    must("压平表单：同名已存在默认拒绝、退出码 1", code == 1 and "产物已存在" in first_error(rep),
         [code, first_error(rep)])
    code, out, err = run_cli("flatten", PF, "--out", FL, "--force")
    must("压平表单 --force：覆盖成功、退出码 0", code == 0, [code, (out + err)[-200:]])

    for args, why in [
        (("flatten", PF, "--out", FL, "--pages", "1"), "--pages 用在 flatten 上"),
        (("flatten", PF, "--out", FL, "--angle", "90"), "--angle 用在 flatten 上"),
        (("flatten", PF), "flatten 没给 --out"),
    ]:
        code, out, err = run_cli(*args)
        must("参数拦截：" + why + " → 退出码 2", code == 2, [code, (out + err)[:200]])

    code, rep, log = run_json("flatten", ENC, "--out", TMP / "flat-enc")
    must("压平表单：加密件没给密码 → 退出码 1、说明要 --password",
         code == 1 and "需要打开密码" in first_error(rep), [code, first_error(rep)])

    # T. 表单字段（form）：默认只读列清单；--set 填值后另存，再用 MuPDF 反查值与控件
    FORMD = ROOT / "tests" / "form"
    FQ = FORMD / "问卷.pdf"
    FQX = FORMD / "问卷带XFA.pdf"
    FN = FORMD / "无表单.pdf"
    if not FQ.exists():
        subprocess.run([sys.executable, str(ROOT / "tests" / "make_form.py")], cwd=str(ROOT), timeout=120)
    h_fq = hashlib.sha256(FQ.read_bytes()).hexdigest()
    code, rep, log = run_json("form", FQ)
    fm = item_of(rep).get("form") or {}
    fnames = [f.get("name") for f in fm.get("fields") or []]
    must("表单清单：11 条字段、分类数对、只读字段被标出",
         code == 0 and fm.get("total") == 11
         and fm.get("counts") == {"text": 5, "button": 3, "choice": 2, "sig": 1, "other": 0}
         and "占位姓名" in fnames and "占位签名" in fnames
         and any(f.get("name") == "占位编号" and f.get("readOnly") for f in fm["fields"]),
         [code, fm.get("total"), fm.get("counts"), fnames])
    must("表单清单：值 / 页码 / 类型与原件一致（文本、单选、下拉、第 2 页地址）",
         any(f.get("name") == "占位姓名" and f.get("value") == "占位甲" and f.get("type") == "文本" and f.get("page") == 1
             for f in fm["fields"])
         and any(f.get("name") == "占位性别" and f.get("value") == "男" for f in fm["fields"])
         and any(f.get("name") == "占位城市" and f.get("value") == "上海"
                 and f.get("options") == ["北京", "上海", "深圳"] for f in fm["fields"])
         and any(f.get("name") == "占位地址.市" and f.get("page") == 2 for f in fm["fields"]),
         fm["fields"])
    code, rep, log = run_json("form", FN)
    must("表单清单：没有表单的件 → 退出码 0、hasForm=false、如实说明",
         code == 0 and (item_of(rep).get("form") or {}).get("hasForm") is False
         and "没有表单字段" in (item_of(rep).get("skipped") or ""),
         [code, item_of(rep)])
    code, rep, log = run_json("form", FQX)
    must("表单清单：带 XFA 副本的件如实标出", code == 0 and (item_of(rep).get("form") or {}).get("xfa") is True,
         [code, item_of(rep).get("form")])
    must("表单清单：源文件 sha256 不变", h_fq == hashlib.sha256(FQ.read_bytes()).hexdigest(), h_fq)

    FF = TMP / "form"
    code, rep, log = run_json("form", FQ, "--set", "占位姓名=占位乙", "--set", "占位城市=深圳",
                              "--set", "占位同意=是", "--set", "占位性别=女",
                              "--set", "占位爱好=读书,下棋", "--out", FF)
    fit = item_of(rep)
    must("表单填值：四类字段一次写成功、产物名 _已填表.pdf",
         code == 0 and names(rep) == ["问卷_已填表.pdf"], [code, names(rep), log[-400:]])
    fp = FF / "问卷_已填表.pdf"
    fvals, fmulti, ftext = {}, None, ""
    with pymupdf.open(str(fp)) as d:
        f_pages = d.page_count
        f_widgets = [(w.field_name, w.field_value) for p in d for w in p.widgets()]
        ftext = norm("".join(p.get_text() for p in d))
        for p in d:
            for w in p.widgets():
                if w.field_name == "占位爱好":
                    px = int(d.xref_get_key(w.xref, "Parent")[1].split()[0])
                    fmulti = d.xref_get_key(px, "V")[1]
    for nm, vv in f_widgets:
        if nm not in fvals or vv != "Off":
            fvals[nm] = vv
    must("表单产物：页数与控件数不变、正文没重排",
         f_pages == 2 and len(f_widgets) == 11 and "占位问卷" in ftext and "占位问卷第二页" in ftext,
         [f_pages, len(f_widgets), ftext[:120]])
    must("表单产物：MuPDF 读回文本 / 下拉 / 单选 / 勾选",
         fvals.get("占位姓名") == "占位乙" and fvals.get("占位城市") == "深圳"
         and fvals.get("占位性别") == "女" and fvals.get("占位同意") not in ("", "Off"),
         fvals)
    must("表单产物：多选列表 /V 是数组、两个选中项都在（MuPDF 的 field_value 不解析数组，改读原始 /V）",
         fmulti is not None and fmulti.startswith("[") and "8BFB4E66" in fmulti.upper()
         and "4E0B68CB" in fmulti.upper(), fmulti)
    must("表单填值：报告 changed=6、自查 left=0、needAfter=true（外观没重画）",
         (fit.get("fill") or {}).get("changed") == 6
         and ((fit.get("fill") or {}).get("verify") or {}).get("left") == 0
         and (fit.get("fill") or {}).get("needAfter") is True,
         fit.get("fill"))
    code, out, err = run_cli("form", FQ, "--set", "占位姓名=占位乙", "--out", TMP / "form-log")
    must("表单填值：人话行写明「外观没重画、压平会拒绝」",
         code == 0 and "外观没重画" in out and "压平会拒绝" in out, (out + err)[-400:])
    must("表单填值：源文件 sha256 不变", h_fq == hashlib.sha256(FQ.read_bytes()).hexdigest(), h_fq)

    # 填值产物带着 NeedAppearances：拿它去压平必须当场拒绝（两条命令不是随便串起来的）
    code, rep, log = run_json("flatten", fp, "--out", TMP / "form-flat")
    must("填值产物 → 压平：当场面带 NeedAppearances 拒绝、退出码 1、不出文件",
         code == 1 and not names(rep) and "NeedAppearances" in first_error(rep)
         and not (TMP / "form-flat" / "问卷_已填表_表单已压平.pdf").exists(),
         [code, names(rep), first_error(rep)])

    code, rep, log = run_json("form", FQ, "--set", "占位姓名=占位甲", "--out", TMP / "form-same")
    must("表单填值：值和原来一样 → 退出码 0、不产文件、说明「值没变」",
         code == 0 and not names(rep) and "值没变" in (item_of(rep).get("skipped") or ""),
         [code, names(rep), item_of(rep)])

    for args, why, needle in [
        (("form", FQ, "--set", "没有这个字段=1", "--out", TMP / "form-bad"), "字段名找不到", "找不到"),
        (("form", FQ, "--set", "占位编号=SN-0002", "--out", TMP / "form-bad"), "只读字段", "只读"),
        (("form", FQ, "--set", "占位性别=不男不女", "--out", TMP / "form-bad"), "单选状态不存在", "只能填这些状态之一"),
        (("form", FQ, "--set", "占位签名=x", "--out", TMP / "form-bad"), "签名字段", "签名"),
        (("form", FN, "--set", "占位姓名=乙", "--out", TMP / "form-bad"), "没有表单的件", "没有表单字段"),
    ]:
        code, rep, log = run_json(*args)
        must("表单拒绝：" + why + " → 退出码 1、不产文件、理由写清楚",
             code == 1 and not names(rep) and needle in first_error(rep),
             [code, names(rep), first_error(rep)])

    code, rep, log = run_json("form", FQ, "--set", "占位姓名=占位乙", "--out", FF)
    must("表单填值：同名产物默认拒绝、退出码 1", code == 1 and "产物已存在" in first_error(rep),
         [code, first_error(rep)])
    code, out, err = run_cli("form", FQ, "--set", "占位姓名=占位乙", "--out", FF, "--force")
    must("表单填值 --force：覆盖成功、退出码 0", code == 0, [code, (out + err)[-200:]])

    FD = TMP / "form-dry"
    code, rep, log = run_json("form", FQ, "--set", "占位姓名=占位乙", "--out", FD, "--dry-run")
    must("表单填值 --dry-run：算出产物名与体积、不建目录、不落盘",
         code == 0 and [p.get("name") for p in (rep or {}).get("planned") or []] == ["问卷_已填表.pdf"]
         and ((rep or {}).get("planned") or [{}])[0].get("bytes", 0) > 0 and not FD.exists(),
         [code, (rep or {}).get("planned"), FD.exists()])

    for args, why in [
        (("form", FQ, "--set", "占位姓名"), "--set 没写等号"),
        (("form", FQ, "--set", "占位姓名=乙"), "填值时没给 --out"),
        (("form", FQ, "--out", TMP / "form-x"), "只列清单却给了 --out"),
        (("form", FQ, "--dry-run"), "只列清单却给了 --dry-run"),
        (("form", FQ, "--drop-xfa"), "只列清单却给了 --drop-xfa"),
        (("form", FQ, "--set", "占位姓名=a", "--set", "占位姓名=b", "--out", TMP / "form-x"), "同一个字段写了两次"),
        (("check", FQ, "--set", "占位姓名=乙"), "--set 用在 check 上"),
    ]:
        code, out, err = run_cli(*args)
        must("参数拦截：" + why + " → 退出码 2", code == 2, [code, (out + err)[:250]])

    code, rep, log = run_json("form", ENC, "--set", "占位姓名=乙", "--out", TMP / "form-enc")
    must("表单：加密件没给密码 → 退出码 1、说明要 --password",
         code == 1 and "需要打开密码" in first_error(rep), [code, first_error(rep)])

    ok = not fails
    REPORT.write_text(json.dumps({"ok": ok, "cases": len(cases), "failed": fails},
                                 ensure_ascii=False, indent=2), encoding="utf-8")
    print("CLI_TEST " + json.dumps({"ok": ok, "cases": len(cases), "failed": fails}, ensure_ascii=False))
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
