"""使用已知 OCR 文字和坐标验证 CLI，独立用 MuPDF 检查产物。"""
import json
from pathlib import Path
import shutil
import subprocess
import sys
from tempfile import TemporaryDirectory

import pymupdf as fitz

ROOT = Path(__file__).resolve().parent.parent
FIXTURES = ROOT / "tests" / "searchable"
FONT = FIXTURES / "fonts" / "TestCJK.ttf"


def run_cli(node, source, *args):
    result = subprocess.run(
        [node, str(ROOT / "desktop" / "cli.cjs"), "searchable", str(source), *map(str, args)],
        cwd=ROOT, capture_output=True, text=True, encoding="utf-8", timeout=60,
    )
    summary = next((json.loads(line[4:]) for line in result.stdout.splitlines()
                    if line.startswith("CLI ")), None)
    return result.returncode, summary, result.stdout + result.stderr


def normalized(text):
    return "".join(text.split())


def verify_pdf(source, output, expected):
    assert output.is_file(), f"未生成 {output.name}"
    with fitz.open(source) as original, fitz.open(output) as result:
        assert len(original) == len(result) == len(expected), f"{source.name} 页数不符"
        for want in expected:
            index = want["page"] - 1
            before, after = original[index], result[index]
            actual = normalized(after.get_text())
            for line in want["lines"]:
                assert normalized(line["text"]) in actual, (source.name, index + 1, line["text"], actual)
            if before.get_text().strip():
                assert after.get_text() == before.get_text(), f"{source.name} 第 {index + 1} 页原文字改变"
            a, b = before.get_pixmap(dpi=150), after.get_pixmap(dpi=150)
            assert (a.width, a.height, a.n, a.samples) == (b.width, b.height, b.n, b.samples), (
                f"{source.name} 第 {index + 1} 页的 150dpi 像素改变")


def main():
    node = shutil.which("node")
    assert node, "找不到 Node，请检查 PATH"
    groups = {}
    for page in json.loads((FIXTURES / "ocr.json").read_text(encoding="utf-8-sig"))["pages"]:
        groups.setdefault(page["fixture"], []).append(page)
    assert groups, "夹具没有 OCR 页"

    page_count = 0
    with TemporaryDirectory(prefix="pt-searchable-cli-") as work:
        work = Path(work)
        out = work / "output"
        for name, expected in groups.items():
            source = FIXTURES / name
            ocr = work / f"{source.stem}.json"
            ocr.write_text(json.dumps(expected, ensure_ascii=False), encoding="utf-8")
            args = ("--ocr-json", ocr, "--out", out, "--font", FONT)
            rc, summary, log = run_cli(node, source, *args)
            assert rc == 0 and summary and summary["ok"] and summary["outputs"] == 1, log
            verify_pdf(source, out / f"{source.stem}_可搜索.pdf", expected)
            page_count += len(expected)

        rc, summary, log = run_cli(node, source, *args)
        assert rc == 1 and summary and not summary["ok"] and "产物已存在" in log, log
        rc, _, log = run_cli(node, source, *args, "--auto")
        assert rc == 2 and "--auto" in log and "--ocr-json" in log, log
        rc, summary, log = run_cli(node, work / "不存在.pdf", *args)
        assert rc == 1 and summary and not summary["ok"] and "找不到" in log, log
    return {"files": len(groups), "pages": page_count, "negative": 3}


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    try:
        summary = {"ok": True, **main()}
    except Exception as error:
        summary = {"ok": False, "error": str(error)}
    print("CLI_SEARCHABLE " + json.dumps(summary, ensure_ascii=False))
    sys.exit(0 if summary["ok"] else 1)
