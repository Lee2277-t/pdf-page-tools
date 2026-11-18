/* 旋转探针：把 tests/rotate/四向.pdf 交给 PT.pdf.rotatePages，产物落 tests/rotate/out/，
   再由 tests/check_rotate.py 用 MuPDF 反查「转向对、显示尺寸交换、原词一个没丢、
   黑块落到该落的角、没选中的页逐像素相同」。这里只认引擎自己报的数与产物字节。
   跑法：ELECTRON_RUN_AS_NODE=1 ./desktop/runtime/electron.exe tests/probe_rotate.cjs */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const ROOT = path.resolve(__dirname, '..');
globalThis.PT = {};
globalThis.PDFLib = require(path.join(ROOT, 'web/vendor/pdf-lib.min.js'));
for (const f of ['web/js/core.js', 'web/js/engine-pdf.js']) eval(fs.readFileSync(path.join(ROOT, f), 'utf8'));

const SRC = 'tests/rotate/四向.pdf';
const OUT = path.join(ROOT, 'tests', 'rotate', 'out');
const sha = b => crypto.createHash('sha256').update(Buffer.from(b)).digest('hex');
function read(rel) { return new Uint8Array(fs.readFileSync(path.join(ROOT, rel))); }

async function job(name, opts) {
  const t0 = Date.now();
  const r = await PT.pdf.rotatePages(read(SRC), opts || {});
  if (r.bytes) {
    fs.mkdirSync(OUT, { recursive: true });
    fs.writeFileSync(path.join(OUT, name), Buffer.from(r.bytes));
  }
  return {
    job: name, ms: Date.now() - t0, bytes: !!r.bytes, angle: r.angle, mode: r.mode,
    total: r.total, selected: r.selected, changed: r.changed, unchanged: r.unchanged,
    pages: r.pages, ignored: r.ignored, check: r.check, outputBytes: r.outputBytes || 0
  };
}

async function fail(name, opts, re) {
  try {
    const r = await PT.pdf.rotatePages(read(SRC), opts);
    return { job: name, threw: false, bytes: !!r.bytes, changed: r.changed };
  } catch (e) {
    return { job: name, threw: true, hit: re.test(e.message), msg: e.message };
  }
}

const after = r => r.pages.map(p => p.after).join(',');
const before = r => r.pages.map(p => p.before).join(',');

async function main() {
  const rows = [], must = [];
  fs.rmSync(OUT, { recursive: true, force: true });
  const h0 = sha(read(SRC));
  const oracle = JSON.parse(fs.readFileSync(path.join(ROOT, 'tests', 'rotate', 'oracle.json'), 'utf8'));

  // A. 整份顺时针 90：0→90、90→180、180→270、270→0（绕一圈回到 0 是重点）
  rows.push(await job('全份90.pdf', { angle: 90 }));
  const A = rows[0];
  must.push(['全份 90：5 页都改了，before 0/90/180/270/0 → after 90/180/270/0/90',
    A.changed === 5 && A.unchanged === 0 && before(A) === '0,90,180,270,0' && after(A) === '90,180,270,0,90',
    JSON.stringify([before(A), after(A)])]);
  must.push(['全份 90：自查 5 页旋转值全对、内容流指纹 0 处不符',
    A.check && A.check.pages === 5 && A.check.rotBad === 0 && A.check.contentBad === 0, JSON.stringify(A.check)]);

  // B. 整份 180
  rows.push(await job('全份180.pdf', { angle: 180 }));
  const B = rows[1];
  must.push(['全份 180：after 180/270/0/90/180', A.angle === 90 && B.angle === 180 &&
    after(B) === '180,270,0,90,180' && B.check.rotBad === 0, JSON.stringify(after(B))]);

  // C. 选页：只转第 1、3 页，其他页的旋转与内容流一个字都不许动
  rows.push(await job('选页90.pdf', { angle: 90, pages: [1, 3] }));
  const C = rows[2];
  must.push(['选页 90：只报第 1、3 页，0→90 / 180→270，selected=2',
    C.selected === 2 && C.changed === 2 && C.pages.map(p => p.page + ':' + p.before + '>' + p.after).join(',') === '1:0>90,3:180>270',
    JSON.stringify(C.pages)]);
  must.push(['选页 90：自查仍逐页看 5 页（没选的页也要证明内容流没动）',
    C.check && C.check.pages === 5 && C.check.rotBad === 0 && C.check.contentBad === 0, JSON.stringify(C.check)]);

  // D. 直接设为 0：复位（90/180/270 三页改、本来就 0 的两页如实报没动）
  rows.push(await job('设为0.pdf', { angle: 0, mode: 'set' }));
  const D = rows[3];
  must.push(['设为 0：5 页 after 全 0，改了 3 页、2 页本来就是这个方向',
    D.mode === 'set' && after(D) === '0,0,0,0,0' && D.changed === 3 && D.unchanged === 2,
    JSON.stringify([after(D), D.changed, D.unchanged])]);

  // E. 直接设为 270：四页改、第 4 页本来就在 270 不动
  rows.push(await job('设为270.pdf', { angle: 270, mode: 'set' }));
  const E = rows[4];
  must.push(['设为 270：after 全 270、changed=4、unchanged=1',
    after(E) === '270,270,270,270,270' && E.changed === 4 && E.unchanged === 1,
    JSON.stringify([after(E), E.changed, E.unchanged])]);

  // F. 负角度：-90 归一到 270，结果与「再转 270」一致
  rows.push(await job('负90.pdf', { angle: -90 }));
  const F = rows[5];
  must.push(['负 90：angle 归一成 270、after 270/0/90/180/270',
    F.angle === 270 && after(F) === '270,0,90,180,270', JSON.stringify([F.angle, after(F)])]);

  // G. 干跑：算出会改成什么，一个字节都不产出
  rows.push(await job('干跑.pdf', { angle: 90, pages: [1], dryRun: true }));
  const G = rows[6];
  must.push(['干跑：changed=1、bytes=null、没落盘',
    G.changed === 1 && !G.bytes && G.check === null && !fs.existsSync(path.join(OUT, '干跑.pdf')),
    JSON.stringify([G.changed, G.bytes])]);

  // H. 越界页号进 ignored，不硬塞
  rows.push(await job('越界页.pdf', { angle: 90, pages: [1, 99, 0] }));
  const Hh = rows[7];
  must.push(['越界页号：ignored=[99,0]、只选中第 1 页',
    Hh.selected === 1 && (Hh.ignored || []).join(',') === '99,0', JSON.stringify(Hh.ignored)]);

  // I–L. 四种当场拒：非 90 倍数 / 加 0 度 / 选中的页本来就是那个方向 / 一页都没选中
  rows.push(await fail('角度45', { angle: 45 }, /90 的整数倍/));
  rows.push(await fail('加零度', { angle: 0 }, /等于没转/));
  rows.push(await fail('本来就是', { angle: 90, mode: 'set', pages: [2] }, /本来就是这个方向/));
  rows.push(await fail('没选页', { angle: 90, pages: [] }, /没有选中/));
  const I = rows[8], J = rows[9], K = rows[10], L = rows[11];
  must.push(['角度 45：当场抛，提示只收 90 的整数倍', I.threw && I.hit, JSON.stringify(I)]);
  must.push(['再转 0°：当场抛，提示改用「直接设为」', J.threw && J.hit, JSON.stringify(J)]);
  must.push(['选中页已经是 90°：当场抛，不产出一份没变化的文件', K.threw && K.hit, JSON.stringify(K)]);
  must.push(['一页都没选中：当场抛', L.threw && L.hit, JSON.stringify(L)]);

  const wrote = rows.filter(r => r.bytes && fs.existsSync(path.join(OUT, r.job)));
  must.push(['真跑 ' + wrote.length + ' 份都落了盘（干跑不算）', wrote.length === 7,
    JSON.stringify(rows.map(r => r.job + ':' + (r.bytes ? '有' : '无')))]);
  must.push(['源文件 sha256 全程不变', sha(read(SRC)) === h0 && h0 === oracle.sha256, sha(read(SRC))]);

  fs.writeFileSync(path.join(ROOT, 'tests', 'rotate-report.json'),
    JSON.stringify({ rows: rows, must: must.map(m => ({ name: m[0], ok: !!m[1], got: m[2] })) }, null, 2), 'utf8');
  const fails = must.filter(m => !m[1]);
  console.log('ROTATE ' + JSON.stringify({
    ok: fails.length === 0,
    jobs: rows.map(r => r.job + ':' + (r.changed != null ? r.changed : 'x')),
    must: must.length,
    failed: fails.map(m => m[0] + '=' + JSON.stringify(m[2])),
    bytes: rows.reduce((a, b) => a + (b.outputBytes || 0), 0),
    ms: rows.reduce((a, b) => a + (b.ms || 0), 0)
  }));
  if (fails.length) process.exitCode = 1;
}

main().catch(e => {
  console.log('ROTATE ' + JSON.stringify({ ok: false, error: String((e && e.stack) || e) }));
  process.exitCode = 1;
});
