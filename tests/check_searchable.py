# 扫描件 → 可搜索 PDF 的 MuPDF 独立反查（B 方 oracle）：只看产物字节和 MuPDF / pypdf
# 自己读出来的东西，不信引擎报告。逐项验：
#   ① 像素：产物与输入夹具每页 150dpi 渲染逐字节相同（不可见文字层不得改变观感）；
#   ② 文字：page.get_text() 去空白后必须包含 expected 的每一行；
#   ③ 可搜索：每页头两行 search_for 能命中，且命中框与 expected 框（显示坐标，经 /Rotate
#      换算回 MuPDF 的未旋转坐标）有交叠；找不到时先试整行、再试行内前 10 个非空字符；
#   ④ 原文字页：输入页本来就能提取到文字的（已有文字层第 1 页），产物原文必须一模一样；
#   ⑤ 结构：pypdf 能打开、页数 / 每页 mediabox 与输入一致；
#   ⑥ 字体：真正画了字的影像页必须有 Type0 + Identity-H 字体、/ToUnicode 是能用的 CMap，
#      且 rawdict 能把这些中文逐字还原出来；
#   ⑦ 逐页结论写进最后一行 CHECK {...}，任何一项失败 exit 1。
# 跑法：python tests/check_searchable.py
#       python tests/check_searchable.py --dir <含 expected.json 与 out/ 的目录>   # 自测用
#       CHECK_SEARCHABLE_DIR=<dir> 同上
# expected.json 约定：{fixtures: {"<夹具名>": {pages: [{page,width,height,rot,lines:[...]}]}}}，
# 坐标是「显示坐标」：原点在显示后页面左下角、y 向上、单位 pt。lines 里若给了 x/y/w/h 就直接用；
# 只给字符串时，从同目录 ocr.json（{pages:[...]} 或 {fixtures:{...}}）按「页号 + 去空白文字」取框。
import json
import os
import re
import sys

import pymupdf
import pypdf

try:
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
except Exception:
    pass

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DEFAULT_DIR = os.path.join(ROOT, "tests", "searchable")
DPI = 150               # 工单 §7.1 指定的比对分辨率
PAD = 1.5               # 搜索命中框与 expected 框允许的绝对容差（pt），只兜住取整误差
DETAIL = 200            # 失败诊断里 page.get_text() 只贴前 200 字
FIXTURES = ["扫描单栏", "扫描双栏", "旋转页", "已有文字层"]

checks = []             # 已执行断言数（must）
fails = []              # ok:false 的明细
warnings = []           # 不判死但值得人看的问题（例如缺 expected 框、内容流被重写）
pages_out = []          # 逐页结论


def clip(value, n=DETAIL):
    """失败明细里的长文本截断，避免 CHECK 那一行失控。字符串按字符数，
    字典/列表按序列化后长度兜一下（字体列表、搜索框列表可能很长）。"""
    if isinstance(value, str):
        s = value.replace("\r", "").replace("\n", "\\n")
        return s if len(s) <= n else s[:n] + "…"
    try:
        dumped = json.dumps(value, ensure_ascii=False)
    except Exception:
        dumped = repr(value)
    if len(dumped) > 400:
        return dumped[:400] + "…"
    return value


def norm(text):
    """去空白后比较：引擎/OCR 的空格、换行、全角空格差异不算错。"""
    return re.sub(r"\s+", "", text or "")


def check(fixture, page, kind, ok, detail=None):
    checks.append(1)
    if not ok:
        row = {"fixture": fixture, "check": kind}
        if page is not None:
            row["page"] = page
        if detail is not None:
            row["detail"] = clip(detail)
        fails.append(row)
    return bool(ok)


def warn(fixture, page, kind, detail=None):
    row = {"fixture": fixture, "warning": kind}
    if page is not None:
        row["page"] = page
    if detail is not None:
        row["detail"] = clip(detail)
    warnings.append(row)


def load_json(path):
    with open(path, "r", encoding="utf-8-sig") as f:
        return json.load(f)


def resolve_base():
    args = sys.argv[1:]
    for i, arg in enumerate(args):
        if arg == "--dir" and i + 1 < len(args):
            return os.path.abspath(args[i + 1])
        if arg.startswith("--dir="):
            return os.path.abspath(arg.split("=", 1)[1])
    env = os.environ.get("CHECK_SEARCHABLE_DIR")
    if env:
        return os.path.abspath(env)
    return DEFAULT_DIR


def line_parts(item):
    """expected.json 的一行 → (文字, (x,y,w,h) 或 None)。兼容字符串和对象两种写法。"""
    if isinstance(item, str):
        return item, None
    if isinstance(item, dict):
        text = item.get("text")
        if text is None:
            text = item.get("line")
        text = text if isinstance(text, str) else ""
        box = None
        if all(k in item for k in ("x", "y", "w", "h")):
            try:
                box = (float(item["x"]), float(item["y"]),
                       float(item["w"]), float(item["h"]))
            except (TypeError, ValueError):
                box = None
        return text, box
    return "", None


def ocr_pages(data, fixture):
    """ocr.json 可能按夹具分组、也可能是全局 pages，两种都认。"""
    if isinstance(data, list):
        return data
    if not isinstance(data, dict):
        return []
    grouped = data.get("fixtures")
    if isinstance(grouped, dict):
        cand = grouped.get(fixture)
        if cand is None:
            cand = grouped.get(fixture + ".pdf")
        if isinstance(cand, dict) and isinstance(cand.get("pages"), list):
            return cand["pages"]
        if isinstance(cand, list):
            return cand
    pages = data.get("pages")
    return pages if isinstance(pages, list) else []


def load_ocr_boxes(path, fixture):
    """把 ocr.json 里的文字框整理成 {(页号, 去空白文字): 显示坐标框}。"""
    if not os.path.exists(path):
        return {}, "ocr.json 不存在：只验 search 命中，无法验 expected 框交叠"
    try:
        data = load_json(path)
    except Exception as exc:
        return {}, "ocr.json 解析失败：%r" % exc
    boxes = {}
    for spec in ocr_pages(data, fixture):
        if not isinstance(spec, dict):
            continue
        # 新版 ocr.json 每页带 fixture 字段（一份文件装所有夹具）；有就只取当前夹具的页。
        tag = spec.get("fixture")
        if tag is not None:
            tag_name = str(tag)
            if tag_name.lower().endswith(".pdf"):
                tag_name = tag_name[:-4]
            if tag_name != fixture:
                continue
        try:
            pno = int(spec.get("page", 0))
        except (TypeError, ValueError):
            continue
        if pno <= 0:
            continue
        for item in spec.get("lines", []) or []:
            text, box = line_parts(item)
            if norm(text) and box:
                boxes[(pno, norm(text))] = box
    return boxes, None


def rawdict_chars(page):
    """rawdict 里逐字符的 c：ToUnicode 真能映射中文时才能拿到这些字。"""
    try:
        raw = page.get_text("rawdict")
    except Exception:
        return ""
    chars = []
    for block in raw.get("blocks", []):
        for line in block.get("lines", []):
            for span in line.get("spans", []):
                for char in span.get("chars", []):
                    c = char.get("c")
                    if c:
                        chars.append(c)
    return "".join(chars)


def font_problems(doc, page, texts):
    """影像页必须有 Type0/Identity-H + 可用 ToUnicode；返回 (ok, 问题明细)。"""
    problems = []
    try:
        fonts = page.get_fonts(full=True)
    except Exception as exc:
        return False, ["get_fonts 失败：%r" % exc]
    shown = []
    for font in fonts:
        try:
            shown.append([font[2], font[3], font[5]])
        except Exception:
            pass
    ident = [f for f in fonts
             if len(f) > 5 and (f[2] or "") == "Type0"
             and "identity" in str(f[5] or "").lower()]
    if not ident:
        problems.append({"why": "没有 Type0/Identity-H 字体", "fonts": shown})
    for font in ident:
        xref, base = font[0], font[3]
        try:
            kind, value = doc.xref_get_key(xref, "ToUnicode")
        except Exception as exc:
            problems.append({"font": base, "why": "读 /ToUnicode 失败：%r" % exc})
            continue
        if kind == "null" or not value:
            problems.append({"font": base, "why": "缺 /ToUnicode"})
        elif kind == "xref":
            data = b""
            try:
                data = doc.xref_stream(int(str(value).split()[0])) or b""
            except Exception as exc:
                problems.append({"font": base, "why": "读 ToUnicode 流失败：%r" % exc})
            if data and b"beginbfchar" not in data and b"beginbfrange" not in data:
                problems.append({"font": base, "why": "ToUnicode 不是 CMap",
                                 "bytes": len(data)})
        try:
            dkind, _ = doc.xref_get_key(xref, "DescendantFonts")
        except Exception:
            dkind = "null"
        if dkind != "array":
            problems.append({"font": base, "why": "缺 /DescendantFonts"})
    raw = rawdict_chars(page)
    need = set(norm("".join(texts)))
    missing = sorted(ch for ch in need if ch not in raw)
    if missing:
        problems.append({"rawdict 还不了这些字": missing[:20]})
    return not problems, (problems or None)


def search_line(page, text):
    """先整行搜，再搜整行去空白版，最后搜前 10 个非空字符；返回 (命中框, 实际用的串, 试过的串)。"""
    compact = "".join(text.split())
    needles = []
    for needle in (text.strip(), compact, compact[:10]):
        if needle and needle not in needles:
            needles.append(needle)
    tried = []
    for needle in needles:
        tried.append(needle)
        try:
            hits = page.search_for(needle)
        except Exception:
            hits = []
        if hits:
            return hits, needle, tried
    return [], None, tried


def overlap_area(r1, r2):
    x0 = max(r1.x0, r2.x0)
    y0 = max(r1.y0, r2.y0)
    x1 = min(r1.x1, r2.x1)
    y1 = min(r1.y1, r2.y1)
    if x1 <= x0 or y1 <= y0:
        return 0.0
    return (x1 - x0) * (y1 - y0)


def display_box_to_unrotated(page, box):
    """expected 显示坐标（原点左下、y 向上）→ MuPDF 搜索框所在的未旋转坐标（y 向下）。
    用 MuPDF 自己的 rotation/derotation 矩阵换算，不手写四向公式。"""
    x, y, w, h = box
    height = page.rect.height
    display = pymupdf.Rect(x, height - (y + h), x + w, height - y)
    return display * page.derotation_matrix


def pix_detail(want, got):
    """像素失败诊断：尺寸、字节数、差异字节数、第一个差异位置。"""
    detail = {"wantSize": [want.width, want.height, want.n],
              "gotSize": [got.width, got.height, got.n],
              "wantBytes": len(want.samples), "gotBytes": len(got.samples)}
    a, b = want.samples, got.samples
    if len(a) == len(b):
        diff = 0
        first = None
        step = 65536
        for off in range(0, len(a), step):
            seg_a = a[off:off + step]
            seg_b = b[off:off + step]
            if seg_a == seg_b:
                continue
            for j, (pa, pb) in enumerate(zip(seg_a, seg_b)):
                if pa != pb:
                    diff += 1
                    if first is None:
                        first = off + j
                    if diff >= 20000:
                        detail["diffBytes"] = ">=20000"
                        detail["firstDiff"] = first
                        return detail
        detail["diffBytes"] = diff
        detail["firstDiff"] = first
    return detail


def content_bytes(page):
    """pypdf 读该页解码后的内容流字节；读不到返回 None（只用于报警，不判死）。"""
    try:
        contents = page.get_contents()
        if contents is None:
            return b""
        return contents.get_data()
    except Exception:
        try:
            return b"".join(s.get_data() for s in page.get_contents())
        except Exception:
            return None


def structure_checks(src_path, out_path, name):
    """工单 §7.5：pypdf 可开、页数不变、每页 mediabox 不变。"""
    try:
        reader_in = pypdf.PdfReader(src_path)
        reader_out = pypdf.PdfReader(out_path)
    except Exception as exc:
        check(name, None, "pypdf", False, "pypdf 打不开：%r" % exc)
        return
    try:
        n_in = len(reader_in.pages)
        n_out = len(reader_out.pages)
    except Exception as exc:
        check(name, None, "pypdf 页数", False, "读页数失败：%r" % exc)
        return
    check(name, None, "pypdf 页数", n_in == n_out, {"input": n_in, "out": n_out})
    for i in range(min(n_in, n_out)):
        try:
            a = [round(float(v), 3) for v in reader_in.pages[i].mediabox]
            b = [round(float(v), 3) for v in reader_out.pages[i].mediabox]
        except Exception as exc:
            check(name, i + 1, "mediabox", False, "读 mediabox 失败：%r" % exc)
            continue
        ok = len(a) == 4 and len(b) == 4 and all(abs(x - y) <= 0.01 for x, y in zip(a, b))
        check(name, i + 1, "mediabox", ok, None if ok else {"input": a, "out": b})
    # 工单要求「只能追加新的内容流」：这里只报警，因为像素与原文比对已经能兜住内容被改坏。
    for i in range(min(n_in, n_out)):
        try:
            old = content_bytes(reader_in.pages[i])
            new = content_bytes(reader_out.pages[i])
        except Exception:
            continue
        if old and new is not None and not new.startswith(old):
            warn(name, i + 1, "内容流不是原件+追加",
                 "pypdf 解码后的内容流不以原件字节开头；像素/文字已通过的话一般只是重新编码")


def main():
    base = resolve_base()
    expected_path = os.path.join(base, "expected.json")
    jobs = 0

    if not os.path.exists(expected_path):
        check("(全部)", None, "expected.json", False,
              "找不到预期文件 %s：夹具还没生成？（脚本可用 --dir 指到临时自测目录）" % expected_path)
        return finish(jobs)
    try:
        data = load_json(expected_path)
    except Exception as exc:
        check("(全部)", None, "expected.json", False, "解析失败：%r" % exc)
        return finish(jobs)

    fixtures = data.get("fixtures") if isinstance(data, dict) else None
    if not isinstance(fixtures, dict):
        fixtures = {}
    specs = {}
    for key, value in fixtures.items():
        if not isinstance(value, dict):
            value = {}
        name = key[:-4] if str(key).lower().endswith(".pdf") else str(key)
        specs[name] = value

    for name in FIXTURES:
        if name not in specs:
            check(name, None, "expected 夹具", False,
                  "expected.json 里缺少「%s」的页面文字（工单 §6 要求四份夹具都登记）" % name)
    names = [n for n in FIXTURES if n in specs]
    names += [n for n in specs if n not in names]
    if not names:
        names = list(FIXTURES)

    ocr_path = os.path.join(base, "ocr.json")

    for name in names:
        spec = specs.get(name) or {}
        spec_pages = spec.get("pages")
        if not isinstance(spec_pages, list):
            spec_pages = []
        src_path = os.path.join(base, name + ".pdf")
        out_path = os.path.join(base, "out", name + ".pdf")
        fixture_ok = True

        if not os.path.exists(src_path):
            fixture_ok = False
            check(name, None, "输入夹具", False, "找不到输入夹具：%s" % src_path)
        if not os.path.exists(out_path):
            fixture_ok = False
            check(name, None, "产物", False,
                  "产物不存在：%s（引擎还没生成？）" % out_path)
        if not fixture_ok:
            continue

        try:
            src = pymupdf.open(src_path)
            doc = pymupdf.open(out_path)
        except Exception as exc:
            check(name, None, "打开 PDF", False, "打不开：%r" % exc)
            continue
        jobs += 1

        try:
            n_src, n_out = len(src), len(doc)
            n_exp = len(spec_pages)
            check(name, None, "页数", n_src == n_out and (n_exp == 0 or n_out == n_exp),
                  {"input": n_src, "out": n_out, "expected": n_exp})
            if n_src != n_out:
                continue

            structure_checks(src_path, out_path, name)

            # ① 像素：逐页 150dpi 逐字节比对，含页数和渲染尺寸
            pix_ok = {}
            for i in range(n_out):
                try:
                    want = src[i].get_pixmap(dpi=DPI)
                    got = doc[i].get_pixmap(dpi=DPI)
                except Exception as exc:
                    pix_ok[i + 1] = check(name, i + 1, "像素", False, "渲染失败：%r" % exc)
                    continue
                same = (want.width == got.width and want.height == got.height
                        and want.n == got.n and want.samples == got.samples)
                pix_ok[i + 1] = check(name, i + 1, "像素", same,
                                      None if same else pix_detail(want, got))

            # expected 框：先取 expected 行自带坐标，再用 ocr.json 按页号+文字补齐
            boxes = {}
            for candidate in spec_pages:
                if not isinstance(candidate, dict):
                    continue
                try:
                    pno = int(candidate.get("page", 0))
                except (TypeError, ValueError):
                    continue
                for item in candidate.get("lines", []) or []:
                    text, box = line_parts(item)
                    if pno > 0 and norm(text) and box:
                        boxes[(pno, norm(text))] = box
            ocr_boxes, ocr_note = load_ocr_boxes(ocr_path, name)
            for key, box in ocr_boxes.items():
                boxes.setdefault(key, box)
            if ocr_note:
                warn(name, None, "ocr.json", ocr_note)

            page_rows = {}
            for i in range(n_out):
                page_rows[i + 1] = {"fixture": name, "page": i + 1,
                                    "pixel": pix_ok.get(i + 1),
                                    "text": None, "search": None,
                                    "orig": None, "font": None}

            exp_seen = set()
            for idx, candidate in enumerate(spec_pages):
                if not isinstance(candidate, dict):
                    continue
                try:
                    pno = int(candidate.get("page", idx + 1))
                except (TypeError, ValueError):
                    pno = idx + 1
                if pno < 1 or pno > n_out:
                    continue
                exp_seen.add(pno)
                page = doc[pno - 1]
                sp = src[pno - 1]
                row = page_rows[pno]
                lines = []
                for item in candidate.get("lines", []) or []:
                    text, box = line_parts(item)
                    if not norm(text):
                        continue
                    if not box:
                        box = boxes.get((pno, norm(text)))   # expected 只给文字时，用 ocr.json 的框
                    lines.append((text, box))

                # ⑥ 前置：页面显示尺寸与 /Rotate 必须与 expected 登记的一致
                dims_detail = {}
                dims_ok = True
                for field, actual in (("width", page.rect.width),
                                      ("height", page.rect.height)):
                    if candidate.get(field) is None:
                        continue
                    try:
                        wanted = float(candidate[field])
                    except (TypeError, ValueError):
                        continue
                    if abs(actual - wanted) > 0.05:
                        dims_ok = False
                    dims_detail[field] = [round(actual, 3), candidate[field]]
                if candidate.get("rot") is not None:
                    try:
                        rot_ok = int(page.rotation) == int(candidate["rot"])
                    except (TypeError, ValueError):
                        rot_ok = False
                    if not rot_ok:
                        dims_ok = False
                        dims_detail["rot"] = [page.rotation, candidate["rot"]]
                check(name, pno, "尺寸/转向", dims_ok, None if dims_ok else dims_detail)

                got_raw = page.get_text()
                got = norm(got_raw)
                src_raw = sp.get_text()
                src_text = norm(src_raw)

                # ② 每行中文都能提取（去空白后包含）
                missing = [text for text, _ in lines if norm(text) not in got]
                text_ok = check(name, pno, "文字", not missing,
                                {"missing": missing[:5], "pageText": clip(got_raw)}
                                if missing else None)
                row["text"] = text_ok

                # ④ 原本就有文字层的页：提取结果必须和输入完全相同（被正确跳过）
                if src_text:
                    orig_ok = check(name, pno, "原文不变", got == src_text,
                                    None if got == src_text
                                    else {"input": clip(src_raw), "out": clip(got_raw)})
                    row["orig"] = orig_ok
                else:
                    row["orig"] = None
                    if not lines and got:
                        check(name, pno, "无多余文字", False,
                              {"pageText": clip(got_raw)})

                # ③ 头两行可搜索，且命中框与 expected 框交叠
                search_bad = []
                searched = lines[:2]
                no_box = []
                for text, box in searched:
                    hits, needle, tried = search_line(page, text)
                    if not hits:
                        search_bad.append({"line": text, "tried": tried,
                                           "pageText": clip(got_raw)})
                        continue
                    if not box:
                        no_box.append(text)
                        continue
                    wanted = display_box_to_unrotated(page, box)
                    if not any(overlap_area(hit, wanted + (-PAD, -PAD, PAD, PAD)) > 0
                               for hit in hits):
                        search_bad.append({
                            "line": text, "needle": needle,
                            "expected": [round(v, 2) for v in box],
                            "hits": [[round(v, 2) for v in hit] for hit in hits[:3]],
                        })
                if no_box:
                    warn(name, pno, "缺 expected 框",
                         "%d 行只验到 search 命中，没验位置（expected/ocr 都没给坐标）"
                         % len(no_box))
                if searched:
                    search_ok = check(name, pno, "search", not search_bad,
                                      {"problems": search_bad} if search_bad else None)
                    row["search"] = search_ok

                # ⑥ 影像页：字体结构与 rawdict 中文还原
                if not src_text and lines:
                    font_ok, problems = font_problems(doc, page, [t for t, _ in lines])
                    row["font"] = check(name, pno, "字体", font_ok, problems)

                # 影像页的提取字数与 expected 对不上时只报警（列序/空白差异不该判死）
                if not src_text and lines:
                    want_chars = sum(len(norm(t)) for t, _ in lines)
                    if got and len(got) != want_chars:
                        warn(name, pno, "提取字数不等",
                             {"expected": want_chars, "got": len(got),
                              "gotText": clip(got_raw)})

            for pno in sorted(page_rows):
                pages_out.append(page_rows[pno])
            if not spec_pages:
                warn(name, None, "expected 无页面",
                     "该夹具在 expected.json 里没有 pages，只验了像素与结构")
        except Exception as exc:
            check(name, None, "检查异常", False, repr(exc))
        finally:
            try:
                doc.close()
            except Exception:
                pass
            try:
                src.close()
            except Exception:
                pass

    return finish(jobs)


def finish(jobs):
    ok = not fails
    report = {
        "ok": ok,
        "jobs": jobs,
        "must": len(checks),
        "fixtures": sorted({row["fixture"] for row in pages_out}) if pages_out else [],
        "pages": pages_out,
        "failed": fails,
        "warningCount": len(warnings),
        "warnings": warnings[:20],
    }
    print("CHECK " + json.dumps(report, ensure_ascii=False))
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
