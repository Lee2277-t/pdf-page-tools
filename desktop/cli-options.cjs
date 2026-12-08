/* 命令行参数：帮助、解析与选项校验；不读取文件、不调用 PDF 引擎。 */
'use strict';

const HELP = [
  '分页拆分工具 · 命令行版',
  '把界面里的体检 / 拆分 / 整理 / 合并 / 拼图 / 两版对比做成一条命令，可批量处理整个目录。',
  '',
  '跑法：命令行版.bat <命令> <文件或目录...> [选项]',
  '      ELECTRON_RUN_AS_NODE=1 desktop\\runtime\\electron.exe desktop\\cli.cjs <命令> ...',
  '',
  '命令',
  '  check    结构体检（只读）：坏在哪、能不能修',
  '  split    拆分：--pages "1-3;5" / --each / --every 2 / --by-size 5 / --by-bookmark [--level 2] / --keyword "INVOICE,CONTRACT" [--manifest PATH]',
  '  arrange  按给定顺序重排：--order "3,1,2"',
  '  merge    合成一份：按输入顺序（目录会展开）',
  '  nup      多页拼一张：--rows 2 --cols 2 [--booklet] [--uniform] [--pages "1-6"]',
  '  diff     比较两版（只读）：逐页文字 / 版式 / 图数 / 批注 + 元数据 / 书签 / 表单',
  '  attachments  内嵌附件：默认只列清单；--out DIR 解出来；--remove "名字" / --remove-all 删掉后另存',
  '  pagenum  加页码（真文字）：--format "{n}/{total}" --position bc --size 10 --start 1 [--no-labels]',
  '  rotate   转方向（只改 /Rotate，正文不动）：--angle 90|180|270 [--mode add|set] [--pages "1-3"]',
  '  flatten  压平表单（把已填的值烘进纸面、删掉控件）：签过名 / 带 XFA / 待重绘的件会拒绝',
  '  form     表单字段：默认只读列清单；--set "字段=值" 填好后另存',
  '  searchable  扫描件 OCR 后写不可见文字层（可搜索 PDF）：--out DIR --dpi 200 [--pages "1-5"] [--font PATH] [--auto|--ocr-json FILE]',
  '              --vendor DIR 可指定 --auto 用的 light-ocr 运行时',
  '',
  '通用选项',
  '  --out DIR        输出目录（check / diff 不用；attachments 不给就只列清单，删附件时必须给）',
  '  --force          产物已存在时覆盖（默认拒绝，怕手滑）',
  '  --password PW    带打开密码的 PDF',
  '  --password-b PW  diff 的第二份文件的密码（不填就沿用 --password）',
  '  --report FILE    另写一份机器可读的报告 JSON',
  '  --manifest PATH  split：拆分清单（默认 <输出目录>/manifest.json；批量时给目录，按来源分文件写）',
  '  --quiet          只留最后一行结果',
  '  --json           直接打印完整报告',
  '  --dry-run        只算产物名 / 页数 / 体积，一个文件都不写',
  '  --remove LIST    attachments：按名字删（英文逗号分隔多个；不分大小写，原名 / 安全名都认）',
  '  --remove-all     attachments：删掉全部内嵌附件（和 --remove 二选一）',
  '  --set "字段=值"  form：要填的字段（可以写多次；勾选框填 是 / 否，下拉填选项名）',
  '  --drop-xfa       form：填值时顺带删掉 XFA 副本',
  '  --strict         check 连警告也算失败；diff 两份不一样时退 1',
  '  --help           看这份说明',
  '',
  'split / nup 的页码沿用界面的那套写法（和 qpdf 一致）：',
  '  3 / 1-5 / 7-3 / z / r2 / 5- / -3 / x3 / 1-20:odd；分号 = 另存一份',
  '',
  'split --keyword 按文字层找页：命中页各成一份、其余页合成一份；两边都去掉空白再比，',
  '区分大小写。纯扫描件请先用 searchable 加文字层，也可用桌面版的「按关键词拆」。',
  '',
  '只处理 PDF。损坏件先自动修结构，加密件用 --password 解锁后再动手。'
].join('\n');

const COMMANDS = { check: 1, split: 1, arrange: 1, merge: 1, nup: 1, diff: 1, attachments: 1, pagenum: 1, rotate: 1, flatten: 1, form: 1, searchable: 1 };

const VALUE_OPTS = {
  '--out': 'out', '--report': 'report', '--password': 'password', '--password-b': 'passwordB',
  '--manifest': 'manifest',
  '--pages': 'pages',
  '--every': 'every', '--by-size': 'bySize', '--order': 'order', '--rows': 'rows',
  '--cols': 'cols', '--sheet': 'sheet', '--orient': 'orient', '--margin': 'margin',
  '--gap': 'gap', '--name': 'name', '--bookmark': 'bookmark',
  '--format': 'format', '--position': 'position', '--size': 'size', '--start': 'start',
  '--angle': 'angle', '--mode': 'mode', '--level': 'level',
  '--remove': 'remove', '--keyword': 'keyword', '--set': 'set',
  '--dpi': 'dpi', '--font': 'font', '--vendor': 'vendor', '--ocr-json': 'ocrJson'
};
const FLAG_OPTS = {
  '--force': 'force', '--quiet': 'quiet', '--json': 'json', '--each': 'each',
  '--booklet': 'booklet', '--uniform': 'uniform', '--no-annots': 'noAnnots',
  '--no-flat': 'noFlat', '--no-outline': 'noOutline', '--outline-source': 'outlineSource',
  '--page-num': 'pageNum', '--border': 'border', '--dry-run': 'dryRun', '--strict': 'strict',
  '--no-labels': 'noLabels', '--remove-all': 'removeAll', '--by-bookmark': 'byBookmark',
  '--drop-xfa': 'dropXfa', '--auto': 'auto',
  '--help': 'help', '-h': 'help'
};

function usageError(msg) {
  const e = new Error(msg);
  e.exitCode = 2;
  throw e;
}

function parseArgs(argv) {
  const o = { inputs: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') { o.inputs = o.inputs.concat(argv.slice(i + 1)); break; }
    if (a.charAt(0) !== '-') { o.inputs.push(a); continue; }
    let key = a, val = null;
    const eq = a.indexOf('=');
    if (eq > 0) { key = a.slice(0, eq); val = a.slice(eq + 1); }
    if (VALUE_OPTS[key]) {
      if (val == null) {
        if (i + 1 >= argv.length) usageError('选项 ' + key + ' 后面要跟一个值');
        val = argv[++i];
      }
      /* --set 是「可以写多次」的选项：攒成数组，别让后一次把前一次覆盖掉 */
      if (VALUE_OPTS[key] === 'set') o.set = (o.set || []).concat(val);
      else o[VALUE_OPTS[key]] = val;
    } else if (FLAG_OPTS[key]) {
      if (val != null) usageError('选项 ' + key + ' 不带值');
      o[FLAG_OPTS[key]] = true;
    } else {
      usageError('不认识的选项：' + key + '（用 --help 看用法）');
    }
  }
  return o;
}

/* 每个选项只在自己的命令上有意义；用错了当场拦下，别让「--name 被悄悄忽略」这种事发生 */
const OPT_OWNER = {
  pages: ['split', 'nup', 'pagenum', 'rotate', 'searchable'], each: ['split'], every: ['split'], bySize: ['split'],
  byBookmark: ['split'], level: ['split'], keyword: ['split'], manifest: ['split'],
  order: ['arrange', 'nup'], rows: ['nup'], cols: ['nup'], sheet: ['nup'], orient: ['nup'],
  margin: ['nup', 'pagenum'], gap: ['nup'], booklet: ['nup'], uniform: ['nup'], noAnnots: ['nup'],
  noFlat: ['nup'], noOutline: ['nup'], outlineSource: ['nup'], pageNum: ['nup'], border: ['nup'],
  name: ['merge'], bookmark: ['merge'], strict: ['check', 'diff'], passwordB: ['diff'],
  format: ['pagenum'], position: ['pagenum'], size: ['pagenum'], start: ['pagenum'], noLabels: ['pagenum'],
  angle: ['rotate'], mode: ['rotate'],
  remove: ['attachments'], removeAll: ['attachments'],
  set: ['form'], dropXfa: ['form'],
  dpi: ['searchable'], font: ['searchable'], vendor: ['searchable'], ocrJson: ['searchable'], auto: ['searchable'],
  force: ['split', 'arrange', 'merge', 'nup', 'attachments', 'pagenum', 'rotate', 'flatten', 'form', 'searchable'],
  dryRun: ['split', 'arrange', 'merge', 'nup', 'attachments', 'pagenum', 'rotate', 'flatten', 'form', 'searchable']
};
const OPT_FLAG = (function () {
  const m = {};
  for (const k in VALUE_OPTS) m[VALUE_OPTS[k]] = k;
  for (const k in FLAG_OPTS) m[FLAG_OPTS[k]] = k;
  return m;
})();

function checkOptionOwners(cmd, o) {
  for (const key in OPT_OWNER) {
    if (o[key] == null) continue;
    if (OPT_OWNER[key].indexOf(cmd) < 0) {
      const flag = (OPT_FLAG[key] || ('--' + key)).replace(/^--?/, '--');
      usageError(flag + ' 不能用在 ' + cmd + ' 上');
    }
  }
  if (cmd === 'searchable') {
    if (Boolean(o.auto) === (o.ocrJson != null)) usageError('searchable 必须从 --auto 和 --ocr-json 中选一个');
    o.dpi = o.dpi == null ? 200 : intOpt(o.dpi, '--dpi', 36, 600);
  }
  if (cmd === 'attachments' && o.out == null && (o.remove != null || o.removeAll)) {
    usageError('删附件要把结果写出来，得给 --out');
  }
  if (cmd === 'attachments' && o.remove != null && o.removeAll) {
    usageError('--remove 和 --remove-all 只能选一个');
  }
  if (cmd === 'attachments' && o.remove != null && !String(o.remove).trim()) {
    usageError('--remove 后面要跟至少一个附件名');
  }
  if (cmd === 'check' && o.out) usageError('check 是只读的，不需要 --out');
  if (cmd === 'diff' && o.out) usageError('diff 是只读比较，不需要 --out');
  if (cmd === 'attachments' && !o.out && o.force) usageError('attachments 没给 --out 时只列清单，--force 用不上');
  if (cmd === 'attachments' && !o.out && o.dryRun) usageError('attachments 没给 --out 时本来就一个文件都不写，--dry-run 用不上');
  if (cmd === 'form' && !o.set && o.out) usageError('form 只看字段清单时不需要 --out；要填值请用 --set "字段=值"');
  if (cmd === 'form' && !o.set && o.force) usageError('form 只看字段清单，--force 用不上');
  if (cmd === 'form' && !o.set && o.dryRun) usageError('form 只看字段清单，本来就一个文件都不写，--dry-run 用不上');
  if (cmd === 'form' && !o.set && o.dropXfa) usageError('--drop-xfa 只在填值时用得上（列清单时一个字节都不写）');
}

function intOpt(v, name, min, max) {
  const n = Number(v);
  if (!isFinite(n) || Math.round(n) !== n) usageError(name + ' 要填整数（现在是「' + v + '」）');
  if (n < min || n > max) usageError(name + ' 得在 ' + min + '～' + max + ' 之间（现在是 ' + n + '）');
  return n;
}
function numOpt(v, name, min, max) {
  const n = Number(v);
  if (!isFinite(n)) usageError(name + ' 要填数字（现在是「' + v + '」）');
  if (n < min || n > max) usageError(name + ' 得在 ' + min + '～' + max + ' 之间（现在是 ' + n + '）');
  return n;
}
function orientOpt(v) {
  if (v == null) return null;
  const s = String(v).toLowerCase();
  if (s === 'p' || s === 'portrait') return 'p';
  if (s === 'l' || s === 'landscape') return 'l';
  usageError('--orient 只能是 p（竖）或 l（横）');
}
function sheetOpt(v) {
  if (v == null) return null;
  const s = String(v).toLowerCase();
  if (['source', 'auto', 'a3', 'a4', 'a5', 'b4', 'letter', 'legal', 'tabloid'].indexOf(s) >= 0) return s;
  const m = /^(\d+(?:\.\d+)?)\s*[x×*]\s*(\d+(?:\.\d+)?)$/.exec(s);
  if (m) {
    const w = Number(m[1]), h = Number(m[2]);
    if (w < 8 || h < 8) usageError('纸的宽高（磅）得是 8 以上的数');
    return [w, h];
  }
  usageError('不认识的纸型：' + v + '（A3 / A4 / A5 / B4 / Letter / Legal / Tabloid / source，或 420x595 这样填磅）');
}

module.exports = { HELP, COMMANDS, usageError, parseArgs, checkOptionOwners, intOpt, numOpt, orientOpt, sheetOpt };
