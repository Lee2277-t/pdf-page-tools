> 本文原为 README 的「八、自测方法」，拆分时正文逐字保留，只把跨章节的「见第 X 节」改成了相对链接。返回 [README](../README.md)。

## 八、自测方法

先装校验依赖：`pip install -r requirements.txt`（只用于测试脚本，应用本身不依赖 Python）。


**日常只用记一条命令**——它把「重建单文件 + 17 个引擎用例 + 18 个界面模式 + 隐私清洗、页面抹字（正文、隐藏内容、图片页、**圈区域**、**按规律**各一套反查）、**盖水印（引擎探针 + MuPDF 反查 + 界面闭环）**、字体瘦身 + 操作留痕 + 合并 + 手机布局 + 体检全量对照 + 写出体检 + **表单字段读写与压平（引擎探针 + MuPDF 反查 + 填表界面闭环，压平把当前外观烘进纸面、控件与 `AcroForm` 删干净）** + **拼图（引擎探针 + MuPDF 反查 + 拼图界面闭环，含小册子、整张纸统一缩放、沿用原件书签、每格印页码与「每份产物不超过」）** + **命令行批量入口（298 条断言 + MuPDF 反查，含按书签拆、按关键词拆、split / arrange / merge / nup 四路干跑、两版对比页序对齐与像素 / 挪字夹具前提、内嵌附件清单、导出与按名字删除、加页码、表单压平、表单字段清单与填值（多选按原始 `/V` 数组复核，`needAfter` 与「填过的件压平必被拒」也钉住））** + **两版对比界面闭环（67 条，含导出对比报告 CSV、可选像素比对与「字没变 · 位置挪了」）** + **内嵌附件界面闭环（附件数 / 清单 / 导出 / 源文件不变）** + **附件面板删附件（勾选删 / 全删 / 空勾拦下 / 留痕）** + **加页码（引擎探针 + MuPDF 反查 + 界面闭环，页码是可选中、可搜索的真文字，条件写 `/PageLabels`）** + **转方向（引擎探针 + MuPDF 反查 + 界面闭环，只改每页 `/Rotate`，正文与文字一个字节不动）**」共 **34 项测试**串起来（带 `--build` 时上面多一行 `build` 重打包，所以末行是 `合计 35/35`），十几分钟出结果（轮 49 历史实测各项相加 **416.6 秒**，即把逐项打印的秒相加；报告里原始毫秒相加是 416,637 ms；轮 48 是 400.9 秒 / 400,926 ms；轮 47 是 450.6 秒 / 450,582 ms；轮 46 是 454.9 秒 / 454,925 ms；轮 45 是 590.3 秒 / 590,291 ms；轮 44 是 447.9 秒 / 447,903 ms；轮 43 是 450.6 秒 / 450,637 ms；轮 42 是 451.3 秒 / 451,336 ms；轮 41 是 534.5 秒 / 534,499 ms；轮 40 是 435.7 秒 / 435,675 ms；轮 39 是 396.0 秒 / 395,965 ms；轮 38 是 310.1 秒 / 310,128 ms，轮 37 是 308.2 秒 / 308,155 ms，轮 36 是 319.9 秒 / 319,873 ms，轮 35 是 310.0 秒 / 310,038 ms，轮 34 是 332.8 秒 / 332,750 ms，轮 33 是 453.6 秒 / 453,606 ms；轮 32 是 412.8 秒 / 412,773 ms，轮 31 是 323.3 秒 / 323,331 ms，轮 30 是 321.5 秒 / 321,496 ms，轮 29 是 348.0 秒 / 348,038 ms，轮 28 是 361.4 秒 / 361,414 ms，轮 27 是 293.2 秒 / 293,222 ms，轮 26 是 351.7 秒 / 351,658 ms，轮 25 是 288.7 秒 / 288,704 ms，轮 24 是 280.4 秒 / 280,379 ms，轮 23 是 284.4 秒 / 284,430 ms，轮 22 是 374.8 秒 / 374,795 ms，轮 20 是 391.9 秒 / 391,855 ms，单项耗时在同一台机器上会随负载抖，别拿它当基线），每项打印一行 `通过 / 失败 + 耗时`，明细写 （本机验证产物，未随仓库发布）（夹具缺失会自己补生成）：

```bash
cd pdf-page-tools
python tests/regress.py --build      # 连单文件网页版一起重建，再跑全部 35 项测试（连 `build` 一行共 36 行）
python tests/regress.py nupprobe nupui  # 只跑某几项（按 --list 里的用例名，空格分隔）
python tests/regress.py --list       # 列出全部 36 行的名字与说明（`build` + 35 项测试）
```

退出码非 0 就是里有失败项。下面是逐项的手工命令（排查单个环节时用）：

在 `pdf-page-tools` 下：

```bash
# 1. 重新生成单文件网页版
python build_single.py

# 2. 跑 17 个引擎用例（产物写到 tests/out）
cd tests/electron-app
(unset ELECTRON_RUN_AS_NODE; "desktop/runtime/electron.exe" .)

# 3. 用本机 Word / PowerPoint 真打开所有产物
cd ..
powershell -NoProfile -ExecutionPolicy Bypass -File "tests/validate_outputs.ps1"

# 4. 单文件网页版离线闭环（识别 + 缩略图 + 拆分）
cd electron-app
(unset ELECTRON_RUN_AS_NODE; PT_MODE=single "desktop/runtime/electron.exe" .)

# 5. 桌面版原生写入自检
cd ../../desktop
(unset ELECTRON_RUN_AS_NODE; PT_TEST_DIR="tests/desktop-out" PT_E2E=1 "desktop/runtime/electron.exe" .)

# 6. 页面整理 + 书签 + 合并页码 + 裁边虚线框截图验收（写 tests/organize-report.json）
cd ../tests/electron-app
(unset ELECTRON_RUN_AS_NODE; PT_MODE=organize "desktop/runtime/electron.exe" .)
# 对单文件网页版跑同一套（PT_ORG_SINGLE=1），或手机宽度（PT_ORG_MOBILE=1）

# 7. PPT 按节拆 + 停止按钮 + 自动校验/CSV + 体积预测（含扫描件）+ PDF/PPT 跨文件插页 + 共用资源预警 + 文字稿/图片导出 + 页角盖章（拆分与整理两条路径）+ 裁边（四方向 CropBox / 先裁后盖 / 裁过头报错 / 自动找边界 / 界面闭环）+ 压缩（JPEG / Flate 重编码 / SMask 跳过 / 目标体积 / 够不到如实说 / 纯文字不动 / 界面闭环）+ **每份产物体积上限**（逐份判定 / 数值必拒 / 界面闭环 / 留空必拦）+ 网页版扫描件提示（写 tests/extras-report.json）
(unset ELECTRON_RUN_AS_NODE; PT_MODE=extras "desktop/runtime/electron.exe" .)

# 8. Word 精确按页端到端（需要本机 Word，在 desktop/ 下跑）
cd ../../desktop
(unset ELECTRON_RUN_AS_NODE; PT_WORD_TEST="fixtures/验收资料.docx" "desktop/runtime/electron.exe" .)
# 成功标志：WORDTEST {"ok":true,"pages":7,"count":7,...}
# 失败时加 PT_WORD_DEBUG=1，会打印 word_exact.ps1 的分步日志

# 9. 扫描件 OCR 端到端（桌面版，用系统自带引擎，不需要联网）
(unset ELECTRON_RUN_AS_NODE; PT_OCR_TEST=1 "desktop/runtime/electron.exe" .)
# 成功标志：OCRTEST {"hit":true,"scanFiles":1,"scanPages":1,"status":"完成"}
# 这一步会先把窗口隐藏，用来验证「窗口不在前台时也能渲染完一页」

# 10. 加密 PDF 端到端（密码弹窗：先错后对 / 产物加密 / 权限位 / 另存无密码副本 / 取消后跳过）
cd ../tests/electron-app
(unset ELECTRON_RUN_AS_NODE; PT_MODE=encrypted "desktop/runtime/electron.exe" .)
# 成功标志：ENCRYPTED {"ok":true,"pages":6,"outputs":6,...}
# 产物写到 tests/out/encrypted/，截图刷新 tests/ui-screenshot-encrypted*.png

# 11. 损坏 PDF 自动修复 + 结构体检界面闭环（4 份损坏件从真实拖放入口进界面 → 自动修复标记 + 预览 + 拆分；每份再点「体检结构」并点导出 CSV）
cd ../tests/electron-app
(unset ELECTRON_RUN_AS_NODE; PT_MODE=repair "desktop/runtime/electron.exe" .)
# 成功标志：REPAIR {"ok":true,"cases":4,"outputs":6,"checks":6,"rej":null,"errs":[]}
# 损坏夹具由 python tests/make_damaged.py 生成到 tests/damaged/
# 独立复核（MuPDF 当裁判，需要本机 PyMuPDF）：
#   python tests/oracle_damaged.py          → tests/damaged-oracle.json（各家能否打开对照）
#   python tests/oracle_verify_repaired.py  → 复核产物页数 / 逐页文字 / 首页像素与原件一致
# 结构体检全量对照（全部 fixtures + damaged，17 份）：
#   ELECTRON_RUN_AS_NODE=1 ./desktop/runtime/electron.exe tests/probe_check.cjs → tests/check-report.json
# 写出体检（对象流是否真生效 + 版本下限警告，15 条断言）：
#   ELECTRON_RUN_AS_NODE=1 ./desktop/runtime/electron.exe tests/probe_objstm.cjs → tests/objstm-report.json（成功标志：OBJSTM {"ok":true}）

# 12. 清除隐私信息：夹具 → 引擎探针（7 个清洗件 + 9 断言）→ MuPDF 反查 → 界面闭环（5 个子场景）
cd ../tests/electron-app
python ../make_meta.py                                            # 生成 tests/meta/ 4 份夹具
ELECTRON_RUN_AS_NODE=1 ../../desktop/runtime/electron.exe ../probe_meta.cjs   # 成功标志：META {"failed":0}
python ../check_meta.py                                           # 成功标志：META_CHECK {'cases': 7, 'failed': 0}
(unset ELECTRON_RUN_AS_NODE; PT_MODE=meta "desktop/runtime/electron.exe" .)
# 成功标志：META {"ok":true,...}；产物在 tests/out/meta/，截图 tests/ui-screenshot-meta.png
```

```bash
# 13. 页面抹字：引擎探针（9 个作业，含 4 档规律 + 6 条闸门）→ MuPDF 反查（9 份产物）→ 界面闭环（10 个子场景）
cd ../tests/electron-app
ELECTRON_RUN_AS_NODE=1 ../../desktop/runtime/electron.exe ../probe_redact.cjs   # 成功标志：REDACT {"ok":true,...}，产物在 tests/redact/out/
python ../check_redact.py                                                       # 成功标志：逐份打印「墨迹 N→M」「删掉 N 个字」，末行「全部吻合」
(unset ELECTRON_RUN_AS_NODE; PT_MODE=redact "desktop/runtime/electron.exe" .)
# 成功标志：REDACT {"ok":true,"cases":8,...}；产物在 tests/out/redact/，截图 tests/ui-screenshot-redact.png
```

```bash
# 13b. 隐藏内容抹字：夹具（词埋在正文 / 批注正文 / 出现流 / 表单值 / 书签标题 / 整页扫描图）→ 探针 6 个作业 → MuPDF 六个藏字位反查
cd ../tests/electron-app
python ../make_hidden.py                                                        # 缺夹具时才需要：生成 tests/hidden/ 三份占位件
ELECTRON_RUN_AS_NODE=1 ../../desktop/runtime/electron.exe ../probe_hidden.cjs   # 成功标志：HIDDEN {"ok":true,...,"pic":"1"}，产物在 tests/hidden/out/
python ../check_hidden.py                                                       # 成功标志：全份抹/只便签「一处不剩」，关掉隐藏层「还剩 12 处」，不存在的词「13 处原样保留」，扫描页「产物第1页逐像素与原件相同」，末行「全部吻合」
```

```bash
# 14. 操作留痕：真实入口驱动一整批动作（载入 → 体检 → 抹字 → 拦下 → 拆分+校验 → 失败 → 换文件）→ 面板分组数 == 文件数 → 导出 CSV 逐字段还原 → 灌 405 条验上限与「有缺口」
cd ../tests/electron-app
(unset ELECTRON_RUN_AS_NODE; PT_MODE=audit "desktop/runtime/electron.exe" .)
# 成功标志：AUDIT {"ok":true,...,"csv":{"lines":10},"cap":{"dropped":15,"gapNote":true},...}
# 留痕表落在 tests/out/audit/，截图 tests/ui-screenshot-audit.png
```

```bash
# 15. 表单字段读写：夹具（六类字段 + 只读 + 签名 + XFA 副本）→ 引擎探针（8 个作业 + 20 断言）→ MuPDF 反查（版式逐字节）→ 填表界面闭环（11 个子场景，I/J/K 是压平）
cd ../tests/electron-app
python ../make_form.py                                                          # 生成 tests/form/ 三份占位夹具（问卷.pdf / 问卷带XFA.pdf / 无表单.pdf）
ELECTRON_RUN_AS_NODE=1 ../../desktop/runtime/electron.exe ../probe_form.cjs     # 成功标志：FORM {"ok":true,"must":20,"failed":[]}，产物在 tests/form/out/
python ../check_form.py                                                         # 成功标志：每份打印「页数 / 逐页内容流相同 / 控件外观流相同」，末行「全部吻合」
(unset ELECTRON_RUN_AS_NODE; PT_MODE=form "desktop/runtime/electron.exe" .)
# 成功标志：FORM_UI {"ok":true,"cases":11,"rej":null,"errs":[]}；产物在 tests/out/form/，截图 tests/ui-screenshot-form.png
```

```bash
# 15b. 表单压平：夹具（可压平 / 缺外观 / 要重绘 / 带签名）→ 引擎探针（9 作业 + 13 条自检）→ MuPDF 反查（12 条，纸面逐像素）
cd ../tests/electron-app
python ../make_flat.py                                                          # 生成 tests/flat/ 四份夹具（可压平.pdf 2 页 9 控件 / 缺外观的控件.pdf / 要重绘的.pdf / 带签名.pdf）
ELECTRON_RUN_AS_NODE=1 ../../desktop/runtime/electron.exe ../probe_flat.cjs     # 成功标志：FLAT {"ok":true,"must":13,"failed":[]}，产物在 tests/flat/out/
python ../check_flat.py                                                         # 成功标志：CHECK {"ok":true,"jobs":1,"must":12,"failed":[]}，明细写 tests/flat-check.json
```

```bash
# 16. 圈区域抹字：夹具（4 页：读不出字形 / Form 模板 / 整页旋转 90° / 圈里一张图）→ 引擎探针（12 作业 + 20 条自检）→ MuPDF 双向反查（11 例）→ 圈区域界面闭环（7 个子场景）
cd ../tests/electron-app
python ../make_area.py                                                          # 生成 tests/area/圈区域.pdf（40,141 字节）与 tests/area/area.json（圈选块 = 显示坐标 60,60,300,120）
ELECTRON_RUN_AS_NODE=1 ../../desktop/runtime/electron.exe ../probe_area.cjs     # 成功标志：AREA {"ok":true,"must":20,"failed":[]}，产物在 tests/area/out/
python ../check_area.py                                                         # 成功标志：CHECK {"ok":true,"cases":11,"failed":[]}（圈里的必须没、圈外的必须原样且位置不动）
(unset ELECTRON_RUN_AS_NODE; PT_MODE=area "desktop/runtime/electron.exe" .)
# 成功标志：AREA_UI {"ok":true,"cases":7,"rej":null,"errs":[]}；产物在 tests/out/area/，截图 tests/ui-screenshot-area.png
```

```bash
# 17. 盖水印：夹具（5 页：普通正文 / 整页 /Rotate 90 / 整页中灰图 / 120×80 磅小页 / 不勾的页）→ 引擎探针（32 作业 + 69 条自检，文字 13 个作业 + 图片 9 个 + 逐页变化 5 个 + 叠层 5 个）→ MuPDF 反查（48 例）→ 盖水印界面闭环（13 个子场景，截图拍的是「文字 + 逐页变化」那一档）
cd ../tests/electron-app
python ../make_mark.py                                                          # 生成 tests/mark/水印夹具.pdf（6,319 字节）、tests/mark/mark.json（逐页几何 + 占位水印文字）与四张图片夹具（logo.png 1,252 字节 / logo.jpg 4,512 / logo_big.png 30,089 / notimage.txt）
(unset ELECTRON_RUN_AS_NODE; PT_MODE=markengine "desktop/runtime/electron.exe" .)
# 成功标志：MARK {"ok":true,"must":69,"failed":[]}；产物在 tests/mark/out/（24 份），逐作业计数写 tests/mark-report.json
python ../check_mark.py                                                         # 成功标志：MARKCHECK {"ok":true,"cases":48,"failed":[]}（正文逐字没动 · 块数与行带×列带吻合 · 未勾页逐像素全等 · 图片页挂的张数与像素尺寸对得上 · 逐页变化按页对 · 背景层「字芯一个不许多」与前景层「必须压灰」两条同时成立）
(unset ELECTRON_RUN_AS_NODE; PT_MODE=mark "desktop/runtime/electron.exe" .)
# 成功标志：MARK_UI {"ok":true,13 个子场景,"rej":null,"errs":[]}；产物在 tests/out/mark/，截图 tests/ui-screenshot-mark.png（文字档：{n}/{total} 模板 + 「叠在哪」那行）

# 18. 拼图（几合 1）与小册子：夹具（6 页：常规页 / 整页 /Rotate 90 / 裁剪框不在原点且框外多画一行字 / 120×80 磅小附页 / 一张纯深蓝底图（240×340） / 带跳转链接与文本控件的页；页 1 另有高亮与带弹窗的便签）→ 引擎探针（45 作业 + 100 条自检）→ MuPDF 反查（33 份产物 / 146 条书签）→ 拼图界面闭环（18 个子场景）
python ../make_nup.py                                                           # 生成 tests/nup/拼图夹具.pdf（8,213 字节、6 页）、tests/nup/带书签.pdf（9,022 字节、两层目录）、tests/nup/大图页.pdf（241,233 字节、两页铺满噪点图）与它的 ICC 版（241,229 字节，量「压不动」用），另写 tests/nup/nup.json（逐页几何 + 取文对照）
ELECTRON_RUN_AS_NODE=1 ../../desktop/runtime/electron.exe ../probe_nup.cjs       # 成功标志：NUP {"ok":true,"must":100,"failed":[]}；产物在 tests/nup/out/（33 份），逐作业计数写 tests/nup-report.json
python ../check_nup.py                                                          # 成功标志：CHECK {"ok":true,"jobs":33,"failed":[]}（张数 == ceil · 逐字位置与摆位对拍 · 逐格像素优于「平移 3 磅」对照 · 格外采样全白 · 内容流只准 q/cm/Do/Q · 框外那行字零出现 · 图片字节原样 · 同页四格只抄一份 · 描边只加线 · **小册子折读序** · **统一缩放每格 k 相等** · **书签 146 条落点 0.000 磅（含沿用原件那份按夹具独立推树）** · **页码字号 7 / 灰度 0.45 / 落在格底**）
(unset ELECTRON_RUN_AS_NODE; PT_MODE=nup "desktop/runtime/electron.exe" .)
# 成功标志：NUP_UI {"ok":true,"cases":18,"rej":null,"errs":[]}；产物在 tests/out/nup/，截图 tests/ui-screenshot-nup.png
# 想逐步看界面跑到哪一步：命令前加 NUP_TRACE=1，会把每一趟的作业、汇总、回读结果按行打到标准输出
# 逐格像素对拍有一条量具底线：格子任一边短于 24 像素时抗锯齿主导、对拍分没有分辨力，这类格子按「豁免」计（参考图已对齐像素相位，容差 0.5；实测 121 格参与对拍 / 1 格豁免，底线是至少查 80 格、豁免不超过 1 格）
```

```bash
# 19. 命令行批量入口：十一个动作（含只读的两版对比、内嵌附件清单 / 导出 / 按名字删除，加页码、转方向、表单压平、表单字段读写）+ 目录批量 + 加密 / 损坏 / 重名 / 参数错 + 四路干跑 + 两版对比的页序对齐 + 按书签拆 + 按关键词拆，298 条断言全部用 MuPDF 反查产物（张数 · 取文 · 页框 · 书签 · 关键词命中页与其余页 · 像素 · 转向 · 附件 sha256 与内容真删 · 页码字号与落点 · 压平后的控件与填写值 · 填表后的字段值（含多选 `/V` 数组）· 填值产物带 `NeedAppearances` 时压平必被拒）并钉住「命令行不带 pixel」
python tests/test_cli.py
# 成功标志：CLI_TEST {"ok":true,"cases":298,"failed":[]}；明细写 tests/cli-report.json，产物在 tests/cli/
# --dry-run 干跑：split 报 6 份名字 / 页数 / 体积但不建目录；arrange 撞到同名照样退 1、--force 放行也不写；
#   merge 报 8 页产物名不落盘；nup 报 3 张纸 + 产物名；check 带 --dry-run 退 2（选项归属）
# --by-size 查两头：双大图页.pdf（两页各一张不同的图）必须真拆到每份 ≤ 0.2 MB；大图页.pdf（两页共用同一张图）拆不动，
#   必须照交两份、报告 files[0].over 点名、控制台打 WARN，而不是悄悄交超标的份
# 直接手工跑一条（ELECTRON_RUN_AS_NODE 由 bat 负责设，手工跑要自己带）：
#   desktop\命令行版.bat split  tests\nup\拼图夹具.pdf --every 2 --out tests\cli\手工
#   desktop\命令行版.bat check  fixtures\审计证据汇编.pdf --strict
#   desktop\命令行版.bat pagenum tests\nup\拼图夹具.pdf --format "Page {n} of {total}" --position tr --size 9
#   desktop\命令行版.bat rotate  tests\rotate\四向.pdf --angle 90 --mode add --pages "1-3"
#   desktop\命令行版.bat split  tests\outline\目录样本.pdf --by-bookmark --level 2 --out tests\cli\手工
#   desktop\命令行版.bat split  tests\keyword\关键词样本.pdf --keyword "INVOICE,CONTRACT" --out tests\cli\手工
#   desktop\命令行版.bat attachments tests\attach\附件样本.pdf --remove "说明.txt,page-af.txt" --out tests\cli\手工
#   desktop\命令行版.bat attachments tests\attach\附件样本.pdf --remove-all --out tests\cli\手工 --dry-run
#   ｜加页码的 --format 只收 ASCII（内置 Helvetica，不嵌入）；放不下的页进报告 skippedPages，不硬画
#   ｜转方向只收 90 的整数倍（负角度归一）；--mode add 是在当前方向上叠（再转 0° 当场拒），--mode set 是直接设为（可用 0 复位）
```

其他辅助脚本：

- `tests/make_encrypted.py`：生成加密测试夹具（6 页合成底稿 + RC4-128 / AES-128 / AES-256 / 中文密码 / 仅权限密码 5 份小文件，需要 PyMuPDF）；
- `tests/make_damaged.py`：从同一份健康件制造 8 类结构损坏（startxref 指偏 / xref 偏移错位 / 尾部截断 / 头部塞垃圾 / 缺 `%%EOF` / 条目误标空闲 / `/Root` 改坏 / 交叉引用流损坏），写 `tests/damaged/`；
- `tests/oracle_damaged.py`：同一批损坏件交给本机 MuPDF 试开，产出「各家能不能读」对照表 `tests/damaged-oracle.json`；
- `tests/oracle_verify_repaired.py`：用 MuPDF 独立复核本工具修复后的产物（页数、逐页文字、首页 72dpi 像素是否与健康原件相同）；
- `tests/probe_damaged_ours.cjs`：量化对照——同一批损坏件在「pdf-lib 直读」与「经 `PT.crypt.repair` 修复」两条路径下的页数与耗时（`tests/damaged-ours.json`，[measurements.md](measurements.md) 的对照表数据来源）；
- `tests/probe_check.cjs`：结构体检全量对照——把 `fixtures/` 与 `tests/damaged/` 全部 PDF（17 份）逐个交给 `PT.crypt.check`，输出「健康 / 有警告 / 可修复 / 救不回」、页数、对象数、修复结论与耗时，写 `tests/check-report.json`；任何一份抛异常就退出码非 0；
- `tests/probe_objstm.cjs`：**写出体检**——同一份件开 / 关对象流各存一次算体积差，六个产品出口（拆分 / 合并 / 整理 / 压缩 / 清洗 / 抹字）逐个确认产物里真的带对象流且能再次体检通过，再把文件头版本降级验证「自称低于特性下限」的警告该响的响、对照组（RC4-128）不该响的不响，共 15 条断言，写 `tests/objstm-report.json`；
- `tests/make_meta.py`：生成 `tests/meta/` 的 4 份隐私信息夹具（写满 `/Info` + XMP + 附件 + 批注 + XFA 的「带隐私信息.pdf」、带 2 层增量更新的「改过两版.pdf」、本来干净的「干净件.pdf」、带签名域的「带签名域.pdf」），占位文案，不含真实个人信息；
- `tests/probe_meta.cjs`：清洗引擎探针——7 个清洗组合（默认 / 留附件批注 / 中性署名 / 改过两版默认 / 连历史 / 干净件 / 签名强清）直接调 `PT.pdf.cleanMetadata`，产物写 `tests/meta/out/`，并跑 9 条断言（带签名默认拒绝、二次清洗无新增可清项、每行页数不变）；`META {"failed":0}` 才算过；
- `tests/check_meta.py`：拿本机 MuPDF 当独立裁判复核上面 7 份产物——逐页文字与原件相等、**解压后的对象与流**里搜不到隐私字样、勾选保留的项确实还在、`startxref` 层数为 1、`metadata` / 附件数 / 批注作者 / 中性 `producer` 逐个对；
- `tests/make_attach.py`：生成 `tests/attach/附件样本.pdf`（2 页 + 4 个附件：79 字节 UTF-8 文本、16 KB 二进制、一个真 ASCII85 压缩的样本、文件名带 `../../` 的逃逸样本）与 `tests/attach/无附件.pdf`，占位内容；同一趟用 MuPDF 独立取出每个附件的字节，把名字 / 体积 / 描述 / sha256 写成 `tests/attach-oracle.json`，命令行与界面断言都拿它当裁判（PyMuPDF 这条通道只当校验器，不进产品代码）；
- `tests/probe_redact.cjs`：抹字引擎探针——9 个作业（轮 4 的整份 3 词 / 隐私件 / 两层增量件 / 不存在的词 / 只第 3 页，轮 45 的 4 档规律：数字串 / 不分大小写 / 同义词 / 与字面混用）直接调 `PT.pdf.redact`，产物写 `tests/redact/out/`，并断言加密件、空关键词、写错的正则、量词套量词四条**必须被拒绝**，而安全正则与「只给规律」两条必须放行且真命中；`REDACT {"ok":true}` 才算过；
- `tests/check_redact.py`：同样拿 MuPDF + PIL 当独立裁判复核那 5 份产物——扫过的页读不出关键词而原件读得出、逐页**只允许出现删除**且删掉的字数等于「词长 × 出现次数」、改过的页墨迹变少但不空白、**没点名的页逐像素一致**；
- `tests/make_hidden.py`：生成 `tests/hidden/` 的三份占位夹具（`带批注与表单.pdf`：同一个占位词埋进正文 3 页 + 批注弹框正文 + 批注出现流里的浮字 + 表单填写值 + 2 条书签标题；`只便签.pdf`：只有批注与书签、正文里没有这个词；`扫描页.pdf`：把字画进像素后整页当一张图贴回去，文字层 0 个字符），全部占位文案，不含真实信息；
- `tests/probe_hidden.cjs`：隐藏内容抹字引擎探针——同一份夹具跑 6 个作业（全份抹 / 只第 1 页 / **关掉隐藏层** / 只便签 / 不存在的词 / **整页扫描图**）直接调 `PT.pdf.redact`，产物写 `tests/hidden/out/`，逐作业报「命中几处、隐藏层抹掉几处、出现流扫了几段、哪几类被抹（批注正文 / 表单填写值 / 书签标题）、几处归不到页、自查残留」，扫描页另报 `imageOnly` 认出的页；`HIDDEN {"ok":true}` 才算过；
- `tests/check_hidden.py`：用本机 MuPDF 把产物的**六个藏字位逐路反查**——页面文字层、每条批注的 content/subject/name、每个控件的填写值、书签标题、**逐个对象的明文与 `<HEX>` 字符串**（正则解析 pdf-lib 产物在这一路会假绿，因为对象藏在对象流里，必须先解压）、以及解压后每个流的原始字节；同时用 `difflib` 认定「只许删不许增」、用 72dpi 墨迹数证明字画不出来了但页面没空。三条硬判据：勾着隐藏层的两份**一处不剩**、对照组（关掉隐藏层）**必须还剩**（防的是以后有人把这层改回去却没人发现）、只指定第 1 页时第 1 页干净而别处照旧留全；扫描页另加一条**产物第 1 页与原件逐像素相同**（认得出是图片页、但绝不谎称抹过）；末行「全部吻合」才算过；
- `tests/make_area.py`：生成 `tests/area/圈区域.pdf`（4 页 / 40,141 字节，全占位文案）与 `tests/area/area.json`——**四页各挑一种难点**：第 1 页用未嵌入的 `helv` 直写（没有 `/ToUnicode`，专门验「读不出字形也照删」）+ 一条压着圈下边界 + 两条在圈外；第 2 页把字画在 Form XObject 里、整块 1.667 倍摆进 `60,60,560,260`；第 3 页整页 `/Rotate 90`；第 4 页圈里贴一张图 + 一行与图重叠的字。`area.json` 钉住圈选块 = 显示坐标 `(60, 60, 300, 120)` 与十个占位串，探针与 MuPDF 反查都从这里取数，免得三份脚本各写一份坐标；
- `tests/probe_area.cjs`：圈区域抹字引擎探针——同一份夹具跑 **12 个作业**（全圈四页（第 4 页那块盖白，其余盖黑） / 只圈模板页 / 只圈旋转页 / 圈住空白 / 卡着边界 / 一页两块黑+红 / 页号超了 / 没勾这页 / 纯关键词 / 又圈又删词 / 干跑不落盘 / 收不了的圈）+ 空清单必抛，**20 条自检**（`AREA {"ok":true,"must":20,"failed":[]}`）。除逐作业报 `rects runs codes blind approx fill imgIn left` 与逐页报数外，还钉住三条防误删的不变量：**块里没有字就一条不删**、**块右边界外 25 pt 的邻行一个字节不动**、**没有一页被当成「读不懂」而跳过**，外加「产物页数恒为 4」「干跑不落盘也照样出计数」「缺页号与零宽的圈不收」。产物写 `tests/area/out/`；
- `tests/check_area.py`：用本机 MuPDF 把这批产物**双向反查**（`CHECK {"ok":true,"cases":11}`）——取词前先 `page.remove_rotation()`（这样裁判的读数与界面口径同为「显示坐标」），然后逐页核：**圈里的词必须一个不剩**、**圈外的词必须都在且矩形一模一样**、逐页相交条数等于引擎报的那页数、圈内每个像素都是那一个颜色（黑 / 白 / 红，白那块压在图片上，免得「盖了没盖都判成白」空转）、没圈的页逐像素与原件一致、第 4 页那张图的 xref 流字节与张数原样、引擎报的 `left / leftNoPos` 必须为 0、干跑不落盘。写这条脚本的理由是「只断言①会放过整页抹平这种假绿」；
- `tests/make_mark.py`：生成 `tests/mark/水印夹具.pdf`（5 页 / 6,319 字节，全占位文案）与 `tests/mark/mark.json`——**五页各挑一种会撞上的情形**：第 1 页普通正文（A4 竖，也是「墨迹数与块数成正比」的基准页）、第 2 页整页 `/Rotate 90`（验水印在屏幕上读正）、第 3 页整页铺一张中灰 160 的图（底下不是白纸，半透明才判得出「真画下来了」；必须 `keep_proportion=False` 铺满，否则上下留白判不出）、第 4 页故意做小成 120×80 磅（24 磅字怎么都放不下，用来验「放不下就说没盖」而不是硬画到页外）、第 5 页普通正文（只勾别的页时，这页必须一个像素也不动）；同一脚本还生成 `tests/mark/logo.png`（240×90 带透明、蓝底占位标记）、`logo.jpg`（同图白底 JPEG）、`logo_big.png`（1600×1200，验降采样）、`notimage.txt`（验「这不是图片」）；`mark.json` 钉住逐页几何、占位水印文字与图片尺寸，探针与 MuPDF 反查都从这里取数；
- **盖水印引擎探针**（`tests/electron-app/main.cjs` 的 `markEngine()`，`PT_MODE=markengine`）：与其他探针不同，它**必须在窗口里跑**——水印是把字 / 图片光栅化成 PNG 再贴的，`canvas` 与 `createImageBitmap` 都只在页面上下文里有，所以用隐藏 `BrowserWindow(1200×900)` 载 `web/index.html` 后在页内直接调 `PT.pdf.watermark`。同一份夹具跑 **32 个作业**（文字 13：平铺全五页 / 只勾第 1 页 / 同字号单个居中 / 单个左上 / 单个右下 / 只勾旋转页 / 只勾图片页 / 全太大 / 干跑不落盘 / 参数归一 / 没填字 / 只有空格 / `pages:'all'`；图片 9：图片平铺全五页 / 图片单个右下 / 图片只勾旋转页 / 图片太大放不下 / JPEG 源 / 大图降采样 / 图片干跑 / 不是图片 / 没选图片；逐页变化 5：**逐页变化页码 / 逐页变化单个 / 没写占位符就不逐页 / 字面花括号（`vary:false`）/ 逐页变化干跑**；叠层 5（轮 16）：**背景层平铺 / 前景压在字上 / 背景层压在字上 / 背景层逐页变化 / 背景层干跑**），**69 条自检**（`MARK {"ok":true,"must":69,"failed":[]}`）。钉住的不变量：`marked + 没勾 + 放不下 === 5`（**每页都得有交代**）、放不下的那页 `tiles:0` 且带原因、**不写占位符时** `imageObjects === orientations`（每种页面转向各嵌一张，33 / 184 块都共用同一张），**写了 `{n}` / `{total}` 则是「转向 × 写法」各一张**（5 页 5 种写法实际嵌 4 张，第 4 页放不下只烘不嵌）、放不下时**一张图都不嵌**、干跑不落盘但计数照全、参数越界一律归一（角度 `-30→330`、不透明度 `5→1`、字号 `1→4`、间距 `-8→0`、边距 `1000→300`）、图片按原图宽高比算高度且**只缩不虚标**（240×90 原样烘 240×90、1600×1200 降到 360×270、图宽 1200 时报的仍是 1200×450 磅但放不下）、重读产物逐页找得到图片**且像素尺寸等于这一页这一写法烘出来的那张**（不写占位符时就是这一转向那张；`check.missed === 0`）；轮 16 再加三条**「叠法只改落笔、不改行为」**：`layer:'back'` 那份的 `placed / marked / imageObjects / tooBig` **必须与前景那份逐项相等**（不填 `layer` 时 `layer` 字段仍是 `fore`，默认档一个字节没变）、同一块水印压在同一段正文上时**前景与背景两版各 1 块各 1 张图**、背景层干跑同样不落盘（`bytes:false` / `imageObjects:0`）。逐作业计数写 `tests/mark-report.json`，产物写 `tests/mark/out/`（24 份）；
- `tests/check_mark.py`：用本机 MuPDF 把这批产物**反向核对**（`MARKCHECK {"ok":true,"cases":48,"failed":[]}`）——逐页取文（词 + 矩形）与原件一模一样（水印被写成文字、或顺手重排内容流，这条当场红）、没勾的页与「放不下」的页 dpi=72 逐像素全等、把变化像素按行 / 列投影切带后**行带数 × 列带数等于引擎报的块数**、墨迹比等于块数比（±10% 内）、中灰底上最暗像素严格介于水着色与底色之间（证明真是半透明，既没停在底色也没画成实心；图片水印同样按这条判）、旋转页那块在屏幕上是横的且宽高比吻合（图片同样是横的、宽高比 2.67）、左上与右下的墨各落在框的对应角（图片版单独再判一遍）、**新增图片对象数等于引擎报的 `imageObjects` 且原件那张图字节哈希不变**、**每页挂的图 `/Width`/`/Height` 等于引擎报的尺寸**（图片看 `rasters` 这一转向的像素尺寸；逐页变化看**这一页这一写法**烘出来的尺寸，不能拿同转向别的页蒙混）、大图确实降过采样、逐页变化那份**没写占位符的新增图数必须少于它**、`字面花括号` 印的确实是 `{n}`、干跑不落盘（文字 / 图片 / 背景层三种）；**轮 16 那 12 例是成对的，只证一边等于没证**——在 216 dpi 下取「3×3 邻域全黑」的字芯像素（144 dpi 只剩 5 个，量具先要立得住；961 个才够判），**背景版一个字芯都不许多变（0 个、最大差 0 级），同一位置的前景版必须真盖灰 78 个（最大差 60 级）**，两版墨的外框最大差 ≤ 3 磅（只差叠放次序不差位置）、那条含 ` Do` 的流背景版排 `/Contents` 第 1 条而前景版排最后一条（**判据不认绝对条数**，pdf-lib 会在两头各包一条 `q`/`Q`）、背景 + 逐页变化仍四页各挂一张互不相同的图、**第 3 页整页是不透明图时背景版与原件逐像素相同**（「垫在下面看不见」这条边界由判据钉住，不是靠文案自说）。像素判据过 `TOL=12`：页面一旦有带 alpha 的元素，MuPDF 换合成路径，正文抗锯齿整体差 ±1 级，用 0 当门槛会假红；
- `tests/make_form.py`：生成 `tests/form/` 的三份占位夹具（`问卷.pdf`：文本框 + 多行文本 + 只读框 + 勾选框 + 单选组 + 下拉 + 可多选列表 + 父子字段「占位地址.省 / .市」+ 签名域，共 11 条字段字典；`问卷带XFA.pdf`：在前一份基础上塞 4 段 XFA 副本；`无表单.pdf`：故意没有 `/AcroForm`），字段名与取值全是占位文案，不含真实信息；
- `tests/probe_form.cjs`：表单引擎探针——先读清单（`PT.pdf.formFields`），再跑 8 个作业（六类字段一起写 / 取消勾选 / 只读·签名·非法选项·查无此字段·原值重复 / 一个字都不改 / XFA 留与删 / 两条必拒分支），产物写 `tests/form/out/`，共 20 条断言。除「值真的写进去、回读对得上、页数不变、`NeedAppearances` 由 false 变 true、需重绘个数报出来」外，还钉了两条单选不变量：**每条父字段的 `/V` 只认自己控件有的状态**、**一组单选只留一条是选中的**（防的是「同名几条统一写成同一个值」那种看着整齐、读回来却自相矛盾的写法）；`FORM {"ok":true,"failed":[]}` 才算过；
- `tests/check_form.py`：用本机 MuPDF 独立复核那批产物——**逐页 `/Contents` 原始字节与原件完全一致**、**所有控件的 `/AP` 外观流逐字节与原件一致**（这两条是「版式一个字节没动」的硬证据，不是「看起来没变」）、`/V` 与 `/AS` 的实际取值、只读与签名字段确实没被写、XFA 按勾选在不在、`NeedAppearances` 前后值；末行「全部吻合」才算过；
- `tests/make_flat.py`：生成 `tests/flat/` 的四份占位夹具——`可压平.pdf`（2 页 9 个控件：文本 3 · 勾选按钮 4 · 选择框 2，`NeedAppearances=false`）、`缺外观的控件.pdf`（一个控件没有 `/AP /N`）、`要重绘的.pdf`（`/NeedAppearances true`）、`带签名.pdf`（`/FT /Sig`），全占位文案；
- `tests/probe_flat.cjs`：表单压平引擎探针 **9 个作业 / 13 条自检**——可压平件压平（报 `total / drawn / perPage / byFt / purged / 字节`、自查回读）、产物再压一次 `total:0` 不产字节、干跑只报内存预览字节不落盘、五类拒绝（缺外观 / `NeedAppearances` / 签名 / XFA / `SigFlags=3`）逐条命中原因、源文件 sha256 不变；`FLAT {"ok":true,"must":13,"failed":[]}` 才算过；
- `tests/check_flat.py`：用本机 MuPDF 独立反查**只看产物字节与 MuPDF 自己读出来的东西**——产物恰好 1 份；2 页尺寸不变；目录 `/AcroForm` 与 `/SigFlags` 都没了；每页 0 控件 0 批注；**原件每条内容流逐字节原样保留**、新增流里只有带 `PTflat` 的 `Do`；正文仍抽得出标题与全部填写值；**纸面与「原件开 `annots=True` 渲染」144 dpi 逐像素相同（差 0）**，且同一判据下带批注确实多出 5,670 / 3,122 个像素（证明判据非空）；勾选框只烘选中那一档（已勾 187 个深色像素 / 未勾 0）；源文件 sha256 全程不变；`CHECK {"ok":true,"jobs":1,"must":12,"failed":[]}` 才算过，明细写 `tests/flat-check.json`；
- `tests/make_pagenum.py`：生成三份夹具与 `tests/pagenum/oracle.json`——`四向.pdf`（2,069 字节 / 5 页，1–3 页 595×842、`/Rotate` 分别 0 / 90 / 180，第 4 页转 270（显示 842×595），第 5 页 60×40 磅（一段页码加两边距怎么都放不下）；每页印一个原词 `ORIGIN-ZERO / NINETY / ONEEIGHTY / TWOSEVENTY / TINY`）；`平页.pdf`（5 页全 595×842，占位词 `FLAT-ONE…FIVE`，用来验「整份都能加 → 才会写页码标签」）；`罗马页.pdf`（同五页，原件自带 i～v 的 `/PageLabels`，用来验「不覆盖原件标签」）；oracle 记三份文件的 sha256、四向件每页转向 / 尺寸 / 原词矩形、平页件每页原词、罗马页件 MuPDF 读出的 i～v，探针与反查都从这里取数；
- `tests/probe_pagenum.cjs`：加页码引擎探针（node 模式跑）——16 个作业 / 28 条自检（`PAGENUM {"ok":true,"must":28}`）：默认档 / 自定义格式 + 左下 + 起始 7 / 右上 / 只选第 2、4 页起始 10 / 四向落点 / 字号与边距归一 / 干跑不落盘 / 中文模板与无占位符两条必抛 / 标签档（整份 + 起始 7 → `written:true`、回读 7～11）/ 选页档与关标签档 / 原件自带标签档 / 两种干跑 / 起始 0；产品写 `tests/pagenum/out/`；
- `tests/check_pagenum.py`：用本机 MuPDF 独立复核那 10 份产物（**264 条判据全过**）——每页原词还在且只出现一次、坐标与原件差 ≤ 0.01 磅、页码能取出且字号 / 落点逐页核、有页码的页「框外零像素变化、框内确有变化」、**没选中的页逐像素完全相同**、页数与转向原样；`标签.pdf` 用 MuPDF 的 `get_page_labels()` / `get_label()` 独立读回 7～11、只有一条 `/Nums`、纸面字与标签一致；`原件有标签.pdf` 的 i～v 一个没被覆盖；没写的 6 份读出来全是空标签（阅读器按物理页序显示）；「页码读得出来」不等于「画在正确位置」，这条脚本就是补那半步；
- `tests/make_rotate.py`：生成旋转夹具 `tests/rotate/四向.pdf`（3,615 字节 / 5 页：300×200 的 0 / 90 / 180 / 270 各一页 + 一页 200×300 竖版；每页左下角一个 40×40 磅黑块、左下与右上各一个能认出的词）与 `tests/rotate/oracle.json`（MuPDF 独立读出的每页转向 / 显示尺寸 / 词表与词框 / 72 dpi 灰度渲染 sha256 / 源文件 sha256），探针与反查都从这里取数；
- `tests/probe_rotate.cjs`：转方向引擎探针（node 模式跑）——**12 个作业 / 16 条自检**（`ROTATE {"ok":true,"must":16}`）：整份 90 / 整份 180 / 选页 90 / 设为 0 复位 / 设为 270 / 负 90 归一 / 干跑不落盘 / 越界页进 `ignored`，外加四类当场拒（45° / 再转 0° / 选中页本来就是这个方向 / 一页没选中）；7 份真产物写 `tests/rotate/out/`（20,088 字节）、源文件 sha256 全程不变；
- `tests/check_rotate.py`：用本机 MuPDF 独立复核那 7 份产物（**35 页 / 18 条判据全过**）——每页 `/Rotate` 与手写死表逐项比、显示尺寸随转向交换、原词一字不差且词框坐标不变（按 `rotation_matrix` 换到显示坐标再比 oracle）、黑块落在该落的角（0→左上 / 90→右上 / 180→右下 / 270→左下）、**产物整页渲染与「源页按这个转向重渲染」逐字节相同**、没选中的页与对照渲染也逐字节相同；「转向标记对了」不等于「页面在屏幕上是那个方向」，这条脚本用渲染哈希补上那半步；
- `tests/make_nup.py`：生成 `tests/nup/拼图夹具.pdf`（6 页 8,213 字节，占位文案）、`tests/nup/带书签.pdf`（6 页 9,022 字节，两层目录：`第一章 → 1.1 / 1.2`、`第二章`、`附录`）与 `tests/nup/nup.json`——六页各留一个坑：常规正文页 / 整页 `/Rotate 90` 的页 / 裁剪框不在原点、且故意在框外多画一行 `YE3-KUAI-WAI-3399` 的页 / 120×80 磅的小附页（逼出「放大」与统一缩放的取舍）/ 一张纯深蓝底图（240×340）的页 / 带一条跳转链接与文本控件的页（用来证明拼版不搬链接、控件只报数）；页 1 另有高亮与带弹窗的便签；
- `tests/probe_nup.cjs`：拼图引擎探针（node 模式跑）——同一份夹具跑 **45 个作业**（33 份落盘 + 7 份干跑 + 5 种越界拦下）、**100 条自检**（`NUP {"ok":true,"must":100,"failed":[]}`）。钉住的量都是手算得出来的：纸 = 第一页屏幕尺寸、格宽 = 纸宽减两份边距、格高 = 纸高减两份边距加一份格距、逐格缩放比 = `min(格宽/页宽, 格高/页高)`、按列与按行的格位编号（`00/10/20` 对 `00/01/11`）、末张空几格、低于 0.25 的格有几格、干跑不落盘且 `check` 不给假数据、放大件上下限不许被 1 兜底、同一页拼四格的产物明显小于六页那份；**小册子那 7 个作业（Q–W）另钉**：8 页配页表逐位等于手写期望、勾与不勾小册子对拍、A4 横纸 + 描边、只挑一页时补白到 2 面且第 2 面 0 份表单、乱序 `3,1,5` 折回 `3,1,5,0`、勾了小册子还硬填 3 行 3 列会被钉回 1×2、干跑不落盘；**整张纸统一缩放那 3 个作业（X–Z，轮 19）另钉**：同一张纸每格 k 完全相等且 ≤ 各自自动值、四合一六格全 0.4697 / 小册子六格全 0.6773、小页宽高比仍 120:80、配页表与不勾时相同、干跑不落盘且报数与实操一致；**每格印页码那 4 个作业（AF–AI，轮 22）另钉**：二合一 6 处 / 小册子 6 处、干跑不落盘、100×60 纸摆 3×3 时 0 处且 6 格全部「太小没印」、产物里 0 个字体对象；**沿用原件书签那 6 个作业（AJ–AO，轮 23）另钉**：5 条全搬 / 5 条能点 / 0 条丢、挑页后只留能落纸的条目并报 `dropped`、父条目落点没拼进来但有子条目时保留分组标题（`page:-1`、不可点）、原件无书签退回每页一条（`fallback:'empty'`）、一条都没落进来时产物 0 条且照实报 5 条没落点、干跑的书签计划与实操逐字段相同；**控件外观压平那 2 个作业（AP–AQ，轮 24）另钉**：压平这趟报 1 个控件 / 1 条外观画上纸 / 0 条缺外观、自查表单数 = 2 格 + 1 条外观（批注只剩那条链接）、两条外观的落点就是控件 `/Rect` 缩放后的位置而不是格子左上角；关掉压平那趟报 `on:false` / 0 条画上纸、自查表单退回 2 格、产物更小；**满格那 2 个作业（AR–AS，轮 27）另钉**：7×7 在 A3 上拼出 49 格、格子 106.5557×156.3643、末格 `1:66:1`，12×12 在 Tabloid 上拼出 144 格、格子 53×89、末格是第 12 行第 12 列（第 6 页），两份自查 `mismatch` 都空，另加一趟「13 行当场拒」；逐作业计数写 `tests/nup-report.json`（含每格的框、缩放、格位与 `booklet.grid` 配页表），产物写 `tests/nup/out/`；
- `tests/check_nup.py`：用本机 MuPDF 独立复核那 **33 份产物**（**判据全过，`CHECK {"ok":true,"jobs":33,"failed":[]}`**）——张数 == `ceil(页数/格数)` 且页对象数不多不少、逐字位置与「格子原点 + 缩放」推算值对拍（最大 0.042 磅）、每格宽高比不失真、转 90° 的页在纸上读正、**逐格像素与「源页同比例缩放」对拍且每一格都优于「整格平移 3 磅」的对照**、格外采样全白、内容流只准有 `q/cm/Do/Q`（描边版另许 `re S w RG`）且 `Do` 次数 == 格子数、裁剪框外那行字零出现、图片对象字节原样、同页四格只有一个表单对象被引用四次、描边版格子内部与不描边版逐像素相同；**小册子那几份另加两套独立验法**：`measure_faces()` 只吃从产物上量到的东西（按纸的中线切左右两半、靠夹具里每页的 `YE<页号>` 标记还原「这一半是原第几页」，空白半页记 0），先与引擎报的 `booklet.grid` 逐面相等，再交给**另一份手写的折叠模拟器** `fold_read()` 折回、与 `BOOKLET_WANT` 逐位比对，并核「这一面量到的标记字样数 == 这几页标记数之和」；`flip` 与纸的横竖比、补白格数也各有一条判据。⚠️ 五条读法：① 最后一行汇总把「最差原位分」和「最好对照分」跨作业相加打印，两者可能看起来「反了」（对照取的是内容最稀疏那一格）——**判据是逐格成立的**，看逐作业那几行 `…逐格像素对拍全过` 即可；② 格子任一边短于 `MIN_PIX = 24` 像素时不做像素对拍（抗锯齿主导、1 像素≈几个百分点），这类格子记「豁免」并打印原因，全局底线是**参与对拍至少 80 格、豁免不超过 1 格**（实测 318 / 1），位置仍由逐字坐标判据管着；③ 勾了「整张纸统一缩放」的产物另核「同一张纸每格 k 相等」（按引擎报数逐格核；这个 k 真不真仍由逐字 / 逐像素对拍管着——参考就按这个 k 生成）；④ **书签目录**按 `/Outlines` 逐条核：标题「第 N 页」、层级 1、目标张 == 该页所在纸、`/XYZ` 落点与这一页缩放后的左上角差 ≤ 0.5 磅（实测 **146 条全 0.000**），同页多格去重数与引擎报数一致，关掉开关那份 0 条；**沿用原件书签**那几份不认引擎报的树，按夹具原目录独立推每条该落在哪一格、空叶子丢 / 有孩子的分组留（分组标题 `page=-1`、不可点），并核 `mapped / dropped` 两个计数；**控件外观压平（轮 24）**：56 条外观逐条对拍——压平那份控件区像素与「源页开 `annots=True` 渲染」平均差 0.00（容差 0.5，最差 0.23），关掉压平那份与 `annots=False` 同样 0.00、与 `annots=True` 差 11.96，两档分得开；值那行字的框落在 `/Rect` 缩放后那一块里；⑤ **勾了每格印页码的那几份**不做逐格像素对拍（多出来的字会拉高像素差），改为把 `BT…ET` 整段剥掉后与不印页码的对照件**逐字节比对**（资源名归一化），再由逐字判据核「字号 7 / 灰度 0.45 / 居中 / 落在格底 / 条数 == `drawn`」；
- `tests/test_manifest.py`：拆分产物清单（manifest）验收——用书签 / 固定页数 / 关键词三种拆法 + 一组批量拆分，共 81 条断言：清单文件的 `source / splitMode / totalPages`、每份 `pageRange / pageCount`、书签字段，逐份用 MuPDF 回读页数与正文，并核「各份页数相加 == 总页数」「覆盖每一页且不重不漏」；批量拆分给 `--manifest` 目录时按来源分文件写，两个来源不互相覆盖；`--manifest` 用在 `check` 上、批量时指单个 `.json` 都退 2；
- `tests/regress.py`：**一键回归入口**，把上面所有命令（外加 18 个界面模式）串成一条，退出码非 0 即有失败，明细写 （本机验证产物，未随仓库发布）；
- `tests/paragraph_pages.ps1`：用 Word 打印每一段落在第几页，定位 Word 重排溢出的位置；
- `tests/make_fixtures.py`：生成测试 PDF/DOCX/PPTX 夹具（需要 PyMuPDF、python-docx、python-pptx、本机 Office）。

- `tests/make_searchable.py`：生成 `tests/searchable/` 的四类扫描件夹具（中文单栏 2 页 / 双栏 / `/Rotate 90` 旋转页 / 已有文字层混合件）与 `expected.json`、`ocr.json`，并用 fontTools 现场造一份极小测试字体 `TestCJK.ttf`（CI 与 Linux 不需要系统中文字体）；
- `tests/probe_searchable.cjs`：可搜索 PDF 引擎探针（node 模式跑）——**11 项**（`SEARCHABLE {"ok":true,...}`）：四类夹具写文字层、显示坐标换算（四点 `{x,y}` 与 `[x,y]` 两种形态）、轮廓跳过已有文字层，外加六条负向（缺字体 / 字体无效 / 空文字行 / 干跑缺字 / 已加 OCR 的页再跳过 / 离线 pdf.js 缺预置 CMap 时跳过原文字页）；产物写 `tests/searchable/out/`；
- `tests/check_searchable.py`：用本机 MuPDF + pypdf 独立反查那 4 份产物（**44 条判据**）——150 dpi 逐页像素与输入逐字节相同、每页中文 `get_text()` 可提取、每页 `search_for` 命中框与 OCR 显示坐标框交叠（含 `/Rotate 90` 换算）、原本有文字的页原文不变、pypdf 页数与 mediabox 不变、影像页有 Type0 + Identity-H + ToUnicode 且 rawdict 能逐字还原；
- `tests/test_searchable_cli.py`：命令行 `searchable` 全链路（不依赖 OCR 运行时）——用已知 OCR 结果跑四份夹具、逐页像素 / 取文反查，另含三条负向（产物重名无 `--force`、`--auto` 与 `--ocr-json` 同时给、输入不存在）；
- `tests/test_searchable_ui.py`：桌面版「扫描件」真 OCR 全流程（缺 Electron 运行时 / light-ocr / 夹具时 SKIP 且 exit 0）——界面触发生成，再用 `check_searchable.py` 反查；`tests/regress.py` 里的用例名是 `searchableui`；
