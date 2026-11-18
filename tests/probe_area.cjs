/* 区域抹字探针：把 tests/area/圈区域.pdf 交给 PT.pdf.redact 的 areas 那一路，
   产物落 tests/area/out/，再由 tests/check_area.py 用 MuPDF 反查「圈里的真没了、圈外的一个没动、色块颜色对」。
   每步都只认引擎自己报的数——报少了、报多了、默默少抹，都要在这里被抓住。
   跑法：ELECTRON_RUN_AS_NODE=1 ./desktop/runtime/electron.exe tests/probe_area.cjs */
const fs = require('fs');
const path = require('path');
const ROOT = path.resolve(__dirname, '..');
globalThis.PT = {};
globalThis.PDFLib = require(path.join(ROOT, 'web/vendor/pdf-lib.min.js'));
for (const f of ['web/js/core.js', 'web/js/engine-pdf.js']) eval(fs.readFileSync(path.join(ROOT, f), 'utf8'));

const SRC = 'tests/area/圈区域.pdf';
const OUT = path.join(ROOT, 'tests', 'area', 'out');
/* 夹具里圈的就是这一块（显示坐标：原点左上角、y 向下、单位 pt） */
const AREA = { x: 60, y: 60, w: 300, h: 120 };

function read(rel) { return new Uint8Array(fs.readFileSync(path.join(ROOT, rel))); }

/* 一次作业：跑引擎、落盘、把「诚实计数器」整份收成一行 */
async function job(name, src, areas, opts) {
  const t0 = Date.now();
  const r = await PT.pdf.redact(read(src), Object.assign({ areas: areas }, opts || {}));
  if (r.bytes) {
    fs.mkdirSync(OUT, { recursive: true });
    fs.writeFileSync(path.join(OUT, name), Buffer.from(r.bytes));
  }
  const a = r.area;
  return {
    job: name, src: src, ms: Date.now() - t0,
    rects: a.rects, runs: a.runs, codes: a.codes, blank: a.blank,
    noPos: a.noPos, vert: a.vert, imgIn: a.imgIn, fill: a.fill, fillBehind: a.fillBehind,
    noFill: a.noFill, badBox: a.badBox, approx: a.approx, blind: a.blind,
    left: a.left, leftNoPos: a.leftNoPos, imgCover: a.imgCover,
    perPage: a.pages.map(function (p) { return p.page + ':' + p.runs + '/' + p.codes; }).join(','),
    missed: a.missedPages.map(function (m) { return m.page + '=' + m.why; }).join(','),
    checked: a.left != null && (r.verify && r.verify.checked),
    removed: r.removed.map(function (x) { return x.page + ':' + x.count; }).join(','),
    skipped: r.skipped.length, unreadable: Object.keys(r.unreadable || {}).length,
    keywords: r.hitsTotal, pages: r.pages, bytes: !!r.bytes, outputBytes: r.outputBytes
  };
}

/* 每页都圈同一块（夹具 4 页各试一种情形，所以四页都得圈）。
   第 4 页改成盖白：那一块下面压着一张图片，只有填充真画下来了，MuPDF 数到的像素才可能是纯白；
   黑字被删完只剩空白纸的那种块，判不出「盖了」还是「没盖」，所以白要挑有底子的地方盖。*/
function allPages(n) {
  const list = [];
  for (let i = 1; i <= n; i++) list.push({ page: i, disp: AREA, color: i === 4 ? [1, 1, 1] : [0, 0, 0] });
  return list;
}

async function main() {
  const rows = [], must = [];

  // 1. 四页一起圈：正文 / 跨边界 / Form 里 / 转 90 度 / 图上压字，五种情形一次过
  rows.push(await job('全圈四页.pdf', SRC, allPages(4)));
  const 全 = rows[0];
  must.push(['四页各按实数报：2+1+1+1 条', 全.runs === 5 && 全.rects === 4, JSON.stringify([全.runs, 全.rects])]);
  must.push(['逐页分开记', 全.perPage === '1:2/28,2:1/14,3:1/13,4:1/14', 全.perPage]);
  must.push(['产物再扫一遍块里读不出该抹的了', 全.checked === true && 全.left === 0 && 全.leftNoPos === 0,
    JSON.stringify([全.checked, 全.left, 全.leftNoPos])]);
  must.push(['每块补一次填充', 全.fill === 4 && 全.noFill === 0 && 全.fillBehind === 0,
    JSON.stringify([全.fill, 全.noFill, 全.fillBehind])]);
  /* 页 4 的字与图重叠：图只是被盖住，像素还在文件里——这条必须说清楚，不能当成「删干净了」 */
  must.push(['块里的图片只算盖住、如实报数', 全.imgIn === 1 && 全.imgCover === 1, JSON.stringify([全.imgIn, 全.imgCover])]);
  /* 关键词得挑嵌入字体那条（页 2 的 Tahoma 带 /ToUnicode）；页 1 的未嵌入 Helvetica 关键词那一路根本读不出，
     只能靠圈块按位置删。*/
  /* 页 1 用没嵌入的 Helvetica（PDF 里没有 /Widths，按整 em 估），页 3 那条连字都读不出（没 /ToUnicode）：
     读不出字形的照样能按位置整条删（blind），但估宽、估位这两件事必须各报各的数 */
  must.push(['读不出对照表的按位置整条删', 全.blind === 4 && 全.approx > 0 && 全.noPos === 0,
    JSON.stringify([全.blind,全.approx,全.noPos])]);

  // 2. 只圈第 2 页（Form XObject 里的模板字）：摆放矩阵要乘进去，位置才算得对
  rows.push(await job('只圈模板页.pdf', SRC, [{ page: 2, disp: AREA, color: [0, 0, 0] }]));
  must.push(['模板里的字按位置删得掉', rows[1].runs === 1 && rows[1].codes === 14 && rows[1].left === 0,
    JSON.stringify([rows[1].runs, rows[1].codes, rows[1].left])]);

  // 3. 圈转了 90 度的那页：显示坐标 → 用户空间要按 /Rotate 换算
  rows.push(await job('只圈旋转页.pdf', SRC, [{ page: 3, disp: AREA, color: [0, 0, 0] }]));
  must.push(['转 90 度的页按显示坐标圈得准', rows[2].runs === 1 && rows[2].codes === 13 && rows[2].left === 0,
    JSON.stringify([rows[2].runs, rows[2].codes, rows[2].left])]);

  // 4. 圈外的一律不动：把块挪到只有框外字的右下角
  rows.push(await job('圈住空白.pdf', SRC, [{ page: 1, disp: { x: 60, y: 400, w: 200, h: 60 }, color: [0, 0, 0] }]));
  must.push(['块里没有字就一条不删', rows[3].runs === 0 && rows[3].codes === 0 && rows[3].left === 0,
    JSON.stringify([rows[3].runs, rows[3].codes, rows[3].left])]);

  // 5. 邻行不许被牵连：块右边界外 25pt 就是 MOBANAIWAI4477，早先让边太宽会一起抹掉
  rows.push(await job('卡着边界.pdf', SRC, [{ page: 2, disp: { x: 60, y: 60, w: 300, h: 120 }, color: [0, 0, 0] }]));
  must.push(['块外 25pt 的邻行不动', rows[4].runs === 1, rows[4].perPage]);

  // 6. 一页两个块
  rows.push(await job('一页两块.pdf', SRC, [
    { page: 1, disp: AREA, color: [0, 0, 0] },
    { page: 1, disp: { x: 60, y: 240, w: 120, h: 30 }, color: [1, 0, 0] }
  ]));
  must.push(['同页两块各自算各自抹', rows[5].rects === 2 && rows[5].runs === 3 && rows[5].fill === 2 && rows[5].left === 0,
    JSON.stringify([rows[5].rects, rows[5].runs, rows[5].fill, rows[5].left])]);

  // 7. 页码超范围 / 不在勾选页范围：要一条条说清楚，不能默默少抹
  rows.push(await job('页号超了.pdf', SRC, [{ page: 9, disp: AREA, color: [0, 0, 0] }]));
  must.push(['圈在不存在的页要留痕', rows[6].runs === 0 && /9=/.test(rows[6].missed), rows[6].missed]);
  rows.push(await job('没勾这页.pdf', SRC, [{ page: 3, disp: AREA, color: [0, 0, 0] }], { pages: ['1'] }));
  must.push(['圈在没勾的页要留痕', rows[7].runs === 0 && /3=/.test(rows[7].missed), rows[7].missed]);

  // 8. 关键词那一路一个字节都不受影响：不带 areas 时 area 计数必须全 0
  rows.push(await job('纯关键词.pdf', SRC, null, { keywords: ['MOBANZHONG4455'] }));
  must.push(['只给关键词时区域计数全 0', rows[8].rects === 0 && rows[8].runs === 0 && rows[8].fill === 0 && rows[8].keywords === 1,
    JSON.stringify([rows[8].rects, rows[8].runs, rows[8].fill, rows[8].keywords])]);

  // 9. 两路混用：各自报数，关键词的自查数不能被区域盖掉
  rows.push(await job('又圈又删词.pdf', SRC, allPages(4), { keywords: ['MOBANZHONG4455'] }));
  const 混 = rows[9];
  must.push(['混用时两路各自报数', 混.runs === 5 && 混.rects === 4 && 混.keywords === 1 && 混.left === 0,
    JSON.stringify([混.runs, 混.rects, 混.keywords, 混.left, 混.perPage])]);

  // 10. 干跑：只报数不落盘
  rows.push(await job('干跑不落盘.pdf', SRC, allPages(4), { dryRun: true }));
  must.push(['干跑不落盘也报数', rows[10].bytes === false && rows[10].runs === 5, JSON.stringify([rows[10].bytes, rows[10].runs])]);

  // 11. 非法的圈：缺页号 / 宽或高为 0 → 直接不收，不算进 rects
  rows.push(await job('收不了的圈.pdf', SRC, [
    { disp: AREA, color: [0, 0, 0] },
    { page: 1, disp: { x: 60, y: 60, w: 0, h: 120 }, color: [0, 0, 0] },
    { page: 1, disp: AREA, color: [0, 0, 0] }
  ]));
  must.push(['缺页号与零宽的圈不收', rows[11].rects === 1 && rows[11].runs === 2 && rows[11].badBox === 0,
    JSON.stringify([rows[11].rects, rows[11].runs, rows[11].badBox])]);

  // 12. 既不填词也不圈块 → 必抛
  try { await PT.pdf.redact(read(SRC), {}); must.push(['空清单必抛', false, '没抛']); }
  catch (e) { must.push(['空清单必抛', /要先填上/.test(e.message), e.message]); }

  const wrote = rows.filter(r => r.job.endsWith('.pdf') && r.bytes);
  must.push(['产物页数不变', wrote.every(r => r.pages === 4), wrote.map(r => r.job + '=' + r.pages).join(','),]);
  must.push(['没有一页被当成读不懂跳过', wrote.every(r => r.skipped === 0), wrote.map(r => r.job + '=' + r.skipped).join(',')]);

  fs.writeFileSync(path.join(ROOT, 'tests', 'area-report.json'),
    JSON.stringify({ rows: rows, must: must.map(m => ({ name: m[0], ok: !!m[1], got: m[2] })) }, null, 2), 'utf8');
  const fails = must.filter(m => !m[1]);
  console.log('AREA ' + JSON.stringify({
    ok: fails.length === 0,
    jobs: rows.map(r => r.job + ':' + r.runs + '/' + r.codes),
    must: must.length, failed: fails.map(m => m[0] + '=' + JSON.stringify(m[2])),
    ms: rows.reduce((a, b) => a + (b.ms || 0), 0)
  }));
  if (fails.length) process.exitCode = 1;
}

main().catch(e => { console.log('AREA ' + JSON.stringify({ ok: false, error: String(e && e.stack || e) })); process.exitCode = 1; });
