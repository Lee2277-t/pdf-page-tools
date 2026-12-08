#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""一条命令跑全套回归：引擎用例 + 16 个界面模式 + 清洗/抹字/圈区域/盖水印/表单/压平/转方向探针与 MuPDF 反查 + 结构体检全量对照 + 写出体检 + 命令行批量。

用法（在仓库根目录下）：
    python tests/regress.py                # 全跑
    python tests/regress.py engine repair  # 只跑指定的几个
    python tests/regress.py --build        # 先重打单文件网页版再跑
    python tests/regress.py --list

判定口径：每个模式打印一行 `TAG {...}`，脚本按行首标签取最后一条解析，
`ok` 为 true 才算过；没有 `ok` 的模式（mobile）按各自的硬指标判。
结果汇总写 tests/regress-report.json，任何一项不过退出码 1。
"""
import json
import os
import re
import subprocess
import sys
import time

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__))).replace("\\", "/")
EXE = ROOT + "/desktop/runtime/electron.exe"
APP = ROOT + "/tests/electron-app"
TESTS = ROOT + "/tests"
TAG_RE = re.compile(r"^([A-Z][A-Z_]{2,})\s+(\{.*\})")


def _read_json(path):
    try:
        with open(path, encoding="utf-8") as f:
            return json.load(f)
    except Exception:
        return None


def _run(cmd, cwd, env_extra=None, timeout=900):
    env = dict(os.environ)
    env.pop("ELECTRON_RUN_AS_NODE", None)
    if env_extra:
        env.update(env_extra)
    t0 = time.time()
    try:
        p = subprocess.run(cmd, cwd=cwd, env=env, timeout=timeout,
                           stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
        out = p.stdout.decode("utf-8", "replace")
    except subprocess.TimeoutExpired:
        return None, "timeout after %ds" % timeout, time.time() - t0, -1
    return out, None, time.time() - t0, p.returncode


def _last_tag(out, tag):
    """取该标签最后一次的 JSON（同一标签可能先打中间态）。"""
    found = None
    for line in (out or "").splitlines():
        m = TAG_RE.match(line.strip())
        if m and m.group(1) == tag:
            try:
                found = json.loads(m.group(2))
            except Exception:
                return None, "标签 %s 后面的 JSON 解析失败" % tag
    if found is None:
        return None, "没看到 %s 行" % tag
    return found, None


def case_engine():
    out, err, ms, rc = _run([EXE, "."], APP)
    if err:
        return False, err, {}
    rep = _read_json(TESTS + "/report.json")
    if rep is None:
        return False, "tests/report.json 没写出来", {}
    cases = rep.get("cases") or {}
    bad = [k for k, v in cases.items() if not v.get("ok", False)] if isinstance(cases, dict) else []
    detail = {"cases": len(cases), "failed": bad}
    ok = bool(rep.get("ok")) and not bad and "REPORT_WRITTEN" in (out or "")
    return ok, None if ok else "引擎用例未全通过：" + ",".join(bad), detail


def case_ui(tag, mode, env_extra=None):
    def run():
        out, err, ms, rc = _run([EXE, "."], APP, dict(env_extra or {}, PT_MODE=mode))
        if err:
            return False, err, {}
        data, perr = _last_tag(out, tag)
        if perr:
            return False, perr, {}
        ok = data.get("ok") is True
        extra = {}
        for k in ("errs", "rej", "hard", "toasts"):
            if isinstance(data.get(k), list) and data.get(k):
                extra[k] = data[k]
            elif data.get(k) is not None and k in ("rej",):
                extra[k] = data[k]
        keys = ("checks", "outputs", "files", "count", "pages", "outPages")
        for k in keys:
            if k in data:
                extra[k] = data[k]
        return ok, None if ok else "ok 不为 true：" + json.dumps(extra, ensure_ascii=False), extra
    return run


def case_mobile():
    def run():
        out, err, ms, rc = _run([EXE, "."], APP, {"PT_MODE": "mobile"})
        if err:
            return False, err, {}
        data, perr = _last_tag(out, "SHOT_MOBILE")
        if perr:
            return False, perr, {}
        sw, cw, thumbs = data.get("scrollW"), data.get("clientW"), data.get("thumbs")
        ok = sw is not None and cw is not None and sw <= cw + 1 and (thumbs or 0) > 0
        return ok, None if ok else "390 宽下有横向溢出或没出缩略图：" + json.dumps(data, ensure_ascii=False), data
    return run


def case_probe():
    def run():
        out, err, ms, rc = _run([EXE, "tests/probe_check.cjs"], ROOT, {"ELECTRON_RUN_AS_NODE": "1"}, timeout=600)
        if err:
            return False, err, {}
        rep = _read_json(TESTS + "/check-report.json")
        items = rep if isinstance(rep, list) else (rep or {}).get("items") or []
        if not items:
            return False, "tests/check-report.json 空或没写出来：" + (out or "")[-200:], {}
        dist = {}
        for it in items:
            dist[it.get("level") or "?"] = dist.get(it.get("level") or "?", 0) + 1
        ok = rc == 0
        return ok, None if ok else "probe_check.cjs 退出码 %d（有文件抛异常）" % rc, {"samples": len(items), "dist": dist}
    return run


def case_meta_engine():
    """元数据清洗：夹具 → 引擎探针 → MuPDF 反向核对产物。"""
    def run():
        out0, err0, _, rc0 = _run([sys.executable, "tests/make_meta.py"], ROOT, timeout=300)
        if rc0 != 0:
            return False, "夹具生成失败：" + (out0 or "")[-200:], {}
        out, err, ms, rc = _run([EXE, "tests/probe_meta.cjs"], ROOT, {"ELECTRON_RUN_AS_NODE": "1"}, timeout=600)
        if err:
            return False, err, {}
        data, perr = _last_tag(out, "META")
        if perr:
            return False, perr + "｜" + (out or "")[-200:], {}
        out2, err2, _, rc2 = _run([sys.executable, "tests/check_meta.py"], ROOT, timeout=300)
        if err2 or rc2 != 0:
            return False, "MuPDF 反查未通过：" + (out2 or "")[-300:], {}
        ok = rc == 0 and data.get("failed") == 0
        return ok, None if ok else "探针有 %d 项断言未过" % data.get("failed"), {
            "runs": len(data.get("rows") or []), "asserts": len(data.get("checks") or [])}
    return run


def case_meta_ui():
    """清洗界面闭环：夹具在则直接用，缺了先补。"""
    def run():
        if not os.path.exists(TESTS + "/meta/带隐私信息.pdf"):
            _run([sys.executable, "tests/make_meta.py"], ROOT, timeout=300)
        if not os.path.exists(TESTS + "/attach/附件样本.pdf"):
            _run([sys.executable, "tests/make_attach.py"], ROOT, timeout=300)
        return case_ui("META", "meta")()
    return run


def case_redact_ui():
    """抹字界面闭环：在清洗面板里填词→点清洗→产物回读；夹具缺了先补。"""
    def run():
        if not os.path.exists(TESTS + "/meta/带隐私信息.pdf"):
            _run([sys.executable, "tests/make_meta.py"], ROOT, timeout=300)
        if not os.path.exists(TESTS + "/hidden/扫描页.pdf"):
            _run([sys.executable, "tests/make_hidden.py"], ROOT, timeout=300)
        return case_ui("REDACT", "redact")()
    return run


def case_redact_engine():
    """页面抹字：夹具 → 引擎探针产产物 → MuPDF 反查（只删不增、墨迹变少、没涉及的页逐像素一致）。"""
    def run():
        if not os.path.exists(TESTS + "/meta/带隐私信息.pdf"):
            _run([sys.executable, "tests/make_meta.py"], ROOT, timeout=300)
        out, err, ms, rc = _run([EXE, "tests/probe_redact.cjs"], ROOT, {"ELECTRON_RUN_AS_NODE": "1"}, timeout=900)
        if err:
            return False, err, {}
        data, perr = _last_tag(out, "REDACT")
        if perr:
            return False, perr + "｜" + (out or "")[-200:], {}
        out2, err2, _, rc2 = _run([sys.executable, "tests/check_redact.py"], ROOT, timeout=900)
        if err2 or rc2 != 0:
            return False, "MuPDF 反查未通过：" + (out2 or "")[-400:], {}
        ok = rc == 0 and data.get("ok") is True
        return ok, None if ok else "抹字探针未全过：" + json.dumps(data, ensure_ascii=False)[:300], {
            "jobs": data.get("jobs"),
            "refused": [k for k in data if k.endswith("Refused") and data[k]]}
    return run


def case_hidden():
    """隐藏内容抹字：批注正文 / 表单值 / 书签标题 / 出现流 → 引擎探针 → MuPDF 六个藏字位反查，
       并钉住「关掉隐藏层」的对照组仍然漏（防的是「以后有人把这层改回去却没人发现」）。"""
    def run():
        if not (os.path.exists(TESTS + "/hidden/带批注与表单.pdf") and os.path.exists(TESTS + "/hidden/扫描页.pdf")):
            _run([sys.executable, "tests/make_hidden.py"], ROOT, timeout=300)
        out, err, ms, rc = _run([EXE, "tests/probe_hidden.cjs"], ROOT, {"ELECTRON_RUN_AS_NODE": "1"}, timeout=900)
        if err:
            return False, err, {}
        data, perr = _last_tag(out, "HIDDEN")
        if perr:
            return False, perr + "｜" + (out or "")[-200:], {}
        out2, err2, _, rc2 = _run([sys.executable, "tests/check_hidden.py"], ROOT, timeout=900)
        if err2 or rc2 != 0:
            return False, "MuPDF 藏字位反查未通过：" + (out2 or "")[-400:], {}
        ok = rc == 0 and data.get("ok") is True
        return ok, None if ok else "隐藏内容探针未全过：" + json.dumps(
            data.get("jobs"), ensure_ascii=False)[:300], {"jobs": data.get("jobs")}
    return run


def case_subset():
    """字体瘦身：整份没子集化的字体 → 探针删掉没用到的字形 → MuPDF 反查（取文逐字相同、渲染像素一致）。"""
    def run():
        if not os.path.exists(ROOT + "/fixtures/审计证据汇编.pdf"):
            _run([sys.executable, "tests/make_fixtures.py"], ROOT, timeout=300)
        out, err, ms, rc = _run([EXE, "tests/probe_subset.cjs"], ROOT, {"ELECTRON_RUN_AS_NODE": "1"}, timeout=900)
        if err:
            return False, err, {}
        data, perr = _last_tag(out, "SUBSET")
        if perr:
            return False, perr + "｜" + (out or "")[-200:], {}
        out2, err2, _, rc2 = _run([sys.executable, "tests/check_subset.py"], ROOT, timeout=900)
        if err2 or rc2 != 0:
            return False, "MuPDF 反查未通过：" + (out2 or "")[-400:], {}
        ok = rc == 0 and data.get("ok") is True
        return ok, None if ok else "字体瘦身探针未全过：" + json.dumps(
            data.get("problems"), ensure_ascii=False), {"expect": data.get("expect")}
    return run


def case_form_engine():
    """表单字段读写：夹具 → 引擎探针 → MuPDF 反查（值真写进去了、逐页 /Contents 与控件 /AP 逐字节没动）。"""
    def run():
        if not os.path.exists(TESTS + "/form/问卷.pdf"):
            _run([sys.executable, "tests/make_form.py"], ROOT, timeout=300)
        out, err, ms, rc = _run([EXE, "tests/probe_form.cjs"], ROOT, {"ELECTRON_RUN_AS_NODE": "1"}, timeout=600)
        if err:
            return False, err, {}
        data, perr = _last_tag(out, "FORM")
        if perr:
            return False, perr + "｜" + (out or "")[-200:], {}
        out2, err2, _, rc2 = _run([sys.executable, "tests/check_form.py"], ROOT, timeout=600)
        if err2 or rc2 != 0:
            return False, "MuPDF 表单反查未通过：" + (out2 or "")[-400:], {}
        ok = rc == 0 and data.get("ok") is True
        return ok, None if ok else "表单探针未全过：" + json.dumps(data.get("failed"), ensure_ascii=False)[:300], {
            "jobs": data.get("jobs"), "asserts": data.get("must")}
    return run


def case_form_ui():
    """填表面板闭环：读清单 → 改值 → 出副本 → 回读产物；夹具缺了先补。"""
    def run():
        if not os.path.exists(TESTS + "/form/问卷.pdf"):
            _run([sys.executable, "tests/make_form.py"], ROOT, timeout=300)
        if not os.path.exists(TESTS + "/flat/可压平.pdf"):
            _run([sys.executable, "tests/make_flat.py"], ROOT, timeout=300)
        return case_ui("FORM_UI", "form")()
    return run


def case_flat_engine():
    """表单压平：夹具 → 引擎探针 → MuPDF 反查（值烘进纸面、控件清空、原始流逐字节不动、像素与带注解渲染一致）。"""
    def run():
        if not os.path.exists(TESTS + "/flat/可压平.pdf"):
            _run([sys.executable, "tests/make_flat.py"], ROOT, timeout=300)
        out, err, ms, rc = _run([EXE, "tests/probe_flat.cjs"], ROOT, {"ELECTRON_RUN_AS_NODE": "1"}, timeout=600)
        if err:
            return False, err, {}
        data, perr = _last_tag(out, "FLAT")
        if perr:
            return False, perr + "｜" + (out or "")[-200:], {}
        out2, err2, _, rc2 = _run([sys.executable, "tests/check_flat.py"], ROOT, timeout=600)
        if err2 or rc2 != 0:
            return False, "MuPDF 压平反查未通过：" + (out2 or "")[-400:], {}
        ok = rc == 0 and data.get("ok") is True
        return ok, None if ok else "压平探针未全过：" + json.dumps(data.get("failed"), ensure_ascii=False)[:300], {
            "jobs": data.get("jobs"), "asserts": data.get("must")}
    return run


def case_area_engine():
    """按区域抹字：4 页夹具（正文 / Form 模板 / 整页旋转 / 图片页）→ 引擎探针 → MuPDF 反查
       （圈里的字必没、圈外的一模一样、逐页相交条数与引擎报数吻合、色块是纯色、没圈的页逐像素一致）。"""
    def run():
        if not os.path.exists(TESTS + "/area/圈区域.pdf"):
            _run([sys.executable, "tests/make_area.py"], ROOT, timeout=300)
        out, err, ms, rc = _run([EXE, "tests/probe_area.cjs"], ROOT, {"ELECTRON_RUN_AS_NODE": "1"}, timeout=900)
        if err:
            return False, err, {}
        data, perr = _last_tag(out, "AREA")
        if perr:
            return False, perr + "｜" + (out or "")[-200:], {}
        out2, err2, _, rc2 = _run([sys.executable, "tests/check_area.py"], ROOT, timeout=900)
        if err2 or rc2 != 0:
            return False, "MuPDF 圈区域反查未通过：" + (out2 or "")[-400:], {}
        ok = rc == 0 and data.get("ok") is True
        return ok, None if ok else "圈区域探针未全过：" + json.dumps(
            data.get("failed"), ensure_ascii=False)[:300], {"jobs": data.get("jobs"), "asserts": data.get("must")}
    return run


def case_area_ui():
    """圈区域界面闭环：填毫米 → 加圈 → 清洗 → 回读产物；夹具缺了先补。"""
    def run():
        if not os.path.exists(TESTS + "/area/圈区域.pdf"):
            _run([sys.executable, "tests/make_area.py"], ROOT, timeout=300)
        return case_ui("AREA_UI", "area")()
    return run


def case_mark_engine():
    """盖水印：5 页夹具（正文 / 整页旋转 / 整页中灰图 / 故意小到放不下 / 不勾的页）→ 渲染进程里的
       引擎探针（要 canvas 光栅，得起真窗口）→ MuPDF 反查（正文逐页取文一模一样、块数与行带列带吻合、
       半透明压色算得出、旋转页在屏幕上读正、四角各在其位、只多该多的图片对象、干跑不落盘）。"""
    def run():
        if not os.path.exists(TESTS + "/mark/水印夹具.pdf"):
            _run([sys.executable, "tests/make_mark.py"], ROOT, timeout=300)
        out, err, ms, rc = _run([EXE, "."], APP, {"PT_MODE": "markengine"})
        if err:
            return False, err, {}
        data, perr = _last_tag(out, "MARK")
        if perr:
            return False, perr + "｜" + (out or "")[-200:], {}
        out2, err2, _, rc2 = _run([sys.executable, "tests/check_mark.py"], ROOT, timeout=900)
        if err2 or rc2 != 0:
            return False, "MuPDF 盖水印反查未通过：" + (out2 or "")[-400:], {}
        ok = rc == 0 and data.get("ok") is True
        return ok, None if ok else "盖水印探针未全过：" + json.dumps(
            data.get("failed"), ensure_ascii=False)[:300], {
            "jobs": data.get("jobs"), "asserts": data.get("must")}
    return run


def case_mark_ui():
    """盖水印界面闭环：填字 → 选平铺 → 出件 → 回读产物与留痕；夹具缺了先补。"""
    def run():
        if not os.path.exists(TESTS + "/mark/水印夹具.pdf"):
            _run([sys.executable, "tests/make_mark.py"], ROOT, timeout=300)
        return case_ui("MARK_UI", "mark")()
    return run


def case_pagenum_ui():
    """加页码界面闭环：开面板填格式 / 位置 / 起始号 / 选页 → 出件 → 回读产物（页码是真文字、原字没丢、太小的页照实报）。"""
    def run():
        if not os.path.exists(TESTS + "/pagenum/四向.pdf"):
            _run([sys.executable, "tests/make_pagenum.py"], ROOT, timeout=300)
        return case_ui("PAGENUM_UI", "pagenumui")()
    return run


def case_searchable_ui():
    """桌面 UI 真 OCR 全流程；受限会话的启动重试策略在 tests/test_searchable_ui.py 里。"""
    def run():
        out, err, ms, rc = _run([sys.executable, "tests/test_searchable_ui.py"], ROOT, None, timeout=1200)
        if err:
            return False, err, {}
        data, err = _last_tag(out, "UI_SEARCHABLE")
        if err:
            return False, err, {}
        ok = rc == 0 and data.get("ok") is True
        return ok, None if ok else data.get("error") or "桌面扫描件回归失败", data
    return run


def case_rotate_engine():
    """转方向：四向夹具（0/90/180/270 + 竖版）→ 引擎探针 8 趟作业 → MuPDF 反查
       （每页 /Rotate 对 · 显示尺寸交换 · 原词一字不差 · 黑块落在该落的角 ·
         没选中的页逐像素相同 · 产物渲染与源页转完后的渲染逐字节一致）。"""
    def run():
        if not os.path.exists(TESTS + "/rotate/四向.pdf"):
            _run([sys.executable, "tests/make_rotate.py"], ROOT, timeout=300)
        out, err, ms, rc = _run([EXE, "tests/probe_rotate.cjs"], ROOT, {"ELECTRON_RUN_AS_NODE": "1"}, timeout=600)
        if err:
            return False, err, {}
        data, perr = _last_tag(out, "ROTATE")
        if perr:
            return False, perr + "｜" + (out or "")[-200:], {}
        out2, err2, _, rc2 = _run([sys.executable, "tests/check_rotate.py"], ROOT, timeout=600)
        if err2 or rc2 != 0:
            return False, "MuPDF 转方向反查未通过：" + (out2 or "")[-400:], {}
        ok = rc == 0 and data.get("ok") is True
        return ok, None if ok else "转方向探针未全过：" + json.dumps(
            data.get("failed"), ensure_ascii=False)[:300], {
            "jobs": len(data.get("jobs") or []), "asserts": data.get("must")}
    return run


def case_rotate_ui():
    """转方向界面闭环：开面板选角度/算法/选页 → 出件 → 回读转向、原词与留痕；面板互斥与拦下不落盘。"""
    def run():
        if not os.path.exists(TESTS + "/rotate/四向.pdf"):
            _run([sys.executable, "tests/make_rotate.py"], ROOT, timeout=300)
        return case_ui("ROTATE_UI", "rotateui")()
    return run


def case_attachrm_ui():
    """界面按名字删附件：开面板 → 勾两个删 → 出件回读（留下的 4 个 / 删掉的名字一个不剩 / 字节变小 /
       页数与原词不变）→ 全部删除 → 空勾拦下（不落盘、不写留痕）→ 收起；源文件 sha256 不变。"""
    def run():
        if not os.path.exists(TESTS + "/attach/附件样本.pdf"):
            _run([sys.executable, "tests/make_attach.py"], ROOT, timeout=300)
        return case_ui("ATTACH_RM", "attachrm")()
    return run


def case_nup_engine():
    """拼图（几合 1）：6 页夹具（普通页 / 整页旋转 / CropBox≠MediaBox 且原点不为零 / 120×80 小页 /
       整页底图 / 带内部链接）→ 引擎探针（16 趟作业 + 5 种越界参数）→ MuPDF 反查
       （张数不多不少 · 逐格取文一字不差且位置在该在的格子里 · 逐格像素与源页同比例渲染对拍 ·
         格子外必须纯白 · 转正的页在纸上读正 ·  CropBox 外的字不许漏 · 描边只多几条线）。"""
    def run():
        if not os.path.exists(TESTS + "/nup/拼图夹具.pdf"):
            _run([sys.executable, "tests/make_nup.py"], ROOT, timeout=300)
        out, err, ms, rc = _run([EXE, "tests/probe_nup.cjs"], ROOT, {"ELECTRON_RUN_AS_NODE": "1"}, timeout=900)
        if err:
            return False, err, {}
        data, perr = _last_tag(out, "NUP")
        if perr:
            return False, perr + "｜" + (out or "")[-200:], {}
        out2, err2, _, rc2 = _run([sys.executable, "tests/check_nup.py"], ROOT, timeout=900)
        if err2 or rc2 != 0:
            return False, "MuPDF 拼图反查未通过：" + (out2 or "")[-500:], {}
        ok = rc == 0 and data.get("ok") is True
        return ok, None if ok else "拼图探针未全过：" + json.dumps(
            data.get("failed"), ensure_ascii=False)[:300], {
            "jobs": data.get("jobs"), "asserts": data.get("must")}
    return run


def case_nup_ui():
    """拼图界面闭环：面板上填格数 / 选纸型 / 挑页 → 出件 → 回读几张纸、每纸几格、纸上的字；夹具缺了先补。"""
    def run():
        if not os.path.exists(TESTS + "/nup/拼图夹具.pdf"):
            _run([sys.executable, "tests/make_nup.py"], ROOT, timeout=300)
        return case_ui("NUP_UI", "nup")()
    return run


def case_objstm():
    """写出体检：对象流是否全线生效、体积差多少、低版本自称的件体检能不能警告。"""
    def run():
        if not os.path.exists(TESTS + "/meta/带隐私信息.pdf"):
            _run([sys.executable, "tests/make_meta.py"], ROOT, timeout=300)
        if not os.path.exists(ROOT + "/fixtures/enc_aes_256.pdf"):
            _run([sys.executable, "tests/make_encrypted.py"], ROOT, timeout=300)
        out, err, ms, rc = _run([EXE, "tests/probe_objstm.cjs"], ROOT, {"ELECTRON_RUN_AS_NODE": "1"}, timeout=900)
        if err:
            return False, err, {}
        data, perr = _last_tag(out, "OBJSTM")
        if perr:
            return False, perr + "｜" + (out or "")[-200:], {}
        ok = rc == 0 and data.get("ok") is True
        saved = [(a["file"].split("/")[-1], a["savedPct"]) for a in data.get("ab") or []]
        return ok, None if ok else "写出体检未全过：" + json.dumps(data.get("failed"), ensure_ascii=False)[:300], {
            "checks": data.get("checksRun"), "savedPct": saved}
    return run


def case_diff_ui():
    """两版对比界面闭环：拖两份 PDF → 切到第 5 个 tab → 默认旧=第 1 份/新=第 2 份、
       命名/加密/输出/自动校验行全隐藏、按钮文案「对比这两份」→ 点运行 → 结果里逐页
       列出「文字变了」并带两侧取文 → 同份自比判「完全一样」→ 交换新旧对调 →
       再拖第三份（中间插页）→ 只列「新第 2 页多出」、写明按内容对齐 2 页挪位 →
       对比全程 emit 计数 0（只读）、两份源文件 sha256 不变 → 比完「导出对比报告」可点，
       点一下只写一张 CSV（总述 / 状态码 / 两侧页号 / 对齐摘要 / 只列多出的那一页）并进留痕 →
       勾「也逐页比像素」重跑：流变了字没变报「像素：纸面一样」、多贴一张图报非零「像素差」 →
       换裁了边的件（两侧尺寸不同）：汇总写「只比了共同可见区」且纸面一样；裁边又改图报非零
       像素差并注明只比共同可见区 → 换「文字挪了」的件：汇总写「位置挪了 1 页」，第 2 页标
       「字没变 · 位置挪了」并给出磅数与处数 → 清空文件后点运行给提示。"""
    def run():
        out, err, ms, rc = _run([EXE, "."], APP, {"PT_MODE": "diff"})
        if err:
            return False, err, {}
        data, perr = _last_tag(out, "DIFF_UI")
        if perr:
            return False, perr + "｜" + (out or "")[-300:], {}
        ok = rc == 0 and data.get("ok") is True
        return ok, None if ok else "对比界面断言未全过：" + json.dumps(
            data.get("failed"), ensure_ascii=False)[:300], {
            "checks": data.get("checks"), "failed": data.get("failed")}
    return run


def case_cli():
    """命令行批量入口：check/split/arrange/merge/nup/diff/pagenum/rotate + 目录批量 + 加密/损坏/重名/参数错，
       193 条断言全部以 MuPDF 反查产物（张数 · 取文 · 页框 · 书签 · 像素 · 转向；「文字挪了」那条
       先钉死「词一字不差、首词框挪 16–18 磅」再要求判 textMoved 且 --strict 退出码 1）；
       --by-size 查两头
       （双大图页.pdf 真拆到达标；大图页.pdf 拆不动必须 over + WARN 如实报）；
       --dry-run 查四路（split / arrange / merge / nup）只算不写、目录都不建。"""
    def run():
        out, err, ms, rc = _run([sys.executable, "tests/test_cli.py"], ROOT, timeout=900)
        if err:
            return False, err, {}
        data, perr = _last_tag(out, "CLI_TEST")
        if perr:
            return False, perr + "｜" + (out or "")[-300:], {}
        ok = rc == 0 and data.get("ok") is True
        return ok, None if ok else "命令行断言未全过：" + json.dumps(
            data.get("failed"), ensure_ascii=False)[:300], {
            "cases": data.get("cases"), "failed": data.get("failed")}
    return run


def case_manifest():
    """拆分清单：书签 / 固定页数 / 关键词三种拆法的 manifest 与落盘产物逐项对拍（页数、范围、正文、书签）。"""
    def run():
        if not os.path.exists(TESTS + "/outline/目录样本.pdf"):
            _run([sys.executable, "tests/make_outline.py"], ROOT, timeout=300)
        if not os.path.exists(TESTS + "/keyword/关键词样本.pdf"):
            _run([sys.executable, "tests/make_keyword.py"], ROOT, timeout=300)
        out, err, ms, rc = _run([sys.executable, "tests/test_manifest.py"], ROOT, timeout=600)
        if err:
            return False, err, {}
        data, perr = _last_tag(out, "MANIFEST_TEST")
        if perr:
            return False, perr + "｜" + (out or "")[-300:], {}
        ok = rc == 0 and data.get("ok") is True
        return ok, None if ok else "清单断言未全过：" + json.dumps(
            data.get("failed"), ensure_ascii=False)[:300], {"cases": data.get("cases"), "failed": data.get("failed")}
    return run


def case_build():
    def run():
        out, err, ms, rc = _run([sys.executable, "build_single.py"], ROOT, timeout=300)
        if err:
            return False, err, {}
        path = ROOT + "/分页工具-网页版.html"
        size = os.path.getsize(path) if os.path.exists(path) else 0
        return rc == 0 and size > 2_000_000, None if rc == 0 and size else "重打失败：" + (out or "")[-200:], {"bytes": size}
    return run


def case_distribution():
    out, err, _, rc = _run([sys.executable, "scripts/build_release.py", "web"], ROOT)
    if err or rc != 0:
        return False, err or "网页发布包构建失败：" + (out or "")[-300:], {}
    out, err, _, rc = _run([EXE, "tests/test_distribution.cjs"], ROOT, timeout=180)
    if err:
        return False, err, {}
    data, perr = _last_tag(out, "DISTRIBUTION")
    if perr:
        return False, perr, {}
    checks = data.get("checks", [])
    ok = rc == 0 and data.get("ok") is True and bool(checks) and all(c.get("ok") is True for c in checks)
    return ok, None if ok else "HTTP 分发流程失败", {"checks": len(checks), "failed": [c for c in checks if not c.get("ok")]}


CASES = [
    ("build", "重打单文件网页版", case_build(), True),
    ("engine", "引擎用例（17 例）", case_engine, False),
    ("single", "单文件离线闭环（识别+缩略图+拆分）", case_ui("SINGLE", "single"), False),
    ("organize", "页面整理 + 书签 + 裁边截图", case_ui("ORGANIZE", "organize"), False),
    ("extras", "校验/预测/插页/导出/盖章/裁边/压缩/上限/扫描件", case_ui("EXTRAS", "extras"), False),
    ("encrypted", "加密 PDF 界面闭环", case_ui("ENCRYPTED", "encrypted"), False),
    ("repair", "损坏修复 + 结构体检闭环", case_ui("REPAIR", "repair"), False),
    ("meta", "隐私信息清洗界面闭环", case_meta_ui(), False),
    ("metaprobe", "清洗引擎探针 + MuPDF 反查", case_meta_engine(), False),
    ("redact", "页面抹字界面闭环（填词→清洗→回读产物）", case_redact_ui(), False),
    ("redactprobe", "抹字引擎探针 + MuPDF 反查", case_redact_engine(), False),
    ("hiddenprobe", "隐藏内容抹字探针 + MuPDF 六个藏字位反查", case_hidden(), False),
    ("areaprobe", "按区域抹字探针 + MuPDF 反查（圈里必没 · 圈外一模一样）", case_area_engine(), False),
    ("areaui", "圈区域抹字界面闭环（填毫米→加圈→清洗→回读产物）", case_area_ui(), False),
    ("markprobe", "盖水印引擎探针 + MuPDF 反查（正文一字不动 · 块数与墨迹成正比）", case_mark_engine(), False),
    ("markui", "盖水印界面闭环（填字→平铺→出件→回读产物）", case_mark_ui(), False),
    ("subset", "字体瘦身引擎探针 + MuPDF 反查（取文一致 · 渲染像素一致）", case_subset(), False),
    ("audit", "操作留痕界面闭环 + 导出留痕表", case_ui("AUDIT", "audit"), False),
    ("merge", "合并（书签三模式）", case_ui("MERGE", "merge"), False),
    ("mobile", "手机宽度 390 无溢出", case_mobile(), False),
    ("probe", "结构体检全量对照", case_probe(), False),
    ("form", "表单字段读写探针 + MuPDF 反查（值写进去 · 版式逐字节不动）", case_form_engine(), False),
    ("flat", "表单压平探针 + MuPDF 反查（值烘进纸面 · 控件清空 · 原始流不动）", case_flat_engine(), False),
    ("formui", "填表格字段界面闭环（读清单→改值→出副本→压平→回读）", case_form_ui(), False),
    ("nupprobe", "拼图（几合1）探针 + MuPDF 反查（张数不多不少 · 逐格取文与像素对拍 · 格外必须白）", case_nup_engine(), False),
    ("nupui", "拼图界面闭环（填格数→选纸型→挑页→出件→回读纸上的字）", case_nup_ui(), False),
    ("pagenumui", "加页码界面闭环（填格式→选位置→出件→回读页码与正文）", case_pagenum_ui(), False),
    ("searchableui", "扫描件转可搜索：桌面 UI 真 OCR → 可搜索 PDF", case_searchable_ui(), False),
    ("rotateprobe", "转方向引擎探针 + MuPDF 反查（每页转向 · 显示尺寸 · 词框与四角 · 逐页像素）", case_rotate_engine(), False),
    ("rotateui", "转方向界面闭环（选角度→选页→出件→回读转向与原文）", case_rotate_ui(), False),
    ("attachrm", "界面按名字删附件（勾选删→出件回读→全删→空勾拦下）", case_attachrm_ui(), False),
    ("objstm", "写出体检：对象流 + 版本下限警告", case_objstm(), False),
    ("cli", "命令行批量入口（check/split/arrange/merge/nup + 目录批量）", case_cli(), False),
    ("manifest", "拆分产物清单（书签 / 页数 / 关键词 → 与落盘产物逐项对拍）", case_manifest(), False),
    ("diffui", "两版对比界面闭环（选两份→逐页比→自比→交换→只读）", case_diff_ui(), False),
    ("distribution", "HTTP 在线拆分 + 离线下载 + 手机下载页", case_distribution, False),
]


def main():
    try:
        sys.stdout.reconfigure(errors="replace")
    except Exception:
        pass
    args = [a for a in sys.argv[1:]]
    only_build = "--build" in args
    args = [a for a in args if not a.startswith("--")]
    if "--list" in args or "--list" in sys.argv[1:]:
        for k, label, _, skip in CASES:
            print("%-9s %s%s" % (k, label, "（默认只在 --build 时跑）" if skip else ""))
        return 0
    selected = []
    for k, label, fn, default_skip in CASES:
        if args:
            if k in args:
                selected.append((k, label, fn))
        else:
            if default_skip and not only_build:
                continue
            selected.append((k, label, fn))
    missing = [a for a in args if a not in [c[0] for c in CASES]]
    if missing:
        print("未知用例名：" + ",".join(missing) + "（--list 看全部）")
        return 2
    if not os.path.exists(EXE):
        print("找不到 Electron runtime：" + EXE)
        return 2

    results = []
    all_ok = True
    for k, label, fn in selected:
        sys.stdout.write("· %-9s %s ... " % (k, label))
        sys.stdout.flush()
        t0 = time.time()
        try:
            ok, err, detail = fn()
        except Exception as e:
            ok, err, detail = False, "%s: %s" % (type(e).__name__, e), {}
        ms = int((time.time() - t0) * 1000)
        results.append({"name": k, "label": label, "ok": ok, "error": err,
                        "detail": detail if isinstance(detail, dict) else {}, "ms": ms})
        print("%s  %.1fs%s" % ("通过" if ok else "未通过", ms / 1000.0,
                               "" if ok else "  " + str(err)))
        all_ok = all_ok and ok

    report = {"ok": all_ok, "at": time.strftime("%Y-%m-%d %H:%M:%S"), "results": results}
    with open(TESTS + "/regress-report.json", "w", encoding="utf-8") as f:
        json.dump(report, f, ensure_ascii=False, indent=2)
    passed = sum(1 for r in results if r["ok"])
    print("\n合计 %d/%d 通过；明细见 tests/regress-report.json" % (passed, len(results)))
    return 0 if all_ok else 1


if __name__ == "__main__":
    sys.exit(main())
