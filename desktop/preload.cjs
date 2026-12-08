const { contextBridge, ipcRenderer } = require('electron');

const native = {
  platform: process.platform,
  pickDirectory: () => ipcRenderer.invoke('pick-directory'),
  writeFile: (rel, data) => ipcRenderer.invoke('write-file', rel, data),
  openPath: (p) => ipcRenderer.invoke('open-path', p),
  saveAs: (name, data) => ipcRenderer.invoke('save-as', name, data),
  stageTempFile: (name, data) => ipcRenderer.invoke('stage-temp-file', name, data),
  versions: { electron: process.versions.electron, chrome: process.versions.chrome }
};

// 只暴露当前系统可执行的原生能力，界面据此隐藏不可用入口。
if (process.platform === 'win32') {
  native.wordSplit = (opts) => ipcRenderer.invoke('word-exact-split', opts);
  native.ocrImage = (dataUrl) => ipcRenderer.invoke('ocr-image', dataUrl);
  native.ocrPdf = (payload) => ipcRenderer.invoke('ocr-pdf', payload);
  native.cjkFont = () => ipcRenderer.invoke('cjk-font');
  native.onOcrPdfProgress = (cb) => {
    const listener = (_event, progress) => cb(progress);
    ipcRenderer.on('ocr-pdf-progress', listener);
    return () => ipcRenderer.removeListener('ocr-pdf-progress', listener);
  };
}
contextBridge.exposeInMainWorld('PTNative', native);
