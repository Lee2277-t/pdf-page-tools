/* 表单压平探针：把 tests/flat/可压平.pdf 交给 PT.pdf.flattenForm，产物落 tests/flat/out/，
   再由 tests/check_flat.py 用 MuPDF 反查「框里的像素跟原件带批注时一样、框外一个像素没动、
   值都还在纸上、控件一条不剩、AcroForm 没了」。这里只认引擎自己报的数与产物字节。
   跑法：ELECTRON_RUN_AS_NODE=1 ./desktop/runtime/electron.exe tests/probe_flat.cjs */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const ROOT = path.resolve(__dirname, '..');
globalThis.PT = {};
globalThis.PDFLib = require(path.join(ROOT, 'web/vendor/pdf-lib.min.js'));
for (const f of ['web/js/core.js', 'web/js/engine-pdf.js']) eval(fs.readFileSync(path.join(ROOT, f), 'utf8'));

const OUT = path.join(ROOT, 'tests', 'flat', 'out');
const sha = b => crypto.createHash('sha256').update(Buffer.from(b)).digest('hex');
function read(rel) { return new Uint8Array(fs.readFileSync(path.join(ROOT, rel))); }

async function job(name, rel, opts) {
  const t0 = Date.now();
  const r = await PT.pdf.flattenForm(read(rel), opts || {});
  if (r.bytes) {
    fs.mkdirSync(OUT, { recursive: true });
    fs.writeFileSync(path.join(OUT, name), Buffer.from(r.bytes));
  }
  return {
    job: name, ms: Date.now() - t0, bytes: !!r.bytes,
    total: r.total, widgets: r.widgets, drawn: r.drawn, pages: r.pages,
    perPage: r.perPage, byFt: r.byFt, purged: r.purged, check: r.check,
    inputBytes: r.inputBytes, outputBytes: r.outputBytes, delta: r.delta,
    notes: r.notes
  };
}

async function fail(name, rel, opts, re) {
  try {
    const r = await PT.pdf.flattenForm(read(rel), opts || {});
    return { job: name, threw: false, bytes: !!r.bytes, total: r.total, check: r.check };
  } catch (e) {
    return { job: name, threw: true, hit: re.test(e.message), msg: e.message };
  }
}

async function main() {
  const rows = [], must = [];
  fs.rmSync(OUT, { recursive: true, force: true });
  const SRC = 'tests/flat/可压平.pdf';
  const h0 = sha(read(SRC));

  // A. 压平「可压平.pdf」：9 个控件（7 页1 / 2 页2）
  rows.push(await job('压平.pdf', SRC, {}));
  const A = rows[0];
  must.push(['压平：报 9 个控件、2 页，逐页 6 / 3',
    A.total === 9 && A.drawn === 9 && A.pages === 2 &&
    A.perPage.map(x => x.page + ':' + x.n).join(',') === '1:6,2:3', JSON.stringify(A.perPage)]);
  must.push(['压平：字段类型分类对（Tx 3 / Btn 4 / Ch 2：两个复选框里有一个是未勾的）',
    A.byFt.Tx === 3 && A.byFt.Btn === 4 && A.byFt.Ch === 2, JSON.stringify(A.byFt)]);
  must.push(['压平：自查 ok，产物 2 页、控件 0 个、AcroForm 已删',
    A.check && A.check.ok && A.check.pages === 2 && A.check.widgetsLeft === 0 && A.check.acroForm === false,
    JSON.stringify(A.check)]);
  must.push(['压平：回收了没人引用的字段对象（purged > 0），且如实报了字节',
    A.purged > 0 && A.outputBytes > 0 && A.inputBytes > 0, JSON.stringify([A.purged, A.inputBytes, A.outputBytes])]);

  // A2. 产物再压一次：没有控件了，不能产出一份空副本
  rows.push(await job('压平二次.pdf', 'tests/flat/out/压平.pdf', {}));
  const A2 = rows[rows.length - 1];
  must.push(['再压一次：total=0、不产字节（不会多出一份空文件）',
    A2.total === 0 && !A2.bytes && A2.notes && A2.notes.length > 0,
    JSON.stringify([A2.total, A2.bytes, A2.notes])]);

  // B. 干跑：不落盘、drawn 报 0、字节照实算
  rows.push(await job('干跑.pdf', SRC, { dryRun: true }));
  const B = rows[rows.length - 1];
  must.push(['干跑：不产字节、drawn=0、仍报 9 个控件与内存里的体积',
    !B.bytes && B.drawn === 0 && B.total === 9 && B.outputBytes > 0 && B.check === null,
    JSON.stringify([B.bytes, B.drawn, B.outputBytes, B.check])]);

  // C. 缺外观流 → 拒绝
  rows.push(await fail('缺外观', 'tests/flat/缺外观的控件.pdf', {}, /外观流/));
  const C = rows[rows.length - 1];
  must.push(['控件缺外观流：当场抛，写明有几个、叫什么', C.threw && C.hit, JSON.stringify(C)]);

  // D. NeedAppearances=true → 拒绝
  rows.push(await fail('要重绘', 'tests/flat/要重绘的.pdf', {}, /NeedAppearances/));
  const D = rows[rows.length - 1];
  must.push(['要求阅读器重绘：当场抛，明说现成外观可能是旧值', D.threw && D.hit, JSON.stringify(D)]);

  // E. 签名字段 → 拒绝
  rows.push(await fail('带签名', 'tests/flat/带签名.pdf', {}, /签名/));
  const E = rows[rows.length - 1];
  must.push(['有签名字段：当场抛，明说会让签名失效', E.threw && E.hit, JSON.stringify(E)]);

  // F. XFA → 拒绝
  rows.push(await fail('带XFA', 'tests/form/问卷带XFA.pdf', {}, /XFA/));
  const F = rows[rows.length - 1];
  must.push(['带 XFA：当场抛，明说动态数据会丢', F.threw && F.hit, JSON.stringify(F)]);

  // G. 没有表单：不产文件，说明白
  rows.push(await job('无表单.pdf', 'tests/form/无表单.pdf', {}));
  const G = rows[rows.length - 1];
  must.push(['没有表单字段：不产字节、total=0，notes 说明白',
    !G.bytes && G.total === 0 && G.notes && G.notes.length > 0, JSON.stringify([G.bytes, G.total, G.notes])]);

  // H. 另一份带签名的现成夹具（tests/form/问卷.pdf，SigFlags 3）也必须被拦下
  rows.push(await fail('问卷', 'tests/form/问卷.pdf', {}, /签名|SigFlags/));
  const H = rows[rows.length - 1];
  must.push(['问卷.pdf（SigFlags=3 + 签名字段）：同样被闸门拦下',
    H.threw && H.hit, JSON.stringify(H)]);

  must.push(['源文件 sha256 全程不变', sha(read(SRC)) === h0, sha(read(SRC))]);

  fs.writeFileSync(path.join(ROOT, 'tests', 'flat-report.json'),
    JSON.stringify({ rows: rows, must: must.map(m => ({ name: m[0], ok: !!m[1], got: m[2] })) }, null, 2), 'utf8');
  const fails = must.filter(m => !m[1]);
  console.log('FLAT ' + JSON.stringify({
    ok: fails.length === 0,
    jobs: rows.map(r => r.job + ':' + (r.threw ? 'throw' : r.total)),
    must: must.length,
    failed: fails.map(m => m[0] + '=' + JSON.stringify(m[2])),
    bytes: rows.reduce((a, b) => a + (b.outputBytes || 0), 0),
    ms: rows.reduce((a, b) => a + (b.ms || 0), 0)
  }));
  if (fails.length) process.exitCode = 1;
}

main().catch(e => {
  console.log('FLAT ' + JSON.stringify({ ok: false, error: String((e && e.stack) || e) }));
  process.exitCode = 1;
});
