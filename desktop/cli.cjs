/* 命令行版：一条命令处理一个文件或一整个目录。
   跑法（Windows）：命令行版.bat split 资料\ --pages "1-3;5" --out 输出
   直接调用：ELECTRON_RUN_AS_NODE=1 desktop\runtime\electron.exe desktop\cli.cjs <命令> ...
   这里的引擎就是界面用的那一套（core.js / pdf-crypt.js / engine-pdf.js），原样 eval 进来，
   所以同一个文件走命令行与拖进界面得到的产物一致。node 模式没有 DOM，
   需要 canvas 的能力（压缩图片、盖水印、拼图接上限）只在界面上做，见 README「命令行」一节。 */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const os = require('node:os');
const { findCjkFont, readTtfFont } = require('./fonts.cjs');

const ROOT = path.resolve(__dirname, '..');

globalThis.PT = {};
globalThis.PDFLib = require(path.join(ROOT, 'web', 'vendor', 'pdf-lib.min.js'));
['web/js/core.js', 'web/js/pdf-crypt.js', 'web/js/engine-pdf.js'].forEach(function (f) {
  eval(fs.readFileSync(path.join(ROOT, f), 'utf8'));
});

const T0 = Date.now();
let OPTS = {};
const USED = new Set();

const { HELP, COMMANDS, usageError, parseArgs, checkOptionOwners, intOpt, numOpt, orientOpt, sheetOpt } = require('./cli-options.cjs');

function errMsg(e) { return (e && e.message) || String(e); }

/* 目录递归展开，只收 .pdf；显式点名的非 PDF 留成一条「读不了」，不偷偷跳过 */
function collectInputs(list) {
  const out = [];
  for (const p of list) {
    const abs = path.resolve(p);
    let st;
    try { st = fs.statSync(abs); } catch (e) { out.push({ file: abs, error: '找不到：' + p }); continue; }
    if (st.isFile()) { out.push({ file: abs }); continue; }
    if (!st.isDirectory()) { out.push({ file: abs, error: '不是普通文件或目录：' + p }); continue; }
    const found = [];
    (function walk(d) {
      let ents = [];
      try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch (e) { return; }
      ents.sort(function (a, b) { return a.name.localeCompare(b.name, 'zh'); });
      for (const e of ents) {
        const f = path.join(d, e.name);
        if (e.isDirectory()) walk(f);
        else if (/\.pdf$/i.test(e.name)) found.push(f);
      }
    })(abs);
    if (!found.length) out.push({ file: abs, error: '这个目录里没有 PDF' });
    else for (const f of found) out.push({ file: f });
  }
  return out;
}

function stemOf(file) { return path.basename(file).replace(/\.pdf$/i, ''); }
function sanitize(s) { return String(s).replace(/[\\/:*?"<>|]/g, '_').replace(/\.pdf$/i, '').trim(); }

/* 字段类型的人话名（与界面上的分组同一口径）：只影响清单怎么读，不影响写入判断 */
function formTypeLabel(x) {
  if (x.ft === 'Tx') return x.multiline ? '多行文本' : '文本';
  if (x.ft === 'Btn') return x.radio ? '单选' : (x.pushbutton ? '按钮' : '勾选框');
  if (x.ft === 'Ch') return x.multiselect ? '列表' : '下拉';
  if (x.ft === 'Sig') return '签名';
  return x.ft ? '/' + x.ft : '未知';
}
/* 清单里显示「当前值」：列表 / 多选把多个值串起来，空值给一个能看懂的占位 */
function formValueLabel(x) {
  if (x.values && x.values.length) return x.values.join('、');
  return x.value == null || x.value === '' ? '（空）' : x.value;
}

/* 书签标题当文件名：去掉路径非法字符与末尾的点 / 空格，空标题回落到「第 N 部分」 */
function partName(title, seqNo) {
  let s = sanitize(title || '').replace(/[. ]+$/, '');
  if (!s) s = '第' + seqNo + '部分';
  if (s.length > 40) s = s.slice(0, 40).replace(/[. ]+$/, '');
  return s || ('第' + seqNo + '部分');
}

/* 页码 → 文件名里的那段。保序压缩连续段（7-3 就写 7-3，不排成 3-7） */
function rangeLabel(pages) {
  const parts = [];
  let i = 0;
  while (i < pages.length) {
    let j = i;
    const d = (i + 1 < pages.length) ? Math.sign(pages[i + 1] - pages[i]) : 0;
    while (j + 1 < pages.length && d !== 0 && pages[j + 1] - pages[j] === d) j++;
    parts.push(i === j ? String(pages[i]) : pages[i] + '-' + pages[j]);
    i = j + 1;
  }
  return parts.join(',');
}

function noteText(note) {
  if (!note) return null;
  const xs = [];
  if (note.decrypted) xs.push('已解锁');
  if (note.repaired) xs.push('结构已自动修复');
  return xs.length ? xs.join(' · ') : null;
}

/* 打开一份 PDF：加密的先解锁，结构坏了的修一遍再读（和界面走同一条路） */
async function openPdf(bytes, password) {
  const note = { decrypted: false, repaired: false };
  if (PT.crypt && PT.crypt.maybeEncrypted(bytes)) {
    let p;
    try { p = await PT.crypt.prepare(bytes, password == null ? '' : password); }
    catch (e) {
      if (e && e.code === 'BAD_PASSWORD') {
        throw new Error(password
          ? '打开密码不对（--password）'
          : '这份 PDF 需要打开密码，得用 --password 传进来');
      }
      throw e;
    }
    bytes = p.bytes;
    note.decrypted = !!(p.info && p.info.encrypted);
  }
  let doc;
  try { doc = await PT.pdf.load(bytes); }
  catch (e0) {
    const r = await PT.crypt.repair(bytes);
    if (!r.info || !r.info.repaired) throw e0;
    bytes = r.bytes;
    note.repaired = true;
    doc = await PT.pdf.load(bytes);
  }
  return { bytes: bytes, total: doc.getPageCount(), note: note };
}

/* 只有「按关键词拆」才把 pdf.js 搬进来：别的命令不为它多付一份加载时间。
   workerSrc 指到本地 worker 文件，Node 下走同进程的假 worker，不联网。 */
let pdfjsLib = null;
function ensurePdfjs() {
  if (pdfjsLib) return pdfjsLib;
  const lib = require(path.join(ROOT, 'web', 'vendor', 'pdf.min.js'));
  lib.GlobalWorkerOptions.workerSrc = path.join(ROOT, 'web', 'vendor', 'pdf.worker.min.js');
  PT.initPdfjs(lib);
  pdfjsLib = lib;
  return lib;
}

/* 取整份文字。verbosity:0 是为了把 pdf.js「缺标准字体数据」的 Warning 压下去——
   它走 stdout，会把 --json 的整份报告顶坏。 */
async function pdfPageTexts(bytes) {
  ensurePdfjs();
  /* pdf.js 会把这块 ArrayBuffer 转给 worker（传走即分离），所以必须给副本：
     直接把 src.bytes 给它，后面 PT.pdf.split 就会踩到 detached ArrayBuffer。 */
  const doc = await PT.pdfjs.open(new Uint8Array(bytes), { verbosity: 0 });
  try {
    return await PT.pdfjs.allText(doc);
  } finally {
    try { await doc.destroy(); } catch (e) { /* 销毁失败不影响已经取到的文字 */ }
  }
}

/* 关键词写法对齐界面：英文 / 中文逗号、分号都能分；去首尾空白、去重但保序 */
function splitKeywords(v) {
  const list = String(v).split(/[,;，；]+/).map(function (s) { return s.trim(); }).filter(Boolean);
  return list.filter(function (s, i) { return list.indexOf(s) === i; });
}

/* 产物自查：重新读一遍，页数对不上就不算成功（不靠引擎自己报的数） */
async function verifyPages(data, expect) {
  const d = await PT.pdf.load(data);
  const n = d.getPageCount();
  if (expect != null && n !== expect) {
    throw new Error('产物自查没通过：应有 ' + expect + ' 页，实际 ' + n + ' 页');
  }
  return n;
}

function toB64(u8) { return Buffer.from(u8).toString('base64'); }

async function jobSplit(bytes, file, o) {
  const src = await openPdf(bytes, o.password);
  const outs = [];
  let outline = null;
  let keyword = null;
  if (o.bySize != null) {
    const res = await PT.pdf.splitBySize(src.bytes, o.bySize, {});
    for (const r of res) outs.push({ pages: r.pages, data: r.data });
  } else {
    let chunks;
    if (o.byBookmark) {
      const lv = o.level == null ? 1 : o.level;
      const ol = await PT.pdf.outlineList(src.bytes, {});
      const marks = ol.items.filter(function (x) { return x.page > 0 && x.level <= lv; })
        .sort(function (a, b) { return a.page - b.page; });
      if (!marks.length) {
        throw new Error('这份 PDF 没有第 ' + lv + ' 级目录 / 书签（共读到 ' + ol.count +
          ' 条），拆不了；换 --pages，或先 check 一下');
      }
      /* 同一页上挂了两条同级书签：只留第一条，别把这一页在两份产物里各放一遍 */
      const uniq = [];
      let skipped = 0;
      for (const m of marks) {
        if (uniq.length && uniq[uniq.length - 1].page === m.page) { skipped++; continue; }
        uniq.push(m);
      }
      const seq = function (a, b) { const r = []; for (let p = a; p <= b; p++) r.push(p); return r; };
      chunks = [];
      if (uniq[0].page > 1) chunks.push({ pages: seq(1, uniq[0].page - 1), label: '前置页', title: '前置页' });
      for (let i = 0; i < uniq.length; i++) {
        const start = uniq[i].page;
        const end = i + 1 < uniq.length ? uniq[i + 1].page - 1 : src.total;
        const title = uniq[i].title || ('第' + (i + 1) + '部分');
        chunks.push({ pages: seq(start, Math.max(start, end)), label: title, title: title });
      }
      outline = { level: lv, count: ol.count, used: uniq.length, skippedSamePage: skipped };
    } else if (o.keyword != null) {
      /* 和界面同一套口径：文字两边都去掉空白再比；命中页各自成一份，其余页合成一份。 */
      const kws = o.keywords;
      const texts = await pdfPageTexts(src.bytes);
      const hasText = texts.some(function (t) { return (t || '').replace(/\s+/g, '').length >= 5; });
      if (!hasText) {
        throw new Error('这份 PDF 没有文字层（像是扫描件），请先用 searchable 命令做本机 OCR 加文字层，或用桌面版的「按关键词拆」。');
      }
      const hit = {};
      texts.forEach(function (t, idx) {
        const low = (t || '').replace(/\s+/g, '');
        kws.forEach(function (kw) { if (low.indexOf(kw.replace(/\s+/g, '')) >= 0) hit[idx + 1] = true; });
      });
      const pages = Object.keys(hit).map(Number).sort(function (a, b) { return a - b; });
      if (!pages.length) {
        throw new Error('没有页面命中这些关键词：' + kws.join('、') + '（读了 ' + src.total + ' 页文字）');
      }
      const rest = [];
      for (let p = 1; p <= src.total; p++) if (!hit[p]) rest.push(p);
      chunks = pages.map(function (p) { return { pages: [p], title: '命中', role: 'hit' }; });
      if (rest.length) chunks.push({ pages: rest, title: '其余页', role: 'rest' });
      keyword = { keywords: kws, hitPages: pages, restPages: rest.length };
    } else if (o.pages != null) {
      const groups = PT.parseRangeGroups(o.pages, src.total);
      if (!groups.length) {
        throw new Error('页码「' + o.pages + '」在这 ' + src.total + ' 页里一页都没选中，八成是填超出了');
      }
      chunks = groups.map(function (g) { return { pages: g }; });
    } else if (o.each) {
      chunks = [];
      for (let i = 1; i <= src.total; i++) chunks.push({ pages: [i] });
    } else {
      const n = o.every;
      chunks = [];
      for (let p = 1; p <= src.total; p += n) {
        const arr = [];
        for (let k = p; k <= Math.min(src.total, p + n - 1); k++) arr.push(k);
        chunks.push({ pages: arr });
      }
    }
    const res = await PT.pdf.split(src.bytes, chunks, {});
    for (let i = 0; i < res.length; i++) {
      const r = res[i];
      outs.push({ pages: r.pages, data: r.data, title: r.title, role: chunks[i] ? chunks[i].role : null });
    }
  }
  const list = [];
  for (let i = 0; i < outs.length; i++) {
    const it = outs[i];
    await verifyPages(it.data, it.pages.length);
    const name = o.byBookmark
      ? stemOf(file) + '_' + String(i + 1).padStart(2, '0') + '_' + partName(it.title, i + 1) + '.pdf'
      : o.keyword != null
        ? stemOf(file) + (it.role === 'rest'
          ? '_其余页.pdf'
          : '_第' + rangeLabel(it.pages) + '页_命中.pdf')
        : stemOf(file) + '_第' + rangeLabel(it.pages) + '页.pdf';
    list.push({ name: name, b64: toB64(it.data), bytes: it.data.length, pages: it.pages,
      title: it.title, role: it.role });
  }
  /* --by-size 尽力而为：单页本身就超、或整份共用一个图片 / 字体对象时切不到目标，
     引擎仍会把这一页单独成份交出来。这里如实点名，别让脚本以为「拆了就达标了」。 */
  let over = [];
  if (o.bySize != null) {
    const target = o.bySize * 1024 * 1024;
    over = list.filter(function (x) { return x.bytes > target; })
      .map(function (x) { return { name: x.name, bytes: x.bytes }; });
  }
  const splitMode = o.byBookmark ? 'bookmark'
    : o.keyword != null ? 'keyword'
      : o.bySize != null ? 'size'
        : o.pages != null ? 'ranges'
          : o.each ? 'every_one' : 'fixed';
  const manifest = PT.buildManifest({
    source: path.basename(file), splitMode: splitMode, totalPages: src.total,
    outputs: list, kind: 'pdf'
  });
  return { total: src.total, note: src.note, outputs: list, over: over, outline: outline,
    keyword: keyword, manifest: manifest, splitMode: splitMode };
}

async function jobArrange(bytes, file, o) {
  const src = await openPdf(bytes, o.password);
  const order = PT.parsePageSpec(o.order, src.total);
  if (!order.length) {
    throw new Error('顺序「' + o.order + '」在这 ' + src.total + ' 页里一页都没选中，八成是填超出了');
  }
  const r = await PT.pdf.rearrange(src.bytes, order.map(function (p) { return { page: p - 1 }; }), {});
  await verifyPages(r.data, order.length);
  return {
    total: src.total, note: src.note,
    outputs: [{ name: stemOf(file) + '_整理.pdf', b64: toB64(r.data), bytes: r.data.length, pages: order }]
  };
}

async function jobNup(bytes, file, o) {
  const src = await openPdf(bytes, o.password);
  const opts = {
    rows: o.rows, cols: o.cols, order: o.order === 'col' ? 'col' : 'row',
    sheet: o.sheet == null ? undefined : o.sheet, orient: o.orient == null ? undefined : o.orient,
    booklet: !!o.booklet, uniform: !!o.uniform,
    annots: !o.noAnnots, flat: !o.noFlat, outline: !o.noOutline,
    outlineSource: !!o.outlineSource, pageNum: !!o.pageNum, border: !!o.border,
    dryRun: !!o.dryRun
  };
  if (o.margin != null) opts.margin = o.margin;
  if (o.gap != null) opts.gap = o.gap;
  if (o.pages != null && o.pages !== 'all') {
    const list = PT.parsePageSpec(o.pages, src.total);
    if (!list.length) {
      throw new Error('页码「' + o.pages + '」在这 ' + src.total + ' 页里一页都没选中，八成是填超出了');
    }
    opts.pages = list;
  } else {
    opts.pages = 'all';
  }
  const r = await PT.pdf.nUp(src.bytes, opts);
  const n = r.nup;
  const meta = {
    rows: n.rows, cols: n.cols, sheets: n.sheets, placed: n.placed, empty: n.empty,
    total: n.total, booklet: !!n.booklet, dryRun: !r.bytes,
    check: n.check || null, flat: n.flat || null, outline: n.outline || null
  };
  if (!r.bytes) {
    /* 干跑没有字节，但产物名现在就能算出来：交给上层做同名 / 已存在的预检 */
    return {
      total: src.total, note: src.note, nup: meta,
      outputs: [{
        name: stemOf(file) + (n.booklet ? '_小册子' : '_拼图' + n.rows + 'x' + n.cols) + '.pdf',
        b64: null, bytes: null, pages: null
      }]
    };
  }
  await verifyPages(r.bytes, n.sheets);
  return {
    total: src.total, note: src.note, nup: meta,
    outputs: [{
      name: stemOf(file) + (n.booklet ? '_小册子' : '_拼图' + n.rows + 'x' + n.cols) + '.pdf',
      b64: toB64(r.bytes), bytes: r.bytes.length, pages: null
    }]
  };
}

/* 落盘前的全部检查：产物重名 / 同名已存在。干跑也走这一关，让脚本提前知道真跑会怎样 */
function planOutputs(outDir, list, force) {
  const targets = [];
  for (const it of list) {
    const target = path.join(outDir, it.name);
    const key = path.resolve(target).toLowerCase();
    if (USED.has(key)) {
      throw new Error('产物重名：' + it.name + '（同一批里有同名来源；分开跑，或先给文件改名）');
    }
    if (!force && fs.existsSync(target)) {
      throw new Error('产物已存在：' + target + '（加 --force 覆盖）');
    }
    targets.push(target);
  }
  for (const t of targets) USED.add(path.resolve(t).toLowerCase());
  return targets;
}

function writeOutputs(outDir, list, force) {
  const targets = planOutputs(outDir, list, force);
  /* 一份来源的多份产物要么全写、要么全不写：先核对完再落盘 */
  for (let i = 0; i < list.length; i++) fs.writeFileSync(targets[i], Buffer.from(list[i].b64, 'base64'));
  return targets;
}

/* 拆分清单落点：单份来源默认 <out>/manifest.json；批量按来源分开写，避免互相覆盖。
   --manifest 可以指一个文件，也可以指一个目录（结尾带 / 或已存在的目录）。 */
function manifestPathFor(file, o, multi) {
  const arg = o.manifest;
  if (arg) {
    const abs = path.resolve(arg);
    const asDir = /[\\/]$/.test(String(arg)) || (fs.existsSync(abs) && fs.statSync(abs).isDirectory());
    if (multi) {
      if (!asDir) usageError('批量拆分时 --manifest 要给一个目录（现在指向文件：' + arg + '）');
      return path.join(abs, sanitize(stemOf(file)) + '_manifest.json');
    }
    return asDir ? path.join(abs, 'manifest.json') : abs;
  }
  if (multi) return path.join(o.out, sanitize(stemOf(file)) + '_manifest.json');
  return path.join(o.out, 'manifest.json');
}

function writeManifest(target, manifest) {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, PT.manifestJson(manifest), 'utf-8');
  return target;
}

function line(ok, text) {
  if (OPTS.quiet || OPTS.json) return;
  console.log((ok ? 'OK   ' : 'FAIL ') + text);
}
/* 交得出、但没达到你提的目标（--by-size 切不动）：算提醒不算失败。 */
function warn(text) {
  if (OPTS.quiet || OPTS.json) return;
  console.log('WARN ' + text);
}

const report = { tool: '分页拆分工具 · 命令行', cmd: null, at: new Date().toISOString(), out: null, ok: false, failed: 0, dryRun: false, same: null, files: [], outputs: [], planned: [], manifests: [], ms: 0 };

/* 各动作共用报告登记；计时与业务字段仍由动作自己填写。 */
function recordEntry(entry, o) {
  if (!entry.ok) report.failed++;
  report.files.push(entry);
  if (entry.error && !o.quiet && !o.json) line(false, path.basename(entry.file) + ' · ' + entry.error);
}

async function runCheck(files, o) {
  for (const item of files) {
    const entry = { file: item.file, ok: true, ms: 0 };
    const t = Date.now();
    if (item.error) {
      entry.ok = false; entry.error = item.error;
    } else {
      try {
        const bytes = new Uint8Array(fs.readFileSync(item.file));
        const rep = await PT.crypt.check(bytes);
        entry.pages = rep.pages;
        entry.level = rep.level;
        entry.errors = rep.errors;
        entry.warnings = rep.warnings;
        entry.notes = rep.notes;
        entry.ms = Date.now() - t;
        /* 默认「有错误」才算没过；--strict 连警告也算 */
        entry.ok = !!rep.ok && !(o.strict && rep.warnings.length > 0);
        entry.ms = Date.now() - t;
        line(entry.ok, path.basename(item.file) + ' · ' + (rep.pages != null ? rep.pages + ' 页 · ' : '') + rep.level +
          (rep.errors.length ? ' · 错误 ' + rep.errors.length : '') +
          (rep.warnings.length ? ' · 警告 ' + rep.warnings.length : ''));
      } catch (e) {
        entry.ok = false; entry.error = errMsg(e);
        entry.ms = Date.now() - t;
      }
    }
    recordEntry(entry, o);
  }
}

async function runAttachments(files, o) {
  const batch = files.length > 1;
  const srcLabel = (f) => f.source === 'af' ? '来自 /AF 关联' : f.source === 'annot' ? '来自页面批注' : '';
  const srcBreak = (r) => {
    const bits = [];
    if (r.sources && r.sources.af) bits.push('/AF 关联 ' + r.sources.af + ' 个');
    if (r.sources && r.sources.annot) bits.push('页面批注 ' + r.sources.annot + ' 个');
    return bits.length ? '（其中 ' + bits.join('、') + '）' : '';
  };
  for (const item of files) {
    const entry = { file: item.file, ok: true, ms: 0 };
    const t = Date.now();
    if (item.error) {
      entry.ok = false; entry.error = item.error;
    } else if (!/\.pdf$/i.test(item.file)) {
      entry.ok = false;
      entry.error = '只支持 PDF（这份是 ' + path.extname(item.file) + '）';
    } else {
      try {
        const src = await openPdf(new Uint8Array(fs.readFileSync(item.file)), o.password);
        const r = await PT.pdf.attachments(src.bytes, { listOnly: !o.out });
        entry.note = noteText(src.note);
        entry.attachments = r.count;
        entry.sources = r.sources;
        if (o.out) entry.readable = r.readable;
        entry.items = r.files.map(function (f) {
          const row = {
            name: f.name, safe: f.safe, size: f.size, ok: f.ok, source: f.source,
            filter: f.filter || null, why: f.why || null,
            desc: f.desc || null, mime: f.mime || null
          };
          if (f.alias.length) row.alias = f.alias;
          if (f.alsoFrom && f.alsoFrom.length) row.alsoFrom = f.alsoFrom;
          if (f.ok && f.bytes) row.sha256 = crypto.createHash('sha256').update(Buffer.from(f.bytes)).digest('hex');
          return row;
        });
        const skipped = r.files.filter(function (f) { return f.ok === false; });

        if (o.out) {
          const outs = [];
          for (const f of r.files) {
            if (!f.ok) continue;
            const name = batch ? batchName(stemOf(item.file), f.safe) : f.safe;
            outs.push({ name: name, b64: toB64(f.bytes), bytes: f.bytes.length, pages: null, sha256: entry.items[r.files.indexOf(f)].sha256 });
          }
          if (o.dryRun) {
            planOutputs(o.out, outs, o.force);
            for (const x of outs) {
              report.planned.push({ file: item.file, name: x.name, bytes: x.bytes, pages: null });
            }
            line(true, path.basename(item.file) + ' · 干跑：' + r.count + ' 个附件' + srcBreak(r) + ' → ' +
              (outs.length ? outs.map(function (x) { return x.name; }).join(' / ') : '没有可落盘的') + '，没写文件');
          } else {
            writeOutputs(o.out, outs, o.force);
            for (const x of outs) {
              report.outputs.push({ file: item.file, name: x.name, bytes: x.bytes, pages: null, sha256: x.sha256 });
            }
            line(true, path.basename(item.file) + ' · ' + r.count + ' 个附件' + srcBreak(r) + ' → ' +
              (outs.length ? outs.map(function (x) { return x.name; }).join(' / ') : '没有可落盘的') +
              (skipped.length ? '（' + skipped.length + ' 个解不出，见下面的 WARN）' : ''));
          }
          /* 全部解不出 = 这趟没交付任何东西，算失败；部分解不出只提醒 */
          if (r.count && !r.readable) {
            entry.ok = false;
            entry.error = '这份的 ' + r.count + ' 个附件一个都没解出来（滤镜不支持或数据坏了）';
          }
        } else {
          line(true, path.basename(item.file) + ' · ' +
            (r.count ? r.count + ' 个附件' + srcBreak(r) : '没有内嵌附件'));
        }
        if (skipped.length && !o.quiet && !o.json) {
          for (const f of skipped) {
            warn(path.basename(item.file) + ' · 「' + f.name + '」' + (srcLabel(f) ? srcLabel(f) + '，' : '') +
              '没解出：' + (f.why || '原因不明'));
          }
        }
        if (!o.quiet && !o.json && o.out && r.count && r.readable) {
          for (const f of r.files) {
            if (!f.ok) continue;
            console.log('     ' + (batch ? batchName(stemOf(item.file), f.safe) : f.safe) + ' · ' + PT.fmtSize(f.size) +
              (f.desc ? ' · ' + f.desc : '') + (srcLabel(f) ? ' · ' + srcLabel(f) : ''));
          }
        }
      } catch (e) {
        entry.ok = false; entry.error = errMsg(e);
      }
    }
    entry.ms = Date.now() - t;
    recordEntry(entry, o);
  }
}

/* 按名字删附件：和「导出」分开走，语义是「要么全删成、要么一个文件都不写」——
   给的某个名字没对上，就当整批失败，避免半清不楚的产物被当成已经处理干净。 */
async function runAttachmentsRemove(files, o) {
  const names = o.remove != null
    ? String(o.remove).split(',').map(function (s) { return s.trim(); }).filter(Boolean)
    : [];
  const srcLabel = (s) => s === 'af' ? '/AF 关联' : s === 'annot' ? '页面批注' : '名字树';
  for (const item of files) {
    const entry = { file: item.file, ok: true, ms: 0 };
    const t = Date.now();
    if (item.error) {
      entry.ok = false; entry.error = item.error;
    } else if (!/\.pdf$/i.test(item.file)) {
      entry.ok = false;
      entry.error = '只支持 PDF（这份是 ' + path.extname(item.file) + '）';
    } else {
      try {
        const src = await openPdf(new Uint8Array(fs.readFileSync(item.file)), o.password);
        const r = await PT.pdf.attachmentsRemove(src.bytes, { names: names, all: !!o.removeAll, dryRun: !!o.dryRun });
        entry.note = noteText(src.note);
        entry.attachments = r.total;
        entry.remove = o.removeAll ? '*' : names;
        entry.removed = r.removed;
        entry.removedCount = r.removedCount;
        entry.kept = r.kept;
        entry.notFound = r.notFound;
        entry.pages = r.pages;
        entry.purged = r.purged;
        entry.stranded = r.stranded;
        if (r.check) entry.check = r.check;
        entry.notes = r.notes;

        if (r.notFound.length) {
          entry.ok = false;
          entry.error = '这些名字没对上任何附件：' + r.notFound.join('、') + '（一个文件都没写）';
        } else if (!r.removedCount) {
          line(true, path.basename(item.file) + ' · 没有内嵌附件可删，没写文件');
        } else if (r.check && r.check.ok === false) {
          entry.ok = false;
          entry.error = '产物自检没过：' + r.check.problems.join('；');
        } else if (o.dryRun) {
          const outName = stemOf(item.file) + '_附件已删.pdf';
          const outs = [{ name: outName, b64: '', bytes: r.outputBytes || 0, pages: r.pages }];
          planOutputs(o.out, outs, o.force);
          report.planned.push({ file: item.file, name: outName, bytes: r.outputBytes || 0, pages: r.pages });
          line(true, path.basename(item.file) + ' · 干跑：删 ' + r.removedCount + ' 个附件、会回收 ' + r.purged +
            ' 个对象 → ' + outName + '，没写文件');
        } else if (!r.bytes) {
          entry.ok = false;
          entry.error = '引擎没产出新文件';
        } else {
          const outName = stemOf(item.file) + '_附件已删.pdf';
          const sha256 = crypto.createHash('sha256').update(Buffer.from(r.bytes)).digest('hex');
          const outs = [{ name: outName, b64: toB64(r.bytes), bytes: r.bytes.length, pages: r.pages }];
          writeOutputs(o.out, outs, o.force);
          report.outputs.push({ file: item.file, name: outName, bytes: r.bytes.length, pages: r.pages, sha256: sha256 });
          line(true, path.basename(item.file) + ' · 删掉 ' + r.removedCount + ' 个附件（回收 ' + r.purged +
            ' 个对象） → ' + outName);
        }
        if (!o.quiet && !o.json) {
          for (const x of r.removed) {
            console.log('     - ' + x.name + ' · ' + PT.fmtSize(x.size) + ' · ' +
              x.sources.map(srcLabel).join('、'));
          }
          for (const n of r.notes || []) warn(path.basename(item.file) + ' · ' + n);
        }
      } catch (e) {
        entry.ok = false; entry.error = errMsg(e);
      }
    }
    entry.ms = Date.now() - t;
    recordEntry(entry, o);
  }
}

/* 批量时给每份的附件名加上来源前缀：两份 PDF 里都叫「说明.txt」时不会互相覆盖 */
function batchName(stem, safe) {
  const dot = safe.lastIndexOf('.');
  const ext = (dot > 0 && safe.length - dot <= 12) ? safe.slice(dot) : '';
  const base = ext ? safe.slice(0, dot) : safe;
  return stem + '_' + base + ext;
}

/* 加页码：一份进、一份出。页码写进内容流（可选中 / 可搜索），原件内容流不动 */
async function runPagenum(files, o) {
  for (const item of files) {
    const entry = { file: item.file, ok: true, ms: 0 };
    const t = Date.now();
    if (item.error) {
      entry.ok = false; entry.error = item.error;
    } else if (!/\.pdf$/i.test(item.file)) {
      entry.ok = false;
      entry.error = '只支持 PDF（这份是 ' + path.extname(item.file) + '）';
    } else {
      try {
        const src = await openPdf(new Uint8Array(fs.readFileSync(item.file)), o.password);
        let pages = 'all';
        if (o.pages != null && o.pages !== 'all') {
          pages = PT.parsePageSpec(o.pages, src.total);
          if (!pages.length) throw new Error('页码「' + o.pages + '」在这 ' + src.total + ' 页里一页都没选中，八成是填超出了');
        }
        const r = await PT.pdf.pageNumbers(src.bytes, {
          format: o.format, position: o.position, size: o.size, margin: o.margin, start: o.start,
          pages: pages, dryRun: !!o.dryRun, labels: o.noLabels ? false : true
        });
        entry.pages = r.total;
        entry.note = noteText(src.note);
        entry.pagenum = {
          drawn: r.drawn, skipped: r.skipped.length, start: r.start, last: r.last,
          format: r.format, position: r.position, size: r.size, margin: r.margin,
          total: r.total, selected: r.selected, labels: r.labels
        };
        if (r.skipped.length) entry.skippedPages = r.skipped;
        if (r.check) entry.check = r.check;
        if (r.check && r.check.bad) {
          entry.ok = false;
          entry.error = '产物自查没通过：' + r.check.bad + ' 页写的页码回读对不上';
        } else if (r.check && r.check.labels && !r.check.labels.ok) {
          entry.ok = false;
          entry.error = '产物自查没通过：页码标签回读对不上（首 ' + r.check.labels.first + ' / 末 ' + r.check.labels.last + '）';
        }
        const name = stemOf(item.file) + '_已加页码.pdf';
        const span = r.drawn ? '（第 ' + r.start + '～' + r.last + ' 号）' : '';
        const tag = r.labels && r.labels.written
          ? '；页码标签也写了（' + r.labels.first + '～' + r.labels.last + '）'
          : r.labels && r.labels.planned ? '；页码标签干跑没写（本来会从 ' + r.labels.start + ' 开始）'
            : r.labels && r.labels.why ? '；页码标签没写：' + r.labels.why : '';
        if (o.dryRun) {
          report.planned.push({ file: item.file, name: name, bytes: 0, pages: r.total });
          line(true, path.basename(item.file) + ' · 干跑：' + r.total + ' 页，会加 ' + r.drawn + ' 个页码' + span +
            ' → ' + name + tag + '，没写文件');
        } else {
          writeOutputs(o.out, [{ name: name, b64: toB64(r.bytes), bytes: r.bytes.length, pages: r.total }], o.force);
          report.outputs.push({ file: item.file, name: name, bytes: r.bytes.length, pages: r.total });
          line(true, path.basename(item.file) + ' · ' + r.total + ' 页 · 加了 ' + r.drawn + ' 个页码' + span + tag + ' → ' + name);
        }
        if (r.skipped.length && !o.quiet && !o.json) {
          for (const s of r.skipped) warn(path.basename(item.file) + ' · 第 ' + s.page + ' 页没加：' + s.why);
        }
      } catch (e) {
        entry.ok = false; entry.error = errMsg(e);
      }
    }
    entry.ms = Date.now() - t;
    recordEntry(entry, o);
  }
}

function readOcrPages(file) {
  try {
    const json = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    const pages = Array.isArray(json) ? json : json?.pages;
    if (!Array.isArray(pages)) throw new Error('需要页数组或含 pages 数组的对象');
    return pages;
  } catch (e) {
    usageError('读不了 --ocr-json，请检查路径和 JSON 格式：' + file + '（' + errMsg(e) + '）');
  }
}

function searchableJsonPages(entries, name, ranges) {
  const selected = ranges && new Set(PT.rangesToPages(ranges));
  const pages = [];
  for (const item of entries) {
    if (item?.fixture !== undefined && item.fixture !== name) continue;
    const page = item?.index != null ? item.index + 1 : item?.page;
    if (!Number.isInteger(page) || page < 1 || !Array.isArray(item.lines)) {
      throw new Error('--ocr-json 的每页需要有效的 index 或 page，以及 lines 数组');
    }
    if (selected && !selected.has(page)) continue;
    if (item.index != null || item.scale != null || item.lines.some((line) => line?.box != null)) {
      pages.push(PT.pdf.ocrToDisplayPages([{ ...item, index: page - 1 }])[0]);
    } else {
      pages.push(item);
    }
  }
  return pages;
}

async function searchableAutoPages(lightOcr, src, name, o, ranges) {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'pt-cli-ocr-'));
  try {
    const file = path.join(work, 'scan.pdf');
    fs.writeFileSync(file, src.bytes);
    const pages = [];
    const count = ranges ? ranges.reduce((n, [start, end]) => n + end - start + 1, 0) : src.total;
    let done = 0;
    for (const range of ranges || [null]) {
      const pageRange = range ? { start: range[0], end: range[1] } : undefined;
      const result = await lightOcr.recognizePdf(file, { dpi: o.dpi, pageRange }, () => {
        done++;
        if (!o.quiet && !o.json) console.log(name + ' · 识别 ' + done + '/' + count + ' 页…');
      });
      pages.push(...PT.pdf.ocrToDisplayPages(result.pages));
    }
    return pages;
  } finally {
    await fs.promises.rm(work, { recursive: true, force: true, maxRetries: 3 });
  }
}

async function cmdSearchable(files, o, font) {
  const json = o.auto ? null : readOcrPages(o.ocrJson);
  const lightOcr = o.auto ? require('./light-ocr-bridge.cjs') : null;
  if (lightOcr) {
    const packaged = path.join(process.resourcesPath || path.dirname(ROOT), 'light-ocr');
    lightOcr.init({ vendorDir: o.vendor || (fs.existsSync(packaged) ? packaged : undefined) });
  }
  const totals = report.searchable = { pages: 0, lines: 0, chars: 0, skipped: 0 };
  try {
    for (const item of files) {
      const entry = { file: item.file, ok: true, ms: 0 };
      const name = path.basename(item.file);
      const t = Date.now();
      try {
        if (item.error) throw new Error(item.error);
        if (!/\.pdf$/i.test(name)) throw new Error('只支持 PDF 文件');
        const src = await openPdf(new Uint8Array(fs.readFileSync(item.file)), o.password);
        const ranges = o.pages == null ? null : PT.parseRanges(o.pages, src.total);
        if (ranges && !ranges.length) throw new Error('--pages 没有选中任何页，请检查这份 PDF 的页码范围');
        if (!font) font = findCjkFont();
        if (!font.path) throw new Error(font.why);
        const pages = lightOcr ? await searchableAutoPages(lightOcr, src, name, o, ranges) : searchableJsonPages(json, name, ranges);
        if (!pages.length) throw new Error('所选页没有 OCR 结果，请检查文件名、fixture 和 --pages');
        ensurePdfjs();
        const r = await PT.pdf.addTextLayer(src.bytes, {
          pages, fontBytes: font.bytes, fontName: font.name, skipPagesWithText: true, dryRun: !!o.dryRun
        });

        const output = { file: item.file, name: stemOf(name) + '_可搜索.pdf', bytes: r.outputBytes, pages: src.total };
        if (!o.dryRun) await verifyPages(r.bytes, src.total);
        const [target] = planOutputs(o.out, [output], o.force);
        if (o.dryRun) report.planned.push(output);
        else {
          try { fs.writeFileSync(target, r.bytes, { flag: o.force ? 'w' : 'wx' }); }
          catch (e) {
            if (e.code === 'EEXIST') throw new Error('产物已存在：' + target + '（加 --force 覆盖）');
            throw e;
          }
          report.outputs.push(output);
        }
        entry.pages = src.total;
        entry.note = noteText(src.note);
        entry.searchable = { pages: r.pages, lines: r.lines, chars: r.chars, skipped: r.skipped.length };
        entry.skippedPages = r.skipped;
        entry.missingChars = r.missingChars;
        for (const key of Object.keys(totals)) totals[key] += entry.searchable[key];
        line(true, name + ' · ' + (o.dryRun ? '干跑：预计写入 ' : '写入 ') + r.pages + ' 页 / ' + r.lines +
          ' 行 / ' + r.chars + ' 字，跳过 ' + r.skipped.length + ' 页 → ' + output.name);
      } catch (e) {
        entry.ok = false;
        entry.error = errMsg(e);
      }
      entry.ms = Date.now() - t;
      recordEntry(entry, o);
    }
  } finally {
    if (lightOcr) lightOcr.dispose();
  }
}

/* 转方向：只改每页的 /Rotate，正文 / 批注 / 书签一个字节不动 */
async function runRotate(files, o) {
  for (const item of files) {
    const entry = { file: item.file, ok: true, ms: 0 };
    const t = Date.now();
    if (item.error) {
      entry.ok = false; entry.error = item.error;
    } else if (!/\.pdf$/i.test(item.file)) {
      entry.ok = false;
      entry.error = '只支持 PDF（这份是 ' + path.extname(item.file) + '）';
    } else {
      try {
        const src = await openPdf(new Uint8Array(fs.readFileSync(item.file)), o.password);
        let pages = 'all';
        if (o.pages != null && o.pages !== 'all') {
          pages = PT.parsePageSpec(o.pages, src.total);
          if (!pages.length) throw new Error('页码「' + o.pages + '」在这 ' + src.total + ' 页里一页都没选中，八成是填超出了');
        }
        const r = await PT.pdf.rotatePages(src.bytes, {
          angle: o.angle, mode: o.mode, pages: pages, dryRun: !!o.dryRun
        });
        entry.pages = r.total;
        entry.note = noteText(src.note);
        entry.rotate = {
          angle: r.angle, mode: r.mode, total: r.total, selected: r.selected,
          changed: r.changed, unchanged: r.unchanged, pages: r.pages
        };
        if (r.ignored.length) entry.ignored = r.ignored;
        if (r.check) entry.check = r.check;
        if (r.check && r.check.rotBad) {
          entry.ok = false;
          entry.error = '产物自查没通过：' + r.check.rotBad + ' 页的转向回读对不上';
        } else if (r.check && r.check.contentBad) {
          entry.ok = false;
          entry.error = '产物自查没通过：' + r.check.contentBad + ' 页的正文指纹变了';
        }
        const name = stemOf(item.file) + '_已旋转.pdf';
        const how = r.modeText + ' ' + r.angle + '°';
        const tail = r.unchanged ? '，' + r.unchanged + ' 页本来就是这个方向' : '';
        if (o.dryRun) {
          report.planned.push({ file: item.file, name: name, bytes: 0, pages: r.total });
          line(true, path.basename(item.file) + ' · 干跑：' + r.total + ' 页，会转 ' + r.changed + ' 页（' + how + '）' +
            tail + ' → ' + name + '，没写文件');
        } else {
          writeOutputs(o.out, [{ name: name, b64: toB64(r.bytes), bytes: r.bytes.length, pages: r.total }], o.force);
          report.outputs.push({ file: item.file, name: name, bytes: r.bytes.length, pages: r.total });
          line(true, path.basename(item.file) + ' · ' + r.total + ' 页 · 转了 ' + r.changed + ' 页（' + how + '）' +
            tail + ' → ' + name);
        }
        if (r.ignored.length && !o.quiet && !o.json) {
          warn(path.basename(item.file) + ' · 页码越界没算：' + r.ignored.join('、'));
        }
      } catch (e) {
        entry.ok = false; entry.error = errMsg(e);
      }
    }
    entry.ms = Date.now() - t;
    recordEntry(entry, o);
  }
}

/* 压平表单：把已填的值烘成纸面、删掉控件与 /AcroForm。
   签名 / XFA / NeedAppearances / 缺外观流的件一律拒绝，拒绝理由原样转述。 */
async function runFlatten(files, o) {
  for (const item of files) {
    const entry = { file: item.file, ok: true, ms: 0 };
    const t = Date.now();
    if (item.error) {
      entry.ok = false; entry.error = item.error;
    } else if (!/\.pdf$/i.test(item.file)) {
      entry.ok = false;
      entry.error = '只支持 PDF（这份是 ' + path.extname(item.file) + '）';
    } else {
      try {
        const src = await openPdf(new Uint8Array(fs.readFileSync(item.file)), o.password);
        const r = await PT.pdf.flattenForm(src.bytes, { dryRun: !!o.dryRun });
        entry.pages = r.pages;
        entry.note = noteText(src.note);
        entry.flatten = {
          total: r.total, drawn: r.drawn, perPage: r.perPage, byFt: r.byFt,
          sig: r.sig, noAp: r.noAp, purged: r.purged,
          inputBytes: r.inputBytes, outputBytes: r.outputBytes
        };
        if (r.check) entry.check = r.check;
        const name = stemOf(item.file) + '_表单已压平.pdf';
        if (!r.total) {
          entry.skipped = '这份没有表单字段，不产文件';
          if (!o.quiet && !o.json) warn(path.basename(item.file) + ' · ' + entry.skipped);
        } else if (r.check && !r.check.ok) {
          entry.ok = false;
          entry.error = '产物自查没通过：' + (r.check.problems || []).join('；');
        } else if (o.dryRun) {
          report.planned.push({ file: item.file, name: name, bytes: r.outputBytes || 0, pages: r.pages });
          line(true, path.basename(item.file) + ' · 干跑：' + r.pages + ' 页、会压平 ' + r.drawn +
            ' 个控件（会回收 ' + r.purged + ' 个对象，约 ' + PT.fmtSize(r.outputBytes) + '） → ' + name + '，没写文件');
        } else if (!r.bytes) {
          entry.ok = false;
          entry.error = '引擎没产出新文件';
        } else {
          writeOutputs(o.out, [{ name: name, b64: toB64(r.bytes), bytes: r.bytes.length, pages: r.pages }], o.force);
          report.outputs.push({ file: item.file, name: name, bytes: r.bytes.length, pages: r.pages });
          line(true, path.basename(item.file) + ' · ' + r.pages + ' 页 · 压平了 ' + r.drawn + ' 个控件' +
            '（回收 ' + r.purged + ' 个对象，' + PT.fmtSize(r.inputBytes) + ' → ' + PT.fmtSize(r.bytes.length) +
            '） → ' + name);
        }
        for (const n of r.notes || []) {
          if (!o.quiet && !o.json) warn(path.basename(item.file) + ' · ' + n);
        }
      } catch (e) {
        entry.ok = false; entry.error = errMsg(e);
      }
    }
    entry.ms = Date.now() - t;
    recordEntry(entry, o);
  }
}

async function runForm(files, o) {
  const fills = o.fills || null;
  for (const item of files) {
    const entry = { file: item.file, ok: true, ms: 0 };
    const t = Date.now();
    if (item.error) {
      entry.ok = false; entry.error = item.error;
    } else if (!/\.pdf$/i.test(item.file)) {
      entry.ok = false;
      entry.error = '只支持 PDF（这份是 ' + path.extname(item.file) + '）';
    } else {
      try {
        const src = await openPdf(new Uint8Array(fs.readFileSync(item.file)), o.password);
        entry.pages = src.total;
        entry.note = noteText(src.note);
        if (!fills) {
          const info = await PT.pdf.formFields(src.bytes, {});
          entry.form = {
            hasForm: !!info.hasForm, total: info.total, counts: info.counts,
            xfa: !!info.xfa, sigFlags: info.sigFlags || 0, pages: info.pages,
            fields: info.fields.filter(function (x) { return !x.bad; }).map(function (x) {
              const f = { name: x.full, type: formTypeLabel(x), value: formValueLabel(x) };
              if (x.page) f.page = x.page;
              if (x.readOnly) f.readOnly = true;
              if (x.options && x.options.length) {
                f.options = x.options.map(function (p) { return p.display || p.export; });
              }
              return f;
            })
          };
          if (!info.hasForm || !info.total) {
            entry.skipped = '这份没有表单字段';
            if (!o.quiet && !o.json) warn(path.basename(item.file) + ' · 没有表单字段（' + info.pages + ' 页）');
          } else if (!o.quiet && !o.json) {
            const c = info.counts;
            line(true, path.basename(item.file) + ' · ' + info.total + ' 条字段（文本 ' + c.text +
              ' · 勾选/单选 ' + c.button + ' · 下拉/列表 ' + c.choice +
              (c.sig ? ' · 签名 ' + c.sig : '') + '）· ' + info.pages + ' 页' +
              (info.xfa ? ' · 带 XFA 副本' : ''));
            entry.form.fields.forEach(function (f) {
              console.log('       ' + f.name + ' [' + f.type + ']' + (f.page ? ' 第' + f.page + '页' : '') +
                ' = ' + f.value + (f.readOnly ? '（只读）' : '') +
                (f.options ? '  可选：' + f.options.join(' / ') : ''));
            });
          }
        } else {
          const r = await PT.pdf.fillForm(src.bytes, fills, { dropXfa: !!o.dropXfa });
          entry.fill = {
            asked: r.asked, matched: r.matched, changed: r.changed, same: r.same, repaint: r.repaint,
            missing: r.missing, rejected: r.rejected, skipped: r.skipped, rows: r.rows,
            pages: r.pages, fields: r.fields, xfaEntries: r.xfaEntries, xfaDropped: r.xfaDropped,
            needAfter: !!r.needAfter,
            verify: r.verify, inputBytes: r.inputBytes, outputBytes: r.outputBytes
          };
          /* 批量场景里「悄悄跳过」比失败更危险：点名的字段找不到、写不进去（只读 / 签过名 /
             选项里没有这个值），整份就判失败、一个字节都不落。 */
          const bad = [];
          if (r.missing.length) bad.push('找不到这些字段：' + r.missing.join('、'));
          r.rejected.forEach(function (x) { bad.push(x.name + '：' + x.why); });
          if (bad.length) {
            entry.ok = false;
            entry.error = bad.join('；');
          } else if (r.verify && r.verify.left > 0) {
            entry.ok = false;
            entry.error = '产物自查没通过：' + r.verify.mismatch.map(function (m) {
              return m.name + ' 要的是 ' + m.want + '，读回来是 ' + m.got;
            }).join('；');
          } else if (!r.changed) {
            entry.skipped = '值没变，不落盘';
            if (!o.quiet && !o.json) warn(path.basename(item.file) + ' · 填的值和原来一样，不产文件');
          } else {
            const name = stemOf(item.file) + '_已填表.pdf';
            if (o.dryRun) {
              report.planned.push({ file: item.file, name: name, bytes: r.outputBytes || 0, pages: r.pages });
              line(true, path.basename(item.file) + ' · 干跑：会改 ' + r.changed + ' 个字段（约 ' +
                PT.fmtSize(r.outputBytes) + '） → ' + name + '，没写文件');
            } else if (!r.bytes) {
              entry.ok = false;
              entry.error = '引擎没产出新文件';
            } else {
              writeOutputs(o.out, [{ name: name, b64: toB64(r.bytes), bytes: r.bytes.length, pages: r.pages }], o.force);
              report.outputs.push({ file: item.file, name: name, bytes: r.bytes.length, pages: r.pages });
              line(true, path.basename(item.file) + ' · 改了 ' + r.changed + ' 个字段' +
                (r.same ? '（' + r.same + ' 个本来就是这个值）' : '') + '，' +
                PT.fmtSize(r.inputBytes) + ' → ' + PT.fmtSize(r.bytes.length) +
                (r.xfaDropped ? ' · 删掉 XFA 副本 ' + r.xfaDropped + ' 段' : '') +
                /* 填值只改 /V、不重画外观（与界面同一条口径），所以产物带着 NeedAppearances；
                   而 flatten 的第一道闸门正是拦这种件。把这件事写在使用者眼前，免得他以为
                   「再跑一条 flatten 就完事」。 */
                ' · 外观没重画（已置 NeedAppearances，压平会拒绝这种件）' + ' → ' + name);
            }
          }
        }
      } catch (e) {
        entry.ok = false; entry.error = errMsg(e);
      }
    }
    entry.ms = Date.now() - t;
    recordEntry(entry, o);
  }
}

async function runBatch(cmd, files, o) {
  const job = cmd === 'split' ? jobSplit : (cmd === 'arrange' ? jobArrange : jobNup);
  for (const item of files) {
    const entry = { file: item.file, ok: true, ms: 0 };
    const t = Date.now();
    if (item.error) {
      entry.ok = false; entry.error = item.error;
    } else if (!/\.pdf$/i.test(item.file)) {
      entry.ok = false;
      entry.error = '只支持 PDF（这份是 ' + path.extname(item.file) + '）';
    } else {
      try {
        const bytes = new Uint8Array(fs.readFileSync(item.file));
        const r = await job(bytes, item.file, o);
        entry.pages = r.total;
        entry.note = noteText(r.note);
        if (r.nup) entry.nup = r.nup;
        if (r.outline) entry.outline = r.outline;
        if (r.keyword) entry.keyword = r.keyword;
        if (o.dryRun) {
          /* 干跑把真跑会踩的坑也踩一遍：产物重名 / 同名已存在照样拦下，只是不落盘 */
          planOutputs(o.out, r.outputs, o.force);
          if (r.outputs.length) {
            entry.planned = r.outputs.map(function (x) {
              return { name: x.name, bytes: x.bytes, pages: x.pages };
            });
            for (const x of entry.planned) {
              report.planned.push({ file: item.file, name: x.name, bytes: x.bytes, pages: x.pages });
            }
          }
          entry.ms = Date.now() - t;
          line(true, path.basename(item.file) + ' · 干跑：' + (r.nup
            ? r.nup.sheets + ' 张纸，没写文件'
            : r.total + ' 页 → ' + r.outputs.map(function (x) { return x.name; }).join(' / ') +
              '（共 ' + r.outputs.reduce(function (s, x) { return s + x.bytes; }, 0) + ' 字节），没写文件'));
        } else {
          writeOutputs(o.out, r.outputs, o.force);
          if (cmd === 'split' && r.manifest) {
            const mp = manifestPathFor(item.file, o, files.length > 1);
            writeManifest(mp, r.manifest);
            entry.manifest = mp;
            report.manifests.push({
              source: r.manifest.source, mode: r.manifest.splitMode,
              path: mp, outputs: r.manifest.outputs.length
            });
          }
          for (const it of r.outputs) {
            report.outputs.push({ file: item.file, name: it.name, bytes: it.bytes, pages: it.pages });
          }
          entry.ms = Date.now() - t;
          line(true, path.basename(item.file) + ' · ' + r.total + ' 页' +
            (entry.note ? '（' + entry.note + '）' : '') + ' → ' + r.outputs.map(function (x) { return x.name; }).join(' / ') +
            (r.nup ? ' · ' + r.nup.sheets + ' 张纸' : '') +
            (entry.manifest ? ' · 清单 ' + path.basename(entry.manifest) : ''));
        }
        /* 拆不到目标这件事干跑也能看出来（体积已在内存里算过），照样点名 */
        if (r.over && r.over.length) {
          entry.over = r.over;
          warn(path.basename(item.file) + ' · ' + r.over.length + ' 份没拆到 ' + o.bySize + ' MB 以内（' +
            r.over.map(function (x) { return x.name + ' ' + x.bytes + ' 字节'; }).join('、') +
            '）——单页本身就超，或这一页和别的页共用同一张图，切不动；要更小请先压缩');
        }
      } catch (e) {
        entry.ok = false; entry.error = errMsg(e);
        entry.ms = Date.now() - t;
      }
    }
    if (!entry.ok) {
      report.failed++;
      if (entry.error && !o.quiet && !o.json) line(false, path.basename(item.file) + ' · ' + entry.error);
    }
    report.files.push(entry);
  }
}

async function runMerge(files, o) {
  const items = [];
  const notes = [];
  let sum = 0;
  for (const item of files) {
    const entry = { file: item.file, ok: true, ms: 0 };
    const t = Date.now();
    if (item.error) {
      entry.ok = false; entry.error = item.error;
    } else if (!/\.pdf$/i.test(item.file)) {
      entry.ok = false; entry.error = '只支持 PDF（这份是 ' + path.extname(item.file) + '）';
    } else {
      try {
        const src = await openPdf(new Uint8Array(fs.readFileSync(item.file)), o.password);
        items.push({ bytes: src.bytes, title: stemOf(item.file) });
        sum += src.total;
        entry.pages = src.total;
        entry.note = noteText(src.note);
        if (entry.note) notes.push(path.basename(item.file) + '：' + entry.note);
      } catch (e) {
        entry.ok = false; entry.error = errMsg(e);
      }
    }
    entry.ms = Date.now() - t;
    recordEntry(entry, o);
  }
  if (report.failed) {
    report.mergeError = '有 ' + report.failed + ' 份没读进来，整批没合并（修好再跑）';
    return;
  }
  try {
    const r = await PT.pdf.merge(items, { bookmarkMode: o.bookmark });
    await verifyPages(r.data, sum);
    const base = o.name ? sanitize(o.name) : (stemOf(files[0].file) + '_合并');
    const name = base + '.pdf';
    if (o.dryRun) {
      planOutputs(o.out, [{ name: name }], o.force);
      report.planned.push({ file: null, name: name, bytes: r.data.length, pages: sum });
      line(true, '干跑：' + files.length + ' 份 · ' + sum + ' 页 → ' + name + '，没写文件' +
        (notes.length ? '（' + notes.join('；') + '）' : ''));
      return;
    }
    writeOutputs(o.out, [{ name: name, b64: toB64(r.data), bytes: r.data.length }], o.force);
    report.outputs.push({ file: null, name: name, bytes: r.data.length, pages: null });
    line(true, files.length + ' 份 · ' + sum + ' 页 → ' + name +
      (notes.length ? '（' + notes.join('；') + '）' : ''));
  } catch (e) {
    report.mergeError = errMsg(e);
    report.failed++;
  }
}

const DIFF_LABEL = {
  same: '相同', sameText: '文字相同 · 绘制指令不同', textMoved: '文字相同 · 位置挪了',
  geometry: '版式不同',
  objects: '图片 / 批注数不同', text: '文字不同', unreadable: '读不出字（字体没带对照表）',
  imageOnly: '只有图，比不了像素', added: '新增页', removed: '少了页', moved: '换了位置'
};

/* 两版对比：只读，不写任何文件。默认退出码 0（比出差别也算正常跑完），--strict 才把「不一样」当失败 */
async function runDiff(files, o) {
  try {
    const a = await openPdf(new Uint8Array(fs.readFileSync(files[0].file)), o.password);
    const b = await openPdf(new Uint8Array(fs.readFileSync(files[1].file)),
      o.passwordB != null ? o.passwordB : o.password);
    const r = await PT.pdf.diff(a.bytes, b.bytes);
    report.same = r.same;
    report.files.push({ file: files[0].file, ok: true, pages: r.aPages, note: noteText(a.note) });
    report.files.push({ file: files[1].file, ok: true, pages: r.bPages, note: noteText(b.note) });
    report.diff = {
      same: r.same, verified: r.verified, counts: r.counts, pages: r.pages,
      align: r.align, meta: r.meta, outline: r.outline, forms: r.forms, approx: r.approx
    };
    const changed = r.pages.filter(function (p) { return p.status !== 'same'; });
    const notes = [];
    if (!r.meta.same) notes.push('元数据 ' + r.meta.diffs.length + ' 处不同');
    if (!r.outline.same) notes.push('书签不同');
    if (r.forms.same === false) notes.push('表单不同');
    if (!r.forms.readable) notes.push('表单没读出来，未核对');
    if (r.approx.a || r.approx.b) notes.push('有页面按 WinAnsi 猜字（见报告 approx）');
    const alignNote = (r.align && (r.align.shifted || r.align.moved))
      ? '；页序已按内容对齐（' + r.align.shifted + ' 页挪位、' + r.align.moved + ' 页换序）' : '';
    line(true, (r.same ? '两份一样' : '两份不一样') + '：' + r.aPages + ' / ' + r.bPages + ' 页' +
      (changed.length ? '，' + changed.length + ' 页有差别' : '，逐页相同') +
      alignNote + (notes.length ? '；' + notes.join('；') : ''));
    if (changed.length && !o.quiet && !o.json) {
      changed.slice(0, 20).forEach(function (p) {
        let extra = '';
        if (p.status === 'text' && p.a && p.b) {
          extra = '（旧：' + (p.a.text || '空') + ' → 新：' + (p.b.text || '空') + '）';
        } else if (p.status === 'textMoved') {
          const mv = p.moved || {};
          extra = '（最大挪 ' + (mv.max == null ? '?' : mv.max) + ' 磅' +
            (mv.runs ? '、' + mv.runs + ' 处' : '') + '）';
        } else if (p.status === 'moved') {
          extra = '（旧第 ' + p.aPage + ' 页 → 新第 ' + p.bPage + ' 页，内容一样）';
        } else if (p.status === 'geometry' && p.a && p.b) {
          extra = '（' + p.a.w + 'x' + p.a.h + ' → ' + p.b.w + 'x' + p.b.h +
            (p.a.rot !== p.b.rot ? '，转 ' + p.a.rot + '° → ' + p.b.rot + '°' : '') + '）';
        } else if (p.status === 'objects' && p.a && p.b) {
          extra = '（图 ' + p.a.images + ' → ' + p.b.images + '，批注 ' + p.a.annots + ' → ' + p.b.annots + '）';
        } else if (p.status === 'unreadable') {
          extra = '（' + ((p.a && p.a.why && p.a.why[0]) || (p.b && p.b.why && p.b.why[0]) || '') + '）';
        } else if (p.status === 'imageOnly') {
          extra = '（两份都是纯图页，图数 ' + p.a.images + ' / ' + p.b.images + '）';
        }
        let where = p.page + ' 页';
        if (p.status === 'moved') where = '旧第 ' + p.aPage + ' 页 · 新第 ' + p.bPage + ' 页';
        else if (p.status === 'added' && p.bPage) where = '新第 ' + p.bPage + ' 页';
        else if (p.status === 'removed' && p.aPage) where = '旧第 ' + p.aPage + ' 页';
        else if (p.aPage && p.bPage && p.aPage !== p.bPage) {
          where = '旧第 ' + p.aPage + ' 页 · 新第 ' + p.bPage + ' 页';
        }
        console.log('     ' + where + ' · ' + (DIFF_LABEL[p.status] || p.status) + extra);
      });
      if (changed.length > 20) console.log('     ……另有 ' + (changed.length - 20) + ' 页，详见 --report / --json');
    }
  } catch (e) {
    report.failed++;
    report.diffError = errMsg(e);
    line(false, path.basename(files[0].file) + ' vs ' + path.basename(files[1].file) + ' · ' + errMsg(e));
  }
}

async function run() {
  const argv = process.argv.slice(2);
  if (!argv.length || argv[0] === '--help' || argv[0] === '-h') { console.log(HELP); return 0; }
  const cmd = argv[0];
  if (!COMMANDS[cmd]) usageError('不认识的命令：' + cmd + '（可选 ' + Object.keys(COMMANDS).join(' / ') + '）');
  const o = OPTS = parseArgs(argv.slice(1));
  if (o.help) { console.log(HELP); return 0; }
  report.cmd = cmd;
  report.dryRun = !!o.dryRun;
  checkOptionOwners(cmd, o);
  if (cmd === 'form' && o.set) {
    const seen = {};
    o.fills = [];
    for (const s of o.set) {
      const str = String(s);
      const i = str.indexOf('=');
      if (i <= 0) usageError('--set 要写成 "字段名=值"（现在是「' + str + '」）');
      const name = str.slice(0, i).trim();
      if (!name) usageError('--set 的字段名不能为空（现在是「' + str + '」）');
      if (seen[name]) usageError('同一个字段 --set 了两次：' + name);
      seen[name] = 1;
      o.fills.push({ name: name, value: str.slice(i + 1) });
    }
    delete o.set;
  }

  if (cmd === 'split') {
    const picked = ['pages', 'each', 'every', 'bySize', 'byBookmark', 'keyword'].filter(function (k) { return o[k] != null; });
    if (picked.length !== 1) {
      usageError('split 要从 --pages / --each / --every / --by-size / --by-bookmark / --keyword 里选一个（现在选了 ' +
        (picked.join(' + ') || '无') + '）');
    }
    if (o.every != null) o.every = intOpt(o.every, '--every', 1, 5000);
    if (o.bySize != null) o.bySize = numOpt(o.bySize, '--by-size', 0.1, 2048);
    if (o.byBookmark) o.level = o.level == null ? 1 : intOpt(o.level, '--level', 1, 9);
    else if (o.level != null) usageError('--level 只跟 --by-bookmark 一起用（按书签层级拆）');
    if (o.keyword != null) {
      o.keywords = splitKeywords(o.keyword);
      if (!o.keywords.length) usageError('--keyword 要写至少一个关键词（多个用逗号或分号隔开，例如 "INVOICE,CONTRACT"）');
    }
  }
  if (cmd === 'arrange' && !o.order) usageError('arrange 要指定 --order，例如 --order "3,1,2"');
  if (cmd === 'nup') {
    o.rows = o.rows == null ? 2 : intOpt(o.rows, '--rows', 1, 12);
    o.cols = o.cols == null ? 1 : intOpt(o.cols, '--cols', 1, 12);
    if (o.margin != null) o.margin = numOpt(o.margin, '--margin', 0, 300);
    if (o.gap != null) o.gap = numOpt(o.gap, '--gap', 0, 400);
    o.orient = orientOpt(o.orient);
    o.sheet = sheetOpt(o.sheet);
  }
  if (cmd === 'merge') {
    const bm = o.bookmark || 'file';
    if (['file', 'flat', 'none'].indexOf(bm) < 0) usageError('--bookmark 只能是 file / flat / none');
    o.bookmark = bm;
  }
  if (cmd === 'pagenum') {
    o.format = o.format == null ? '{n}' : String(o.format);
    if (!/\{n\}|\{total\}/.test(o.format)) usageError('--format 里要有 {n}（这一页的页码）或 {total}（总页数）');
    if (!/^[\x20-\x7e]*$/.test(o.format)) usageError('--format 只支持 ASCII（用的是内置 Helvetica），中文请改用盖水印');
    o.position = o.position == null ? 'bc' : String(o.position).toLowerCase();
    if (['bc', 'bl', 'br', 'tc', 'tl', 'tr'].indexOf(o.position) < 0) {
      usageError('--position 只能是 bc / bl / br / tc / tl / tr（b=底部 t=顶部，l=左 c=中 r=右）');
    }
    o.size = o.size == null ? 10 : numOpt(o.size, '--size', 6, 36);
    o.margin = o.margin == null ? 28 : numOpt(o.margin, '--margin', 0, 300);
    o.start = o.start == null ? 1 : intOpt(o.start, '--start', 0, 999999);
  }
  if (cmd === 'rotate') {
    if (o.angle == null) usageError('rotate 要指定 --angle（90 / 180 / 270；配合 --mode set 时可用 0 复位）');
    o.angle = intOpt(o.angle, '--angle', -3600, 3600);
    if (o.angle % 90 !== 0) usageError('--angle 只能是 90 的整数倍（现在填的是 ' + o.angle + '）');
    o.mode = o.mode == null ? 'add' : String(o.mode).toLowerCase();
    if (['add', 'set'].indexOf(o.mode) < 0) usageError('--mode 只能是 add（在当前方向上再转）或 set（直接设为）');
    if (o.mode === 'add' && typeof o.angle === 'number' && o.angle % 360 === 0) {
      usageError('--mode add 是在当前方向上再转，转 0° 等于没转；要把方向清零请用 --mode set --angle 0');
    }
  }
  if (!o.inputs.length) usageError(cmd + ' 后面要跟至少一个文件或目录');
  let searchableFont;
  if (cmd === 'searchable' && o.font != null) {
    try { searchableFont = readTtfFont(path.resolve(o.font)); }
    catch (e) { usageError('--font：' + errMsg(e)); }
  }
  if (cmd === 'diff' && o.inputs.length !== 2) {
    usageError('diff 要正好两个文件：先旧后新（现在给了 ' + o.inputs.length + ' 个）');
  }

  const files = collectInputs(o.inputs);
  if (!files.length) usageError('没有可处理的文件');
  if (cmd === 'diff' && files.length !== 2) {
    usageError('diff 只收两个 PDF 文件（目录展开后是 ' + files.length + ' 个）');
  }
  /* 批量拆分要按来源分清单：--manifest 必须给目录；在动手前拦下，别等写下产物才报错 */
  if (cmd === 'split' && o.manifest && files.length > 1) {
    const mabs = path.resolve(o.manifest);
    const mdir = /[\\/]$/.test(String(o.manifest)) || (fs.existsSync(mabs) && fs.statSync(mabs).isDirectory());
    if (!mdir) {
      usageError('批量拆分时 --manifest 要给一个目录（现在指向文件：' + o.manifest + '）');
    }
  }

  if (cmd !== 'check' && cmd !== 'diff') {
    /* form 不给 --set 就是只读列清单；附件不给 --out 也只列清单 */
    const needOut = cmd !== 'attachments' && !(cmd === 'form' && !o.fills);
    if (needOut && !o.out) usageError(cmd + ' 要指定 --out 输出目录');
    if (o.out) {
      o.out = path.resolve(o.out);
      /* 干跑不建目录：一个文件（连目录）都不该多出来，预检只读不改 */
      if (!o.dryRun) {
        try { fs.mkdirSync(o.out, { recursive: true }); } catch (e) {
          usageError('建不了输出目录：' + o.out + '（' + errMsg(e) + '）');
        }
      }
      if (fs.existsSync(o.out) && !fs.statSync(o.out).isDirectory()) usageError('--out 指向的不是目录：' + o.out);
      report.out = o.out;
    }
  }
  const shown = {};
  for (const k in o) if (k !== 'inputs' && k !== 'password' && k !== 'passwordB') shown[k] = o[k];
  report.options = shown;

  if (cmd === 'check') await runCheck(files, o);
  else if (cmd === 'diff') await runDiff(files, o);
  else if (cmd === 'attachments') {
    if (o.remove != null || o.removeAll) await runAttachmentsRemove(files, o);
    else await runAttachments(files, o);
  }
  else if (cmd === 'pagenum') await runPagenum(files, o);
  else if (cmd === 'searchable') await cmdSearchable(files, o, searchableFont);
  else if (cmd === 'rotate') await runRotate(files, o);
  else if (cmd === 'flatten') await runFlatten(files, o);
  else if (cmd === 'form') await runForm(files, o);
  else if (cmd === 'merge') await runMerge(files, o);
  else await runBatch(cmd, files, o);

  report.ms = Date.now() - T0;
  report.ok = report.failed === 0 && !report.mergeError;

  if (o.report) {
    const rp = path.resolve(o.report);
    fs.mkdirSync(path.dirname(rp), { recursive: true });
    fs.writeFileSync(rp, JSON.stringify(report, null, 2), 'utf-8');
  }
  if (o.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    const tail = {
      ok: report.ok, cmd: cmd, files: report.files.length,
      outputs: report.outputs.length, planned: report.planned.length, dryRun: report.dryRun,
      failed: report.failed, ms: report.ms
    };
    if (cmd === 'diff') tail.same = report.same;
    if (cmd === 'searchable') Object.assign(tail, report.searchable);
    console.log('CLI ' + JSON.stringify(tail));
  }
  if (cmd === 'diff' && o.strict && report.same === false) return 1;
  return report.ok ? 0 : 1;
}

run().then(function (code) {
  process.exitCode = code;
}).catch(function (e) {
  const code = (e && e.exitCode) || 2;
  console.error((code === 2 ? '参数不对：' : '出错：') + errMsg(e));
  if (code === 2) console.error('用 --help 看用法。');
  process.exitCode = code;
});
