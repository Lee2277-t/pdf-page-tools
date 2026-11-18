/* 量一遍本项目对损坏样本的表现：直接载入 vs 走 repair 之后载入，和 MuPDF 基准对照。 */
const fs = require('fs');
const path = require('path');
const ROOT = path.resolve(__dirname, '..');

globalThis.PT = {};
for (const f of ['web/js/core.js', 'web/js/pdf-crypt.js']) {
  eval(fs.readFileSync(path.join(ROOT, f), 'utf8'));
}
const PDFLib = require(path.join(ROOT, 'web/vendor/pdf-lib.min.js'));
const PT = globalThis.PT;

function u8(p) { return new Uint8Array(fs.readFileSync(p)); }
function head(v) { return Uint8Array.prototype.isPrototypeOf(v) ? v : new Uint8Array(v); }

async function pagesOf(bytes) {
  const doc = await PDFLib.PDFDocument.load(head(bytes), { ignoreEncryption: true, updateMetadata: false });
  return doc.getPageCount();
}

async function main() {
  const dir = path.join(ROOT, 'tests', 'damaged');
  const files = [path.join(ROOT, 'fixtures', 'enc_base.pdf')]
    .concat(fs.readdirSync(dir).filter(n => n.endsWith('.pdf')).sort().map(n => path.join(dir, n)));

  const rows = [];
  for (const p of files) {
    const r = { file: path.basename(p) };
    const bytes = u8(p);
    try { r.libPages = await pagesOf(bytes); }
    catch (e) { r.libErr = String(e.message || e).replace(/\s+/g, ' ').slice(0, 50); }
    try {
      const t0 = Date.now();
      const out = await PT.crypt.repair(bytes, '');
      r.repaired = !!out.info.repaired;
      r.how = JSON.stringify(out.info).slice(0, 80);
      r.ms = Date.now() - t0;
      if (out.info.repaired) {
        fs.writeFileSync(path.join(ROOT, 'tests', 'repaired', r.file.replace(/\.pdf$/, '_修复.pdf')), head(out.bytes));
        r.afterPages = await pagesOf(out.bytes);
      } else r.afterPages = r.libPages;
    } catch (e) { r.repairErr = String(e.message || e).replace(/\s+/g, ' ').slice(0, 60); }
    rows.push(r);
    console.log(JSON.stringify(r));
  }
  fs.writeFileSync(path.join(ROOT, 'tests', 'damaged-ours.json'), JSON.stringify(rows, null, 1));
}

main().catch(e => { console.log('FATAL', e); process.exit(1); });
process.on('unhandledRejection', e => console.log('REJ', String(e && e.message || e).slice(0, 80)));
