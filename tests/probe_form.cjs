/* 表单字段读写探针：把 tests/form/ 的夹具交给 PT.pdf.formFields / PT.pdf.fillForm，
   产物落 tests/form/out/，再由 tests/check_form.py 用 MuPDF 反查「值真写进去了、版式没动」。
   跑法：ELECTRON_RUN_AS_NODE=1 ./desktop/runtime/electron.exe tests/probe_form.cjs */
const fs = require('fs');
const path = require('path');
const ROOT = path.resolve(__dirname, '..');
globalThis.PT = {};
globalThis.PDFLib = require(path.join(ROOT, 'web/vendor/pdf-lib.min.js'));
for (const f of ['web/js/core.js', 'web/js/engine-pdf.js']) eval(fs.readFileSync(path.join(ROOT, f), 'utf8'));
const PT = globalThis.PT;
const OUT = path.join(ROOT, 'tests', 'form', 'out');

function read(rel) { return new Uint8Array(fs.readFileSync(path.join(ROOT, rel))); }

async function fill(name, src, fills, opts) {
  const t0 = Date.now();
  const r = await PT.pdf.fillForm(read(src), fills, opts || {});
  if (r.bytes) {
    fs.mkdirSync(OUT, { recursive: true });
    fs.writeFileSync(path.join(OUT, name), Buffer.from(r.bytes));
  }
  return {
    job: name, src, ms: Date.now() - t0,
    asked: r.asked, matched: r.matched, changed: r.changed, same: r.same, repaint: r.repaint,
    missing: r.missing, rejected: r.rejected, skipped: r.skipped, rows: r.rows,
    fields: r.fields, pages: r.pages, xfa: r.xfa, xfaEntries: r.xfaEntries, xfaDropped: r.xfaDropped,
    need: [r.needBefore, r.needAfter], verify: r.verify,
    bytes: r.outputBytes
  };
}

async function main() {
  const rows = [], must = [];

  // 1. 读清单：字段名（MuPDF 写成没有 BOM 的 UTF-8）必须解回中文，值/选项/状态都得读出来
  const info = await PT.pdf.formFields(read('tests/form/问卷.pdf'), {});
  const named = {};
  info.fields.forEach(f => { named[f.full] = f; });
  rows.push({
    job: '读清单', hasForm: info.hasForm, total: info.total, counts: info.counts, pages: info.pages,
    xfa: info.xfa, need: info.needAppearances, sigFlags: info.sigFlags,
    names: info.fields.map(f => f.full),
    样本: {
      姓名: named['占位姓名'] && [named['占位姓名'].ft, named['占位姓名'].value, named['占位姓名'].page],
      多行: named['占位备注'] && [named['占位备注'].multiline, named['占位备注'].value],
      只读: named['占位编号'] && [named['占位编号'].readOnly, named['占位编号'].value],
      勾选: named['占位同意'] && [named['占位同意'].value, named['占位同意'].states.on.map(s => s.text)],
      单选: named['占位性别'] && [named['占位性别'].value, named['占位性别'].states.on.map(s => s.text)],
      下拉: named['占位城市'] && [named['占位城市'].value, named['占位城市'].options.map(o => o.display)],
      列表: named['占位爱好'] && [named['占位爱好'].multiselect, named['占位爱好'].value],
      父子: named['占位地址.市'] && [named['占位地址.市'].value, named['占位地址.市'].page],
      签名: named['占位签名'] && [named['占位签名'].ft]
    }
  });
  /* MuPDF 生成单选组时，把两个选项写成两条同名 /T 的父字段（而不是一个父 + 两个 Kid），
     所以这份 10 个逻辑字段读出来是 11 条——清单按「同名合并」显示，条数按字典数记。 */
  must.push(['读清单有 11 条字段记录', info.total === 11, info.total]);
  must.push(['中文字段名解码正确', !!named['占位姓名'] && !!named['占位地址.市'], Object.keys(named).join(',')]);
  must.push(['下拉选项读得出', !!(named['占位城市'] && named['占位城市'].options.length === 3), named['占位城市'] && named['占位城市'].options.length]);
  must.push(['勾选框状态读得出', !!(named['占位同意'] && named['占位同意'].states.on.length), named['占位同意'] && named['占位同意'].states.on.length]);

  const noform = await PT.pdf.formFields(read('tests/form/无表单.pdf'), {});
  rows.push({ job: '读无表单', hasForm: noform.hasForm, total: noform.total, pages: noform.pages });
  must.push(['没有 AcroForm 要报 hasForm:false', noform.hasForm === false && noform.total === 0, noform.hasForm]);

  const xinfo = await PT.pdf.formFields(read('tests/form/问卷带XFA.pdf'), {});
  rows.push({ job: '读带XFA', hasForm: xinfo.hasForm, xfa: xinfo.xfa, total: xinfo.total });
  must.push(['XFA 副本要认出来', xinfo.xfa === true, xinfo.xfa]);

  // 2. 六种字段一起写
  rows.push(await fill('全类填.pdf', 'tests/form/问卷.pdf', [
    { name: '占位姓名', value: '占位乙' },
    { name: '占位备注', value: '占位第二行\n换行也要留着' },
    { name: '占位同意', value: '是' },
    { name: '占位性别', value: '女' },
    { name: '占位城市', value: '北京' },
    { name: '占位爱好', value: '跑步、下棋' },
    { name: '占位地址.市', value: '占位市改' },
    { name: '占位地址.省', value: '占位省改' }
  ]));

  // 3. 取消勾选：拿上一步已经勾上的产物，把复选框写回 Off（覆盖 checked→off 这条路）
  rows.push(await fill('取消勾选.pdf', 'tests/form/out/全类填.pdf', [
    { name: '占位同意', value: '否' },
    { name: '占位性别', value: '男' }
  ]));

  // 4. 写不动的三种：只读 / 签名 / 非法选项，外加查无此字段与原值重复
  rows.push(await fill('拦下类.pdf', 'tests/form/问卷.pdf', [
    { name: '占位同意', value: '否' },
    { name: '占位编号', value: 'SN-9999' },
    { name: '占位签名', value: '改掉' },
    { name: '占位城市', value: '广州' },
    { name: '查无此字段', value: '随便' },
    { name: '占位备注', value: '占位第一行' }
  ]));

  // 5. 一个字都不改（只读件也要能原样返回，不落盘）
  rows.push(await fill('原值不动.pdf', 'tests/form/问卷.pdf', [
    { name: '占位姓名', value: '占位甲' },
    { name: '占位城市', value: '上海' }
  ]));

  // 6. XFA 副本：默认不删，勾了才删
  rows.push(await fill('留着XFA.pdf', 'tests/form/问卷带XFA.pdf', [{ name: '占位姓名', value: '占位丙' }]));
  rows.push(await fill('删掉XFA.pdf', 'tests/form/问卷带XFA.pdf', [{ name: '占位姓名', value: '占位丙' }], { dropXfa: true }));

  // 7. 两条必拒分支
  try { await PT.pdf.fillForm(read('tests/form/问卷.pdf'), [], {}); must.push(['空字段清单必抛', false, '没抛']); }
  catch (e) { must.push(['空字段清单必抛', /要先填上/.test(e.message), e.message]); }
  try { await PT.pdf.fillForm(read('tests/form/无表单.pdf'), [{ name: 'a', value: 'b' }], {}); must.push(['没有表单必抛', false, '没抛']); }
  catch (e) { must.push(['没有表单必抛', /没有表单字段/.test(e.message), e.message]); }

  // 判据：写成功的作业产物自查必须零不符、页数不变、NeedAppearances 由 false 变 true
  const wrote = rows.filter(r => r.job.endsWith('.pdf') && r.bytes);
  must.push(['产物自查零不符', wrote.every(r => r.verify.checked && r.verify.left === 0),
    wrote.map(r => r.job + '=' + r.verify.left).join(',')]);
  must.push(['页数不变', wrote.every(r => r.pages === 2), wrote.map(r => r.job + '=' + r.pages).join(',')]);
  must.push(['写了值就置 NeedAppearances', wrote.every(r => r.need[1] === true) &&
    wrote.filter(r => r.src.indexOf('out/') < 0).every(r => r.need[0] === false),
    wrote.map(r => r.job + '=' + r.need.join('→')).join(',')]);
  /* 这些夹具的控件都自带外观流（纸上画着旧值），引擎必须把「需要重绘」的个数报出来，
     界面才能老实告诉用户：值改了，个别老阅读器画的可能还是旧字。 */
  must.push(['带旧外观的字段逐个报数', wrote.every(r => r.repaint >= 1),
    wrote.map(r => r.job + '=' + r.repaint).join(',')]);
  const 拦 = rows.find(r => r.job === '拦下类.pdf');
  must.push(['只读/签名/非法选项/查无此字段各归各位',
    !!拦 && 拦.missing.length === 1 && 拦.rejected.length === 3 && !!拦.skipped['只读字段'] && !!拦.skipped['签名字段'],
    拦 && JSON.stringify({ m: 拦.missing, r: 拦.rejected.map(x => x.why), s: 拦.skipped })]);
  const 没改 = rows.find(r => r.job === '原值不动.pdf');
  must.push(['和原值一样就不落盘', !!没改 && 没改.changed === 0 && 没改.same === 2 && !没改.bytes,
    没改 && JSON.stringify({ c: 没改.changed, s: 没改.same, b: 没改.bytes })]);
  /* 单选组被写成「同名父字段好几条」的文件（MuPDF 的写法，夹具里两条原本都自称选中）：
     改完之后，每条父字段的 /V 只能是它自己那个控件的状态名或 Off，且只有一条是选中的。
     统一写成同一个状态会造出「/V 指着本字段没有的状态」，读回来自己打自己。 */
  const 单选回 = await PT.pdf.formFields(read('tests/form/out/全类填.pdf'), {});
  const 性别组 = 单选回.fields.filter(f => f.full === '占位性别');
  must.push(['单选每条父字段只认自己控件的状态', 性别组.length === 2 &&
    性别组.every(f => !f.value || f.value === 'Off' || f.states.on.some(s => s.text === f.value)),
    JSON.stringify(性别组.map(f => [f.value, f.states.on.map(s => s.text)]))]);
  must.push(['单选只留一条是选中的', 性别组.filter(f => f.value && f.value !== 'Off').length === 1,
    JSON.stringify(性别组.map(f => f.value))]);
  const 留 = rows.find(r => r.job === '留着XFA.pdf'), 删 = rows.find(r => r.job === '删掉XFA.pdf');
  must.push(['XFA 默认留着、勾了才删', !!留 && 留.xfaDropped === 0 && 留.xfaEntries === 4 && !!删 && 删.xfaDropped === 4,
    JSON.stringify({ 留: 留 && [留.xfaEntries, 留.xfaDropped], 删: 删 && [删.xfaEntries, 删.xfaDropped] })]);

  /* 勾选状态名各家写法不同（这份夹具里 MuPDF 写的是 /Yes），用户填「是」也要能命中；
     反过来「否」要真能把已勾的复选框取消，并连带把子控件 /AS 一起改。 */
  const 全 = rows.find(r => r.job === '全类填.pdf');
  const 勾上 = 全 && 全.rows.find(x => x.name === '占位同意');
  must.push(['口语「是」命中真实状态名', !!勾上 && 勾上.to === 'Yes', 勾上 && 勾上.to]);
  const 取 = rows.find(r => r.job === '取消勾选.pdf');
  const 取消 = 取 && 取.rows.find(x => x.name === '占位同意');
  must.push(['「否」能把勾去掉写成 Off', !!取消 && 取消.from === 'Yes' && 取消.to === 'Off', 取消 && JSON.stringify(取消)]);
  must.push(['取消作业只动这两个字段', !!取 && 取.asked === 2 && 取.same === 0 && !取.missing.length && !取.rejected.length,
    取 && JSON.stringify({ c: 取.changed, a: 取.asked, s: 取.same, m: 取.missing, r: 取.rejected })]);

  fs.writeFileSync(path.join(ROOT, 'tests', 'form-report.json'),
    JSON.stringify({ rows: rows, must: must.map(m => ({ name: m[0], ok: !!m[1], got: m[2] })) }, null, 2), 'utf8');
  const fails = must.filter(m => !m[1]);
  console.log('FORM ' + JSON.stringify({
    ok: fails.length === 0,
    jobs: rows.map(r => r.job + ':' + (r.changed == null ? (r.total != null ? 'read' + r.total : '?') : r.changed + '/' + r.asked)),
    must: must.length, failed: fails.map(m => m[0] + '=' + JSON.stringify(m[2])),
    ms: rows.reduce((a, b) => a + (b.ms || 0), 0)
  }));
  if (fails.length) process.exitCode = 1;
}

main().catch(e => { console.log('FORM ' + JSON.stringify({ ok: false, error: String(e && e.stack || e) })); process.exitCode = 1; });
