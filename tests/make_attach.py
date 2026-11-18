# 附件夹具：一份正常的 PDF + 四个内嵌附件（中文名 / 二进制 / 被改成 LZW 的 / 带越界路径的），
# 再加两个不在名字树里的：第 1 页 /AF 关联的文件（目录 /AF 故意指向同一个 FileSpec）
# 与一条 /FileAttachment 批注的 /FS。用 PyMuPDF 写，随同一份 oracle 记录 MuPDF 独立读出来的
# 名字、大小、sha256 —— 命令行与界面的附件清单都拿它当裁判。
# 跑法：python tests/make_attach.py
import base64
import hashlib
import json
import os
import re
import sys

import pymupdf

try:
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
except Exception:
    pass

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT = os.path.join(ROOT, "tests", "attach")

TEXT_NAME = "说明.txt"
TEXT_BODY = "占位附件内容：这份是测试用的内嵌文件。\n第二行 ASCII 123.\n".encode("utf-8")
BIN_NAME = "数据.bin"
BIN_BODY = bytes(range(256)) * 64
BAD_NAME = "旧滤镜.bin"
BAD_BODY = "这段本该是 Flate，但滤镜被换成 ASCII85。".encode("utf-8")
ESC_NAME = "../../逃逸.txt"
ESC_BODY = "越界测试：文件必须落在输出目录里面。".encode("utf-8")
PAGE_AF_NAME = "page-af.txt"
PAGE_AF_BODY = "页面级 /AF 关联文件：只挂在第 1 页。\n第二行 ASCII 456.\n".encode("utf-8")
ANNOT_NAME = "annot-note.txt"
ANNOT_BODY = "批注附件：/FileAttachment 的 /FS 指向这份。\n第二行 ASCII 789.\n".encode("utf-8")


def pdf_str(s):
    return "<FEFF" + s.encode("utf-16-be").hex().upper() + ">"


def lit(s):
    return "(" + s.replace("\\", "\\\\").replace("(", "\\(").replace(")", "\\)") + ")"


def new_filespec(doc, name, body, desc):
    stream_x = doc.get_new_xref()
    doc.update_object(stream_x, "<< /Type /EmbeddedFile /Params << /Size %d >> >>" % len(body))
    doc.update_stream(stream_x, body, compress=True)
    spec_x = doc.get_new_xref()
    doc.update_object(spec_x, "<< /Type /Filespec /F %s /UF %s /Desc %s /EF << /F %d 0 R >> >>"
                      % (lit(name), lit(name), pdf_str(desc), stream_x))
    return spec_x


def base_doc(pages=2):
    doc = pymupdf.open()
    for i in range(pages):
        page = doc.new_page(width=595, height=842)
        page.insert_text((72, 100), "附件夹具 第 %d 页" % (i + 1), fontname="china-s", fontsize=16)
    return doc


def add(doc, name, body, desc):
    doc.embfile_add(name, body, filename=name, ufilename=name, desc=desc)


def sha(b):
    return hashlib.sha256(b).hexdigest()


def xrefs_of(text):
    return [int(m.group(1)) for m in re.finditer(r"(\d+)\s+0\s+R", text or "")]


def decode_pdf_text(kind, val):
    if not val or kind == "null":
        return ""
    if kind == "hexstring":
        s = val.strip()
        # PyMuPDF 通常已把 hex 串解码成文本；还是 <...> 形式时才当十六进制读
        if not (len(s) >= 2 and s.startswith("<") and s.endswith(">")):
            return s
        h = s[1:-1]
        if len(h) % 2:
            h += "0"
        b = bytes.fromhex(h)
    elif kind == "string":
        if len(val) >= 2 and val.startswith("(") and val.endswith(")"):
            val = val[1:-1]
        return val
    else:
        return ""
    if b[:2] == b"\xfe\xff":
        return b[2:].decode("utf-16-be", "replace")
    if b[:2] == b"\xff\xfe":
        return b[2:].decode("utf-16-le", "replace")
    try:
        return b.decode("utf-8")
    except UnicodeDecodeError:
        return b.decode("latin1")


def filespec_name(doc, xref):
    return decode_pdf_text(*doc.xref_get_key(xref, "UF")) or decode_pdf_text(*doc.xref_get_key(xref, "F"))


def filespec_desc(doc, xref):
    return decode_pdf_text(*doc.xref_get_key(xref, "Desc"))


def ef_bytes(doc, spec_xref):
    kind, val = doc.xref_get_key(spec_xref, "EF")
    m = re.search(r"/(?:UF|F|DOS|Mac|Source)\s+(\d+)\s+0\s+R", val or "")
    if not m:
        return None
    return doc.xref_stream(int(m.group(1)))


def main():
    os.makedirs(OUT, exist_ok=True)

    # 1) 四个附件，其中三个能正常解出，一个滤镜名被改成 LZW
    d = base_doc()
    add(d, TEXT_NAME, TEXT_BODY, "占位说明文档")
    add(d, BIN_NAME, BIN_BODY, "占位二进制数据")
    add(d, BAD_NAME, BAD_BODY, "滤镜换成 ASCII85 的样本")
    add(d, ESC_NAME, ESC_BODY, "文件名带 ..\\..\\ 的样本")
    tmp = os.path.join(OUT, "_tmp.pdf")
    d.save(tmp, garbage=0)
    d.close()
    # 名字树要落过一次盘才查得到；重新打开后按「解出来的内容」找到那条流，
    # 换成合法的 ASCII85 数据（MuPDF 能读），看我们会不会老老实实报「这个滤镜不解」
    d = pymupdf.open(tmp)
    target = None
    for x in range(1, d.xref_length()):
        try:
            if d.xref_stream(x) == BAD_BODY:
                target = x
                break
        except Exception:
            pass
    if target is None:
        raise RuntimeError("找不到「%s」那条流" % BAD_NAME)
    enc = base64.a85encode(BAD_BODY, adobe=False) + b"~>"
    d.update_stream(target, enc, compress=False)
    d.xref_set_key(target, "Filter", "/ASCII85Decode")
    # 2) 另外两个出处：页面 /AF（目录 /AF 故意指向同一个 FileSpec，只许列一条）
    #    与一条 /FileAttachment 批注的 /FS —— 它们都不在 /Names 名字树里。
    page1 = d[0]
    af_spec = new_filespec(d, PAGE_AF_NAME, PAGE_AF_BODY, "页面级关联文件")
    d.xref_set_key(page1.xref, "AF", "[%d 0 R]" % af_spec)
    d.xref_set_key(d.pdf_catalog(), "AF", "[%d 0 R]" % af_spec)
    annot_spec = new_filespec(d, ANNOT_NAME, ANNOT_BODY, "批注挂的附件")
    annot_x = d.get_new_xref()
    d.update_object(annot_x,
                    "<< /Type /Annot /Subtype /FileAttachment /Rect [72 700 92 720] /F 4 "
                    "/Contents %s /FS %d 0 R >>" % (pdf_str("占位批注"), annot_spec))
    d.xref_set_key(page1.xref, "Annots", "[%d 0 R]" % annot_x)
    path = os.path.join(OUT, "附件样本.pdf")
    d.save(path, garbage=3, deflate=True)
    d.close()
    os.remove(tmp)

    # 2) 没有附件的对照件
    d2 = base_doc(pages=1)
    path2 = os.path.join(OUT, "无附件.pdf")
    d2.save(path2, garbage=3, deflate=True)
    d2.close()

    # 3) 用 MuPDF 独立读一遍，记成 oracle。
    #    PyMuPDF 2.0 把 UTF-8 文件名按单字节吐回来（「说明」变成 3 个乱码字符），
    #    这里把它还原成真名再记；还原不了就原样记，测试会当场发现对不上。
    def fix_name(s):
        try:
            return s.encode("latin1").decode("utf-8")
        except (UnicodeEncodeError, UnicodeDecodeError):
            return s

    rows = []
    extras = []
    with pymupdf.open(path) as d3:
        for raw_name in d3.embfile_names():
            name = fix_name(raw_name)
            inf = d3.embfile_info(raw_name)
            rec = {
                "name": name,
                "size": inf.get("size"),
                "desc": fix_name(inf.get("description") or ""),
                "readable": True,
                "sha256": None,
            }
            try:
                data = d3.embfile_get(raw_name)
                rec["sha256"] = sha(data)
            except Exception as e:
                rec["readable"] = False
                rec["error"] = str(e)
            rows.append(rec)
        # 名字树之外的两处：从原始对象里独立读，不经过我们的引擎
        cat_af = xrefs_of(d3.xref_get_key(d3.pdf_catalog(), "AF")[1])
        page_af = xrefs_of(d3.xref_get_key(d3[0].xref, "AF")[1])
        af_refs = cat_af + page_af
        annot_specs = []
        for ax in xrefs_of(d3.xref_get_key(d3[0].xref, "Annots")[1]):
            sub = d3.xref_get_key(ax, "Subtype")
            if sub[1].strip("/") == "FileAttachment":
                fs = d3.xref_get_key(ax, "FS")
                if fs[0] == "xref":
                    annot_specs.append(int(fs[1].split()[0]))
        for sx in sorted(set(af_refs)):
            data = ef_bytes(d3, sx)
            if data is None:
                raise RuntimeError("/AF 的 FileSpec 没有 /EF /F 流（xref %d）" % sx)
            extras.append({
                "name": filespec_name(d3, sx), "size": len(data), "sha256": sha(data),
                "desc": filespec_desc(d3, sx), "source": "af", "refs": af_refs.count(sx),
            })
        for sx in sorted(set(annot_specs)):
            data = ef_bytes(d3, sx)
            if data is None:
                raise RuntimeError("批注 /FS 的 FileSpec 没有 /EF /F 流（xref %d）" % sx)
            extras.append({
                "name": filespec_name(d3, sx), "size": len(data), "sha256": sha(data),
                "desc": filespec_desc(d3, sx), "source": "annot",
                "refs": af_refs.count(sx) if sx in af_refs else 0,
            })
        opener = {
            "names": d3.embfile_count(),
            "pages": d3.page_count,
            "files": rows,
        }
        af_refs_total = len(af_refs)
        af_specs_total = len(set(af_refs))
        annot_specs_total = len(set(annot_specs))

    safe_map = {
        TEXT_NAME: TEXT_NAME,
        BIN_NAME: BIN_NAME,
        BAD_NAME: BAD_NAME,
        ESC_NAME: "_.._逃逸.txt",
    }
    sizes = {TEXT_NAME: len(TEXT_BODY), BIN_NAME: len(BIN_BODY), BAD_NAME: len(BAD_BODY), ESC_NAME: len(ESC_BODY)}
    hashes = {TEXT_NAME: sha(TEXT_BODY), BIN_NAME: sha(BIN_BODY),
              BAD_NAME: sha(BAD_BODY), ESC_NAME: sha(ESC_BODY)}
    for r in extras:
        safe_map[r["name"]] = r["name"]
        sizes[r["name"]] = r["size"]
        hashes[r["name"]] = r["sha256"]

    oracle = {
        "pdf": os.path.relpath(path, ROOT).replace("\\", "/"),
        "bytes": os.path.getsize(path),
        "sha256": sha(open(path, "rb").read()),
        "pages": opener["pages"],
        "count": opener["names"],
        "countAll": opener["names"] + len(extras),
        "files": opener["files"],
        "extras": extras,
        "sources": {"names": opener["names"], "af": af_specs_total, "annot": annot_specs_total},
        "afRefs": af_refs_total,
        "expectSafe": safe_map,
        "badName": BAD_NAME,
        "escName": ESC_NAME,
        "emptyPdf": os.path.relpath(path2, ROOT).replace("\\", "/"),
        "sizes": sizes,
        "hashes": hashes,
    }
    with open(os.path.join(ROOT, "tests", "attach-oracle.json"), "w", encoding="utf-8") as f:
        json.dump(oracle, f, ensure_ascii=False, indent=2)
    print("写出 tests/attach/附件样本.pdf", os.path.getsize(path), "字节 ·",
          opener["names"], "个名字树附件 +", len(extras), "个名字树之外")
    print("写出 tests/attach/无附件.pdf", os.path.getsize(path2), "字节")
    for r in rows:
        print("  - [名字树]", r["name"], "·", r["size"], "字节 ·", "可读" if r["readable"] else "MuPDF 也解不出")
    for r in extras:
        print("  - [%s]" % r["source"], r["name"], "·", r["size"], "字节 · refs", r["refs"])


if __name__ == "__main__":
    main()
