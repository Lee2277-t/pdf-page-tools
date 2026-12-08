"""在桌面版用真 OCR 生成可搜索 PDF，再由 MuPDF 独立反查。"""

import json
import shutil
import sys
from pathlib import Path

from regress import EXE, ROOT, _last_tag, _run

# 受限会话（远程桌面 / 安全软件）里 Electron 44 可能用默认参数直接退出 0x80000003，
# 且 %TEMP%、%APPDATA% 对桌面进程不可写。只在验收进程里退化重试，不影响正式应用。
CRASH = 2147483651


def finish(ok, **detail):
    print("UI_SEARCHABLE " + json.dumps({"ok": ok, **detail}, ensure_ascii=False))
    return 0 if ok else 1


def launch(root):
    """先按正式参数启动；起不来或没产出标签时，退到隔离目录重试一次。"""
    out, err, _, rc = _run([EXE, "."], ROOT, {"PT_SEARCHABLE_TEST": "1"}, timeout=300)
    if not err and _last_tag(out, "SEARCHABLE_UI")[0] is not None:
        return out, err, rc, None
    scratch = root / "tests/.ui-scratch"
    profile = scratch / "profile"
    try:
        profile.mkdir(parents=True, exist_ok=True)
    except OSError:
        return out, err, rc, None
    env = {"PT_SEARCHABLE_TEST": "1", "ELECTRON_DISABLE_SANDBOX": "1",
           "TEMP": str(scratch), "TMP": str(scratch)}
    out, err, _, rc = _run(
        [EXE, "--no-sandbox", "--disable-gpu", "--user-data-dir=" + str(profile), "."],
        ROOT, env, timeout=300)
    return out, err, rc, scratch


def main():
    root = Path(ROOT)
    fixture = root / "tests/searchable/扫描单栏.pdf"
    node = root / "desktop/vendor/light-ocr/node.exe"
    for path in (Path(EXE), node, fixture):
        if not path.is_file():
            return finish(True, skipped="缺少 " + path.relative_to(root).as_posix())

    # 反查会读取四份产物。补齐其它夹具后再跑 UI，由 UI 覆盖单栏产物。
    out_dir = fixture.parent / "out"
    if any(not (out_dir / name).is_file() for name in ("扫描双栏.pdf", "旋转页.pdf", "已有文字层.pdf")):
        out, err, _, rc = _run([str(node), "tests/probe_searchable.cjs"], ROOT, timeout=300)
        if err or rc:
            return finish(False, error=err or "生成反查夹具失败", output=out)

    scratch = None
    try:
        out, err, rc, scratch = launch(root)
        if err:
            return finish(False, error=err)
        ui, terr = _last_tag(out, "SEARCHABLE_UI")
        if terr or rc or ui.get("ok") is not True:
            return finish(False, error=terr or ui.get("error") or "桌面版未通过",
                          exitCode=rc, output=(out or "")[-2000:])
    finally:
        if scratch:
            shutil.rmtree(scratch, ignore_errors=True)

    artifact = out_dir / fixture.name
    if not artifact.is_file() or artifact.stat().st_size != ui.get("bytes"):
        return finish(False, error="没有写出大小匹配的 PDF", artifact=str(artifact))

    out, err, _, rc = _run([sys.executable, "tests/check_searchable.py"], ROOT, timeout=300)
    if out:
        print(out.rstrip())
    if err or rc:
        return finish(False, error=err or f"MuPDF 反查失败，退出码 {rc}", ui=ui)
    return finish(True, ui=ui, artifact=artifact.relative_to(root).as_posix())


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    try:
        sys.exit(main())
    except OSError as exc:
        sys.exit(finish(False, error=str(exc)))
