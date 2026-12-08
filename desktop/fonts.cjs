'use strict';

const fs = require('node:fs');
const path = require('node:path');

function readTtfFont(file, name = path.basename(file, path.extname(file)), allowedFsTypes = [0, 4, 8]) {
  if (!/\.ttf$/i.test(file)) throw new Error('请指定单文件 .ttf 字体：' + file);
  let bytes;
  try { bytes = fs.readFileSync(file); }
  catch (error) { throw new Error('读不到字体，请检查路径和读取权限：' + file + '（' + error.code + '）'); }

  const invalid = '需要含 glyf 和 cmap 的 TrueType 字体：' + file;
  if (bytes.length < 12 || (bytes.readUInt32BE(0) !== 0x00010000 && bytes.toString('latin1', 0, 4) !== 'true')) {
    throw new Error(invalid);
  }
  const count = bytes.readUInt16BE(4);
  if (12 + count * 16 > bytes.length) throw new Error(invalid);
  const tables = new Map();
  for (let i = 0; i < count; i++) {
    const entry = 12 + i * 16;
    const tag = bytes.toString('latin1', entry, entry + 4);
    const offset = bytes.readUInt32BE(entry + 8);
    const length = bytes.readUInt32BE(entry + 12);
    if (offset + length > bytes.length) throw new Error(invalid);
    tables.set(tag, { offset, length });
  }
  if (!tables.get('glyf')?.length || !tables.get('cmap')?.length) throw new Error(invalid);

  const os2 = tables.get('OS/2');
  if (os2 && os2.length < 10) throw new Error(invalid);
  const fsType = os2 ? bytes.readUInt16BE(os2.offset + 8) : 0;
  if (fsType & 0x0002) throw new Error('字体授权禁止嵌入：' + file);
  if (!allowedFsTypes.includes(fsType)) {
    throw new Error('请选择允许嵌入的字体（fsType ' + allowedFsTypes.join(' / ') + '）：' + file);
  }
  return { path: file, name, bytes, why: '允许嵌入（fsType ' + fsType + '）' };
}

function findCjkFont() {
  const why = '系统里没找到可嵌入的 TrueType 中文字体，请用 --font 指定一个 .ttf';
  if (process.platform !== 'win32') return { path: null, why };
  const dir = path.join(process.env.SystemRoot || 'C:\\Windows', 'Fonts');
  const candidates = [['simhei.ttf', 'SimHei'], ['simkai.ttf', 'KaiTi'], ['simfang.ttf', 'FangSong'], ['Deng.ttf', 'DengXian']];
  const rejected = [];
  // 字体集合（如宋体和微软雅黑的 TTC）不能直接交给文字层引擎。
  for (const [file, name] of candidates) {
    const fontPath = path.join(dir, file);
    if (!fs.existsSync(fontPath)) continue;
    // 默认字体须允许安装或编辑嵌入；显式指定的字体也可用于预览和打印。
    try { return readTtfFont(fontPath, name, [0, 8]); }
    catch (error) { rejected.push(error.message); }
  }
  return { path: null, why: why + (rejected.length ? '。' + rejected.join('；') : '') };
}

module.exports = { findCjkFont, readTtfFont };
