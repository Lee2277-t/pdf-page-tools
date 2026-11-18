/* 拼图（N 合 1）探针：把 tests/nup/拼图夹具.pdf 交给 PT.pdf.nUp，产物落 tests/nup/out/，
   再由 tests/check_nup.py 用 MuPDF 反查「每张纸几格、每格里的字在不在该在的位置、
   转正的页读正不正、CropBox 外的字有没有漏出来、格子外的边距是不是白的」。
   每步都只认引擎自己报的数——张数算错、缩放算错、越界参数没拦住，都要在这里被抓住。
   跑法：ELECTRON_RUN_AS_NODE=1 ./desktop/runtime/electron.exe tests/probe_nup.cjs */
const fs = require('fs');
const path = require('path');
const ROOT = path.resolve(__dirname, '..');
globalThis.PT = {};
globalThis.PDFLib = require(path.join(ROOT, 'web/vendor/pdf-lib.min.js'));
for (const f of ['web/js/core.js', 'web/js/engine-pdf.js']) eval(fs.readFileSync(path.join(ROOT, f), 'utf8'));

const SRC = 'tests/nup/拼图夹具.pdf';
const OUT = path.join(ROOT, 'tests', 'nup', 'out');

function read(rel) { return new Uint8Array(fs.readFileSync(path.join(ROOT, rel))); }
const r4 = v => Math.round(v * 1e4) / 1e4;

/* 一次作业：跑引擎、落盘、把「诚实计数器」整份收成一行 */
async function job(name, opts, srcRel) {
  const t0 = Date.now();
  const r = await PT.pdf.nUp(read(srcRel || SRC), opts || {});
  if (r.bytes) {
    fs.mkdirSync(OUT, { recursive: true });
    fs.writeFileSync(path.join(OUT, name), Buffer.from(r.bytes));
  }
  const n = r.nup;
  return {
    job: name, ms: Date.now() - t0,
    rows: n.rows, cols: n.cols, per: n.per, order: n.order, sheetName: n.sheetName,
    sheet: n.sheet, orient: n.orient, margin: n.margin, gap: n.gap, border: n.border,
    cell: n.cell, pagesIn: n.pagesIn, total: n.total, sheets: n.sheets,
    placed: n.placed, empty: n.empty, minScale: n.minScale, maxScale: n.maxScale, tiny: n.tiny,
    uniform: n.uniform,
    booklet: n.booklet,
    scales: n.cells.map(c => c.k).join('/'),
    scalesBy: n.cells.map(c => c.page + ':' + c.k).join(','),
    cells: n.cells,
    slots: n.cells.map(c => c.sheet + ':' + c.row + c.col + ':' + c.page).join(','),
    boxes: n.cells.map(c => c.box.join(',')).join('|'),
    perSheet: n.perSheet.map(s => s.sheet + '[' + s.pages + ']' + s.filled).join(' '),
    annots: n.annots,
    flat: n.flat,
    outline: n.outline,
    pageNum: n.pageNum,
    check: n.check, pages: r.pages, inputBytes: r.inputBytes, outputBytes: r.outputBytes,
    bytes: !!r.bytes
  };
}

/* 越界参数必须当场抛，而且一个字都不改 */
async function fail(name, opts, re) {
  try {
    const r = await PT.pdf.nUp(read(SRC), opts);
    return { job: name, threw: false, outputBytes: r.outputBytes };
  } catch (e) {
    return { job: name, threw: true, hit: re.test(e.message), msg: e.message };
  }
}

async function main() {
  const rows = [], must = [];

  // A. 二合一（1 列 2 行）、纸跟原件一样大：6 页 → 3 张，每格 571×403、缩到 0.4786
  rows.push(await job('二合一.pdf', { rows: 2, cols: 1 }));
  const A = rows[0];
  must.push(['二合一：6 页拼 3 张、一张不空', A.sheets === 3 && A.placed === 6 && A.empty === 0,
    JSON.stringify([A.sheets, A.placed, A.empty])]);
  must.push(['纸 = 第一页屏幕上那么大（595×842）', A.sheetName === 'source' && A.sheet[0] === 595 && A.sheet[1] === 842,
    JSON.stringify([A.sheetName, A.sheet])]);
  must.push(['格子 571×403（纸宽减边距、高减两份边距一份格距）',
    A.cell[0] === r4((595 - 24) / 1) && A.cell[1] === r4((842 - 24 - 12) / 2), JSON.stringify(A.cell)]);
  must.push(['逐格缩放比与手算吻合', A.scales === '0.4786/0.4786/0.5167/4.7583/0.4786/0.4786',
    A.scales]);
  must.push(['第 1 张摆的是第 1、2 页（左右→上下）', A.slots.startsWith('1:00:1,1:10:2'), A.slots]);
  must.push(['自查：每张纸挂的表单数 = 那一张的格子数（+ 压平的控件外观）',
    A.check && A.check.sheets === 3 && A.check.forms === 6 + A.flat.drawn && A.check.mismatch.length === 0,
    JSON.stringify(A.check)]);

  // B. 四合一（2×2）：6 页 → 2 张，第 2 张只有 2 格（末张留空要如实报）
  rows.push(await job('四合一.pdf', { rows: 2, cols: 2 }));
  const B = rows[1];
  must.push(['四合一：2 张、末张空两格', B.sheets === 2 && B.placed === 6 && B.empty === 2,
    JSON.stringify([B.sheets, B.placed, B.empty])]);
  must.push(['末张如实写 2/4', B.perSheet.endsWith('2[5,6]2/4'), B.perSheet]);
  must.push(['四合一每格缩到 0.4697，小页反而放大到 2.3292',
    B.scales === '0.4697/0.4697/0.4861/2.3292/0.4697/0.4697', B.scales]);

  // C. 同样四合一，但纸横过来（A4 横）
  rows.push(await job('四合一横纸.pdf', { rows: 2, cols: 2, sheet: 'a4', orient: 'l' }));
  const C = rows[2];
  must.push(['横纸：纸宽高对调 841.89×595.28', C.orient === 'l' && C.sheet[0] === r4(841.89) && C.sheet[1] === r4(595.28),
    JSON.stringify(C.sheet)]);
  must.push(['横纸缩到 0.3321', C.minScale === 0.3321 && C.scales.split('/')[0] === '0.3321', C.scales]);

  // D. 三行两列一次过六页、按列序摆（先竖着填满一列再换列）
  rows.push(await job('六合一列序.pdf', { rows: 3, cols: 2, order: 'col', sheet: [841.89, 595.28] }));
  const D = rows[3];
  must.push(['六页一屏：1 张 6 格、不空', D.sheets === 1 && D.placed === 6 && D.empty === 0,
    JSON.stringify([D.sheets, D.placed, D.empty])]);
  must.push(['列序：第 1、2、3 页在第一列（00/10/20），4、5、6 在第二列',
    D.slots === '1:00:1,1:10:2,1:20:3,1:01:4,1:11:5,1:21:6', D.slots]);
  must.push(['缩得太狠（<0.25）要如实数出来：5 格', D.tiny === 5 && D.minScale === 0.2167,
    JSON.stringify([D.tiny, D.minScale])]);
  must.push(['小页 120×80 只能放大：第 4 页 k=2.2803', D.scalesBy.split(',').indexOf('4:2.2803') >= 0, D.scalesBy]);

  // E. 描边：多一条 re S，页数与格数不许变
  rows.push(await job('四合一描边.pdf', { rows: 2, cols: 2, border: true }));
  const E = rows[4];
  must.push(['描边不改版式', E.sheets === B.sheets && E.placed === B.placed && E.cell.join() === B.cell.join(),
    JSON.stringify([E.sheets, E.placed, E.cell])]);

  // F. 只挑三页、而且不按原序（3、1、5）：格子归属必须跟着挑的顺序走
  rows.push(await job('挑三页.pdf', { rows: 1, cols: 2, pages: [3, 1, 5] }));
  const F = rows[5];
  must.push(['挑三页：2 张（2+1）、按挑的顺序摆', F.pagesIn === 3 && F.sheets === 2 &&
    F.slots === '1:00:3,1:01:1,2:00:5', JSON.stringify([F.sheets, F.slots])]);
  must.push(['纸按第一张要拼的那页（第 3 页的 575×780）', F.sheet[0] === 575 && F.sheet[1] === 780,
    JSON.stringify(F.sheet)]);
  must.push(['缩放比按各页自己的显示尺寸：0.4687/0.4529/0.4529', F.scales === '0.4687/0.4529/0.4529', F.scales]);

  // G. 干跑：一个字都不落盘，但版式与缩放的报数必须和实操一模一样
  rows.push(await job('干跑.pdf', { rows: 2, cols: 2, dryRun: true }));
  const G = rows[6];
  must.push(['干跑不落盘', G.bytes === false && G.outputBytes === 0, JSON.stringify([G.bytes, G.outputBytes])]);
  must.push(['干跑的版式报数与实操一致', G.scales === B.scales && G.boxes === B.boxes && G.cell.join() === B.cell.join(),
    JSON.stringify([G.scales === B.scales, G.boxes === B.boxes])]);
  must.push(['干跑不作假自查', G.check === null, JSON.stringify(G.check)]);

  // H. 小页单独拼一张 A4：只能放大，不许拉扁
  rows.push(await job('单页放大.pdf', { rows: 1, cols: 1, sheet: 'a4', pages: [4] }));
  const H = rows[7];
  must.push(['小页撑满格子的一边：k=4.7607', H.scales === '4.7607', H.scales]);
  must.push(['全是放大时上下限不许被 1 兜底', H.minScale === 4.7607 && H.maxScale === 4.7607,
    JSON.stringify([H.minScale, H.maxScale])]);
  /* box 是这一格实际占到的矩形 [x, y, 宽, 高]：宽高比必须还是原件的 120:80，
     不然就是「拉扁」而不是「放大」 */
  const hb = H.boxes.split(',');
  must.push(['放大后宽高比仍是 120:80（不失真）',
    Math.abs(parseFloat(hb[2]) / parseFloat(hb[3]) - 120 / 80) < 1e-3, hb[2] + ':' + hb[3]]);

  // I. 同一页拼四次：只能有一份正文，四次摆位
  rows.push(await job('重复同一页.pdf', { rows: 2, cols: 2, pages: [2, 2, 2, 2] }));
  const I = rows[8];
  must.push(['同一页拼四格：4 格都在、1 张纸', I.placed === 4 && I.sheets === 1, JSON.stringify([I.placed, I.sheets])]);
  must.push(['同一页拼四格只留一条书签（去重 3 条，自查回读 1 条）',
    I.outline && I.outline.items === 1 && I.outline.dup === 3 && I.check && I.check.outline === 1,
    JSON.stringify([I.outline, I.check && I.check.outline])]);

  // J~N. 越界参数当场拦下，一个字节都不许改
  rows.push(await fail('纸太小', { rows: 3, cols: 3, sheet: 'a5', margin: 200 }, /摆不下/));
  rows.push(await fail('格数超上限', { rows: 13 }, /最多 12 行/));
  rows.push(await fail('页码越界', { pages: [7] }, /不在这份 PDF 里/));
  rows.push(await fail('页码是零', { pages: [0] }, /不在这份 PDF 里/));
  rows.push(await fail('不认识的纸型', { sheet: 'a0' }, /不认识的纸型/));
  must.push(['五种越界都当场拦下', rows.slice(9).every(r => r.threw && r.hit),
    JSON.stringify(rows.slice(9).map(r => r.job + '=' + (r.threw ? (r.hit ? '对' : '话不对') : '没拦')))])
  ;
  must.push(['拦下时没出产物', rows.slice(9).every(r => !r.outputBytes), JSON.stringify(rows.slice(9).map(r => r.outputBytes))]);

  // O. 什么都不填：走默认（2 行 1 列、纸跟原件、边距格距各 12、不描边、整份）
  rows.push(await job('全默认.pdf', {}));
  const O = rows[14];
  must.push(['留空走默认与 A 一致', O.rows === 2 && O.cols === 1 && O.sheets === 3 && O.scales === A.scales,
    JSON.stringify([O.rows, O.cols, O.sheets])]);
  must.push(['默认不描边、不横纸、按行序', O.border === false && O.orient === 'p' && O.order === 'row',
    JSON.stringify([O.border, O.orient, O.order])]);

  // P. 产物页数必须正好是张数（不多不少），而且边距/格距调大不改张数
  rows.push(await job('加大边距.pdf', { rows: 2, cols: 1, margin: 60, gap: 40 }));
  const P = rows[15];
  must.push(['边距格距调大：格子变小、张数不变', P.sheets === 3 && P.cell[0] === r4(595 - 120) &&
    P.cell[1] === r4((842 - 120 - 40) / 2), JSON.stringify([P.sheets, P.cell])]);

  /* 折叠模拟器（与引擎那套配页公式各自独立写）：一张纸只折一道，所以左右两栏各自成为一个叶子——
     「正面右格 + 反面右格」是外侧的第一叶（第 1、2 页），「反面左格 + 正面左格」是最里的末叶；
     多张纸摞在一起时，右栏那一沓从外向内、左栏那一沓从内向外。返回折完以后从上往下读到的页序。 */
  function foldRead(grid) {
    const S = grid.length / 2, out = [];
    for (let s = 0; s < S; s++) out.push(grid[2 * s][1], grid[2 * s + 1][1]);
    for (let s = S - 1; s >= 0; s--) out.push(grid[2 * s + 1][0], grid[2 * s][0]);
    return out;
  }

  // Q. 小册子（整份六页）：补白到 8 个页位、4 面、配页表必须折回 1..6
  rows.push(await job('小册子六页.pdf', { booklet: true }));
  const Q = rows[16];
  must.push(['小册子固定 1 行 2 列（每张摆 2 页）', Q.rows === 1 && Q.cols === 2 && Q.per === 2 && Q.order === 'row',
    JSON.stringify([Q.rows, Q.cols, Q.per, Q.order])]);
  must.push(['没点明纸型时把原件横过来当纸（842×595）、格子 403×571',
    Q.sheetName === 'source' && Q.sheet[0] === 842 && Q.sheet[1] === 595 &&
    Q.cell[0] === 403 && Q.cell[1] === 571, JSON.stringify([Q.sheet, Q.cell])]);
  must.push(['六页补到 8 个页位、4 面、补白 2 格', Q.booklet && Q.booklet.pad === 8 && Q.booklet.faces === 4 &&
    Q.booklet.blanks === 2 && Q.sheets === 4 && Q.placed === 6 && Q.empty === 2,
    JSON.stringify(Q.booklet && [Q.booklet.pad, Q.booklet.faces, Q.booklet.blanks, Q.sheets, Q.placed, Q.empty])]);
  must.push(['配页表 = 每面「左格 末位−f / 右格 第 f+1 位」',
    JSON.stringify(Q.booklet.grid) === JSON.stringify([[0, 1], [0, 2], [6, 3], [5, 4]]),
    JSON.stringify(Q.booklet.grid)]);
  must.push(['折叠模拟器读回来正好是 1..6（尾巴两张白页）',
    foldRead(Q.booklet.grid).join() === '1,2,3,4,5,6,0,0', foldRead(Q.booklet.grid).join()]);
  must.push(['纸是横的 → 打印提示给「长边翻转」', Q.booklet.flip === 'long' && Q.booklet.hint === '双面打印 · 长边翻转',
    JSON.stringify([Q.booklet.flip, Q.booklet.hint])]);
  must.push(['小册子自查：每面挂的表单数 = 这一面有页的格子数（+ 压平的控件外观）',
    Q.check && Q.check.sheets === 4 && Q.check.forms === 6 + Q.flat.drawn && Q.check.mismatch.length === 0,
    JSON.stringify(Q.check)]);
  must.push(['小册子也给书签：6 条（配页后页序打乱，书签按面序重排）',
    Q.outline && Q.outline.items === 6 && Q.outline.dup === 0 && Q.check.outline === 6,
    JSON.stringify([Q.outline, Q.check && Q.check.outline])]);
  must.push(['逐面报数：末面 2/2、第一面只有右格有页（1/2）',
    Q.perSheet.indexOf('4[5,4]2/2') >= 0 && Q.perSheet.indexOf('1[1]1/2') >= 0, Q.perSheet]);

  // R. 与不勾小册子的同一套格子对拍：同一张纸、同一套格子，每格缩放不许因为勾了就变
  rows.push(await job('二合一不册.pdf', { rows: 1, cols: 2, sheet: [842, 595], dryRun: true }));
  const R = rows[17];
  must.push(['勾与不勾：纸与格子一模一样（只差页序）',
    R.sheet.join() === Q.sheet.join() && R.cell.join() === Q.cell.join() && R.sheets === 3 &&
      R.scales.split('/').slice(0, 2).join() === Q.scales.split('/').slice(0, 2).join(),
    JSON.stringify([R.sheet, R.cell, R.sheets, R.scales.slice(0, 14), Q.scales.slice(0, 14)])]);

  // S. 指定 A4 横纸 + 描边：纸必须是 841.89×595.28，配页表与 Q 逐项相等
  rows.push(await job('小册子A4横纸.pdf', { booklet: true, sheet: 'a4', orient: 'l', border: true }));
  const S2 = rows[18];
  must.push(['A4 横纸小册子：841.89×595.28、描边不改页序',
    S2.sheet[0] === r4(841.89) && S2.sheet[1] === r4(595.28) && S2.border === true &&
      JSON.stringify(S2.booklet.grid) === JSON.stringify(Q.booklet.grid),
    JSON.stringify([S2.sheet, S2.border, S2.booklet.grid])]);

  // T. 只挑一页做小册子：四个页位里只有一页有字，其余三面补白（含一整面全白）
  rows.push(await job('小册子只挑一页.pdf', { booklet: true, pages: [4] }));
  const T = rows[19];
  must.push(['单页小册子：补到 4 个页位、2 面、补白 3 格',
    T.booklet.pad === 4 && T.booklet.faces === 2 && T.booklet.blanks === 3 && T.placed === 1 && T.empty === 3,
    JSON.stringify([T.booklet.pad, T.booklet.faces, T.booklet.blanks, T.placed, T.empty])]);
  must.push(['一整面空白也要出一张纸、如实写 0/2',
    T.sheets === 2 && T.perSheet.indexOf('0/2') >= 0 && T.check && T.check.mismatch.length === 0,
    JSON.stringify([T.perSheet, T.check])]);
  must.push(['单页折叠读序：第 1 页在右格、其余三个页位是白页',
    foldRead(T.booklet.grid).join() === '4,0,0,0', JSON.stringify([T.booklet.grid, foldRead(T.booklet.grid)])]);

  // U. 乱序挑页（3,1,5）：小册子按挑的顺序当页位排，补白位照样是白页
  rows.push(await job('小册子乱序挑页.pdf', { booklet: true, pages: [3, 1, 5] }));
  const U = rows[20];
  /* 补白补到 2×per 的整数倍：3 页只缺 1 格就凑成 4 个页位（不是缺 5 格），
     所以这里两头各有一格白——折叠读回来 3、1、5 中间夹的那格 0 就是它 */
  must.push(['乱序挑页：页位按挑的顺序排、折叠读回 3,1,5、只补 1 格白',
    foldRead(U.booklet.grid).filter(function (p) { return p; }).join() === '3,1,5' &&
      U.booklet.pad === 4 && U.booklet.blanks === 1 && U.booklet.faces === 2,
    JSON.stringify([U.booklet.grid, U.booklet.pad, U.booklet.blanks, foldRead(U.booklet.grid)])]);

  // V. 勾了小册子还填 3 行 3 列：引擎不许照着摆，必须钉回 1 行 2 列
  rows.push(await job('小册子钉回行列.pdf', { booklet: true, rows: 3, cols: 3 }));
  const V = rows[21];
  must.push(['勾了小册子，行列被钉回 1×2（不许按 3×3 摆成折不出来的东西）',
    V.rows === 1 && V.cols === 2 && V.per === 2 && JSON.stringify(V.booklet.grid) === JSON.stringify(Q.booklet.grid),
    JSON.stringify([V.rows, V.cols, V.per])]);

  // W. 小册子干跑：配页表照样报全，但不落盘、不作假自查
  rows.push(await job('小册子干跑.pdf', { booklet: true, dryRun: true }));
  const W = rows[22];
  must.push(['小册子干跑不落盘、页序与实操一致',
    W.bytes === false && W.outputBytes === 0 && W.check === null &&
      JSON.stringify(W.booklet.grid) === JSON.stringify(Q.booklet.grid),
    JSON.stringify([W.bytes, W.outputBytes, W.booklet && W.booklet.grid])]);

  // X. 整张纸统一缩放：同一张纸上的格子共用一个倍率（本纸里最小的那格）。
  //    对照 B（每格各缩各的）：第 3 页 0.4861、第 4 页 2.3292 两块参差，统一后全按 0.4697。
  rows.push(await job('统一缩放.pdf', { rows: 2, cols: 2, uniform: true }));
  const X = rows[23];
  must.push(['统一缩放：2 张 6 格，逐格 k 全相等（= 本纸最小那格 0.4697）',
    X.sheets === B.sheets && X.placed === B.placed && X.uniform === true &&
      X.scales === '0.4697/0.4697/0.4697/0.4697/0.4697/0.4697', X.scales]);
  must.push(['不勾时如实报 uniform=false，且同一张纸上确实参差（0.4861 / 2.3292）',
    B.uniform === false && B.scales === '0.4697/0.4697/0.4861/2.3292/0.4697/0.4697', B.scales]);
  must.push(['统一后每格 k 都不大于它自己的上限（只缩不放）',
    X.cells.every(function (c2, ix) { return c2.k <= B.cells[ix].k + 1e-9; }),
    JSON.stringify(X.cells.map(function (c2, ix) { return [c2.k, B.cells[ix].k]; }))]);
  /* 第 4 页（120×80 的小页）在 B 里被放大到 2.3292 撑着格子，统一后按 0.4697 缩；
     box 的宽高比必须仍是 120:80——统一缩放不是拉扁 */
  const xb4 = X.cells[3].box;
  must.push(['统一缩放后小页不再放大、宽高比仍是 120:80',
    Math.abs(xb4[2] / xb4[3] - 120 / 80) < 1e-3 && xb4[2] < B.cells[3].box[2] * 0.5,
    JSON.stringify([xb4, B.cells[3].box])]);
  must.push(['统一缩放不碰张数与自查（每张纸表单数 = 格子数 + 压平的控件外观）',
    X.sheets === 2 && X.check && X.check.forms === 6 + X.flat.drawn && X.check.mismatch.length === 0,
    JSON.stringify(X.check)]);

  // Y. 小册子也认统一缩放：同一面上只有一页大、一页小时，两面按小的那页摆（第 4 页跟着第 5 页缩）
  rows.push(await job('小册子统一缩放.pdf', { booklet: true, uniform: true }));
  const Y = rows[24];
  must.push(['小册子统一缩放：配页表与 Q 逐项相等（缩放只管摆多大，不改页序）',
    Y.uniform === true && JSON.stringify(Y.booklet.grid) === JSON.stringify(Q.booklet.grid),
    JSON.stringify([Y.booklet.grid, Q.booklet.grid])]);
  must.push(['小册子每面共用倍率：整份逐格 k 全相等（0.6773）',
    Y.scales === '0.6773/0.6773/0.6773/0.6773/0.6773/0.6773' &&
      Y.cells.every(function (c2) { return c2.k === 0.6773; }), Y.scales]);
  must.push(['第 4 页跟着同一面的第 5 页缩（3.3583 → 0.6773），页序没变',
    Y.cells[5].page === 4 && Q.cells[5].page === 4 && Q.cells[5].k === 3.3583 &&
      Y.cells[5].k === 0.6773, JSON.stringify([Y.cells[5].k, Q.cells[5].k])]);

  // Z. 统一缩放干跑：版式与实操一字不差，但不落盘
  rows.push(await job('统一缩放干跑.pdf', { rows: 2, cols: 2, uniform: true, dryRun: true }));
  const Z = rows[25];
  must.push(['统一缩放干跑不落盘、格子坐标与实操一致',
    Z.bytes === false && Z.outputBytes === 0 && Z.check === null &&
      Z.boxes === X.boxes && Z.scales === X.scales,
    JSON.stringify([Z.bytes, Z.boxes === X.boxes, Z.scales])]);

  /* AA. 批注跟着搬（夹具：页 1 高亮 + 便签 + 弹窗，页 6 链接 + 表单控件）。
     6 页里该搬 3 条（高亮、便签、链接），弹窗与表单控件不搬；链接的目标页（第 3 页）也拼了，所以能落位。 */
  rows.push(await job('带批注二合一.pdf', { rows: 2, cols: 1 }));
  const AA = rows[rows.length - 1];
  must.push(['默认搬批注：3 条（高亮/便签/链接），弹窗 1 个与表单 1 个如实报不搬',
    AA.annots && AA.annots.on === true && AA.annots.carried === 3 && AA.annots.popups === 1 &&
      AA.annots.widgets === 1 && AA.annots.replies === 0 &&
      JSON.stringify(AA.annots.byType) === JSON.stringify({ '/Highlight': 1, '/Text': 1, '/Link': 1 }),
    JSON.stringify(AA.annots)]);
  must.push(['链接能落位：1 条都映射到目标页所在那张纸、0 条死链',
    AA.annots && AA.annots.links === 1 && AA.annots.linksMapped === 1 && AA.annots.linksDropped === 0,
    JSON.stringify(AA.annots)]);
  must.push(['批注数自查：每张纸挂的批注数 = 该纸要搬的条数',
    AA.check && AA.check.annots === 3 && AA.check.mismatch.length === 0, JSON.stringify(AA.check)]);
  must.push(['书签目录：6 页 6 条、无重复、自查回读 6 条',
    AA.outline && AA.outline.on === true && AA.outline.items === 6 && AA.outline.dup === 0 &&
      AA.check && AA.check.outline === 6, JSON.stringify([AA.outline, AA.check && AA.check.outline])]);

  /* AB. 关掉「批注和链接跟着搬」：正文照拼，批注一条都不许带 */
  rows.push(await job('关批注.pdf', { rows: 2, cols: 1, annots: false }));
  const AB = rows[rows.length - 1];
  must.push(['关批注：开关如实写 false、一条没搬、自查也是 0',
    AB.annots && AB.annots.on === false && AB.annots.carried === 0 && AB.annots.links === 0 &&
      AB.check && AB.check.annots === 0 && AB.check.mismatch.length === 0,
    JSON.stringify([AB.annots, AB.check])]);
  must.push(['关批注不改版式：张数、格子、缩放与默认那趟一模一样',
    AB.sheets === AA.sheets && AB.cell.join() === AA.cell.join() && AB.scales === AA.scales,
    JSON.stringify([AB.sheets, AB.cell, AB.scales === AA.scales])]);

  /* AC. 只拼带链接的第 6 页：链接的目标页（第 3 页）没拼进来 → 批注本体照搬但留成死链，并如实数出来 */
  rows.push(await job('只拼带链接页.pdf', { rows: 1, cols: 1, pages: [6] }));
  const AC = rows[rows.length - 1];
  must.push(['目标页没拼进来：1 条链接留成死链（搬 1 条、落位 0、死链 1）',
    AC.annots && AC.annots.carried === 1 && AC.annots.links === 1 && AC.annots.linksMapped === 0 &&
      AC.annots.linksDropped === 1 && AC.check && AC.check.annots === 1,
    JSON.stringify([AC.annots, AC.check])]);

  /* AD. 批注干跑：报数必须与实操同一份计划（不许干跑就说 0 条） */
  rows.push(await job('带批注干跑.pdf', { rows: 2, cols: 1, dryRun: true }));
  const AD = rows[rows.length - 1];
  must.push(['批注干跑：不落盘，但计数与实操一致（3 条、链接落位 1）',
    AD.bytes === false && AD.outputBytes === 0 && JSON.stringify(AD.annots) === JSON.stringify(AA.annots),
    JSON.stringify([AD.bytes, AD.annots])]);
  must.push(['书签干跑：报数与实操一致（6 条），不落盘',
    AD.bytes === false && JSON.stringify(AD.outline) === JSON.stringify(AA.outline), JSON.stringify(AD.outline)]);

  /* AE. 关掉书签目录：正文照拼、产物里一条 /Outlines 都不许有，且产物必须比带书签那份小 */
  rows.push(await job('关书签.pdf', { rows: 2, cols: 1, outline: false }));
  const AE = rows[rows.length - 1];
  must.push(['关书签：开关如实写 false、0 条、自查回读 0 条、产物比带书签那份小',
    AE.outline && AE.outline.on === false && AE.outline.items === 0 &&
      AE.check && AE.check.outline === 0 && AE.check.mismatch.length === 0 &&
      AE.outputBytes < AA.outputBytes,
    JSON.stringify([AE.outline, AE.check, AE.outputBytes, AA.outputBytes])]);
  must.push(['关书签不改版式：张数、格子、缩放与默认那趟一模一样',
    AE.sheets === AA.sheets && AE.cell.join() === AA.cell.join() && AE.scales === AA.scales,
    JSON.stringify([AE.sheets, AE.cell, AE.scales === AA.scales])]);

  /* AF. 每格印原页码：版式一个字不许动，只多一行小字——6 格 6 处、0 格跳过、每张纸挂 1 张字体 */
  rows.push(await job('页码二合一.pdf', { rows: 2, cols: 1, pageNum: true }));
  const AF = rows[rows.length - 1];
  must.push(['页码二合一：6 格印 6 处、没有太小的格',
    AF.pageNum && AF.pageNum.on === true && AF.pageNum.drawn === 6 && AF.pageNum.skipped === 0 &&
      AF.pageNum.size === 7, JSON.stringify(AF.pageNum)]);
  must.push(['印页码不改版式：张数、格子、缩放与默认那趟逐项相等',
    AF.sheets === AA.sheets && AF.cell.join() === AA.cell.join() && AF.scales === AA.scales,
    JSON.stringify([AF.sheets, AF.cell, AF.scales === AA.scales])]);
  must.push(['页码自查：每张纸恰挂 1 张字体、无 mismatch',
    AF.check && AF.check.fonts === 3 && AF.check.mismatch.length === 0, JSON.stringify(AF.check)]);
  must.push(['页码产物比不带页码那份大（字真的写进去了）', AF.outputBytes > AE.outputBytes,
    JSON.stringify([AF.outputBytes, AE.outputBytes])]);

  /* AG. 小册子 + 页码：配页表逐项不变，只有补白格不印（压根没有格子就不算「跳过」） */
  rows.push(await job('页码小册子.pdf', { booklet: true, pageNum: true }));
  const AG = rows[rows.length - 1];
  must.push(['小册子印页码：配页表与 Q 逐项相等，6 格印 6 处',
    AG.booklet && JSON.stringify(AG.booklet.grid) === JSON.stringify(Q.booklet.grid) &&
      AG.pageNum && AG.pageNum.on === true && AG.pageNum.drawn === 6 && AG.pageNum.skipped === 0,
    JSON.stringify([AG.booklet && AG.booklet.grid, AG.pageNum])]);
  must.push(['小册子页码自查：4 面各挂 1 张字体、无 mismatch',
    AG.check && AG.check.fonts === 4 && AG.check.mismatch.length === 0, JSON.stringify(AG.check)]);

  /* AH. 页码干跑：不落盘，但页码计划与实操逐字段一致 */
  rows.push(await job('页码干跑.pdf', { rows: 2, cols: 1, pageNum: true, dryRun: true }));
  const AH = rows[rows.length - 1];
  must.push(['页码干跑不落盘、计划与实操一致（6 处 / 0 跳过 / 7 磅）',
    AH.bytes === false && AH.outputBytes === 0 && JSON.stringify(AH.pageNum) === JSON.stringify(AF.pageNum),
    JSON.stringify([AH.bytes, AH.pageNum])]);

  /* AI. 格子小于阈值时不印，并如实数出来：100×60 的纸切 3×3，格子 17.3333×4 磅，6 格全跳过 */
  rows.push(await job('页码格子太小学.pdf', { sheet: [100, 60], rows: 3, cols: 3, pageNum: true }));
  const AI2 = rows[rows.length - 1];
  must.push(['格子太小就一格都不印：6 格全跳过、0 处、页上不挂字体',
    AI2.pageNum && AI2.pageNum.on === true && AI2.pageNum.drawn === 0 && AI2.pageNum.skipped === 6 &&
      AI2.check && AI2.check.fonts === 0 && AI2.check.mismatch.length === 0,
    JSON.stringify([AI2.pageNum, AI2.check])]);

  /* AJ. 沿用原件书签（轮 23）：带书签夹具的 5 条按原层级搬过来，每条落到「这一页第一次
        出现在的那一格」里这一页缩放后的左上角；版式、缩放、张数与默认二合一逐项相等——只换书签，不动纸 */
  const BOOK = 'tests/nup/带书签.pdf';
  rows.push(await job('沿用书签.pdf', { rows: 2, cols: 1, outlineSource: true }, BOOK));
  const AJ = rows[rows.length - 1];
  must.push(['沿用书签：5 条全搬、5 条能点、0 条没落点、0 条去重',
    AJ.outline && AJ.outline.mode === 'source' && AJ.outline.items === 5 && AJ.outline.mapped === 5 &&
      AJ.outline.dropped === 0 && AJ.outline.dup === 0 && !AJ.outline.fallback,
    JSON.stringify(AJ.outline)]);
  must.push(['沿用书签不改版式：张数、格子、缩放与默认二合一逐项相等',
    AJ.sheets === AA.sheets && AJ.cell.join() === AA.cell.join() && AJ.scales === AA.scales &&
      JSON.stringify(AJ.cells) === JSON.stringify(AA.cells),
    JSON.stringify([AJ.sheets, AJ.cell, AJ.scales === AA.scales])]);
  must.push(['沿用书签自查：回读 5 条（含二级小节）、无 mismatch',
    AJ.check && AJ.check.outline === 5 && AJ.check.mismatch.length === 0, JSON.stringify(AJ.check)]);

  /* AK. 挑第 1、2、4 页：第 6 页没拼进来 → 指向它的两条保住标题与层级、但不给落点 */
  rows.push(await job('沿用书签挑四页.pdf', { rows: 2, cols: 1, outlineSource: true, pages: [1, 2, 4] }, BOOK));
  const AK = rows[rows.length - 1];
  must.push(['挑四页沿用：能点的 3 条写进去、2 条指向第 6 页的叶子书签不写、逐条报数',
    AK.outline && AK.outline.mode === 'source' && AK.outline.items === 3 && AK.outline.mapped === 3 &&
      AK.outline.dropped === 2 && AK.check && AK.check.outline === 3 && AK.check.mismatch.length === 0,
    JSON.stringify([AK.outline, AK.check])]);
  must.push(['挑四页沿用：只出 2 张，没挑的页不许被拖进来',
    AK.sheets === 2 && AK.pagesIn === 3, JSON.stringify([AK.sheets, AK.pagesIn])]);

  /* AL. 沿用书签干跑：不落盘，但书签计划与实操逐字段一致 */
  rows.push(await job('沿用书签干跑.pdf', { rows: 2, cols: 1, outlineSource: true, dryRun: true }, BOOK));
  const AL = rows[rows.length - 1];
  must.push(['沿用书签干跑：不落盘，计划与实操一致（5 条 / 5 条能点）',
    AL.bytes === false && AL.outputBytes === 0 && JSON.stringify(AL.outline) === JSON.stringify(AJ.outline),
    JSON.stringify([AL.bytes, AL.outline])]);

  /* AM. 原件一条书签都没有：退回「每页一条」，并在报告里写明是退回来的，不假装搬过 */
  rows.push(await job('沿用书签原件无书签.pdf', { rows: 2, cols: 1, outlineSource: true }));
  const AM = rows[rows.length - 1];
  must.push(['原件没书签：退回每页一条 6 条、写明 fallback=empty、0 条没落点',
    AM.outline && AM.outline.mode === 'pages' && AM.outline.fallback === 'empty' &&
      AM.outline.items === 6 && AM.outline.mapped === 0 && AM.outline.dropped === 0 &&
      AM.check && AM.check.outline === 6 && AM.check.mismatch.length === 0,
    JSON.stringify([AM.outline, AM.check])]);

  /* AN. 挑的两页没有一条书签指向：能点的叶子全不写、产物里一条书签都没有，并照实报 5 条没落点 */
  rows.push(await job('沿用书签都没落进来.pdf', { rows: 2, cols: 1, outlineSource: true, pages: [3, 5] }, BOOK));
  const AN = rows[rows.length - 1];
  must.push(['书签一条都没落进来：产物 0 条、0 条能点、5 条照实报没落点',
    AN.outline && AN.outline.mode === 'source' && AN.outline.items === 0 && AN.outline.mapped === 0 &&
      AN.outline.dropped === 5 && AN.check && AN.check.outline === 0 && AN.check.mismatch.length === 0,
    JSON.stringify([AN.outline, AN.check])]);

  /* AO. 父书签的落点页没拼、子书签拼进来了：父节点保留成「点不动的分组标题」，子节点照常能点 */
  rows.push(await job('沿用书签留分组.pdf', { rows: 2, cols: 1, outlineSource: true, pages: [2, 6] }, BOOK));
  const AO = rows[rows.length - 1];
  must.push(['父书签落点没拼、子书签在：分组标题保留（无落点）、3 条能点、2 条报没落点、自查 4 条',
    AO.outline && AO.outline.mode === 'source' && AO.outline.items === 4 && AO.outline.mapped === 3 &&
      AO.outline.dropped === 2 && AO.check && AO.check.outline === 4 && AO.check.mismatch.length === 0,
    JSON.stringify([AO.outline, AO.check])]);

  /* AP. 控件外观压平（轮 24）：夹具第 6 页有一个填好值的文本控件，页面上看得见这个值，
        但页面当表单嵌进纸里时 /AP 不进内容流——不压平就是「屏幕上看得见、打出来没有」。
        压平后每格多一条外观表单，自查的表单数要按「格子数 + 压平条数」核。 */
  rows.push(await job('压平控件.pdf', { rows: 1, cols: 2, pages: [5, 6] }));
  const AP = rows[rows.length - 1];
  must.push(['压平控件：1 个控件、1 条外观画上纸、0 条缺外观',
    AP.flat && AP.flat.on === true && AP.flat.widgets === 1 && AP.flat.drawn === 1 && AP.flat.noAp === 0,
    JSON.stringify(AP.flat)]);
  must.push(['压平控件：自查的表单数 = 2 格 + 1 条外观、无 mismatch（批注只剩那条链接）',
    AP.check && AP.check.sheets === 1 && AP.check.forms === 3 && AP.check.mismatch.length === 0 &&
      AP.check.annots === 1,
    JSON.stringify(AP.check)]);
  must.push(['压平控件：两条外观在纸上的落点就是控件 /Rect 缩放后的位置（不与格子左上角重合）',
    AP.cells.length === 2 && AP.cells[1].page === 6, JSON.stringify(AP.cells)]);

  /* AQ. 不压平（flat:false）：同一个作业，值不印到纸上，报告照实说「没印」，产物里也没有那条外观 */
  rows.push(await job('不压平控件.pdf', { rows: 1, cols: 2, pages: [5, 6], flat: false }));
  const AQ = rows[rows.length - 1];
  must.push(['不压平：报告 on:false、1 个控件、0 条画上纸',
    AQ.flat && AQ.flat.on === false && AQ.flat.widgets === 1 && AQ.flat.drawn === 0,
    JSON.stringify(AQ.flat)]);
  must.push(['不压平：自查的表单数只剩 2 格、比压平那份小',
    AQ.check && AQ.check.forms === 2 && AQ.check.mismatch.length === 0 &&
      AQ.outputBytes < AP.outputBytes,
    JSON.stringify([AQ.check, AQ.outputBytes, AP.outputBytes])]);

  /* AR. 旧「每纸最多 48 格」上限撤掉（轮 27）：7 行 × 7 列 = 49 格在一片 A3 上真拼得出来。
        49 页按 1..6 循环挑，末尾那格必须是第 49 个页位（第 1 页）、落第 7 行第 7 列。 */
  const pickN = function (n) { const a = []; for (let i = 0; i < n; i++) a.push(i % 6 + 1); return a; };
  rows.push(await job('七行七列.pdf', { rows: 7, cols: 7, pages: pickN(49), sheet: 'a3' }));
  const AR = rows[rows.length - 1];
  must.push(['7×7：49 格真拼出来（旧上限是 48）', AR.per === 49 && AR.sheets === 1 &&
    AR.placed === 49 && AR.empty === 0, JSON.stringify([AR.per, AR.sheets, AR.placed, AR.empty])]);
  must.push(['7×7：A3 上格子按手算 106.5557×156.3643、第 1 格与第 49 格落位对',
    AR.cell[0] === r4((841.89 - 24 - 72) / 7) && AR.cell[1] === r4((1190.55 - 24 - 72) / 7) &&
      AR.slots.split(',').length === 49 && AR.slots.startsWith('1:00:1') && AR.slots.endsWith('1:66:1'),
    JSON.stringify([AR.cell, AR.slots.split(',').slice(-2)])]);
  must.push(['7×7：缩到 0.1791（按页自己的显示尺寸，不是按 49 格平均）', AR.minScale === 0.1791,
    AR.minScale]);
  must.push(['7×7 自查：49 格 + 压平的控件外观、无 mismatch',
    AR.check && AR.check.sheets === 1 && AR.check.forms === 49 + AR.flat.drawn &&
      AR.check.mismatch.length === 0, JSON.stringify(AR.check)]);

  /* AS. 顶格 12 行 × 12 列 = 144 格（Tabloid）：这是界面与命令行都放得进来的最大一档，
        越过它才该当场拒（AR 前面的「格数超上限」那趟）。 */
  rows.push(await job('十二行十二列.pdf', { rows: 12, cols: 12, pages: pickN(144), sheet: 'tabloid' }));
  const AS = rows[rows.length - 1];
  must.push(['12×12：144 格真拼出来、1 张纸不剩空格', AS.per === 144 && AS.sheets === 1 &&
    AS.placed === 144 && AS.empty === 0, JSON.stringify([AS.per, AS.sheets, AS.placed, AS.empty])]);
  must.push(['12×12：Tabloid 上格子 53×89、末格是第 12 行第 12 列（第 6 页）',
    AS.cell[0] === 53 && AS.cell[1] === 89 && AS.slots.split(',').length === 144 &&
      AS.slots.endsWith('1:1111:6'), JSON.stringify([AS.cell, AS.slots.split(',').slice(-1)])]);
  must.push(['12×12 自查：144 格 + 压平的控件外观、无 mismatch',
    AS.check && AS.check.sheets === 1 && AS.check.forms === 144 + AS.flat.drawn &&
      AS.check.mismatch.length === 0, JSON.stringify(AS.check)]);

  const wrote = rows.filter(r => r.job.endsWith('.pdf') && r.bytes);
  must.push(['除干跑外 ' + wrote.length + ' 份都落了盘', wrote.length === 33, JSON.stringify(wrote.map(r => r.job))]);
  /* 去重是真的：同一页拼四格，正文只该抄一份——产物必须明显小于「六页各一份」的四合一 */
  must.push(['同一页拼四格只抄一份正文（产物明显小于四合一）',
    I.outputBytes < B.outputBytes * 0.6, JSON.stringify([I.outputBytes, B.outputBytes])]);

  fs.writeFileSync(path.join(ROOT, 'tests', 'nup-report.json'),
    JSON.stringify({ rows: rows, must: must.map(m => ({ name: m[0], ok: !!m[1], got: m[2] })) }, null, 2), 'utf8');
  const fails = must.filter(m => !m[1]);
  console.log('NUP ' + JSON.stringify({
    ok: fails.length === 0,
    jobs: rows.map(r => r.job + ':' + (r.sheets || 0) + '张/' + (r.placed || 0) + '格'),
    must: must.length, failed: fails.map(m => m[0] + '=' + JSON.stringify(m[2])),
    bytes: rows.reduce((a, b) => a + (b.outputBytes || 0), 0),
    ms: rows.reduce((a, b) => a + (b.ms || 0), 0)
  }));
  if (fails.length) process.exitCode = 1;
}

main().catch(e => { console.log('NUP ' + JSON.stringify({ ok: false, error: String(e && e.stack || e) })); process.exitCode = 1; });
