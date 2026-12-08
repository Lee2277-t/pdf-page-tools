# 更新日志

本项目的重要变更都记在这里。格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本号遵循[语义化版本](https://semver.org/lang/zh-CN/)。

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
