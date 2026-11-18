/* 元数据清洗探针：对 tests/meta/ 四个夹具跑 PT.pdf.cleanMetadata，
   产物落 tests/meta/out/ 交给 tests/check_meta.py 用 MuPDF 反向核对。
   跑法：ELECTRON_RUN_AS_NODE=1 ./desktop/runtime/electron.exe tests/probe_meta.cjs */
const fs = require('fs');
const path = require('path');
const ROOT = path.resolve(__dirname, '..');

globalThis.PT = {};
globalThis.PDFLib = require(path.join(ROOT, 'web/vendor/pdf-lib.min.js'));
for (const f of ['web/js/core.js', 'web/js/engine-pdf.js']) {
  eval(fs.readFileSync(path.join(ROOT, f), 'utf8'));
}
const PT = globalThis.PT;

const DIR = path.join(ROOT, 'tests', 'meta');
const OUT = path.join(DIR, 'out');

function u8(p) { return new Uint8Array(fs.readFileSync(p)); }

async function runOne(name, opts, label) {
  const bytes = u8(path.join(DIR, name));
  const res = await PT.pdf.cleanMetadata(bytes, opts);
  const key = name.replace(/\.pdf$/, '') + '__' + label;
  fs.writeFileSync(path.join(OUT, key + '.pdf'), Buffer.from(res.bytes));
  return {
    file: name, key, label,
    removed: res.removed, kept: res.kept, notes: res.notes,
    signed: res.signed, revisions: res.revisions,
    purged: res.purged, stranded: res.stranded, orphans: res.orphans,
    inputBytes: res.inputBytes, outputBytes: res.outputBytes, delta: res.delta,
    pagesIn: await PT.pdf.count(bytes), pagesOut: await PT.pdf.count(res.bytes)
  };
}

async function main() {
  if (!fs.existsSync(OUT)) fs.mkdirSync(OUT, { recursive: true });
  const rows = [];
  const checks = [];

  /* 1) 默认清洗：/Info + XMP + 附件 + XFA + 批注作者 */
  rows.push(await runOne('带隐私信息.pdf', {}, '默认'));
  /* 2) 保留附件与批注作者，其余照清 */
  rows.push(await runOne('带隐私信息.pdf', { attachments: false, annotAuthors: false }, '留附件批注'));
  /* 3) 中性署名：清完补上工具名 */
  rows.push(await runOne('带隐私信息.pdf', { neutral: true }, '中性署名'));
  /* 4) 增量更新两层：默认只报层数、不删历史对象 */
  rows.push(await runOne('改过两版.pdf', {}, '默认'));
  /* 5) 连历史对象一起删 */
  rows.push(await runOne('改过两版.pdf', { purgeOrphans: true }, '连历史'));
  /* 6) 本来就没写元数据的干净件 */
  rows.push(await runOne('干净件.pdf', {}, '默认'));
  /* 7) 带签名域：默认必须拒绝，勾选强清才放行 */
  let rejected = false, rejMsg = '';
  try { await PT.pdf.cleanMetadata(u8(path.join(DIR, '带签名域.pdf')), {}); }
  catch (e) { rejected = true; rejMsg = String(e && e.message || e); }
  checks.push({ name: '带签名默认拒绝', ok: rejected, msg: rejMsg.slice(0, 70) });
  if (rejected) {
    try { rows.push(await runOne('带签名域.pdf', { force: true }, '强清')); }
    catch (e) { checks.push({ name: '强清签名件跑通', ok: false, msg: String(e && e.message || e).slice(0, 120) }); }
  }

  /* 8) 幂等：清完的产物再过一遍，不该还有可清项 */
  const twice = await PT.pdf.cleanMetadata(u8(path.join(OUT, '带隐私信息__默认.pdf')), {});
  checks.push({ name: '二次清洗无新增可清项', ok: twice.removed.length === 0, msg: JSON.stringify(twice.removed).slice(0, 160) });

  /* 9) 页数不许变 */
  for (const r of rows) {
    checks.push({ name: r.key + ' 页数不变', ok: r.pagesIn === r.pagesOut, msg: r.pagesIn + '→' + r.pagesOut });
  }

  const failed = checks.filter(c => !c.ok);
  console.log('META ' + JSON.stringify({ rows, checks, failed: failed.length }));
  if (failed.length) console.log('META_FAILED ' + JSON.stringify(failed));
  process.exitCode = failed.length ? 1 : 0;
}

main().catch(e => {
  console.log('META_ERROR ' + JSON.stringify({ msg: String(e && e.message || e), stack: String(e && e.stack || '').split('\n').slice(0, 4).join(' | ') }));
  process.exitCode = 1;
});
