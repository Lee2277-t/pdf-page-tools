/* 体检分级探针：对健康件 + 8 个损坏样本跑 PT.crypt.check，看档位和结论对不对。 */
const fs = require('fs');
const path = require('path');
const ROOT = path.resolve(__dirname, '..');

globalThis.PT = {};
for (const f of ['web/js/core.js', 'web/js/pdf-crypt.js']) {
  eval(fs.readFileSync(path.join(ROOT, f), 'utf8'));
}
const PT = globalThis.PT;

function u8(p) { return new Uint8Array(fs.readFileSync(p)); }

async function main() {
  const dir = path.join(ROOT, 'tests', 'damaged');
  const fx = path.join(ROOT, 'fixtures');
  const files = fs.readdirSync(fx).filter(n => n.endsWith('.pdf') && !n.startsWith('~$')).sort()
    .map(n => path.join(fx, n))
    .concat(fs.readdirSync(dir).filter(n => n.endsWith('.pdf')).sort().map(n => path.join(dir, n)));

  const rows = [];
  for (const p of files) {
    const name = path.basename(p);
    let rep;
    try {
      rep = await PT.crypt.check(u8(p));
    } catch (e) {
      rep = { level: '抛异常', err: String(e && e.message || e).slice(0, 90) };
    }
    const row = {
      file: name,
      level: rep.level,
      ok: rep.ok,
      pages: rep.pages,
      objects: rep.objects,
      enc: rep.encrypted,
      repair: rep.repair ? (rep.repair.possible ? `可修/${rep.repair.objects}对象/${rep.repair.pages}页/${rep.repair.flatPages ? '合成页树' : '原页树'}` : '不可修') : '-',
      errors: (rep.errors || []).map(x => x.code).join(','),
      warns: (rep.warnings || []).map(x => x.code).join(','),
      ms: rep.ms
    };
    rows.push(row);
    console.log(JSON.stringify(row));
    if ((rep.errors || []).length) console.log('   E: ' + rep.errors.map(x => x.msg).join(' | ').slice(0, 160));
    if ((rep.warnings || []).length) console.log('   W: ' + rep.warnings.map(x => x.msg).join(' | ').slice(0, 160));
    if ((rep.notes || []).length) console.log('   N: ' + rep.notes.map(x => x.msg).join(' | ').slice(0, 160));
  }
  fs.writeFileSync(path.join(ROOT, 'tests', 'check-report.json'), JSON.stringify(rows, null, 1));
  const threw = rows.filter(r => r.level === '抛异常').length;
  console.log(`合计 ${rows.length} 份，抛异常 ${threw} 份`);
  process.exit(threw ? 1 : 0);
}

main().catch(e => { console.log('FATAL', e); process.exit(1); });
