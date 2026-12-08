# light-ocr 运行时（可选）

这个目录放桌面版可选的离线 OCR 引擎：Windows 版 Node 运行时 + `@arcships/light-ocr`（PP-OCRv6）。

内容由 `scripts/setup-light-ocr-vendor.ps1` 生成，**不提交到 git**（构建时按需生成）。
没有这个目录时，桌面版自动回退到 `ocr.ps1` 的 Windows 自带 OCR，功能不受影响。

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/setup-light-ocr-vendor.ps1
```
