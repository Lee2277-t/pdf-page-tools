const { app, BrowserWindow, dialog, ipcMain, protocol, net, shell, session } = require('electron');
const path = require('path');
const fs = require('fs/promises');
const os = require('os');
const { spawn } = require('child_process');
const { pathToFileURL } = require('url');
const lightOcr = require('./light-ocr-bridge.cjs');
const { findCjkFont } = require('./fonts.cjs');

// 可选的本机 OCR 引擎（light-ocr / PP-OCRv6）。没有 vendor 运行时就用 ocr.ps1 兜底。
lightOcr.init({ app });

protocol.registerSchemesAsPrivileged([{
  scheme: 'pt',
  privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true }
}]);

let win = null;
let baseDir = '';

function safeJoin(base, rel) {
  const root = path.resolve(base);
  const target = path.resolve(root, rel);
  if (target !== root && !target.startsWith(root + path.sep)) throw new Error('输出路径越界');
  return target;
}

async function createWindow() {
  win = new BrowserWindow({
    width: 1500,
    height: 1000,
    minWidth: 1080,
    minHeight: 700,
    backgroundColor: '#0f1420',
    autoHideMenuBar: true,
    title: '分页拆分工具',
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      spellcheck: false
    }
  });

  await win.loadURL('pt://app/index.html');
  win.on('closed', () => { win = null; });

  const shot = process.env.PT_SHOT;
  if (shot) {
    try {
      // 窗口被别的应用完全挡住时 Chromium 会停止绘制，capturePage 会抛 UnknownVizError
      win.show();
      win.moveTop();
      win.focus();
      let img = null;
      for (let i = 0; i < 8 && !img; i++) {
        await new Promise(r => setTimeout(r, 700));
        try { img = await win.capturePage(); } catch (_) { /* 还没到前台，再试 */ }
      }
      if (!img) throw new Error('窗口取不到画面（可能被别的应用压在下面）');
      await fs.writeFile(path.resolve(shot), img.toPNG());
      console.log('SHOT ' + path.resolve(shot));
    } catch (e) {
      console.error('SHOT FAILED ' + (e && e.message || e));
    } finally {
      app.quit();
    }
  }
}

app.whenReady().then(async () => {
  protocol.handle('pt', (req) => {
    try {
      const u = new URL(req.url);
      const rel = decodeURIComponent(u.pathname).replace(/^\/+/, '');
      const webRoot = path.resolve(__dirname, '..', 'web');
      const file = path.resolve(webRoot, rel || 'index.html');
      if (file !== webRoot && !file.startsWith(webRoot + path.sep)) {
        return new Response('forbidden', { status: 403 });
      }
      return net.fetch(pathToFileURL(file).toString());
    } catch (e) {
      return new Response('not found', { status: 404 });
    }
  });

  // 网页里点下载（单文件 / ZIP）时弹系统保存框，而不是静默丢进下载目录
  session.defaultSession.on('will-download', async (e, item) => {
    const r = await dialog.showSaveDialog(win, {
      title: '保存文件',
      defaultPath: path.join(app.getPath('downloads'), item.getFilename())
    });
    if (r.canceled || !r.filePath) item.cancel();
    else item.setSavePath(r.filePath);
  });

  ipcMain.handle('pick-directory', async () => {
    const r = await dialog.showOpenDialog(win, {
      title: '选择输出文件夹',
      properties: ['openDirectory', 'createDirectory']
    });
    if (r.canceled || !r.filePaths.length) return '';
    baseDir = r.filePaths[0];
    return baseDir;
  });

  ipcMain.handle('write-file', async (e, rel, data) => {
    if (!baseDir) throw new Error('还没有选择输出文件夹');
    const target = safeJoin(baseDir, String(rel));
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, Buffer.from(data));
    return target;
  });

  ipcMain.handle('open-path', async (e, p) => {
    const target = p && p !== 'undefined' ? p : baseDir;
    if (!target) return '';
    return await shell.openPath(target);
  });

  ipcMain.handle('save-as', async (e, name, data) => {
    const r = await dialog.showSaveDialog(win, {
      title: '保存文件',
      defaultPath: path.join(app.getPath('downloads'), name || 'output.bin')
    });
    if (r.canceled || !r.filePath) return '';
    await fs.writeFile(r.filePath, Buffer.from(data));
    return r.filePath;
  });

  /* ---------- Word 精确按页（本地 Word COM） ---------- */

  const stagedDirs = new Set();

  ipcMain.handle('stage-temp-file', async (e, name, data) => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pt-word-'));
    const safe = path.basename(String(name || 'input.docx')).replace(/[\\/:*?"<>|]/g, '_');
    const file = path.join(dir, safe);
    await fs.writeFile(file, Buffer.from(data));
    stagedDirs.add(dir);
    return { path: file, dir };
  });

  function runPsScript(script, args, timeoutMs) {
    if (process.platform !== 'win32') {
      throw new Error('Word 精确分页与本机 OCR 仅支持 Windows；其他功能可正常使用');
    }
    const scriptDir = app.isPackaged ? path.join(process.resourcesPath, 'native') : __dirname;
    return new Promise((resolve) => {
      const ps = spawn('powershell.exe', [
        '-NoProfile', '-ExecutionPolicy', 'Bypass',
        '-File', path.join(scriptDir, script)
      ].concat(args), { windowsHide: true });
      let out = '', err = '', timedOut = false;
      ps.stdout.on('data', d => { out += d.toString('utf8'); });
      ps.stderr.on('data', d => { err += d.toString('utf8'); });
      // 脚本可能卡在系统对话框上；连子进程一起杀掉，绝不让界面无限等待
      const timer = setTimeout(() => {
        timedOut = true;
        try { spawn('taskkill', ['/PID', String(ps.pid), '/T', '/F'], { windowsHide: true }); } catch (e) {}
      }, timeoutMs || 180000);
      ps.on('error', e => { clearTimeout(timer); resolve({ code: -1, out: '', err: e.message, timedOut }); });
      ps.on('close', code => {
        clearTimeout(timer);
        resolve({ code, out, err, timedOut });
      });
    });
  }

  function runWordScript(args, timeoutMs) {
    return runPsScript('word_exact.ps1', args, timeoutMs);
  }

  ipcMain.handle('word-exact-split', async (e, opts) => {
    opts = opts || {};
    const input = String(opts.path || '');
    if (!input) throw new Error('缺少要处理的 Word 文件');
    const work = await fs.mkdtemp(path.join(os.tmpdir(), 'pt-word-out-'));
    const outDir = path.join(work, 'out');
    await fs.mkdir(outDir, { recursive: true });
    const args = ['-InputPath', input, '-WorkDir', outDir];
    if (opts.from) args.push('-StartPage', String(opts.from));
    if (opts.to) args.push('-EndPage', String(opts.to));
    if (opts.maxPages) args.push('-MaxPages', String(opts.maxPages));
    const r = await runWordScript(args, opts.timeout);
    let res = null;
    const lines = String(r.out || '').trim().split(/\r?\n/).filter(Boolean);
    for (let i = lines.length - 1; i >= 0 && !res; i--) {
      try {
        const j = JSON.parse(lines[i]);
        if (j && typeof j.ok === 'boolean') res = j;
      } catch (_) {}
    }
    if (!res) {
      let detail = '';
      try { detail = await fs.readFile(path.join(outDir, 'steps.log'), 'utf8'); } catch (_) {}
      await fs.rm(work, { recursive: true, force: true }).catch(() => {});
      if (r.timedOut) {
        throw new Error('Word 等了 3 分钟还没有反应，已自动停下。请看看 Word 里是不是弹了对话框（比如激活、登录），关掉后再试一次。');
      }
      const why = (r.err || r.out || '').trim().slice(0, 300);
      if (process.env.PT_WORD_DEBUG && detail) console.log('WORDSTEPS\n' + detail);
      throw new Error('Word 处理失败：' + (why || '没有返回结果（可能没装 Word）'));
    }
    if (!res.ok) {
      await fs.rm(work, { recursive: true, force: true }).catch(() => {});
      throw new Error(res.error || 'Word 处理失败');
    }
    const files = [];
    for (const f of res.files || []) {
      files.push({ name: path.basename(f), data: await fs.readFile(f) });
    }
    // Word 可能还短暂占着临时文件，晚一点再清
    const inputDir = path.dirname(input);
    setTimeout(() => {
      fs.rm(work, { recursive: true, force: true }).catch(() => {});
      if (stagedDirs.has(inputDir)) {
        stagedDirs.delete(inputDir);
        fs.rm(inputDir, { recursive: true, force: true }).catch(() => {});
      }
    }, 3000);
    return { ok: true, pages: res.pages, files };
  });

  /* ---------- 扫描件 OCR（Windows 自带引擎，离线） ---------- */

  // 界面缓存检测结果。每次 IPC 重新查找，安装字体后才能在当前窗口刷新。
  ipcMain.handle('cjk-font', () => findCjkFont());

  // 有些机器的 %TEMP% 对桌面进程不可写（组策略 / 安全软件），退到 userData 下的临时目录。
  async function makeWorkDir(prefix) {
    try {
      return await fs.mkdtemp(path.join(os.tmpdir(), prefix));
    } catch (error) {
      const base = path.join(app.getPath('userData'), 'temp');
      await fs.mkdir(base, { recursive: true });
      return await fs.mkdtemp(path.join(base, prefix));
    }
  }

  ipcMain.handle('ocr-pdf', async (e, payload) => {
    if (process.platform !== 'win32') throw new Error('桌面版 PDF OCR 仅支持 Windows');
    if (!lightOcr.available()) throw new Error('缺少 light-ocr 运行时，请重新安装含 OCR 的桌面版或运行 scripts/setup-light-ocr-vendor.ps1');
    if (!(payload?.data instanceof Uint8Array) || !payload.data.length) throw new Error('请传入非空的 PDF 文件字节');
    const { data, dpi, pageRange } = payload;
    const work = await makeWorkDir('pt-ocr-pdf-');
    try {
      const file = path.join(work, 'scan.pdf');
      await fs.writeFile(file, data);
      return await lightOcr.recognizePdf(file, { dpi, pageRange }, (progress) => {
        if (!e.sender.isDestroyed()) e.sender.send('ocr-pdf-progress', progress);
      });
    } finally {
      await fs.rm(work, { recursive: true, force: true, maxRetries: 3 });
    }
  });

  ipcMain.handle('ocr-image', async (e, dataUrl) => {
    const m = /^data:image\/(png|jpeg);base64,([\s\S]+)$/i.exec(String(dataUrl || ''));
    if (!m) throw new Error('OCR 只接受 PNG 或 JPEG 图片');
    const work = await makeWorkDir('pt-ocr-');
    try {
      const img = path.join(work, m[1].toLowerCase() === 'jpeg' ? 'page.jpg' : 'page.png');
      await fs.writeFile(img, Buffer.from(m[2], 'base64'));
      // 优先用 light-ocr：中文明显比 Windows 自带引擎准，且不依赖系统语言包。
      if (lightOcr.available()) {
        try {
          const ocr = await lightOcr.recognize(img, 60000);
          return { text: ocr.text || '', lang: 'light-ocr', engine: 'light-ocr', lines: ocr.lines || [] };
        } catch (error) {
          console.warn('light-ocr 不可用，回退 Windows OCR：' + ((error && error.message) || error));
        }
      }
      const r = await runPsScript('ocr.ps1', ['-ImagePath', img], 60000);
      const lines = String(r.out || '').trim().split(/\r?\n/).filter(Boolean);
      let res = null;
      for (let i = lines.length - 1; i >= 0 && !res; i--) {
        try {
          const j = JSON.parse(lines[i]);
          if (j && typeof j.ok === 'boolean') res = j;
        } catch (_) {}
      }
      if (!res) {
        if (r.timedOut) throw new Error('OCR 超时了，这一页可能太复杂，可以稍后再试');
        throw new Error('本机 OCR 没有返回结果：' + ((r.err || r.out || '').trim().slice(0, 200) || '未知原因'));
      }
      if (!res.ok) throw new Error(res.error || '本机 OCR 识别失败');
      return { text: res.text || '', lang: res.lang || '' };
    } finally {
      fs.rm(work, { recursive: true, force: true }).catch(() => {});
    }
  });

  if (process.env.PT_TEST_DIR) baseDir = process.env.PT_TEST_DIR;

  await createWindow();

  if (process.env.PT_E2E === '1') {
    const rel = 'e2e/你好.txt';
    const js = `(async () => {
      const data = new TextEncoder().encode('桌面版写入正常');
      await window.PTNative.writeFile(${JSON.stringify(rel)}, data);
      return 'ok';
    })()`;
    const r = await win.webContents.executeJavaScript(js);
    let text = '';
    try { text = await fs.readFile(safeJoin(baseDir, rel), 'utf-8'); } catch (e) { text = 'ERR ' + e.message; }
    console.log('E2E ' + r + ' FILE=' + text);
    app.quit();
  }

  if (process.env.PT_WORD_TEST) {
    try {
      const buf = await fs.readFile(path.resolve(process.env.PT_WORD_TEST));
      const b64 = buf.toString('base64');
      const js = `(async () => {
        const bin = atob(${JSON.stringify(b64)});
        const u8 = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
        const staged = await window.PTNative.stageTempFile('验收资料.docx', u8);
        const r = await window.PTNative.wordSplit({ path: staged.path });
        return { ok: r.ok, pages: r.pages, count: r.files.length,
          names: r.files.map(f => f.name), sizes: r.files.map(f => f.data.length),
          heads: r.files.map(f => Array.from(f.data.slice(0, 4))) };
      })()`;
      const r = await win.webContents.executeJavaScript(js);
      console.log('WORDTEST ' + JSON.stringify(r));
    } catch (e) {
      console.log('WORDTEST ' + JSON.stringify({ ok: false, error: (e && e.message) || String(e) }));
    }
    app.quit();
  }

  // 回归用：扫描件 → 本机 OCR → 按关键词拆
  if (process.env.PT_OCR_TEST) {
    win.hide();
    await new Promise(r => setTimeout(r, 500));
    const watchdog = setTimeout(() => {
      console.log('OCRTEST ' + JSON.stringify({ ok: false, error: 'renderer timeout' }));
      app.quit();
    }, 120000);
    try {
      const js = `(async () => {
        const cv = document.createElement('canvas');
        cv.width = 1200; cv.height = 400;
        const ctx = cv.getContext('2d');
        ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, cv.width, cv.height);
        ctx.fillStyle = '#000'; ctx.font = '64px "Microsoft YaHei", sans-serif';
        ctx.fillText('审计证据 第1页 测试文字', 40, 220);

        const r = await window.PTNative.ocrImage(cv.toDataURL('image/png'));
        const prim = { text: r.text, lang: r.lang, hit: (r.text || '').replace(/\\s+/g, '').indexOf('审计证据') >= 0 };

        // 把这张图做成只有图片的扫描 PDF，走「按关键词拆」的 OCR 分支
        const blob = await new Promise(res => cv.toBlob(res, 'image/jpeg', 0.92));
        const jpg = new Uint8Array(await blob.arrayBuffer());
        const doc = await PDFLib.PDFDocument.create();
        const img = await doc.embedJpg(jpg);
        const pg = doc.addPage([img.width, img.height]);
        pg.drawImage(img, { x: 0, y: 0, width: img.width, height: img.height });
        const scanBytes = await doc.save();

        const A = window.__PT_APP__;
        document.querySelector('#btnClear').click();
        await A.addFiles([new File([scanBytes], '扫描件测试.pdf')]);
        await new Promise(z => setTimeout(z, 1500));
        A.switchTab('split');
        const mode = document.querySelector('#mode');
        mode.value = 'keyword'; mode.dispatchEvent(new Event('change'));
        document.querySelector('#optKeyword').value = '审计';
        document.querySelector('input[name=out][value=dir]').checked = true;
        document.querySelector('#chkOpen').checked = false;
        document.querySelector('#chkValidate').checked = false;

        const got = [];
        const orig = PT.io.nativeWriter;
        PT.io.nativeWriter = async (rel, data) => { got.push({ name: rel.split('/').pop(), data }); };
        let status = '';
        try {
          await A.run();
        } finally {
          PT.io.nativeWriter = orig;
          status = document.querySelector('#status').textContent;
        }
        let pages = 0;
        if (got.length) pages = (await PT.pdf.load(new Uint8Array(got[0].data))).getPageCount();
        return Object.assign(prim, { scanFiles: got.length, scanName: got.length ? got[0].name : '',
          scanPages: pages, status });
      })()`;
      const r = await win.webContents.executeJavaScript(js);
      clearTimeout(watchdog);
      console.log('OCRTEST ' + JSON.stringify(r));
    } catch (e) {
      clearTimeout(watchdog);
      console.log('OCRTEST ' + JSON.stringify({ ok: false, error: (e && e.message) || String(e) }));
    }
    app.quit();
  }

  if (process.env.PT_SEARCHABLE_TEST === '1') {
    win.hide();
    const fixtureDir = path.join(__dirname, '..', 'tests', 'searchable');
    const name = '扫描单栏.pdf';
    const watchdog = setTimeout(() => {
      console.log('SEARCHABLE_UI ' + JSON.stringify({ ok: false, error: '桌面 UI 回归超时' }));
      app.quit();
    }, 300000);
    try {
      const fixture = process.env.PT_SEARCHABLE_FIXTURE || path.join(fixtureDir, name);
      const b64 = (await fs.readFile(fixture)).toString('base64');
      const js = `(async () => {
        const u8 = Uint8Array.from(atob(${JSON.stringify(b64)}), c => c.charCodeAt(0));
        const A = window.__PT_APP__;
        await A.addFiles([new File([u8], ${JSON.stringify(name)})]);
        document.querySelector('[data-tab=searchable]').click();
        await A.prepareSearchable();
        if (document.querySelector('[data-panel=searchable]').hidden) throw new Error('扫描件面板没有打开');
        // 这份夹具在 200 dpi 下会把首个 2 识别成全角，严格反查需要 300 dpi。
        document.querySelector('#tlDpi').value = '300';
        document.querySelector('input[name=out][value=dir]').checked = true;
        document.querySelector('#chkValidate').checked = true;
        const got = [];
        const orig = PT.io.nativeWriter;
        PT.io.nativeWriter = async (rel, data) => {
          // 只替换输出边界。保留真实的文件载入、OCR、写回和自动校验。
          got.push({ name: rel.split('/').pop(), data });
        };
        try { await A.run(); } finally { PT.io.nativeWriter = orig; }
        return { files: got.map(f => f.name), data: got[0] && got[0].data,
          status: document.querySelector('#status').textContent,
          info: document.querySelector('#tlInfo').textContent,
          font: document.querySelector('#tlFontInfo').textContent,
          validation: document.querySelector('#valSum').textContent,
          toast: document.querySelector('.toast')?.textContent };
      })()`;
      const { data, toast, ...result } = await win.webContents.executeJavaScript(js);
      if (result.files.length !== 1 || result.files[0] !== '扫描单栏_可搜索.pdf' || !data?.length) {
        throw new Error('没有生成预期的可搜索 PDF：' + (toast || result.status || '无状态'));
      }
      if (!result.validation.includes('1 份通过')) throw new Error('自动校验失败：' + result.validation);
      const outDir = path.join(fixtureDir, 'out');
      await fs.mkdir(outDir, { recursive: true });
      await fs.writeFile(path.join(outDir, name), Buffer.from(data));
      console.log('SEARCHABLE_UI ' + JSON.stringify({ ok: true, ...result, bytes: data.length }));
    } catch (e) {
      console.log('SEARCHABLE_UI ' + JSON.stringify({ ok: false, error: (e && e.message) || String(e) }));
    } finally {
      clearTimeout(watchdog);
      app.quit();
    }
  }
});

app.on('will-quit', () => { lightOcr.dispose(); });

app.on('activate', () => {
  if (BrowserWindow.getAllWindows().length === 0) createWindow();
});
app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
