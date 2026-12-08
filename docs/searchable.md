# 扫描件 → 可搜索 PDF

> 返回 [README](../README.md)。本文件说明 v1.3.0 新增的「扫描件转可搜索 PDF」：桌面版入口、命令行用法、精度与边界、以及怎么自测。

扫描件（整页是一张照片的 PDF）里没有文字层，所以搜不到、复制不了、也没法按关键词拆页。这个功能在**本机**逐页做 OCR，把识别出的文字以「不可见文字层」写回页面：出来的 PDF **能搜索、能复制**，而**页面渲染像素与原来逐字节相同**（文字层用 PDF 的文字渲染模式 3 绘制，肉眼与打印都看不见）。

一句话区分：

| 事情 | 谁做 |
| --- | --- |
| 把扫描页变成可搜索 PDF | **本功能**（桌面版「扫描件」标签页 / 命令行 `searchable`） |
| 扫描件按关键词拆页 | 「拆分」页里选「把含关键词的页单独拆出」；桌面版会自动先 OCR（不写回文件） |
| 把已有文字层里的字删掉 | 「文件信息 → 防护 → 抹字」 |

---

## 一、桌面版怎么用

1. 双击 `desktop\启动桌面版.bat`（需要 `desktop\runtime\` 里的 Electron 运行时，见 README「桌面版」）。
2. 把**只有图片的扫描 PDF** 拖进虚线框，切到第 6 个标签页「**扫描件**」。
3. 选**识别清晰度**：
   - `150 dpi`：快，字小 / 密时可能漏；
   - `200 dpi`（默认）：日常够用；
   - `300 dpi`：最清楚、最慢。**带数字、编号、金额的件建议 300**（实测 200 dpi 会把编号里的半角 `2` 认成全角 `２`）。
4. 选**页码范围**（可留空）：只支持**连续区间**（`3-9`、`3-`）。分两段处理后再用「合并」拼起来。
5. 「已有文字层的页不动」默认勾着：这些页本来就能搜，重复加字会让取文串行。
6. 点**开始**。进度条会写「正在识别第 N / M 页…」；完成后另存 `<原名>_可搜索.pdf`，结果区写明「识别了几页 / 写回几行几字 / 嵌入字体多大 / 跳过了几页及原因」。

**前提条件（桌面版）**

- 必须能读到 light-ocr 离线运行时（`desktop\vendor\light-ocr`，约 220 MB，构建时打进便携包；从源码跑要先 `powershell -File scripts/setup-light-ocr-vendor.ps1`）。没有运行时会明确报错，不会假装成功。
- 必须能找到一份**允许嵌入的 TrueType 中文字体**：默认按 `SimHei → KaiTi → FangSong → DengXian` 找 Windows 自带字体（这些字体的 `fsType` 为 0 或 8，允许嵌入）。找不到时面板会写明原因；命令行可以用 `--font` 指定一个 `.ttf`。
- 网页版没有本机 OCR 和系统字体，这个标签页只显示说明；请用桌面版或命令行。

## 二、命令行怎么用

```bat
:: 真 OCR（需要 light-ocr 运行时）
desktop\命令行版.bat searchable 扫描件.pdf --auto --out 产物\
desktop\命令行版.bat searchable 一批扫描件\ --auto --dpi 300 --out 产物\ --report 产物\报告.json

:: 只处理第 3–9 页；已有文字层页跳过
desktop\命令行版.bat searchable 扫描件.pdf --auto --pages "3-9" --out 产物\

:: 用已知的 OCR 结果（JSON）生成文字层，不需要 OCR 运行时（测试 / 离线批处理接其它 OCR）
desktop\命令行版.bat searchable 扫描件.pdf --ocr-json 识别结果.json --out 产物\
```

选项：

| 选项 | 说明 |
| --- | --- |
| `--auto` | 用本机 light-ocr 真识别；与 `--ocr-json` 二选一、必须选一个 |
| `--ocr-json FILE` | 直接用现成的 OCR 结果。兼容两种：`[{page,lines:[{text,x,y,w,h}]}]`（显示坐标点）和 light-ocr 原样输出 `{pages:[{index/page,width,height,scale,lines:[{text,box:{x,y}×4,confidence}]}]}`；带 `fixture` 字段时按文件名过滤 |
| `--dpi 36..600` | 识别清晰度，默认 200；数字 / 编号类扫描件建议 300 |
| `--pages "3-9"` | 只处理连续页区间（语法同其它命令：`3` / `3-9` / `3-` / `-9`）；分多次处理后可用 `merge` 拼回 |
| `--font PATH` | 显式指定可嵌入的 `.ttf` 中文字体（默认自动找系统字体） |
| `--vendor DIR` | 指定 light-ocr 运行时目录（默认开发目录或打包后的 `resources/light-ocr`） |
| `--out DIR` | 必填，产物目录 |
| `--force` | 覆盖同名产物（默认拒绝） |
| `--dry-run` | 只算不写 |
| `--report FILE` | 另写机器可读报告 JSON |

产物命名：`<原名>_可搜索.pdf`。退出码：全部成功 0，任一文件失败 1；`--report` 里逐文件给 `searchable:{pages,lines,chars,skipped}`、`skippedPages`（含跳过原因）与 `missingChars`（字体里没有、被跳过的字符）。

## 三、怎么做的（给维护者）

1. **OCR**：light-ocr（PP-OCRv6 small，ONNX Runtime）在独立的 `node.exe` worker 进程里跑（它的 native 依赖在 Electron 主进程会崩），按页回传 `{text, box 四点, confidence}` 和该页渲染图的宽高、旋转、DPI。
2. **坐标换算**：`PT.pdf.ocrToDisplayPages` 把「显示方向的像素四点框」换算成「显示坐标点」（左下角原点、y 向上，已含 `/Rotate`）——这是 `addTextLayer` 的输入口径。
3. **字体**：解析 TrueType 的 `cmap`（format 4 / 12）、`hmtx`、`head`、`maxp`，把所有会用到的字形交给仓库既有的**保 GID 子集器** `subsetTTF`（只删字形轮廓、不重编号），再手写 PDF 的 **Type0 / CIDFontType2** 字体对象：`/Identity-H` 编码、`/W` 字宽、`/CIDToGIDMap /Identity`、`/ToUnicode` 对照表、`/FontFile2` 子集字体流。整份文档共用一字体对象。
4. **写文字层**：往每页**追加一条独立内容流**（原有内容流一个字节都不动）：`q BT 3 Tr <字体> <字号> Tf <显示坐标矩阵> Tm <两字节 GID 串> Tj ET Q`。`3 Tr` 是「不可见文字」的渲染模式，所以观感不变，但取文字、搜索、复制都能读到。字符共用同一 GID 时（例如某些标点映射到同一字形），额外给那段字符包一层 `/ActualText`，保证取文不串。
5. **已有文字层的页**：先问 pdf.js 能不能取到字；取不到时再扫原内容流（含 Form XObject）判断，避免给本来能搜的页重复加字。

测试夹具在 `tests/searchable/`（由 `tests/make_searchable.py` 生成）：中文单栏 / 双栏 / `/Rotate 90` 旋转页 / 已有文字层混合件，都是**只有图片、没有文字层**的扫描件。测试字体是现场用 fontTools 造的极小 TrueType（`TestCJK.ttf`），所以 CI / Linux 机器不需要装中文字体。

## 四、精度与边界（重要）

**能做的**

- 中文、英文、数字的**印刷体扫描件**；页面旋转（0/90/180/270）会换算到显示方向；双栏按 OCR 的行阅读顺序写入。
- 输出**像素与原件逐字节相同**（MuPDF 150 dpi 反查），页数、页面框、原有内容流不变；已有文字层的页可自动跳过。
- 一份文档只嵌**用得到的那几个字**的子集字体，产物通常只增加几 KB（夹具 4 类：+2.1～3.2 KB）。
- 全程离线：不上传、不联网、不装额外软件（运行时可选，构建时随桌面版打包）。

**管不到的 / 可能不准的**

- **OCR 本身会错字**：识别质量取决于扫描分辨率、清晰度、字体、倾斜；300 dpi 通常优于 200 dpi。识别结果**原样写入**文字层——不改错字、不做词典纠正、不统一全角/半角。所以「能搜到」不等于「搜得全」：搜索词里有一个字被认错就会搜不到。
- **排版信息会丢**：只按 OCR 行框写入，不保留栏间分栏、表格单元格、脚注的从属关系；同一行被 OCR 拆成两段时，取文可能是两段（但都在页面上）。
- **手写体、艺术字、竖排、印章、公式**识别率明显下降或识别不出；这些字符不会写入（不会输出乱码）。
- **不认识的字符会被跳过**：字体里没有对应字形时（生僻字 / emoji / 特殊符号），该字符跳过并计入 `missingChars`，不输出 `.notdef` 方块。
- **只支持单文件 `.ttf` 中文字体**：系统字体集合（`.ttc`，如宋体、微软雅黑）不能直接用；`fsType` 禁止嵌入的字体（`0x0002`）会被拒绝。
- **加密 PDF 不支持**：先解锁再加文字层（引擎会明确报「这份 PDF 还带着口令」）。
- **页面观感不变，但文字可被提取**：这是功能目的；也意味着**扫描件里的敏感信息不会因为「看起来是图片」就安全**——需要抹掉请用「抹字」或先做真脱敏。
- **速度**：OCR 按页串行，实测 A4 一页约 2～5 秒（150/200 dpi）、5～10 秒（300 dpi，取决于机器）；几十页的件请留出时间，可随时点停止（不给半套文件）。
- **网页版**没有此功能（没有本机 OCR 运行时和系统字体权限）。

## 五、自测方法

```bash
# 1) 生成夹具（幂等，可重复跑；不需要联网、不需要系统中文字体）
python tests/make_searchable.py

# 2) 引擎探针（含坐标换算、负向用例）→ 末行 SEARCHABLE {"ok":true,...}
node tests/probe_searchable.cjs

# 3) 独立 MuPDF 反查 → 末行 CHECK {"ok":true,...}
#    逐页验：像素一致 / 中文可提取 / 可搜索且命中框与 OCR 框交叠 / 已有文字页原文不变 /
#    pypdf 可打开且页数 mediabox 不变 / 字体是 Type0+Identity-H 且有可用 ToUnicode
python tests/check_searchable.py

# 4) CLI 全链路（确定性，不依赖 OCR 运行时）
python tests/test_searchable_cli.py     # → CLI_SEARCHABLE {"ok":true,...}

# 5) 桌面界面全流程（真 OCR；缺 Electron runtime / light-ocr 时会 SKIP 且 exit 0）
python tests/test_searchable_ui.py      # → UI_SEARCHABLE {"ok":true,...}
```

真 OCR 手工验（本机）：

```bat
desktop\命令行版.bat searchable tests\searchable\扫描单栏.pdf --auto --dpi 300 --vendor desktop\vendor\light-ocr --out D:\Temp\verify --force
```

再用任意 PDF 阅读器打开产物：Ctrl+F 搜「扫描文件测试」应命中。
