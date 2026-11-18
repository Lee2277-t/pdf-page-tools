/* Real-browser UI checks; use --before to save measurements before redesign. */
const fs = require('fs');
const path = require('path');
const http = require('http');
const { chromium } = require(path.join(path.dirname(process.env.CODEX_MCP_NODE_PATH), 'node_modules/playwright'));
const root = path.resolve(__dirname, '..');
const before = process.argv.includes('--before');
const phase = before ? 'before' : 'after';
const out = path.join(__dirname, 'frontend-qa', phase);
fs.mkdirSync(out, { recursive: true });
(async () => {
  const server = http.createServer((req, res) => {
    const folder = path.join(root, 'release/web');
    const file = path.resolve(folder, '.' + decodeURIComponent(new URL(req.url, 'http://localhost').pathname === '/' ? '/index.html' : new URL(req.url, 'http://localhost').pathname));
    if (!file.startsWith(folder + path.sep)) { res.writeHead(403).end(); return; }
    fs.readFile(file, (error, data) => {
      if (error) { res.writeHead(404).end(); return; }
      const type = { '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript', '.json': 'application/json' }[path.extname(file)];
      res.setHeader('Content-Type', type || 'application/octet-stream'); res.end(data);
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = 'http://127.0.0.1:' + server.address().port;
  const browser = await chromium.launch({ channel: 'msedge', headless: true });
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 }, deviceScaleFactor: 1 });
  const errors = [], checks = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', msg => { if (msg.type() === 'error') errors.push(msg.text()); });
  const check = (name, ok, detail) => checks.push({ name, ok: !!ok, detail });
  const shot = async name => page.screenshot({ path: path.join(out, name + '.png') });
  try {
    await page.goto(url + '/index.html');
    await page.locator('#btnPick').focus();
    await shot('01-empty-desktop');
    const focus = await page.locator('#btnPick').evaluate(el => getComputedStyle(el).outlineStyle);
    check('Keyboard focus visible', focus !== 'none', focus);
    check('Empty state disables clear', await page.locator('#btnClear').isDisabled());
    await page.locator('#fileInput').setInputFiles({ name: '审计证据汇编_长中文文件名排版检查_'.repeat(6) + '.pdf', mimeType: 'application/pdf', buffer: fs.readFileSync(path.join(root, 'fixtures/审计证据汇编.pdf')) });
    await page.waitForFunction(() => window.__PT_APP__?.state.files[0]?.info?.count === 26);
    check('File count updates', await page.locator('#fileCount').textContent() === '1');
    await page.evaluate(() => window.scrollTo(0, 0));
    await shot('02-workbench-top-desktop');
    await page.locator('#workbench').scrollIntoViewIfNeeded();
    await shot('02-split-desktop');
    for (const tab of ['arrange', 'merge', 'compress', 'diff', 'split']) {
      await page.locator('[data-tab="' + tab + '"]').click();
      check('Panel ' + tab, await page.locator('[data-panel="' + tab + '"]').isVisible());
      check('Selected tab ' + tab, await page.locator('[data-tab="' + tab + '"]').getAttribute('aria-pressed') === 'true');
    }
    await page.locator('#chkAllSame').check();
    for (const width of [320, 390, 768]) {
      await page.setViewportSize({ width, height: 844 });
      await page.locator('#workbench').scrollIntoViewIfNeeded();
      const layout = await page.evaluate(() => ({ width: document.documentElement.clientWidth, scroll: document.documentElement.scrollWidth }));
      check('No horizontal overflow ' + width, layout.scroll <= layout.width + 1, layout);
      await shot('03-workbench-' + width);
      await page.evaluate(() => window.scrollTo(0, 0));
      await shot('03-workbench-top-' + width);
    }
    await page.setViewportSize({ width: 1440, height: 1000 });
    await page.locator('#btnHelp').click();
    check('Help opens', await page.locator('#helpBox').evaluate(el => el.open));
    await page.locator('#btnClear').click();
    check('Clear returns to empty state', await page.locator('#filesEmpty').isVisible() && !(await page.locator('#workbench').isVisible()));
    check('Clear resets count and button', await page.locator('#fileCount').textContent() === '0' && await page.locator('#btnClear').isDisabled());
    await page.goto(url + '/downloads.html');
    await shot('04-downloads-desktop');
    await page.setViewportSize({ width: 390, height: 844 });
    const downloadLayout = await page.evaluate(() => ({ width: document.documentElement.clientWidth, scroll: document.documentElement.scrollWidth }));
    check('Downloads narrow screen', downloadLayout.scroll <= downloadLayout.width + 1, downloadLayout);
    await shot('05-downloads-mobile');
    await page.emulateMedia({ reducedMotion: 'reduce' });
    check('Reduced-motion styles', await page.locator('.download-link').first().evaluate(el => {
      const style = getComputedStyle(el);
      return style.transitionDuration === '0s' && style.animationName === 'none';
    }));
    check('No browser errors', errors.length === 0, errors);
  } catch (error) {
    check('Complete browser flow', false, error.stack);
  } finally {
    await browser.close();
    server.close();
    const report = { phase, ok: checks.length > 0 && checks.every(c => c.ok), checks, errors };
    fs.writeFileSync(path.join(out, 'report.json'), JSON.stringify(report, null, 2));
    console.log('FRONTEND_QA ' + JSON.stringify(report));
    if (!before && !report.ok) process.exitCode = 1;
  }
})();
