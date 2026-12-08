// light-ocr bridge for PDFPageTools desktop.
//
// The app renders scanned pages to PNG and asks the main process to OCR them.
// Historically that went through `ocr.ps1` (Windows.Media.Ocr). This bridge is
// an optional, offline replacement backed by light-ocr (PP-OCRv6 + ONNX
// Runtime), which is much better at Chinese and needs no Windows language pack.
//
// It is deliberately optional: when the vendored runtime is missing or fails,
// callers fall back to the old PowerShell path, so the app keeps working.
//
// Layout of the vendored runtime (created by scripts/setup-light-ocr-vendor.ps1):
//   desktop/vendor/light-ocr/node.exe          (plain Node 22+, NOT Electron)
//   desktop/vendor/light-ocr/worker.mjs        (copied from desktop/light-ocr-worker.mjs)
//   desktop/vendor/light-ocr/node_modules/@arcships/light-ocr/...
//
// Packaged app: <resources>/light-ocr/ with the same layout.

'use strict';

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');

const READY_TIMEOUT_MS = 30000;
const IDLE_TIMEOUT_MS = 5 * 60 * 1000;
const MAX_TIMEOUT_MS = 120000;
const PDF_TIMEOUT_MS = 30 * 60 * 1000;

let vendorDir = null;
let child = null;
let readyPromise = null;
let readyDefer = null;
let sequence = 0;
let idleTimer = null;
let disposed = false;
const pending = new Map();
let chain = Promise.resolve();

function init(options) {
  const opts = options || {};
  if (opts.vendorDir) {
    vendorDir = path.resolve(String(opts.vendorDir));
  } else if (opts.app && opts.app.isPackaged) {
    vendorDir = path.join(process.resourcesPath, 'light-ocr');
  } else {
    vendorDir = path.join(__dirname, 'vendor', 'light-ocr');
  }
}

function exeName() {
  return process.platform === 'win32' ? 'node.exe' : 'node';
}

function runtimePaths() {
  if (!vendorDir) return null;
  return {
    node: path.join(vendorDir, exeName()),
    worker: path.join(vendorDir, 'worker.mjs'),
    package: path.join(vendorDir, 'node_modules', '@arcships', 'light-ocr', 'package.json')
  };
}

function available() {
  try {
    const p = runtimePaths();
    return !!p && fs.existsSync(p.node) && fs.existsSync(p.worker) && fs.existsSync(p.package);
  } catch (_) {
    return false;
  }
}

function runtimeInfo() {
  const p = runtimePaths();
  if (!p) return { available: false, vendorDir: null };
  return { available: available(), vendorDir, node: p.node, worker: p.worker };
}

function tail(text, max) {
  const value = String(text || '').trim();
  return value.length > max ? value.slice(value.length - max) : value;
}

function touchIdle() {
  if (idleTimer) clearTimeout(idleTimer);
  idleTimer = setTimeout(() => stop(), IDLE_TIMEOUT_MS);
  if (typeof idleTimer.unref === 'function') idleTimer.unref();
}

function failAll(message) {
  const error = message instanceof Error ? message : new Error(String(message));
  for (const [id, entry] of pending) {
    pending.delete(id);
    clearTimeout(entry.timer);
    entry.reject(error);
  }
  if (readyDefer) {
    const defer = readyDefer;
    readyDefer = null;
    readyPromise = null;
    defer.reject(error);
  }
  readyPromise = null;
}

function stop() {
  if (idleTimer) {
    clearTimeout(idleTimer);
    idleTimer = null;
  }
  const current = child;
  child = null;
  if (current) {
    try { current.kill(); } catch (_) {}
  }
  failAll(new Error('light-ocr worker 已停止'));
}

function start() {
  if (child) return readyPromise || Promise.resolve();
  if (disposed) throw new Error('light-ocr bridge 已释放');
  const paths = runtimePaths();
  if (!paths) throw new Error('light-ocr 未初始化');
  if (!fs.existsSync(paths.node)) throw new Error(`找不到 light-ocr 运行时的 Node：${paths.node}`);
  if (!fs.existsSync(paths.worker)) throw new Error(`找不到 light-ocr worker：${paths.worker}`);

  const env = { ...process.env };
  delete env.NODE_OPTIONS;
  delete env.ELECTRON_RUN_AS_NODE;
  const proc = spawn(paths.node, [paths.worker], {
    cwd: vendorDir,
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true
  });
  child = proc;
  const stderr = [];
  proc.stderr.on('data', (chunk) => {
    stderr.push(String(chunk));
    if (stderr.length > 40) stderr.shift();
  });
  proc.on('error', (error) => {
    if (child !== proc) return;
    failAll(new Error(`light-ocr worker 启动失败：${error.message}`));
    stop();
  });
  proc.stdin.on('error', () => { /* 写入错误由 write 回调处理。 */ });
  proc.on('close', (code, signal) => {
    if (child !== proc) return;
    const detail = tail(stderr.join(''), 800);
    child = null;
    failAll(new Error(`light-ocr worker 退出（code=${code}${signal ? `, signal=${signal}` : ''}）${detail ? `：${detail}` : ''}`));
  });

  const lines = readline.createInterface({ input: proc.stdout, terminal: false });
  lines.on('line', (line) => {
    if (child !== proc) return;
    let message;
    try { message = JSON.parse(line); } catch (_) { return; }
    if (message.type === 'ready') {
      const defer = readyDefer;
      readyDefer = null;
      readyPromise = null;
      if (defer) defer.resolve(message.version || '');
      return;
    }
    if (message.type === 'fatal') {
      failAll(new Error(`light-ocr worker 致命错误：${message.error}`));
      stop();
      return;
    }
    if (message.id === undefined) return;
    const entry = pending.get(message.id);
    if (!entry) return;
    if (message.progress) {
      if (entry.onProgress) Promise.resolve().then(() => entry.onProgress(message.progress)).catch(() => {});
      return;
    }
    pending.delete(message.id);
    clearTimeout(entry.timer);
    if (message.ok) entry.resolve(message.result || {});
    else entry.reject(new Error(message.error || 'light-ocr 识别失败'));
  });

  readyPromise = new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      failAll(new Error(`light-ocr worker 启动超时（${paths.node}）`));
      stop();
    }, READY_TIMEOUT_MS);
    if (typeof timer.unref === 'function') timer.unref();
    readyDefer = {
      resolve: (version) => { clearTimeout(timer); resolve(version); },
      reject: (error) => { clearTimeout(timer); reject(error); }
    };
  });
  return readyPromise;
}

function enqueue(operation) {
  const run = chain.then(operation, operation);
  chain = run.catch(() => {});
  return run;
}

function request(payload, timeout, onProgress) {
  return enqueue(async () => {
    if (!available()) throw new Error('light-ocr 运行时未安装');
    await start();
    // 只对空闲 worker 计时，单页 PDF 的识别也可能超过空闲上限。
    clearTimeout(idleTimer);
    idleTimer = null;
    const id = ++sequence;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        stop();
        reject(new Error(`light-ocr 识别超时（${timeout}ms）`));
      }, timeout);
      if (typeof timer.unref === 'function') timer.unref();
      pending.set(id, { resolve, reject, timer, onProgress });
      try {
        child.stdin.write(JSON.stringify({ id, ...payload }) + '\n', (error) => {
          if (!error) return;
          pending.delete(id);
          clearTimeout(timer);
          reject(new Error(`写入 light-ocr worker 失败：${error.message}`));
        });
      } catch (error) {
        pending.delete(id);
        clearTimeout(timer);
        reject(error);
      }
    }).finally(() => {
      if (child) touchIdle();
    });
  });
}

function recognize(imagePath, timeoutMs) {
  const timeout = Math.min(MAX_TIMEOUT_MS, Math.max(5000, Number(timeoutMs) || 60000));
  return request({ op: 'image', path: path.resolve(String(imagePath)) }, timeout);
}

async function recognizePdf(pdfPath, opts = {}, onProgress) {
  if (!available()) throw new Error('找不到 light-ocr 运行时，请先运行 scripts/setup-light-ocr-vendor.ps1 或用 --vendor 指定目录');
  const timeout = Number(opts.timeoutMs);
  try {
    return await request({ op: 'pdf', path: path.resolve(String(pdfPath)), dpi: opts.dpi || 200, pageRange: opts.pageRange },
      timeout > 0 && timeout <= 0x7fffffff ? timeout : PDF_TIMEOUT_MS, onProgress);
  } catch (error) {
    throw new Error(`PDF OCR 失败：${error.message}。请检查 PDF 和运行时，或减少识别页数后重试`);
  }
}

function dispose() {
  disposed = true;
  stop();
}

module.exports = { init, available, runtimeInfo, recognize, recognizePdf, dispose };
