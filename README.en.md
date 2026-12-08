# PDF Page Splitter (PDF / Word / PPT)

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![Release](https://img.shields.io/github/v/release/Lee2277-t/pdf-page-tools)](https://github.com/Lee2277-t/pdf-page-tools/releases/latest)
[![Try online](https://img.shields.io/badge/Try%20online-GitHub%20Pages-2ea44f)](https://lee2277-t.github.io/pdf-page-tools/)

Split a large PDF, Word, or PowerPoint file into many smaller files — by page, by chapter / bookmark, by page range, or by keyword. **Everything runs locally: your files are never uploaded.**

**[Try it online](https://lee2277-t.github.io/pdf-page-tools/)** · **[Download](https://github.com/Lee2277-t/pdf-page-tools/releases/latest)** · [中文说明](README.md) · [Changelog](CHANGELOG.md)

## 30-second quick start

1. Open the **[online demo](https://lee2277-t.github.io/pdf-page-tools/)** — or download `pdf-page-tools-web.html` from [Releases](https://github.com/Lee2277-t/pdf-page-tools/releases/latest) and double-click it. It is one self-contained HTML file (~2.8 MB), works fully offline, and needs no install and no local server.
2. Drag a PDF / Word / PPT file into the dashed box. The file is parsed in your browser; it never leaves your computer.
3. Choose a split mode — **"Split by PDF outline / bookmarks"** for PDF, "Split by heading" for Word, "Split by section" for PowerPoint — then click **Start**. The results are downloaded as one ZIP, and a split manifest with each output's page range and bookmark is shown below (downloadable as `manifest.json`).

![Drag in a PDF and split by bookmarks](docs/images/ui-split-bookmark.png)

## What it can split

| Format | Split by | Precision | What is kept |
|---|---|---|---|
| PDF | page | **exact** | original page content, rotation, metadata, bookmarks / outline |
| PPT (.pptx) | slide / section | **exact** | masters, layouts, images / video, speaker notes, theme, section |
| Word (.docx) | heading / section / paragraph / estimated page | exact page splitting only in the desktop build (requires Microsoft Word) | styles, numbering, headers / footers, images, section settings |

Also included (web UI):

- **Page organizer**: drag thumbnails to reorder, rotate, insert blank pages, copy, delete, undo / redo, cross-file page insertion.
- **Merge, n-up / booklet, compress, font subsetting, diff two versions.**
- **Structure check** (qpdf-style shell validation), embedded attachments (list / export / delete), privacy cleanup, keyword / regex / area redaction, form filling and flattening, watermark, page numbers, page rotation.
- **Automatic verification** after splitting: every output is re-read to check page count, text layer and media count.
- **Split manifest**: every split also writes a `manifest.json` with the source, split mode, total pages, and each output's page range / page count (plus bookmark or section). The web UI shows it as a table with a one-click download; the CLI writes it automatically and accepts `--manifest PATH`.
- **Size warning**: tells you how much a shared font or image will inflate every part before you split.

## Web / desktop / CLI

- **Web (easiest)**: download the single-file HTML above, or build it from source with `python build_single.py` in the repo root (it writes `分页工具-网页版.html`, a build artifact that is not committed). The desktop and the web app share the same engine.
- **Desktop (Windows, green folder)**: native folder picker, direct writes, "open folder when done", **exact Word pagination** (requires Microsoft Word) and **offline OCR for scanned PDFs** using the built-in Windows recognition engine. The Electron runtime (~322 MB) is **not bundled**; put the matching Electron runtime into `desktop\runtime\` first. Not code-signed.
- **CLI (batch)**: `desktop\命令行版.bat` exposes the same engine with 11 actions:
  `check`, `split`, `arrange`, `merge`, `nup`, `diff`, `attachments`, `pagenum`, `rotate`, `flatten`, `form`.
  Supports `--dry-run`, `--report report.json`, `--manifest manifest.json` and `--json`.
  Each split writes a manifest by default (`manifest.json` in the output folder).

## Precision and known limits

The rule of thumb: **nothing in the body or layout is changed except what you explicitly asked to redact, fill in, or stamp** — and anything the tool cannot do is reported instead of silently faked.

- Full precision notes (Chinese): [docs/precision.md](docs/precision.md)
- Full list of 26 known limits (Chinese): [docs/known-limits.md](docs/known-limits.md)
- Every feature in detail (Chinese): [docs/features.md](docs/features.md)

## Testing

The test suite rebuilds the single-file HTML and runs 34 regression tests (35/35 with the build step), including opening outputs with real Word / PowerPoint, encryption, damaged-file repair, redaction, forms, watermark, n-up, and the split manifest:

```bash
pip install -r requirements.txt
python tests/regress.py --build
python tests/test_manifest.py
```

PyMuPDF is used by the test scripts only (AGPL-3.0); it is **not** part of the shipped web or desktop build.

## License

MIT — see [LICENSE](LICENSE). Copyright (c) 2026 LeeConstantine.
