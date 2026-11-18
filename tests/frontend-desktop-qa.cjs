/* Verify the extracted release, not the development entrypoint. */
const fs = require('fs');
const path = require('path');
const { _electron } = require(path.join(path.dirname(process.env.CODEX_MCP_NODE_PATH), 'node_modules/playwright'));
(async () => {
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const app = await _electron.launch({
    executablePath: path.join(__dirname, 'distribution-portable/PDFPageTools/PDFPageTools.exe'),
    args: ['--user-data-dir=' + fs.mkdtempSync(path.join(require('os').tmpdir(), 'pdf-frontend-'))], env
  });
  try {
    const page = await app.firstWindow();
    await page.waitForFunction(() => window.__PT_APP__ && window.PTNative);
    const result = await page.evaluate(() => ({
      desktop: document.querySelector('#formTag').textContent,
      platform: window.PTNative.platform,
      title: document.querySelector('.workspace-intro h2').textContent,
      clearDisabled: document.querySelector('#btnClear').disabled
    }));
    result.ok = result.platform === 'win32' && result.desktop.includes('桌面版') && result.clearDisabled && result.title.includes('拆分');
    await page.screenshot({ path: path.join(__dirname, 'frontend-qa/after/06-windows-portable.png') });
    fs.writeFileSync(path.join(__dirname, 'frontend-qa/after/desktop-report.json'), JSON.stringify(result, null, 2));
    console.log('DESKTOP_QA ' + JSON.stringify(result));
    if (!result.ok) process.exitCode = 1;
  } finally { await app.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
