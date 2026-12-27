/* A strict in-memory FileSystemDirectoryHandle test; no browser or real files. */
'use strict';
const assert = require('node:assert/strict');
const PT = require('../web/js/core.js');

function folder(prefix, written) {
  function segment(name) {
    assert.ok(name && !/[\\/]/.test(name) && name !== '.' && name !== '..',
      'The browser handle accepts a single path component');
  }
  return {
    name: prefix || 'chosen',
    async getDirectoryHandle(name, opts) {
      segment(name); assert.deepEqual(opts, { create: true });
      return folder(prefix ? prefix + '/' + name : name, written);
    },
    async getFileHandle(name, opts) {
      segment(name); assert.deepEqual(opts, { create: true });
      return { async createWritable() {
        let bytes;
        return {
          async write(data) { bytes = Array.from(data); },
          async close() { written.set(prefix + '/' + name, bytes); }
        };
      }};
    }
  };
}

(async () => {
  const written = new Map();
  const one = { name: 'first.pdf', data: Uint8Array.of(1, 2) };
  const two = { name: 'second.pdf', data: Uint8Array.of(3) };
  PT.io.dirHandle = folder('', written);
  PT.io.nativeWriter = null;
  PT.io.useDir = true;
  const res = await PT.emitOutputs([one, two], 'synthetic.zip');
  assert.equal(res.kind, 'dir');
  assert.equal(res.count, 2);
  await PT.saveOne('synthetic/manifest.json', Uint8Array.of(4));
  assert.deepEqual([...written], [
    ['synthetic/first.pdf', [1, 2]],
    ['synthetic/second.pdf', [3]],
    ['synthetic/manifest.json', [4]]
  ]);
  await assert.rejects(PT.saveOne('../bad.pdf', Uint8Array.of(9)), /输出路径/);
  assert.equal(written.size, 3);

  // A selected folder remains available, but switching to download must not write there.
  let downloads = [];
  let nativeWrites = [];
  PT.downloadBlob = (blob, name) => downloads.push(name);
  PT.io.nativeWriter = async (name, data) => nativeWrites.push([name, Array.from(data)]);
  PT.io.useDir = false;
  assert.equal((await PT.emitOutputs([one], 'synthetic')).kind, 'single');
  assert.deepEqual(downloads, ['first.pdf']);
  assert.equal(nativeWrites.length, 0);
  assert.equal(written.size, 3);

  PT.io.useDir = true;
  assert.equal((await PT.emitOutputs([two], 'native')).kind, 'dir');
  assert.deepEqual(nativeWrites, [['native/second.pdf', [3]]]);

  PT.io.dirHandle = null;
  PT.io.nativeWriter = null;
  await assert.rejects(PT.emitOutputs([one], 'synthetic'), /输出目录/);
  console.log('PASS: browser folder, manifest, explicit download, native writer, missing folder');
})().catch(error => { console.error(error); process.exitCode = 1; });
