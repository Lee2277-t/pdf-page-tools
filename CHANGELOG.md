# 更新日志

本项目的重要变更都记在这里。格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本号遵循[语义化版本](https://semver.org/lang/zh-CN/)。

## [未发布]

### 变更

- **首屏瘦身**：网站不再把 2.7 MB 的离线单文件整包当首页。Pages 改为部署 `release/web` 多文件站点，首屏 HTML 约 47 KB，pdf.js / pdf-lib / JSZip / 三个格式引擎（约 2.41 MB）改由 `web/js/loader.js` 在第一次真要处理文件时才加载；首屏关键路径（文档 + CSS + 外壳脚本）从 344,013 字节起步，本轮再压到 276,721 字节，gzip 约 65 KB。
- `web/index.html` 的脚本清单改为「外壳 5 个 + `script[type="text/plain"][data-pt-src]` 占位 11 个」；占位既是托管版的按需下载清单，也是单文件构建的填充目标，只有一份来源。
- `build_single.py` 相应改为两层构建：外壳内联执行，引擎整段内嵌但延后注入；worker 不再在打开时就执行，改为第一次处理 PDF 时才注入（`file://` / 桌面版仍是主线程 fake worker，站点走真 Worker）。
- 离线单文件仍然是一个文件、零外部请求，体积 2,877,237 字节（外壳 275,130 + 按需 2,602,107）；换行统一为 LF，跨平台构建字节数一致。
- 新增 `scripts/measure_first_screen.py`：口径化地量「首屏文档 / 首屏关键路径 / 按需」，避免以后又靠印象讨论体积。
- **首屏二次瘦身（面板层按需）**：把「点开面板才用得到」的六块从 `web/js/app.js` 拆到三个新文件——`web/js/ui-attachments.js`（内嵌附件）、`web/js/ui-pdf-ops.js`（盖水印 / 加页码 / 转方向 / 拼图）、`web/js/ui-form.js`（表单字段）；`app.js` 只留同名入口，第一次点按钮时用同一套 `PT.ensureGroup` 取那一组，首屏不再下载。`app.js` 236,380 → 168,573 字节，首屏关键路径 344,013 → 276,721 字节（337 → 270 KB）。
- 面板与首屏共用一个 `PT.app` 出口和 `PT.app.uiState`：toast / 当前文件 / 操作留痕 / 「上次读到哪份」只有一份，换文件时首屏照样把面板收起，不存在两套状态各自不同步。

### 说明

- 引擎没有改动，`tests/test_manifest.py` 仍 81/81 通过。
- 桌面版走 `pt://`、离线单文件走 `file://`，这两条路径依旧不启用真 Worker（与改动前一致），因此 Safari / file:// 的兼容面没有变化。
- 六块面板第一次点开时多一次模块加载（托管版一个请求，单文件走内联占位，本机实测在点开面板的同一轮里完成）；面板代码和首屏状态共用一份，不存在「首屏不知道面板改了状态」的情况。

## [v1.3.0] - 2026-12-09

### 新增

- **扫描件 → 可搜索 PDF**：桌面版新增「扫描件」标签页，命令行新增 `searchable` 命令。本机逐页 OCR 后把识别出的文字写成**不可见文字层**，另存 `<原名>_可搜索.pdf`：能搜索、能复制，页面渲染像素与原件逐字节相同（文字用渲染模式 3 绘制，打印也看不见）。
  - 桌面版：识别清晰度 150 / 200 / 300 dpi、连续页码范围、跳过已有文字层的页、逐页进度与停止；自动探测本机可嵌入的 TrueType 中文字体（SimHei / KaiTi / FangSong / DengXian）并可「重新检测」，找不到时写明原因。网页版只显示说明（没有本机 OCR 与系统字体）。
  - 命令行：`--auto` 用本机 light-ocr 运行时，或 `--ocr-json` 导入现成识别结果；支持 `--dpi / --pages / --font / --vendor / --dry-run / --report / --force` 与目录批量；退出码与报告字段同其它命令。
- 引擎新增 `PT.pdf.addTextLayer`：手写 Type0 / CIDFontType2 + Identity-H + ToUnicode，字体按「保 GID」子集器只嵌用到的字形；文字层作为独立内容流追加，原内容流一个字节不动；已有文字层的页自动跳过；显示坐标含 `/Rotate` 四向换算。
- 测试：四类扫描件夹具（中文单栏 / 双栏 / 旋转页 / 已有文字层混合件）+ 现场生成的极小测试字体（CI 与 Linux 不需要系统中文字体）；引擎探针 11 项（含负向）、MuPDF + pypdf 独立反查 44 项（像素 / 取文 / 搜索命中位置 / 原文保留 / 结构 / 字体）、CLI 全链路、桌面 UI 真 OCR 闭环（`regress.py` 新增 `searchableui` 用例）。

### 说明

- OCR 会错字，识别结果原样写入，不改错字、不做词典纠正；**能搜到不等于搜得全**。dpi 越高越准（实测 200 dpi 有把半角数字认成全角的情况，300 dpi 正常）。
- 只支持单文件 `.ttf` 中文字体；`.ttc`（宋体 / 微软雅黑）与禁止嵌入的字体不可用。加密件请先解锁。
- 单文件网页版 2,879,841 字节（v1.2.0 为 2,850,972 字节）。

## [v1.2.0] - 2026-12-08

### 新增

- **拆分产物清单（manifest）**：每次拆分（按目录 / 书签、按页数、按页码范围、按关键词、按大小等）除产物文件外再生成一份 `manifest.json`，结构为 `{source, splitMode, totalPages, outputs:[{file, pageRange, pageCount, bookmark? / section?}]}`。
  - 网页版：结果区显示清单表格，并提供「下载清单 (manifest.json)」；选「直接存到文件夹」时，清单与产物写进同一个子文件夹（写不进去仍可点按钮下载）。
  - 命令行：`split` 默认在 `--out` 目录写 `manifest.json`；新增 `--manifest <路径>` 可改名 / 改位置，批量拆分时给目录并按来源写 `<原名>_manifest.json`。`--dry-run` 只算不写。
- README 首屏新增真实操作 GIF `docs/images/demo.gif`：拖入 `fixtures/审计证据汇编.pdf` → 选「按 PDF 目录 / 书签拆」→ 结果区与清单表格。
- 新增 `tests/test_manifest.py`：书签 / 固定页数 / 关键词 / 批量四类共 81 条断言，逐份用 MuPDF 反查页数、页码范围、正文与书签；`tests/regress.py` 增加 `manifest` 用例。

### 说明

- 清单只记结构，不记正文，也不含密码；`pageRange` 保留产物里的原页序（倒序写 `7-3`）。
- 本版接在 v1.1.0（light-ocr）之后；单文件网页版约 2.72 MB。

## [v1.1.0] - 2026-12-08

### 新增

- 桌面版扫描件 OCR 增加**可选的内置引擎 light-ocr**（PP-OCRv6 small，ONNX Runtime，离线）：中文与数字识别明显优于 Windows 自带引擎，且不依赖系统 OCR 语言包。没安装内置引擎时自动回退到原来的 `Windows.Media.Ocr`，功能与之前一致。
- 新增 `scripts/setup-light-ocr-vendor.ps1`：把 Node 运行时 + light-ocr 装进 `desktop/vendor/light-ocr`（约 220 MB，已被 `.gitignore` 忽略）；`python scripts/build_release.py windows-portable` 会自动把它打进便携包。
- 桌面版 OCR 识别结果新增 `engine` 字段（`light-ocr` / 系统 OCR），界面提示同步说明当前用的哪个引擎。

### 说明

- 内置引擎是可选组件，不装也能用；Windows 自带引擎仍是回退路径。

## [v1.0.0] - 2026-12-08

首个正式 Release：把 PDF / Word / PPT 按页、按章节 / 书签、按页码范围或按关键词拆成多个小文件，全程本机处理，不上传网络。

### 新增

- **单文件网页版**：`分页工具-网页版.html`，约 2.8 MB，双击即用、离线可用；不引用 CDN、不加载外部字体、不需要装东西，手机浏览器也能打开。
- **桌面版**（Windows 绿色文件夹，非安装包）：系统原生的「选择输出文件夹 / 直接写入 / 完成后打开文件夹」，另支持按 Word 真实分页拆、扫描件离线 OCR。
- **命令行版**：`check / split / arrange / merge / nup / diff / attachments / pagenum / rotate / flatten / form` 十一个动作，支持 `--dry-run`、`--report 报告.json`、`--json`。
- **三种格式**：PDF（精确到页，保留书签 / 注释 / 表单 / 页码标签）、PPT（精确到幻灯片 / 节）、Word（按页近似；桌面版可精确按页，也可按标题 / 分节拆）。
- **通用能力**：页面整理、跨文件插页、拆分后自动校验、体积预警、导出文字稿 / 内嵌图片、裁页边、压缩、瘦字体、合并、结构体检、内嵌附件、清除隐私信息、抹字、填表 / 压平、水印、加页码、转方向、拼图 / 小册子、两版对比、操作留痕。
- **工程与文档**：全量回归 33/33、CLI 298/298 通过；使用说明与精度说明整理进 `docs/`，另有英文简版 [README.en.md](README.en.md)。

### Release 资产

- `pdf-page-tools-web.html`：单文件网页版（约 2.8 MB），下载后双击即可用。
- `pdf-page-tools-web.html.sha256`：对应的 SHA256 校验文件，可自行核对下载完整性，例如 PowerShell：

  ```powershell
  Get-FileHash .\pdf-page-tools-web.html -Algorithm SHA256
  Get-Content .\pdf-page-tools-web.html.sha256
  ```

### 已知限制

拆出的份数越多，产物总体积越大（整份共用的字体 / 大图会在每份里各带一遍）；Word 的「页」在网页版只能估算；网页版不做 OCR；加密只认常见形态。完整清单见 [README「五、已知限制」](README.md#五已知限制精要) 与 [docs/known-limits.md](docs/known-limits.md)。

[v1.0.0]: https://github.com/Lee2277-t/pdf-page-tools/releases/tag/v1.0.0
