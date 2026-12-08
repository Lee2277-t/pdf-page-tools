/* Real HTTP/browser release check. Run with Electron, not its Node mode. */
const { app, BrowserWindow } = require('electron');
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const os = require('os');
const ROOT = path.resolve(__dirname, '..');
const WEB = path.join(ROOT, 'release', 'web');
const requests = [], errors = [];
const checks = [];
app.setPath('userData', fs.mkdtempSync(path.join(os.tmpdir(), 'pt-distribution-')));
const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json' };
const server = http.createServer((req, res) => {
  requests.push({ method: req.method, url: req.url });
  const target = path.resolve(WEB, '.' + decodeURIComponent(new URL(req.url, 'http://localhost').pathname));
  if (!target.startsWith(WEB + path.sep)) { res.writeHead(403).end(); return; }
  fs.readFile(target, (err, data) => {
    if (err) { res.writeHead(404).end(); return; }
    res.setHeader('Content-Type', types[path.extname(target)] || 'application/octet-stream');
    res.end(data);
  });
});
app.disableHardwareAcceleration();
app.whenReady().then(async () => {
  let win;
  try {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const origin = 'http://127.0.0.1:' + server.address().port;
    win = new BrowserWindow({ show: false, width: 1400, height: 1000,
      webPreferences: { contextIsolation: true, nodeIntegration: false } });
    win.webContents.on('console-message', (_event, level, msg) => {
      if (level >= 3) errors.push(msg);
    });
    await win.loadURL(origin + '/index.html');
    const pdfPath = path.join(ROOT, 'fixtures', '审计证据汇编.pdf');
    const bytes = fs.readFileSync(pdfPath);
    const digest = crypto.createHash('sha256').update(bytes).digest('hex');
    const result = await win.webContents.executeJavaScript(`(async () => {
      const bytes = Uint8Array.from(atob(${JSON.stringify(bytes.toString('base64'))}), c => c.charCodeAt(0));
      await __PT_APP__.addFiles([new File([bytes], 'test.pdf')]);
      const entry = __PT_APP__.state.files[0], outputs = [], pdfs = [];
      PT.io.nativeWriter = async (name, data) => {
        outputs.push({name, data});
        if (/\.pdf$/i.test(name)) pdfs.push({name, data});
      };
      document.querySelector('#chkOpen').checked = false;
      document.querySelector('#mode').value = 'every_one';
      document.querySelector('#mode').dispatchEvent(new Event('change'));
      await __PT_APP__.runSplit(entry, document.querySelector('#nameTpl').value, 2);
      let pages = 0;
      for (const out of pdfs) pages += (await PT.pdf.load(out.data)).getPageCount();
      return { sourcePages: entry.info.count, outputs: pdfs.length,
        manifest: outputs.filter(o => /manifest\.json$/i.test(o.name)).length, pages,
        tag: document.querySelector('#formTag').textContent,
        downloadVisible: !document.querySelector('#downloadApp').hidden,
        hasNative: !!window.PTNative };
    })()`);
    checks.push({ name: 'HTTP PDF split and readback', ok: result.outputs === result.sourcePages && result.pages === result.sourcePages, detail: result });
    checks.push({ name: 'Split manifest written next to outputs', ok: result.manifest === 1, detail: result });
    checks.push({ name: 'Online platform UI', ok: result.tag === '在线版 · 本地处理' && result.downloadVisible && !result.hasNative });
    checks.push({ name: 'Source unchanged', ok: crypto.createHash('sha256').update(fs.readFileSync(pdfPath)).digest('hex') === digest });
    fs.writeFileSync(path.join(ROOT, 'tests', 'distribution-online.png'), (await win.webContents.capturePage()).toPNG());
    await win.loadURL(origin + '/downloads.html');
    const download = await win.webContents.executeJavaScript(`(async () => {
      const link = document.querySelector('a[download]');
      const response = await fetch(link.href), html = await response.text();
      return {ok: response.ok, inline: html.includes('<meta name="pt-inline" content="1">'),
        sameOrigin: new URL(link.href).origin === location.origin};
    })()`);
    checks.push({ name: 'Offline HTML download', ok: download.ok && download.inline && download.sameOrigin });
    win.setContentSize(390, 844);
    const mobile = await win.webContents.executeJavaScript(`({width: document.documentElement.clientWidth, scroll: document.documentElement.scrollWidth})`);
    checks.push({ name: 'Downloads mobile width', ok: mobile.scroll <= mobile.width + 1, detail: mobile });
    fs.writeFileSync(path.join(ROOT, 'tests', 'distribution-downloads.png'), (await win.webContents.capturePage()).toPNG());
    checks.push({ name: 'Documents not uploaded', ok: requests.every(r => r.method === 'GET') });
    checks.push({ name: 'No browser errors', ok: errors.length === 0, detail: errors });
  } catch (error) {
    checks.push({ name: 'Browser release flow', ok: false, error: String(error.stack || error) });
  } finally {
    const report = { ok: checks.length > 0 && checks.every(c => c.ok), checks, requests };
    fs.writeFileSync(path.join(ROOT, 'tests', 'distribution-report.json'), JSON.stringify(report, null, 2));
    console.log('DISTRIBUTION ' + JSON.stringify(report));
    if (win) win.destroy();
    server.close();
    app.exit(report.ok ? 0 : 1);
  }
});
