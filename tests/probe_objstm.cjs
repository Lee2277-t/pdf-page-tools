/* 产物写出体检：逐条产品路径看「有没有真的用对象流 / 声明的版本号配不配 / 体积差多少」。
   跑法：ELECTRON_RUN_AS_NODE=1 ./desktop/runtime/electron.exe tests/probe_objstm.cjs */
const fs = require('fs');
const path = require('path');
const ROOT = path.resolve(__dirname, '..');

globalThis.PT = {};
globalThis.PDFLib = require(path.join(ROOT, 'web/vendor/pdf-lib.min.js'));
for (const f of ['web/js/core.js', 'web/js/pdf-crypt.js', 'web/js/engine-pdf.js']) {
  eval(fs.readFileSync(path.join(ROOT, f), 'utf8'));
}
const PT = globalThis.PT;
const L = globalThis.PDFLib;
const store = new Map();

function u8(p) { return new Uint8Array(fs.readFileSync(path.join(ROOT, p))); }
function head(b, n) { return Buffer.from(b.slice(0, n || 4096)).toString('latin1'); }
function headerVersion(b) {
  const m = head(b, 64).match(/^%PDF-(\d)\.(\d+)/);
  return m ? m[1] + '.' + m[2] : null;
}
function objstmCount(b) {
  return (Buffer.from(b).toString('latin1').match(/\/Type\s*\/ObjStm/g) || []).length;
}
function xrefKind(b) {
  return /trailer/.test(Buffer.from(b).toString('latin1')) ? 'classic-xref' : 'xref-stream';
}

async function add(rows, label, bytes) {
  const doc = await L.PDFDocument.load(bytes.slice(0), { ignoreEncryption: true, updateMetadata: false });
  const r = {
    path: label, bytes: bytes.length, pages: doc.getPageCount(),
    header: headerVersion(bytes), objstm: objstmCount(bytes), xref: xrefKind(bytes)
  };
  store.set(label, bytes);
  rows.push(r);
  return r;
}

/* 同一份文档，分别用「对象流开 / 关」保存一遍，直接看差多少 */
async function abSave(file) {
  const src = u8(file);
  const doc = await PT.pdf.load(src, {});
  const on = await doc.save({ useObjectStreams: true });
  const off = await doc.save({ useObjectStreams: false });
  return {
    file: file, input: src.length, inputHeader: headerVersion(src), inputObjstm: objstmCount(src),
    onBytes: on.length, offBytes: off.length,
    onObjstm: objstmCount(on), offObjstm: objstmCount(off),
    onHeader: headerVersion(on), offHeader: headerVersion(off),
    savedPct: +(100 * (off.length - on.length) / Math.max(1, off.length)).toFixed(2)
  };
}

async function main() {
  const rows = [];
  const checks = [];

  /* 1) 这一版 pdf-lib 的裸 save() 默认值是开还是关（抹字出口用的就是裸 save） */
  {
    const doc = await PT.pdf.load(u8('tests/meta/带隐私信息.pdf'), {});
    const dflt = await doc.save();
    await add(rows, '裸 save()（抹字那种写法）', dflt);
    checks.push({ name: '裸save默认对象流', ok: objstmCount(dflt) > 0, objstm: objstmCount(dflt) });
  }

  /* 2) A/B：对象流开 vs 关 */
  const abs = [];
  for (const f of ['tests/meta/带隐私信息.pdf', 'tests/meta/改过两版.pdf', 'fixtures/审计证据汇编.pdf']) {
    try { abs.push(await abSave(f)); }
    catch (e) { checks.push({ name: 'AB:' + f, ok: false, msg: String(e && e.message || e).slice(0, 90) }); }
  }

  /* 3) 产品路径逐个看 */
  const big = u8('fixtures/审计证据汇编.pdf');
  const small = u8('tests/meta/带隐私信息.pdf');
  const sp = await PT.pdf.split(big, [{ pages: [1, 2, 3, 4], label: '1-4' }], {});
  await add(rows, 'split(4页)', sp[0].data);
  const mg = await PT.pdf.merge([{ name: 'a.pdf', bytes: small }, { name: 'b.pdf', bytes: small }], {});
  await add(rows, 'merge(两份)', mg.data);
  const rg = await PT.pdf.rearrange(small, [{ page: 0 }, { page: 1 }], {});
  await add(rows, 'rearrange(2页)', rg.data);
  const cp = await PT.pdf.compress(small, { keepIfBigger: false });
  await add(rows, 'compress', cp.bytes);
  const cm = await PT.pdf.cleanMetadata(small, {});
  await add(rows, 'cleanMetadata', cm.bytes);
  const word = '占位正文';
  const rd = await PT.pdf.redact(small, { keywords: [word], verify: false });
  checks.push({ name: '抹字确有命中', ok: rd.removedTotal > 0, removed: rd.removedTotal });
  await add(rows, 'redact(命中「' + word + '」)', rd.bytes);

  /* 4) 声明的版本号配不配得上对象流：含 ObjStm 却声明 < 1.5 = 违反规范 */
  const conflicts = [];
  for (const r of rows) {
    const v = r.header && parseFloat(r.header);
    if (r.objstm > 0 && v && v < 1.5) conflicts.push(r.path + '：声明 ' + r.header + '，却有 ' + r.objstm + ' 个 ObjStm');
  }
  for (const a of abs) {
    const v = parseFloat(a.onHeader);
    if (a.onObjstm > 0 && v && v < 1.5) conflicts.push('AB ' + a.file + '：声明 ' + a.onHeader);
  }
  checks.push({ name: '版本号配得上对象流', ok: conflicts.length === 0, conflicts: conflicts });

  /* 5) 对象流产物必须还能被回读，且页数与写出时一致 */
  for (const r of rows) {
    if (!r.objstm) continue;
    const back = await L.PDFDocument.load(store.get(r.path).slice(0), { ignoreEncryption: true, updateMetadata: false });
    checks.push({ name: '回读页数:' + r.path, ok: back.getPageCount() === r.pages, want: r.pages, got: back.getPageCount() });
  }

  /* 6) 老版本输入：自称 1.4 / 1.2 的件走一遍产品路径，看产物声明与 ObjStm 是否矛盾 */
  const downgraded = [];
  for (const ver of ['1.4', '1.2']) {
    const src = u8('tests/meta/带隐私信息.pdf');
    const s = Buffer.from(src).toString('latin1').replace(/^%PDF-1\.7/, '%PDF-' + ver);
    const b = new Uint8Array(Buffer.from(s, 'latin1'));
    const outs = [];
    outs.push(['split(1页)', (await PT.pdf.split(b, [{ pages: [1], label: '1' }], {}))[0].data]);
    outs.push(['cleanMetadata', (await PT.pdf.cleanMetadata(b, {})).bytes]);
    outs.push(['redact', (await PT.pdf.redact(b, { keywords: [word], verify: false })).bytes]);
    outs.push(['裸save', await (await PT.pdf.load(b, {})).save()]);
    for (const [name, bytes] of outs) {
      downgraded.push({
        ver: ver, path: name, header: headerVersion(bytes), objstm: objstmCount(bytes),
        conflict: objstmCount(bytes) > 0 && parseFloat(headerVersion(bytes)) < 1.5
      });
    }
  }
  checks.push({
    name: '老版本输入产物不矛盾',
    ok: downgraded.filter(d => d.conflict).length === 0,
    conflicts: downgraded.filter(d => d.conflict).map(d => d.ver + ' → ' + d.path + ' 声明 ' + d.header)
  });

  /* 7) 体检端：自称低版本却用了高版本特性，必须报「版本」警告；正常件不能误报 */
  const clean = (await PT.pdf.cleanMetadata(u8('tests/meta/带隐私信息.pdf'), {})).bytes;
  const repGood = await PT.crypt.check(clean);
  checks.push({ name: '正常1.7件不误报版本', ok: !repGood.warnings.some(w => w.code === 'version'), warns: repGood.warnings.map(w => w.code) });

  const mk = (bytes, ver) => {
    const s = Buffer.from(bytes).toString('latin1').replace(/^%PDF-\d\.\d/, '%PDF-' + ver);
    return new Uint8Array(Buffer.from(s, 'latin1'));
  };
  const repBad = await PT.crypt.check(mk(clean, '1.4'));
  const hit = repBad.warnings.filter(w => w.code === 'version');
  checks.push({ name: '自称1.4含对象流要警告', ok: hit.length > 0 && repBad.level === '有警告', got: hit.map(x => x.msg).join('｜').slice(0, 90), level: repBad.level });

  /* 加密件：AES-256（R6）自称 1.4 要警告；RC4-128（R3）本来就只要 1.4，自称 1.4 不能报 */
  for (const [p, ver, shouldWarn] of [
    ['fixtures/enc_aes_256.pdf', '1.4', true],
    ['fixtures/enc_rc4_128.pdf', '1.4', false]
  ]) {
    if (!fs.existsSync(path.join(ROOT, p))) continue;
    const repEnc = await PT.crypt.check(mk(u8(p), ver));
    const got = repEnc.warnings.filter(w => w.code === 'version').map(x => x.msg).join('｜');
    checks.push({
      name: (shouldWarn ? '自称1.4的AES256要警告' : '自称1.4的RC4-128不误报'),
      ok: shouldWarn ? got.length > 0 : got.length === 0,
      enc: repEnc.encrypted, crypt: repEnc.crypt, got: got.slice(0, 90)
    });
  }

  const failed = checks.filter(c => !c.ok);  const summary = { ok: failed.length === 0, rows: rows, ab: abs, downgraded: downgraded, failed: failed, checksRun: checks.length, word: word };
  console.log('OBJSTM ' + JSON.stringify(summary));
  fs.writeFileSync(path.join(ROOT, 'tests', 'objstm-report.json'),
    JSON.stringify({ rows: rows, ab: abs, downgraded: downgraded, checks: checks }, null, 2), 'utf8');
  process.exit(failed.length === 0 ? 0 : 1);
}

main().catch(e => { console.log('OBJSTM ' + JSON.stringify({ ok: false, err: String(e && e.stack || e).slice(0, 600) })); process.exit(1); });
