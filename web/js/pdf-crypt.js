/* PDF 加解密：自带 Standard Security Handler（R2/R3/R4/R5/R6）
   只做两件事：把有口令的 PDF 解成普通 PDF；把普通 PDF 加上打开密码 / 权限。
   不联网、不引依赖；解析器只读到「对象 + 流」这一层，够重写用。 */
(function (global) {
  'use strict';
  var PT = global.PT = global.PT || {};

  /* ---------------- 字节工具 ---------------- */

  function toU8(x) {
    if (x instanceof Uint8Array) return x;
    if (x instanceof ArrayBuffer) return new Uint8Array(x);
    if (x && x.buffer instanceof ArrayBuffer) {
      return new Uint8Array(x.buffer, x.byteOffset || 0, x.byteLength != null ? x.byteLength : x.buffer.byteLength);
    }
    throw new Error('无法识别的文件数据');
  }

  function bin(u8) {
    var s = '', CH = 0x8000;
    for (var i = 0; i < u8.length; i += CH) {
      s += String.fromCharCode.apply(null, u8.subarray(i, i + CH));
    }
    return s;
  }

  function unbin(s) {
    var u = new Uint8Array(s.length);
    for (var i = 0; i < s.length; i++) u[i] = s.charCodeAt(i) & 255;
    return u;
  }

  function concat() {
    var n = 0, i;
    for (i = 0; i < arguments.length; i++) n += arguments[i].length;
    var out = new Uint8Array(n), p = 0;
    for (i = 0; i < arguments.length; i++) { out.set(arguments[i], p); p += arguments[i].length; }
    return out;
  }

  function randomBytes(n) {
    var u = new Uint8Array(n);
    var c = global.crypto || global.msCrypto;
    if (c && c.getRandomValues) c.getRandomValues(u);
    else for (var i = 0; i < n; i++) u[i] = Math.floor(Math.random() * 256);
    return u;
  }

  function bytesEq(a, b) {
    if (a.length !== b.length) return false;
    for (var i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
    return true;
  }

  function utf8(s) {
    if (typeof TextEncoder !== 'undefined') return new TextEncoder().encode(String(s || ''));
    return unbin(unescape(encodeURIComponent(String(s || ''))));
  }

  /* ---------------- 摘要 / 分组密码 ---------------- */

  var MD5_S = [7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
    5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
    4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
    6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21];
  var MD5_K = null;

  function rol32(x, n) { return ((x << n) | (x >>> (32 - n))) >>> 0; }

  function md5(u8) {
    u8 = toU8(u8);
    if (!MD5_K) {
      MD5_K = new Uint32Array(64);
      for (var q = 0; q < 64; q++) MD5_K[q] = Math.floor(Math.abs(Math.sin(q + 1)) * 4294967296) >>> 0;
    }
    var len = u8.length;
    var nblocks = Math.floor((len + 8) / 64) + 1;
    var total = nblocks * 64;
    var buf = new Uint8Array(total);
    buf.set(u8);
    buf[len] = 0x80;
    var bits = len * 8;
    var lo = bits >>> 0, hi = Math.floor(bits / 4294967296);
    buf[total - 8] = lo & 255; buf[total - 7] = (lo >>> 8) & 255;
    buf[total - 6] = (lo >>> 16) & 255; buf[total - 5] = (lo >>> 24) & 255;
    buf[total - 4] = hi & 255; buf[total - 3] = (hi >>> 8) & 255;

    var a0 = 0x67452301, b0 = 0xefcdab89, c0 = 0x98badcfe, d0 = 0x10325476;
    var M = new Uint32Array(16);
    for (var blk = 0; blk < nblocks; blk++) {
      var p = blk * 64;
      for (var j = 0; j < 16; j++) {
        M[j] = (buf[p + j * 4] | (buf[p + j * 4 + 1] << 8) | (buf[p + j * 4 + 2] << 16) | (buf[p + j * 4 + 3] << 24)) >>> 0;
      }
      var A = a0, B = b0, C = c0, D = d0;
      for (var i = 0; i < 64; i++) {
        var F, g;
        if (i < 16) { F = (B & C) | (~B & D); g = i; }
        else if (i < 32) { F = (D & B) | (~D & C); g = (5 * i + 1) % 16; }
        else if (i < 48) { F = B ^ C ^ D; g = (3 * i + 5) % 16; }
        else { F = C ^ (B | ~D); g = (7 * i) % 16; }
        F = (F + A + MD5_K[i] + M[g]) >>> 0;
        A = D; D = C; C = B;
        B = (B + rol32(F, MD5_S[i])) >>> 0;
      }
      a0 = (a0 + A) >>> 0; b0 = (b0 + B) >>> 0; c0 = (c0 + C) >>> 0; d0 = (d0 + D) >>> 0;
    }
    var out = new Uint8Array(16);
    [a0, b0, c0, d0].forEach(function (v, k) {
      out[k * 4] = v & 255; out[k * 4 + 1] = (v >>> 8) & 255;
      out[k * 4 + 2] = (v >>> 16) & 255; out[k * 4 + 3] = (v >>> 24) & 255;
    });
    return out;
  }

  async function sha(alg, data) {
    var c = global.crypto;
    if (!c || !c.subtle) throw new Error('当前环境不支持 SHA-2，无法校验这个密码');
    return new Uint8Array(await c.subtle.digest(alg, data));
  }

  function rc4(key, data) {
    var S = new Uint8Array(256), i, j = 0, t;
    for (i = 0; i < 256; i++) S[i] = i;
    for (i = 0; i < 256; i++) {
      j = (j + S[i] + key[i % key.length]) & 255;
      t = S[i]; S[i] = S[j]; S[j] = t;
    }
    var out = new Uint8Array(data.length);
    i = 0; j = 0;
    for (var k = 0; k < data.length; k++) {
      i = (i + 1) & 255;
      j = (j + S[i]) & 255;
      t = S[i]; S[i] = S[j]; S[j] = t;
      out[k] = data[k] ^ S[(S[i] + S[j]) & 255];
    }
    return out;
  }

  /* AES：查表按需生成，支持 128 / 192 / 256 */
  var SBOX = new Uint8Array(256), ISBOX = new Uint8Array(256);

  function xtime(a) { return ((a << 1) ^ ((a & 0x80) ? 0x1b : 0)) & 255; }
  function gmul(a, b) {
    var p = 0;
    for (var i = 0; i < 8; i++) {
      if (b & 1) p ^= a;
      var hi = a & 0x80;
      a = (a << 1) & 255;
      if (hi) a ^= 0x1b;
      b >>= 1;
    }
    return p & 255;
  }
  function ginv(a) {
    if (!a) return 0;
    for (var x = 1; x < 256; x++) if (gmul(a, x) === 1) return x;
    return 0;
  }
  (function initAesTables() {
    for (var x = 0; x < 256; x++) {
      var inv = ginv(x);
      var v = inv ^ (((inv << 1) | (inv >> 7)) & 255) ^ (((inv << 2) | (inv >> 6)) & 255) ^
        (((inv << 3) | (inv >> 5)) & 255) ^ (((inv << 4) | (inv >> 4)) & 255) ^ 0x63;
      SBOX[x] = v & 255;
    }
    for (var i = 0; i < 256; i++) ISBOX[SBOX[i]] = i;
  })();

  /* Te/Td 查表版 AES：逐块处理，12 MB 的加密 PDF 也能在 1 秒内解完 */
  var Te0 = new Uint32Array(256), Te1 = new Uint32Array(256), Te2 = new Uint32Array(256), Te3 = new Uint32Array(256);
  var Td0 = new Uint32Array(256), Td1 = new Uint32Array(256), Td2 = new Uint32Array(256), Td3 = new Uint32Array(256);

  (function initAesTables2() {
    for (var x = 0; x < 256; x++) {
      var s = SBOX[x], s2 = gmul(s, 2), s3 = gmul(s, 3);
      var t = ((s2 << 24) | (s << 16) | (s << 8) | s3) >>> 0;
      Te0[x] = t;
      Te1[x] = ((t >>> 8) | (t << 24)) >>> 0;
      Te2[x] = ((t >>> 16) | (t << 16)) >>> 0;
      Te3[x] = ((t >>> 24) | (t << 8)) >>> 0;
      var d = ISBOX[x], d9 = gmul(d, 9), d11 = gmul(d, 11), d13 = gmul(d, 13), d14 = gmul(d, 14);
      var tt = ((d14 << 24) | (d9 << 16) | (d13 << 8) | d11) >>> 0;
      Td0[x] = tt;
      Td1[x] = ((tt >>> 8) | (tt << 24)) >>> 0;
      Td2[x] = ((tt >>> 16) | (tt << 16)) >>> 0;
      Td3[x] = ((tt >>> 24) | (tt << 8)) >>> 0;
    }
  })();

  function aesExpand(key) {
    var Nk = key.length / 4, Nr = Nk + 6;
    var w = new Uint8Array(16 * (Nr + 1));
    w.set(key);
    var rcon = 1;
    for (var i = Nk; i < 4 * (Nr + 1); i++) {
      var t = [w[(i - 1) * 4], w[(i - 1) * 4 + 1], w[(i - 1) * 4 + 2], w[(i - 1) * 4 + 3]];
      if (i % Nk === 0) {
        t = [SBOX[t[1]] ^ rcon, SBOX[t[2]], SBOX[t[3]], SBOX[t[0]]];
        rcon = xtime(rcon);
      } else if (Nk > 6 && i % Nk === 4) {
        t = [SBOX[t[0]], SBOX[t[1]], SBOX[t[2]], SBOX[t[3]]];
      }
      for (var j = 0; j < 4; j++) w[i * 4 + j] = w[(i - Nk) * 4 + j] ^ t[j];
    }
    var rk = new Uint32Array(4 * (Nr + 1));
    for (var k = 0; k < rk.length; k++) {
      rk[k] = ((w[k * 4] << 24) | (w[k * 4 + 1] << 16) | (w[k * 4 + 2] << 8) | w[k * 4 + 3]) >>> 0;
    }
    // 解密用等价逆密码：中间轮密钥先过一遍 InvMixColumns
    var drk = new Uint32Array(rk.length);
    drk.set(rk.subarray(0, 4), 0);
    for (var r = 1; r < Nr; r++) {
      for (var i = 0; i < 4; i++) {
        var q = rk[r * 4 + i];
        drk[r * 4 + i] = (Td0[SBOX[(q >>> 24) & 255]] ^ Td1[SBOX[(q >>> 16) & 255]] ^
          Td2[SBOX[(q >>> 8) & 255]] ^ Td3[SBOX[q & 255]]) >>> 0;
      }
    }
    drk.set(rk.subarray(Nr * 4), Nr * 4);
    return { rk: rk, drk: drk, Nr: Nr };
  }

  function encWords(rk, s0, s1, s2, s3) {
    var t0, t1, t2, t3, k = 0, K = rk.rk, Nr = rk.Nr;
    s0 = (s0 ^ K[0]) >>> 0; s1 = (s1 ^ K[1]) >>> 0;
    s2 = (s2 ^ K[2]) >>> 0; s3 = (s3 ^ K[3]) >>> 0;
    for (var r = 1; r < Nr; r++) {
      k = r * 4;
      t0 = (Te0[s0 >>> 24] ^ Te1[(s1 >>> 16) & 255] ^ Te2[(s2 >>> 8) & 255] ^ Te3[s3 & 255] ^ K[k]) >>> 0;
      t1 = (Te0[s1 >>> 24] ^ Te1[(s2 >>> 16) & 255] ^ Te2[(s3 >>> 8) & 255] ^ Te3[s0 & 255] ^ K[k + 1]) >>> 0;
      t2 = (Te0[s2 >>> 24] ^ Te1[(s3 >>> 16) & 255] ^ Te2[(s0 >>> 8) & 255] ^ Te3[s1 & 255] ^ K[k + 2]) >>> 0;
      t3 = (Te0[s3 >>> 24] ^ Te1[(s0 >>> 16) & 255] ^ Te2[(s1 >>> 8) & 255] ^ Te3[s2 & 255] ^ K[k + 3]) >>> 0;
      s0 = t0; s1 = t1; s2 = t2; s3 = t3;
    }
    k = Nr * 4;
    t0 = ((SBOX[s0 >>> 24] << 24) | (SBOX[(s1 >>> 16) & 255] << 16) | (SBOX[(s2 >>> 8) & 255] << 8) | SBOX[s3 & 255]) >>> 0;
    t1 = ((SBOX[s1 >>> 24] << 24) | (SBOX[(s2 >>> 16) & 255] << 16) | (SBOX[(s3 >>> 8) & 255] << 8) | SBOX[s0 & 255]) >>> 0;
    t2 = ((SBOX[s2 >>> 24] << 24) | (SBOX[(s3 >>> 16) & 255] << 16) | (SBOX[(s0 >>> 8) & 255] << 8) | SBOX[s1 & 255]) >>> 0;
    t3 = ((SBOX[s3 >>> 24] << 24) | (SBOX[(s0 >>> 16) & 255] << 16) | (SBOX[(s1 >>> 8) & 255] << 8) | SBOX[s2 & 255]) >>> 0;
    return [(t0 ^ K[k]) >>> 0, (t1 ^ K[k + 1]) >>> 0, (t2 ^ K[k + 2]) >>> 0, (t3 ^ K[k + 3]) >>> 0];
  }

  function decWords(rk, s0, s1, s2, s3) {
    var t0, t1, t2, t3, K = rk.drk, Nr = rk.Nr, k = Nr * 4;
    s0 = (s0 ^ K[k]) >>> 0; s1 = (s1 ^ K[k + 1]) >>> 0;
    s2 = (s2 ^ K[k + 2]) >>> 0; s3 = (s3 ^ K[k + 3]) >>> 0;
    for (var r = Nr - 1; r >= 1; r--) {
      k = r * 4;
      t0 = (Td0[s0 >>> 24] ^ Td1[(s3 >>> 16) & 255] ^ Td2[(s2 >>> 8) & 255] ^ Td3[s1 & 255] ^ K[k]) >>> 0;
      t1 = (Td0[s1 >>> 24] ^ Td1[(s0 >>> 16) & 255] ^ Td2[(s3 >>> 8) & 255] ^ Td3[s2 & 255] ^ K[k + 1]) >>> 0;
      t2 = (Td0[s2 >>> 24] ^ Td1[(s1 >>> 16) & 255] ^ Td2[(s0 >>> 8) & 255] ^ Td3[s3 & 255] ^ K[k + 2]) >>> 0;
      t3 = (Td0[s3 >>> 24] ^ Td1[(s2 >>> 16) & 255] ^ Td2[(s1 >>> 8) & 255] ^ Td3[s0 & 255] ^ K[k + 3]) >>> 0;
      s0 = t0; s1 = t1; s2 = t2; s3 = t3;
    }
    k = 0;
    t0 = ((ISBOX[s0 >>> 24] << 24) | (ISBOX[(s3 >>> 16) & 255] << 16) | (ISBOX[(s2 >>> 8) & 255] << 8) | ISBOX[s1 & 255]) >>> 0;
    t1 = ((ISBOX[s1 >>> 24] << 24) | (ISBOX[(s0 >>> 16) & 255] << 16) | (ISBOX[(s3 >>> 8) & 255] << 8) | ISBOX[s2 & 255]) >>> 0;
    t2 = ((ISBOX[s2 >>> 24] << 24) | (ISBOX[(s1 >>> 16) & 255] << 16) | (ISBOX[(s0 >>> 8) & 255] << 8) | ISBOX[s3 & 255]) >>> 0;
    t3 = ((ISBOX[s3 >>> 24] << 24) | (ISBOX[(s2 >>> 16) & 255] << 16) | (ISBOX[(s1 >>> 8) & 255] << 8) | ISBOX[s0 & 255]) >>> 0;
    return [(t0 ^ K[k]) >>> 0, (t1 ^ K[k + 1]) >>> 0, (t2 ^ K[k + 2]) >>> 0, (t3 ^ K[k + 3]) >>> 0];
  }

  function readWord(u8, off) {
    return ((u8[off] << 24) | (u8[off + 1] << 16) | (u8[off + 2] << 8) | u8[off + 3]) >>> 0;
  }
  function writeWord(u8, off, w) {
    u8[off] = w >>> 24; u8[off + 1] = (w >>> 16) & 255;
    u8[off + 2] = (w >>> 8) & 255; u8[off + 3] = w & 255;
  }

  function aesEncBlock(rk, block) {
    var t = encWords(rk, readWord(block, 0), readWord(block, 4), readWord(block, 8), readWord(block, 12));
    var out = new Uint8Array(16);
    writeWord(out, 0, t[0]); writeWord(out, 4, t[1]); writeWord(out, 8, t[2]); writeWord(out, 12, t[3]);
    return out;
  }

  function aesDecBlock(rk, block) {
    var t = decWords(rk, readWord(block, 0), readWord(block, 4), readWord(block, 8), readWord(block, 12));
    var out = new Uint8Array(16);
    writeWord(out, 0, t[0]); writeWord(out, 4, t[1]); writeWord(out, 8, t[2]); writeWord(out, 12, t[3]);
    return out;
  }

  function aesCbcEncrypt(key, iv, data, noPad) {
    var rk = aesExpand(key);
    var pad = noPad ? 0 : 16 - (data.length % 16);
    var out = new Uint8Array(data.length + pad);
    var p0 = readWord(iv, 0), p1 = readWord(iv, 4), p2 = readWord(iv, 8), p3 = readWord(iv, 12);
    for (var off = 0; off < out.length; off += 16) {
      var w0, w1, w2, w3;
      if (off + 16 <= data.length) {
        w0 = readWord(data, off); w1 = readWord(data, off + 4);
        w2 = readWord(data, off + 8); w3 = readWord(data, off + 12);
      } else {
        var blk = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
        for (var i = 0; i < 16; i++) blk[i] = off + i < data.length ? data[off + i] : pad;
        w0 = ((blk[0] << 24) | (blk[1] << 16) | (blk[2] << 8) | blk[3]) >>> 0;
        w1 = ((blk[4] << 24) | (blk[5] << 16) | (blk[6] << 8) | blk[7]) >>> 0;
        w2 = ((blk[8] << 24) | (blk[9] << 16) | (blk[10] << 8) | blk[11]) >>> 0;
        w3 = ((blk[12] << 24) | (blk[13] << 16) | (blk[14] << 8) | blk[15]) >>> 0;
      }
      var t = encWords(rk, (w0 ^ p0) >>> 0, (w1 ^ p1) >>> 0, (w2 ^ p2) >>> 0, (w3 ^ p3) >>> 0);
      writeWord(out, off, t[0]); writeWord(out, off + 4, t[1]);
      writeWord(out, off + 8, t[2]); writeWord(out, off + 12, t[3]);
      p0 = t[0]; p1 = t[1]; p2 = t[2]; p3 = t[3];
    }
    return out;
  }

  function aesCbcDecryptRaw(key, iv, data) {
    if (!data.length || data.length % 16) return null;
    var rk = aesExpand(key);
    var out = new Uint8Array(data.length);
    var p0 = readWord(iv, 0), p1 = readWord(iv, 4), p2 = readWord(iv, 8), p3 = readWord(iv, 12);
    for (var off = 0; off < data.length; off += 16) {
      var c0 = readWord(data, off), c1 = readWord(data, off + 4);
      var c2 = readWord(data, off + 8), c3 = readWord(data, off + 12);
      var t = decWords(rk, c0, c1, c2, c3);
      writeWord(out, off, (t[0] ^ p0) >>> 0); writeWord(out, off + 4, (t[1] ^ p1) >>> 0);
      writeWord(out, off + 8, (t[2] ^ p2) >>> 0); writeWord(out, off + 12, (t[3] ^ p3) >>> 0);
      p0 = c0; p1 = c1; p2 = c2; p3 = c3;
    }
    return out;
  }

  function aesCbcDecrypt(key, data) {
    var raw = aesCbcDecryptRaw(key, data.subarray(0, 16), data.subarray(16));
    if (!raw || !raw.length) return null;
    var pad = raw[raw.length - 1];
    if (pad < 1 || pad > 16 || pad > raw.length) return null;
    for (var i = 0; i < pad; i++) if (raw[raw.length - 1 - i] !== pad) return null;
    return raw.subarray(0, raw.length - pad);
  }

  function aesEcbEncryptBlock(key, block16) {
    return aesEncBlock(aesExpand(key), block16);
  }

  var ZERO16 = new Uint8Array(16);

  /* ---------------- PDF 词法与对象 ---------------- */

  function isWsCode(c) { return c === 0 || c === 9 || c === 10 || c === 12 || c === 13 || c === 32; }
  function isDelimCode(c) {
    return c === 40 || c === 41 || c === 60 || c === 62 || c === 91 || c === 93 || c === 123 || c === 125 || c === 47 || c === 37;
  }

  function Lex(s, p) { this.s = s; this.p = p || 0; }

  Lex.prototype.skip = function () {
    var s = this.s, p = this.p, n = s.length;
    while (p < n) {
      var c = s.charCodeAt(p);
      if (isWsCode(c)) { p++; continue; }
      if (c === 37) {
        while (p < n && s.charCodeAt(p) !== 10 && s.charCodeAt(p) !== 13) p++;
        continue;
      }
      break;
    }
    this.p = p;
  };

  function readNum(lx) {
    lx.skip();
    var s = lx.s, st = lx.p;
    while (lx.p < s.length) {
      var c = s[lx.p];
      if ((c >= '0' && c <= '9') || c === '+' || c === '-' || c === '.') lx.p++;
      else break;
    }
    if (lx.p === st) return null;
    var v = parseFloat(s.slice(st, lx.p));
    return isNaN(v) ? null : v;
  }

  function readName(lx) {
    lx.skip();
    var s = lx.s;
    if (s[lx.p] !== '/') return null;
    lx.p++;
    var out = '';
    while (lx.p < s.length) {
      var c = s.charCodeAt(lx.p);
      if (isWsCode(c) || isDelimCode(c)) break;
      if (s[lx.p] === '#' && /^[0-9a-fA-F]{2}$/.test(s.substr(lx.p + 1, 2))) {
        out += String.fromCharCode(parseInt(s.substr(lx.p + 1, 2), 16));
        lx.p += 3;
      } else {
        out += s[lx.p++];
      }
    }
    return out;
  }

  function nameVal(v) { return { t: 'nm', v: v }; }
  function numVal(v) { return { t: 'n', v: v }; }
  function strVal(u, hex) { return { t: 's', v: toU8(u), hex: !!hex }; }
  function refVal(n, g) { return { t: 'r', num: n, gen: g || 0 }; }
  function dictVal(map) { return { t: 'd', v: map }; }
  function arrVal(a) { return { t: 'a', v: a }; }

  function parseValue(lx) {
    lx.skip();
    var s = lx.s, c = s[lx.p];
    if (c === undefined) return { t: 'null' };

    if (c === '/') return nameVal(readName(lx));

    if (c === '[') {
      lx.p++;
      var arr = [];
      while (true) {
        lx.skip();
        if (lx.p >= s.length) break;
        if (s[lx.p] === ']') { lx.p++; break; }
        arr.push(parseValue(lx));
      }
      return arrVal(arr);
    }

    if (c === '<') {
      if (s[lx.p + 1] === '<') {
        lx.p += 2;
        var d = new Map();
        while (true) {
          lx.skip();
          if (lx.p >= s.length) break;
          if (s.startsWith('>>', lx.p)) { lx.p += 2; break; }
          var k = readName(lx);
          if (k == null) { parseValue(lx); continue; }
          d.set(k, parseValue(lx));
        }
        return dictVal(d);
      }
      lx.p++;
      var hex = '';
      while (lx.p < s.length && s[lx.p] !== '>') {
        var ch = s[lx.p];
        if (/[0-9a-fA-F]/.test(ch)) hex += ch;
        lx.p++;
      }
      if (s[lx.p] === '>') lx.p++;
      if (hex.length % 2) hex += '0';
      var hu = new Uint8Array(hex.length / 2);
      for (var i = 0; i < hu.length; i++) hu[i] = parseInt(hex.substr(i * 2, 2), 16);
      return strVal(hu, true);
    }

    if (c === '(') {
      lx.p++;
      var out = [], depth = 1;
      while (lx.p < s.length) {
        var ch2 = s[lx.p++];
        if (ch2 === '\\') {
          var e = s[lx.p++];
          if (e === 'n') out.push(10);
          else if (e === 'r') out.push(13);
          else if (e === 't') out.push(9);
          else if (e === 'b') out.push(8);
          else if (e === 'f') out.push(12);
          else if (e === '(') out.push(40);
          else if (e === ')') out.push(41);
          else if (e === '\\') out.push(92);
          else if (e === '\r') { if (s[lx.p] === '\n') lx.p++; }
          else if (e === '\n') { /* 续行 */ }
          else if (e >= '0' && e <= '7') {
            var oct = e;
            for (var q = 0; q < 2; q++) {
              var n2 = s[lx.p];
              if (n2 >= '0' && n2 <= '7') { oct += n2; lx.p++; } else break;
            }
            out.push(parseInt(oct, 8) & 255);
          } else if (e != null) out.push(e.charCodeAt(0) & 255);
        } else if (ch2 === '(') {
          depth++; out.push(40);
        } else if (ch2 === ')') {
          if (--depth === 0) break;
          out.push(41);
        } else {
          out.push(ch2.charCodeAt(0) & 255);
        }
      }
      return strVal(new Uint8Array(out), false);
    }

    if (c === '+' || c === '-' || c === '.' || (c >= '0' && c <= '9')) {
      var n = readNum(lx);
      if (n == null) { lx.p++; return { t: 'null' }; }
      if (n >= 0 && Math.floor(n) === n) {
        var save = lx.p;
        var n2 = readNum(lx);
        if (n2 != null && n2 >= 0 && Math.floor(n2) === n2) {
          var save2 = lx.p;
          lx.skip();
          var after = lx.p + 1;
          if (s[lx.p] === 'R' && (after >= s.length || isWsCode(s.charCodeAt(after)) || isDelimCode(s.charCodeAt(after)))) {
            lx.p++;
            return refVal(n, n2);
          }
          lx.p = save2;
        }
        lx.p = save;
      }
      return numVal(n);
    }

    var st = lx.p;
    while (lx.p < s.length) {
      var cc = s.charCodeAt(lx.p);
      if (isWsCode(cc) || isDelimCode(cc)) break;
      lx.p++;
    }
    var word = s.slice(st, lx.p);
    if (lx.p === st) { lx.p++; return { t: 'null' }; }
    if (word === 'true') return { t: 'b', v: true };
    if (word === 'false') return { t: 'b', v: false };
    if (word === 'null') return { t: 'null' };
    return { t: 'kw', v: word };
  }

  function parseIndirect(s, off, objAt) {
    var lx = new Lex(s, off);
    var num = readNum(lx), gen = readNum(lx);
    if (num == null || gen == null) throw new Error('PDF 对象头损坏（偏移 ' + off + '）');
    lx.skip();
    if (!s.startsWith('obj', lx.p)) throw new Error('PDF 对象缺少 obj 标记（偏移 ' + off + '）');
    lx.p += 3;
    var value = parseValue(lx);
    lx.skip();
    var stream = null;
    if (s.startsWith('stream', lx.p)) {
      var p = lx.p + 6;
      if (s[p] === '\r' && s[p + 1] === '\n') p += 2;
      else if (s[p] === '\n' || s[p] === '\r') p += 1;
      var len = null;
      if (value.t === 'd') {
        var L = value.v.get('Length');
        if (L && L.t === 'n') len = L.v;
        else if (L && L.t === 'r' && typeof objAt === 'function') {
          try {
            var lo = objAt(L.num);
            if (lo) {
              var lv = parseIndirect(s, lo.offset, null).value;
              if (lv && lv.t === 'n') len = lv.v;
            }
          } catch (e) { /* 长度取不到就走 endstream 兜底 */ }
        }
      }
      var end = null;
      if (len != null && len >= 0 && p + len <= s.length) {
        var q = p + len, t = q;
        while (t < s.length && isWsCode(s.charCodeAt(t))) t++;
        if (s.startsWith('endstream', t)) end = q;
      }
      if (end == null) {
        var e = s.indexOf('endstream', p);
        if (e < 0) throw new Error('PDF 流缺少 endstream');
        end = e;
        if (s[end - 2] === '\r' && s[end - 1] === '\n') end -= 2;
        else if (s[end - 1] === '\n' || s[end - 1] === '\r') end -= 1;
      }
      stream = { start: p, end: end };
      lx.p = end;
    }
    return { num: num, gen: gen, value: value, stream: stream };
  }

  /* ---------------- 流解码（只支持 xref / 对象流会用到的） ---------------- */

  async function inflate(u8) {
    if (typeof DecompressionStream === 'undefined' || typeof Blob === 'undefined') return null;
    var kinds = ['deflate', 'deflate-raw'];
    for (var i = 0; i < kinds.length; i++) {
      try {
        var st = new Blob([u8]).stream().pipeThrough(new DecompressionStream(kinds[i]));
        return new Uint8Array(await new Response(st).arrayBuffer());
      } catch (e) { /* 换一种再试 */ }
    }
    return null;
  }

  function paeth(a, b, c) {
    var p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
    if (pa <= pb && pa <= pc) return a;
    if (pb <= pc) return b;
    return c;
  }

  function unpredict(data, columns) {
    var rowLen = columns + 1;
    var rows = Math.floor(data.length / rowLen);
    var out = new Uint8Array(rows * columns);
    for (var r = 0; r < rows; r++) {
      var type = data[r * rowLen];
      for (var x = 0; x < columns; x++) {
        var raw = data[r * rowLen + 1 + x];
        var left = x > 0 ? out[r * columns + x - 1] : 0;
        var up = r > 0 ? out[(r - 1) * columns + x] : 0;
        var ul = r > 0 && x > 0 ? out[(r - 1) * columns + x - 1] : 0;
        var v = raw;
        if (type === 1) v = raw + left;
        else if (type === 2) v = raw + up;
        else if (type === 3) v = raw + ((left + up) >> 1);
        else if (type === 4) v = raw + paeth(left, up, ul);
        out[r * columns + x] = v & 255;
      }
    }
    return out;
  }

  function dictNum(dict, key) {
    var v = dict.v.get(key);
    return v && v.t === 'n' ? v.v : null;
  }
  function dictName(dict, key) {
    var v = dict.v.get(key);
    return v && v.t === 'nm' ? v.v : null;
  }

  async function decodeStream(dict, raw) {
    var F = dict.v.get('Filter');
    var filters = [], parms = [];
    if (F) filters = F.t === 'a' ? F.v : [F];
    var P = dict.v.get('DecodeParms');
    if (P) parms = P.t === 'a' ? P.v : [P];
    var data = raw;
    for (var i = 0; i < filters.length; i++) {
      var f = filters[i].t === 'nm' ? filters[i].v : null;
      if (f === 'FlateDecode' || f === 'Fl') {
        var dec = await inflate(data);
        if (!dec) throw new Error('这个 PDF 的压缩流打不开');
        data = dec;
      } else if (f === 'ASCIIHexDecode' || f === 'AHx') {
        var hex = bin(data).replace(/[^0-9a-fA-F]/g, '');
        if (hex.length % 2) hex += '0';
        var hu = new Uint8Array(hex.length / 2);
        for (var h = 0; h < hu.length; h++) hu[h] = parseInt(hex.substr(h * 2, 2), 16);
        data = hu;
      } else {
        throw new Error('不支持这种压缩方式（' + f + '），无法读写这个 PDF');
      }
      var pm = parms[i];
      if (pm && pm.t === 'd') {
        var pred = dictNum(pm, 'Predictor');
        if (pred && pred >= 10) data = unpredict(data, dictNum(pm, 'Columns') || 1);
      }
    }
    return data;
  }

  /* ---------------- 交叉引用 / 文档结构 ---------------- */

  function readUIntBE(data, off, len) {
    var v = 0;
    for (var i = 0; i < len; i++) v = v * 256 + data[off + i];
    return v;
  }

  async function readXrefSection(s, u8, pos) {
    var lx = new Lex(s, pos);
    lx.skip();
    var p = lx.p;
    if (s.startsWith('xref', p)) {
      lx.p = p + 4;
      var entries = new Map();
      while (true) {
        lx.skip();
        if (s.startsWith('trailer', lx.p)) break;
        var start = readNum(lx), count = readNum(lx);
        if (start == null || count == null) throw new Error('PDF 的交叉引用表损坏');
        for (var i = 0; i < count; i++) {
          var offv = readNum(lx), genv = readNum(lx);
          lx.skip();
          var ty = s[lx.p++];
          if (ty === 'n') entries.set(start + i, { type: 1, offset: offv, gen: genv });
          else entries.set(start + i, { type: 0, gen: genv });
        }
      }
      lx.p += 7;
      return { entries: entries, trailer: parseValue(lx) };
    }

    var obj = parseIndirect(s, p, null);
    var d = obj.value;
    if (!d || d.t !== 'd') throw new Error('startxref 没有指向交叉引用');
    if (!obj.stream) throw new Error('交叉引用流缺失');
    var data = await decodeStream(d, u8.slice(obj.stream.start, obj.stream.end));
    var W = d.v.get('W');
    if (!W || W.t !== 'a' || W.v.length < 3) throw new Error('交叉引用流缺少 /W');
    var w = W.v.map(function (x) { return x.t === 'n' ? x.v : 0; });
    var cols = w[0] + w[1] + w[2];
    var size = dictNum(d, 'Size') || 0;
    var idx = d.v.get('Index');
    var ranges = [];
    if (idx && idx.t === 'a') {
      for (var k = 0; k + 1 < idx.v.length; k += 2) ranges.push([idx.v[k].v, idx.v[k + 1].v]);
    } else {
      ranges.push([0, size]);
    }
    var entries2 = new Map();
    var off = 0;
    for (var r = 0; r < ranges.length; r++) {
      for (var n = 0; n < ranges[r][1]; n++) {
        var num = ranges[r][0] + n;
        var f0 = w[0] ? readUIntBE(data, off, w[0]) : 1; off += w[0];
        var f1 = w[1] ? readUIntBE(data, off, w[1]) : 0; off += w[1];
        var f2 = w[2] ? readUIntBE(data, off, w[2]) : 0; off += w[2];
        if (f0 === 0) entries2.set(num, { type: 0, gen: f2 });
        else if (f0 === 1) entries2.set(num, { type: 1, offset: f1, gen: f2 });
        else if (f0 === 2) entries2.set(num, { type: 2, stm: f1, idx: f2 });
      }
    }
    return { entries: entries2, trailer: d, isStream: true };
  }

  async function readStructure(u8) {
    u8 = toU8(u8);
    try {
      var doc = await readStructByXref(u8);
      /* 交叉引用表读得动但目录（/Root）指丢了，也算坏文件：照样扫一遍重建 */
      if (hasCatalog(doc)) return doc;
      var d2 = await recoverStructure(u8);
      if (d2) { d2.why = '找不到文档目录（/Root）'; return d2; }
      return doc;
    } catch (e) {
      var d = await recoverStructure(u8);
      if (d) { d.why = e.message; return d; }
      throw e;
    }
  }

  function hasCatalog(doc) {
    var r = doc.trailer.v.get('Root');
    if (!r) return false;
    if (r.t === 'd') return r.v.get('Pages') != null;
    if (r.t !== 'r') return false;
    var o = doc.objects.get(r.num);
    if (o) return typeOf(o, 'Catalog');
    /* 目录被压在对象流里（还没展开），不能当成坏文件 */
    var e = doc.entries.get(r.num);
    return !!(e && e.type === 2);
  }

  async function readStructByXref(u8) {
    u8 = toU8(u8);
    var s = bin(u8);
    var hdr = s.slice(0, 1024);
    var vm = /%PDF-(\d+\.\d+)/.exec(hdr);
    var startIdx = s.lastIndexOf('startxref');
    if (startIdx < 0) throw new Error('不是有效的 PDF（找不到 startxref）');
    var lx = new Lex(s, startIdx + 9);
    var start = readNum(lx);
    if (start == null) throw new Error('startxref 后面没有偏移量');

    var entries = new Map(), trailer = null, seen = {};
    var queue = [{ pos: start, force: false }];
    while (queue.length) {
      var job = queue.shift();
      if (!(job.pos >= 0) || seen[job.pos]) continue;
      seen[job.pos] = 1;
      var sec = await readXrefSection(s, u8, job.pos);
      sec.entries.forEach(function (e, n) {
        if (!entries.has(n) || job.force || (e.type === 2 && entries.get(n).type === 0)) entries.set(n, e);
      });
      if (!trailer) trailer = sec.trailer;
      var tr = sec.trailer && sec.trailer.t === 'd' ? sec.trailer : null;
      if (tr) {
        var xs = tr.v.get('XRefStm');
        if (xs && xs.t === 'n') queue.unshift({ pos: xs.v, force: true });
        var pv = tr.v.get('Prev');
        if (pv && pv.t === 'n') queue.push({ pos: pv.v, force: false });
      }
    }
    if (!trailer) throw new Error('PDF 没有 trailer');

    var doc = {
      u8: u8, s: s, version: vm ? vm[1] : '1.7',
      trailer: trailer, entries: entries,
      objects: new Map(), objStms: [], maxNum: 0
    };
    entries.forEach(function (e, n) { if (n > doc.maxNum) doc.maxNum = n; });

    var objAt = function (num) {
      var e = entries.get(num);
      return e && e.type === 1 ? { offset: e.offset } : null;
    };
    entries.forEach(function (e, num) {
      if (e.type === 1) {
        try {
          var o = parseIndirect(s, e.offset, objAt);
          o.num = num;
          doc.objects.set(num, o);
        } catch (err) {
          throw new Error('PDF 第 ' + num + ' 号对象读不出来：' + err.message);
        }
      } else if (e.type === 2) {
        doc.objStms.push({ num: num, stm: e.stm, idx: e.idx });
      }
    });
    return doc;
  }

  /* ---------------- 损坏回退：交叉引用表不可用时全文件扫描重建 ---------------- */
  /* 思路借自 MuPDF 的 pdf_repair_obj 与 qpdf 的对象扫描：不信任 xref，
     自己找 "N G obj" 头逐个试解析，再用 /Type /Catalog 反推 trailer。 */

  function genOf(doc, num) {
    var o = doc.objects.get(num);
    return o && o.gen != null ? o.gen : 0;
  }

  function scanObjectHeaders(s) {
    var out = [], re = /(\d+)[ \t\r\n]+(\d+)[ \t\r\n]+obj/g, m;
    while ((m = re.exec(s))) {
      var h = m.index;
      if (h > 0) {
        var c = s.charCodeAt(h - 1);
        /* 对象头必须落在分隔符之后，否则多半是二进制流里的巧合字节 */
        if (!isWsCode(c) && c !== 62 && c !== 93 && c !== 41 && c !== 126 && c !== 47) continue;
      }
      out.push({ num: +m[1], gen: +m[2], offset: h });
      re.lastIndex = h + m[0].length;
    }
    return out;
  }

  function parseLastTrailer(s) {
    var i = s.lastIndexOf('trailer');
    if (i < 0) return null;
    try {
      var v = parseValue(new Lex(s, i + 7));
      return v && v.t === 'd' ? v : null;
    } catch (e) {
      return null;
    }
  }

  function addSynth(doc, num, dict) {
    doc.objects.set(num, { num: num, gen: 0, offset: null, value: dict, stream: null, synth: true });
    if (num > doc.maxNum) doc.maxNum = num;
    return num;
  }

  /* 找不到目录（/Type /Catalog）时，退到页面树根；连页面树都坏了就按对象号摊平 */
  function ensureCatalog(doc) {
    var pages = null, pageNums = [];
    doc.objects.forEach(function (o, num) {
      var d = o.value && o.value.t === 'd' ? o.value : null;
      if (!d) return;
      var ty = dictName(d, 'Type');
      if (ty === 'Pages') { if (pages == null && d.v.get('Kids')) pages = num; }
      else if (ty === 'Page') pageNums.push(num);
    });
    if (pages != null) {
      return addSynth(doc, doc.maxNum + 1,
        makeDict({ Type: nameVal('Catalog'), Pages: refVal(pages, genOf(doc, pages)) }));
    }
    if (!pageNums.length) return null;
    var pNum = doc.maxNum + 1;
    var kids = pageNums.map(function (n) { return refVal(n, genOf(doc, n)); });
    addSynth(doc, pNum, makeDict({ Type: nameVal('Pages'), Kids: arrVal(kids), Count: numVal(kids.length) }));
    pageNums.forEach(function (n) {
      var o = doc.objects.get(n);
      if (o && o.value && o.value.t === 'd') o.value.v.set('Parent', refVal(pNum, 0));
    });
    doc.flatPages = true;
    return addSynth(doc, doc.maxNum + 1,
      makeDict({ Type: nameVal('Catalog'), Pages: refVal(pNum, 0) }));
  }

  async function recoverStructure(u8) {
    u8 = toU8(u8);
    var s = bin(u8);
    var headers = scanObjectHeaders(s);
    if (!headers.length) return null;

    var objects = new Map();
    var objAt = function (num) {
      var o = objects.get(num);
      return o && o.offset != null ? { offset: o.offset } : null;
    };
    for (var i = 0; i < headers.length; i++) {
      var h = headers[i];
      var keep = objects.get(h.num);
      if (keep && (keep.gen > h.gen || (keep.gen === h.gen && keep.offset >= h.offset))) continue;
      var o;
      try { o = parseIndirect(s, h.offset, objAt); } catch (e) { continue; }
      o.num = h.num;
      if (o.gen == null) o.gen = h.gen;
      o.offset = h.offset;
      objects.set(h.num, o);
    }
    if (!objects.size) return null;

    var vm = /%PDF-(\d+\.\d+)/.exec(s.slice(0, 1024));
    var doc = {
      u8: u8, s: s, version: vm ? vm[1] : '1.7', recovered: true,
      objects: objects, entries: new Map(), objStms: [], maxNum: 0,
      trailer: dictVal(new Map())
    };

    var found = { Root: null, Info: null, Encrypt: null }, stmNums = [];
    objects.forEach(function (o, num) {
      if (num > doc.maxNum) doc.maxNum = num;
      var d = o.value && o.value.t === 'd' ? o.value : null;
      if (!d) return;
      var ty = dictName(d, 'Type');
      if (ty === 'Catalog') { if (found.Root == null || d.v.get('Pages')) found.Root = num; }
      else if (ty === 'ObjStm') stmNums.push(num);
      else if (dictName(d, 'Filter') && (d.v.has('O') || d.v.has('OE'))) found.Encrypt = num;
      else if (!ty && (d.v.has('Producer') || d.v.has('Author') || d.v.has('CreationDate') || d.v.has('Title'))) found.Info = num;
    });
    for (var k = 0; k < stmNums.length; k++) {
      try { await flattenObjStm(doc, { num: stmNums[k], stm: stmNums[k], idx: 0 }); }
      catch (e) { /* 这个对象流打不开就丢掉它里面的对象 */ }
    }
    objects.forEach(function (o, num) { if (num > doc.maxNum) doc.maxNum = num; });

    /* trailer 若还能读到一段，优先用它原来的引用；引用指向的对象没了才换 */
    var seed = parseLastTrailer(s);
    ['Root', 'Info', 'Encrypt', 'ID'].forEach(function (key) {
      var v = seed ? seed.v.get(key) : null;
      if (!v) return;
      if (v.t === 'r' && !objects.has(v.num)) return;
      if (key === 'Root') {
        var ro = objects.get(v.num);
        if (!ro || !typeOf(ro, 'Catalog')) return;
      }
      doc.trailer.v.set(key, v);
    });
    if (!doc.trailer.v.get('Root') && found.Root != null) doc.trailer.v.set('Root', refVal(found.Root, genOf(doc, found.Root)));
    if (!doc.trailer.v.get('Info') && found.Info != null) doc.trailer.v.set('Info', refVal(found.Info, genOf(doc, found.Info)));
    if (!doc.trailer.v.get('Encrypt') && found.Encrypt != null) doc.trailer.v.set('Encrypt', refVal(found.Encrypt, genOf(doc, found.Encrypt)));
    if (!doc.trailer.v.get('Root')) {
      var c = ensureCatalog(doc);
      if (!c) return null;
      doc.trailer.v.set('Root', refVal(c, 0));
    }
    objects.forEach(function (o, num) {
      if (o.offset != null) doc.entries.set(num, { type: 1, offset: o.offset, gen: o.gen || 0 });
    });
    return doc;
  }

  async function flattenObjStm(doc, entry) {
    var stm = doc.objects.get(entry.stm);
    if (!stm || !stm.stream) return;
    var stmGen = stm.gen || 0;
    var raw = stm.streamData != null ? stm.streamData : doc.u8.slice(stm.stream.start, stm.stream.end);
    var data = await decodeStream(stm.value, raw);
    var n = dictNum(stm.value, 'N'), first = dictNum(stm.value, 'First');
    if (!n || first == null) return;
    var head = bin(data.subarray(0, first));
    var lx = new Lex(head, 0);
    var pairs = [];
    for (var i = 0; i < n; i++) {
      var on = readNum(lx), oo = readNum(lx);
      if (on == null || oo == null) break;
      pairs.push([on, oo]);
    }
    var full = bin(data);
    for (var k = 0; k < pairs.length; k++) {
      var v = parseValue(new Lex(full, first + pairs[k][1]));
      doc.objects.set(pairs[k][0], { num: pairs[k][0], gen: 0, value: v, stream: null, fromStm: true, stmNum: entry.stm, stmGen: stmGen });
      if (pairs[k][0] > doc.maxNum) doc.maxNum = pairs[k][0];
    }
  }

  /* ---------------- 标准安全处理器 ---------------- */

  var PAD = new Uint8Array([
    0x28, 0xBF, 0x4E, 0x5E, 0x4E, 0x75, 0x8A, 0x41, 0x64, 0x00, 0x4E, 0x56, 0xFF, 0xFA, 0x01, 0x08,
    0x2E, 0x2E, 0x00, 0xB6, 0xD0, 0x68, 0x3E, 0x80, 0x2F, 0x0C, 0xA9, 0xFE, 0x64, 0x53, 0x69, 0x7A
  ]);

  function u32le(v) {
    v = v >>> 0;
    return new Uint8Array([v & 255, (v >>> 8) & 255, (v >>> 16) & 255, (v >>> 24) & 255]);
  }

  function padPassword(pw) {
    var raw;
    var str = String(pw == null ? '' : pw);
    var ascii = true;
    for (var i = 0; i < str.length; i++) if (str.charCodeAt(i) > 255) { ascii = false; break; }
    if (ascii) {
      raw = unbin(str);
    } else {
      raw = concat(new Uint8Array([0xEF, 0xBB, 0xBF]), utf8(str));
    }
    var out = new Uint8Array(32);
    out.set(raw.subarray(0, Math.min(32, raw.length)));
    for (var k = raw.length; k < 32; k++) out[k] = PAD[k - raw.length];
    return out;
  }

  function xorKey(key, i) {
    var out = new Uint8Array(key.length);
    for (var k = 0; k < key.length; k++) out[k] = key[k] ^ i;
    return out;
  }

  function parseEncrypt(dict) {
    if (!dict || dict.t !== 'd') throw new Error('加密字典读不出来');
    var filter = dictName(dict, 'Filter');
    if (filter !== 'Standard') throw new Error('这个 PDF 用的是不常见的加密方式（' + (filter || '未知') + '），暂不支持');
    var enc = {
      V: dictNum(dict, 'V') || 0,
      R: dictNum(dict, 'R') || 0,
      P: dictNum(dict, 'P') || 0,
      O: dict.v.get('O') && dict.v.get('O').v,
      U: dict.v.get('U') && dict.v.get('U').v,
      OE: dict.v.get('OE') && dict.v.get('OE').v,
      UE: dict.v.get('UE') && dict.v.get('UE').v,
      Perms: dict.v.get('Perms') && dict.v.get('Perms').v,
      encryptMetadata: true
    };
    var em = dict.v.get('EncryptMetadata');
    if (em && em.t === 'b') enc.encryptMetadata = em.v;
    enc.bits = dictNum(dict, 'Length') || (enc.V === 1 ? 40 : 128);

    var cfDict = dict.v.get('CF');
    enc.cf = new Map();
    if (cfDict && cfDict.t === 'd') {
      cfDict.v.forEach(function (v, k) {
        if (v.t !== 'd') return;
        var cfm = dictName(v, 'CFM') || 'None';
        var lenB = dictNum(v, 'Length');
        enc.cf.set(k, { cfm: cfm, lenB: lenB });
      });
    }
    var strF = dictName(dict, 'StrF');
    var stmF = dictName(dict, 'StmF');
    enc.strF = strF || (enc.V >= 4 ? 'Identity' : null);
    enc.stmF = stmF || (enc.V >= 4 ? 'Identity' : null);

    if (enc.R >= 5) {
      enc.keyLen = 32;
      enc.mode = 'aesv3';
    } else if (enc.V === 4) {
      var std = enc.cf.get(enc.stmF) || enc.cf.get('StdCF') || null;
      enc.keyLen = (std && std.lenB) ? std.lenB : 16;
      enc.mode = (std && std.cfm === 'AESV2') ? 'aesv2' : 'rc4';
    } else if (enc.V === 2 || enc.V === 3) {
      enc.keyLen = Math.max(5, Math.min(16, Math.round((dictNum(dict, 'Length') || 128) / 8)));
      enc.mode = 'rc4';
    } else {
      enc.keyLen = 5;
      enc.mode = 'rc4';
    }
    /* 各版本必需的字段和长度：R2–R4 的 /O /U 是 32 字节，只有 R5/R6 才是 48 字节再加 /OE /UE */
    var need = enc.R >= 5 ? [['U', 48], ['UE', 32], ['O', 48], ['OE', 32]] : [['U', 32], ['O', 32]];
    for (var q = 0; q < need.length; q++) {
      var fld = enc[need[q][0]];
      if (!fld || fld.length < need[q][1]) {
        throw new Error('这份 PDF 的加密信息不完整或被截断了（缺 /' + need[q][0] + '），解不开也修不回来');
      }
    }
    return enc;
  }

  function cryptFilter(enc, which) {
    if (enc.V <= 3) return { cfm: 'V2' };
    var name = which === 'str' ? enc.strF : enc.stmF;
    if (!name || name === 'Identity') return null;
    var cf = enc.cf.get(name);
    if (!cf) {
      if (enc.R <= 3) return { cfm: 'V2' };
      return null;
    }
    if (cf.cfm === 'None') return null;
    return cf;
  }

  async function fileKeyR4(enc, id0, pw32) {
    var buf = concat(pw32, enc.O, u32le(enc.P), id0 || new Uint8Array(0));
    if (enc.R >= 4 && !enc.encryptMetadata) buf = concat(buf, new Uint8Array([255, 255, 255, 255]));
    var h = md5(buf);
    if (enc.R >= 3) for (var i = 0; i < 50; i++) h = md5(h);
    return h.subarray(0, enc.keyLen);
  }

  function checkUserR4(enc, key, id0) {
    if (enc.R === 2) return bytesEq(rc4(key, PAD), enc.U.subarray(0, 32));
    var h = md5(concat(PAD, id0 || new Uint8Array(0)));
    for (var i = 0; i < 20; i++) h = rc4(xorKey(key, i), h);
    return bytesEq(h.subarray(0, 16), enc.U.subarray(0, 16));
  }

  function recoverUserPwR4(enc, ownerPw) {
    var okey = md5(padPassword(ownerPw));
    if (enc.R >= 3) for (var i = 0; i < 50; i++) okey = md5(okey);
    var key = okey.subarray(0, enc.keyLen);
    var u = enc.O.slice();
    if (enc.R === 2) return rc4(key, u);
    for (var k = 19; k >= 0; k--) u = rc4(xorKey(key, k), u);
    return u;
  }

  async function hash2B(pw, salt, udata, R) {
    var K = await sha('SHA-256', concat(pw, salt, udata));
    if (R === 5) return K;
    var round = 0;
    while (true) {
      var block = concat(pw, K, udata);
      var times = 64, big = new Uint8Array(block.length * times);
      for (var i = 0; i < times; i++) big.set(block, i * block.length);
      var E = aesCbcEncrypt(K.subarray(0, 16), K.subarray(16, 32), big, true);
      var mod = 0;
      for (var q = 0; q < 16; q++) mod += E[q];
      mod %= 3;
      K = await sha(mod === 0 ? 'SHA-256' : (mod === 1 ? 'SHA-384' : 'SHA-512'), E);
      round++;
      if (round >= 64 && E[E.length - 1] <= round - 32) break;
      if (round > 3000) throw new Error('校验密码时出现异常，已停下');
    }
    return K.subarray(0, 32);
  }

  async function keysR6(enc, password) {
    var pw = utf8(password);
    var U = enc.U, O = enc.O;
    var uh = await hash2B(pw, U.subarray(32, 40), new Uint8Array(0), enc.R);
    if (bytesEq(uh.subarray(0, 32), U.subarray(0, 32)) && enc.UE) {
      var uk = await hash2B(pw, U.subarray(40, 48), new Uint8Array(0), enc.R);
      var fk = aesCbcDecryptRaw(uk.subarray(0, 32), ZERO16, enc.UE.subarray(0, 32));
      if (fk) return { key: fk, owner: false };
    }
    var udata = U.subarray(0, 48);
    var oh = await hash2B(pw, O.subarray(32, 40), udata, enc.R);
    if (bytesEq(oh.subarray(0, 32), O.subarray(0, 32)) && enc.OE) {
      var ok = await hash2B(pw, O.subarray(40, 48), udata, enc.R);
      var fk2 = aesCbcDecryptRaw(ok.subarray(0, 32), ZERO16, enc.OE.subarray(0, 32));
      if (fk2) return { key: fk2, owner: true };
    }
    return null;
  }

  async function deriveKey(enc, id0, password) {
    if (enc.R >= 5) return await keysR6(enc, password);
    var pw = padPassword(password);
    var key = await fileKeyR4(enc, id0, pw);
    if (checkUserR4(enc, key, id0)) return { key: key, owner: false };
    var recovered = recoverUserPwR4(enc, password);
    var key2 = await fileKeyR4(enc, id0, recovered);
    if (checkUserR4(enc, key2, id0)) return { key: key2, owner: true };
    return null;
  }

  function objKey(enc, fileKey, num, gen) {
    if (enc.mode === 'aesv3') return fileKey;
    var extra = enc.mode === 'aesv2' ? unbin('sAlT') : new Uint8Array(0);
    var b = new Uint8Array(5 + extra.length);
    b[0] = num & 255; b[1] = (num >> 8) & 255; b[2] = (num >> 16) & 255;
    b[3] = gen & 255; b[4] = (gen >> 8) & 255;
    b.set(extra, 5);
    var h = md5(concat(fileKey, b));
    return enc.mode === 'aesv2' ? h : h.subarray(0, Math.min(enc.keyLen + 5, 16));
  }

  function decryptData(enc, fileKey, num, gen, data, cf) {
    if (!data || !data.length || !cf) return data;
    if (cf.cfm === 'V2') return rc4(objKey(enc, fileKey, num, gen), data);
    var out = aesCbcDecrypt(objKey(enc, fileKey, num, gen), data);
    return out || data;
  }

  function shaEmpty() { return new Uint8Array(0); }

  /* 递归解密字符串；流单独处理 */
  function decryptValue(enc, fileKey, num, gen, val, cf) {
    if (!val) return;
    if (val.t === 's') {
      if (cf) val.v = decryptData(enc, fileKey, num, gen, val.v, cf);
      return;
    }
    if (val.t === 'a') {
      for (var i = 0; i < val.v.length; i++) decryptValue(enc, fileKey, num, gen, val.v[i], cf);
      return;
    }
    if (val.t === 'd') {
      val.v.forEach(function (v) { decryptValue(enc, fileKey, num, gen, v, cf); });
    }
  }

  function streamEncrypted(enc, dict) {
    var type = dictName(dict, 'Type');
    if (type === 'Metadata' && !enc.encryptMetadata) return false;
    var F = dict.v.get('Filter');
    var filters = F ? (F.t === 'a' ? F.v : [F]) : [];
    for (var i = 0; i < filters.length; i++) {
      if (filters[i].t === 'nm' && filters[i].v === 'Crypt') {
        var P = dict.v.get('DecodeParms');
        var pm = P && P.t === 'a' ? P.v[i] : P;
        var nm = pm && pm.t === 'd' ? dictName(pm, 'Name') : 'Identity';
        if (!nm || nm === 'Identity') return false;
        return enc.cf.get(nm) || null;
      }
    }
    return cryptFilter(enc, 'stm');
  }

  /* ---------------- 写出 ---------------- */

  function serializeName(n) {
    var out = '/';
    for (var i = 0; i < n.length; i++) {
      var c = n.charCodeAt(i);
      if (c < 33 || c > 126 || isDelimCode(c) || c === 35) {
        out += '#' + (c < 16 ? '0' : '') + c.toString(16).toUpperCase();
      } else {
        out += n[i];
      }
    }
    return out;
  }

  function hexStr(u8) {
    var s = '<', HEX = '0123456789ABCDEF';
    for (var i = 0; i < u8.length; i++) s += HEX[u8[i] >> 4] + HEX[u8[i] & 15];
    return s + '>';
  }

  function serialize(val, ctx) {
    if (!val) return 'null';
    if (val.t === 'n') {
      var n = val.v;
      if (!isFinite(n)) n = 0;
      return String(n);
    }
    if (val.t === 'nm') return serializeName(val.v);
    if (val.t === 'r') return val.num + ' ' + (val.gen || 0) + ' R';
    if (val.t === 'b') return val.v ? 'true' : 'false';
    if (val.t === 'null') return 'null';
    if (val.t === 's') {
      var data = val.v;
      if (ctx && ctx.enc && !ctx.plain) data = encryptData(ctx.enc, ctx.num, ctx.gen, data);
      return hexStr(data);
    }
    if (val.t === 'a') {
      var parts = [];
      for (var i = 0; i < val.v.length; i++) parts.push(serialize(val.v[i], ctx));
      return '[' + parts.join(' ') + ']';
    }
    if (val.t === 'd') {
      var ps = ['<<'];
      val.v.forEach(function (v, k) {
        ps.push(serializeName(k));
        ps.push(serialize(v, ctx));
      });
      ps.push('>>');
      return ps.join(' ');
    }
    if (val.t === 'kw') return String(val.v);
    return 'null';
  }

  function encryptData(encState, num, gen, data) {
    if (!data.length) return data;
    var key = objKey(encState.enc, encState.fileKey, num, gen);
    if (encState.mode === 'rc4') return rc4(key, data);
    var iv = randomBytes(16);
    return concat(iv, aesCbcEncrypt(key, iv, data, false));
  }

  function Sink() { this.parts = []; this.length = 0; }
  Sink.prototype.str = function (s) {
    this.parts.push(s);
    this.length += s.length;
  };
  Sink.prototype.u8 = function (u) {
    this.parts.push(u);
    this.length += u.length;
  };
  Sink.prototype.result = function () {
    var out = new Uint8Array(this.length), p = 0;
    for (var i = 0; i < this.parts.length; i++) {
      var part = this.parts[i];
      if (typeof part === 'string') {
        for (var j = 0; j < part.length; j++) out[p++] = part.charCodeAt(j) & 255;
      } else {
        out.set(part, p); p += part.length;
      }
    }
    return out;
  };

  function typeOf(obj, name) {
    return obj && obj.value && obj.value.t === 'd' && dictName(obj.value, 'Type') === name;
  }

  function buildPdf(doc, opts) {
    opts = opts || {};
    var encState = opts.encState || null;
    var list = [];
    var gens = new Map();
    doc.objects.forEach(function (o) {
      if (o.role === 'encrypt') return;
      if (typeOf(o, 'XRef') || typeOf(o, 'ObjStm')) return;
      list.push(o);
      gens.set(o.num, o.gen || 0);
    });
    list.sort(function (a, b) { return a.num - b.num; });

    var encNum = encState ? doc.maxNum + 1 : null;
    var sink = new Sink();
    sink.str('%PDF-' + (doc.version || '1.7') + '\n%\xE2\xE3\xCF\xD3\n');
    var offsets = new Map();

    list.forEach(function (o) {
      offsets.set(o.num, sink.length);
      sink.str(o.num + ' ' + (o.gen || 0) + ' obj\n');
      var ctx = { enc: encState, num: o.num, gen: o.gen || 0 };
      if (o.stream) {
        var data = o.streamData != null ? o.streamData : doc.u8.subarray(o.stream.start, o.stream.end);
        if (encState) data = encryptData(encState, o.num, o.gen || 0, data);
        if (o.value.t === 'd') o.value.v.set('Length', numVal(data.length));
        sink.str(serialize(o.value, ctx));
        sink.str('\nstream\n');
        sink.u8(data);
        sink.str('\nendstream');
      } else {
        sink.str(serialize(o.value, ctx));
      }
      sink.str('\nendobj\n');
    });

    if (encState) {
      offsets.set(encNum, sink.length);
      sink.str(encNum + ' 0 obj\n');
      sink.str(serialize(opts.encryptDict, null));
      sink.str('\nendobj\n');
    }

    var size = (encNum || doc.maxNum) + 1;
    var xrefOff = sink.length;
    sink.str('xref\n0 ' + size + '\n');
    sink.str('0000000000 65535 f \n');
    for (var n = 1; n < size; n++) {
      if (offsets.has(n)) {
        var off = String(offsets.get(n));
        while (off.length < 10) off = '0' + off;
        /* 代数必须照抄：加密密钥是按「编号 + 代数」派生的，写成 00000 会让严格阅读器解错 */
        var g = String(n === encNum ? 0 : (gens.get(n) || 0));
        while (g.length < 5) g = '0' + g;
        sink.str(off + ' ' + g + ' n \n');
      } else {
        sink.str('0000000000 65535 f \n');
      }
    }

    var trailer = new Map();
    trailer.set('Size', numVal(size));
    var root = doc.trailer.v.get('Root');
    if (root) trailer.set('Root', root);
    var info = doc.trailer.v.get('Info');
    if (info) trailer.set('Info', info);
    if (opts.id) trailer.set('ID', arrVal([strVal(opts.id, true), strVal(opts.id2 || opts.id, true)]));
    if (encState) trailer.set('Encrypt', refVal(encNum, 0));
    else if (opts.keepEncrypt) {
      /* 只修结构、暂不解密时原来的密码要留着，不能悄悄丢掉保护 */
      var old = doc.trailer.v.get('Encrypt');
      if (old && !(old.t === 'r' && !doc.objects.has(old.num))) trailer.set('Encrypt', old);
    }
    sink.str('trailer\n' + serialize(dictVal(trailer), null) + '\nstartxref\n' + xrefOff + '\n%%EOF\n');
    return sink.result();
  }

  function trailerId(doc) {
    var id = doc.trailer.v.get('ID');
    if (id && id.t === 'a' && id.v.length && id.v[0].t === 's') return id.v[0].v;
    return null;
  }

  /* ---------------- 对外 API ---------------- */

  async function info(bytes) {
    var doc = await readStructure(bytes);
    var got = findEncrypt(doc);
    if (!got) return { encrypted: false };
    var enc = parseEncrypt(got.dict);
    return {
      encrypted: true,
      v: enc.V, r: enc.R, bits: enc.bits,
      aes: enc.mode === 'aesv2' || enc.mode === 'aesv3',
      permissions: decodePermissions(enc.P)
    };
  }

  /* /Encrypt 通常是指向加密字典的间接引用，但 MuPDF 等会直接内嵌在 trailer 里 */
  function findEncrypt(doc) {
    var er = doc.trailer.v.get('Encrypt');
    if (!er) return null;
    if (er.t === 'd') return { dict: er, num: null };
    if (er.t === 'r') {
      var eo = doc.objects.get(er.num);
      if (!eo) throw new Error('加密字典存放在对象流里，这个文件暂不支持');
      return { dict: eo.value, num: er.num };
    }
    throw new Error('PDF 的加密信息不对');
  }

  function decodePermissions(P) {
    var p = P >>> 0;
    return {
      print: !!(p & 4),
      modify: !!(p & 8),
      copy: !!(p & 16),
      annotate: !!(p & 32),
      fill: !!(p & 256),
      extract: !!(p & 512),
      assemble: !!(p & 1024),
      highPrint: !!(p & 2048)
    };
  }

  async function decrypt(bytes, password) {
    var u8 = toU8(bytes);
    var doc = await readStructure(u8);
    var found = findEncrypt(doc);
    if (!found) return { bytes: u8, info: { encrypted: false } };
    var enc = parseEncrypt(found.dict);
    var id0 = trailerId(doc) || new Uint8Array(0);
    var got = await deriveKey(enc, id0, password);
    if (!got) {
      var err = new Error('密码不对，或者这份 PDF 用的不是打开密码');
      err.code = 'BAD_PASSWORD';
      throw err;
    }

    var cfStr = cryptFilter(enc, 'str');
    doc.objects.forEach(function (o, num) {
      if (num === found.num) return;
      decryptValue(enc, got.key, num, o.gen || 0, o.value, cfStr);
      if (o.stream) {
        var cf = streamEncrypted(enc, o.value);
        if (cf) {
          var raw = doc.u8.slice(o.stream.start, o.stream.end);
          var dec = decryptData(enc, got.key, num, o.gen || 0, raw, cf);
          o.streamData = dec;
        }
      }
    });
    for (var i = 0; i < doc.objStms.length; i++) await flattenObjStm(doc, doc.objStms[i]);
    /* 对象流里的字符串要用「装着它的那个流对象」的编号解密，不是它自己的编号 */
    doc.objects.forEach(function (o) {
      if (!o.fromStm || o.innerDone) return;
      o.innerDone = 1;
      decryptValue(enc, got.key, o.stmNum, o.stmGen || 0, o.value, cfStr);
    });

    /* 解出来的新文件不再带密码：加密字典既别写进产物，也别留在 trailer */
    if (found.num != null) {
      var eo = doc.objects.get(found.num);
      if (eo) eo.role = 'encrypt';
    }
    doc.trailer.v.delete('Encrypt');

    var out = buildPdf(doc, { id: trailerId(doc), id2: trailerId(doc) });
    var p = decodePermissions(enc.P);
    /* 用管理密码进来等于有全部权限，限制不再生效 */
    if (got.owner) Object.keys(p).forEach(function (k) { p[k] = true; });
    return {
      bytes: out,
      info: {
        encrypted: true, v: enc.V, r: enc.R, bits: enc.bits,
        owner: got.owner, permissions: p
      }
    };
  }

  var PAD_PERM = null;

  async function encrypt(bytes, opts) {
    opts = opts || {};
    var u8 = toU8(bytes);
    var doc = await readStructure(u8);
    if (doc.trailer.v.get('Encrypt')) throw new Error('这份 PDF 已经有密码了，不能重复加');
    for (var i = 0; i < doc.objStms.length; i++) await flattenObjStm(doc, doc.objStms[i]);

    var id0 = trailerId(doc);
    if (!id0) id0 = randomBytes(16);
    var id1 = randomBytes(16);

    var mode = opts.algorithm || 'aes256';
    var userPw = String(opts.userPassword == null ? '' : opts.userPassword);
    var ownerPw = String(opts.ownerPassword || userPw || '');
    if (!userPw && !ownerPw) throw new Error('至少要填一个密码');
    var P = permBits(opts.permissions || {});

    var encState, encDict;
    if (mode === 'aes256') {
      encState = await makeAES256(userPw, ownerPw, P);
      encDict = encState.dict;
    } else if (mode === 'aes128' || mode === 'rc4') {
      var mk = await makeLegacy(mode, userPw, ownerPw, P, id0);
      encState = mk.state;
      encDict = mk.dict;
    } else {
      throw new Error('不认识的加密方式：' + mode);
    }

    doc.trailer.v.set('ID', arrVal([strVal(id0, true), strVal(id1, true)]));
    var encNum = doc.maxNum + 1;
    doc.objects.set(encNum, { num: encNum, gen: 0, value: encDict, stream: null, role: 'encrypt' });

    var out = buildPdf(doc, {
      encState: encState,
      encryptDict: encDict,
      id: id0, id2: id1
    });
    return { bytes: out, info: { algorithm: mode, permissions: decodePermissions(P) } };
  }

  function permBits(p) {
    var P = 0xFFFFFFFC | 0;
    if (p.print === false) P &= ~4;
    if (p.modify === false) P &= ~8;
    if (p.copy === false) P &= ~16;
    return P | 0;
  }

  function makeDict(entries) {
    var d = new Map();
    Object.keys(entries).forEach(function (k) { d.set(k, entries[k]); });
    return dictVal(d);
  }

  async function makeAES256(userPw, ownerPw, P) {
    var fileKey = randomBytes(32);
    var upw = utf8(userPw);
    var opw = utf8(ownerPw);
    var uvs = randomBytes(8), uks = randomBytes(8);
    var uh = await hash2B(upw, uvs, shaEmpty(), 6);
    var U = concat(uh.subarray(0, 32), uvs, uks);
    var uk = await hash2B(upw, uks, shaEmpty(), 6);
    var UE = aesCbcEncrypt(uk.subarray(0, 32), ZERO16, fileKey, true);

    var ovs = randomBytes(8), oks = randomBytes(8);
    var oh = await hash2B(opw, ovs, U, 6);
    var O = concat(oh.subarray(0, 32), ovs, oks);
    var ok = await hash2B(opw, oks, U, 6);
    var OE = aesCbcEncrypt(ok.subarray(0, 32), ZERO16, fileKey, true);

    var permsPlain = concat(u32le(P), new Uint8Array([255, 255, 255, 255]), new Uint8Array([0x54]), unbin('adb'), randomBytes(4));
    var Perms = aesEcbEncryptBlock(fileKey, permsPlain);

    var stdcf = makeDict({
      Type: nameVal('CryptFilter'),
      CFM: nameVal('AESV3'),
      AuthEvent: nameVal('DocOpen'),
      Length: numVal(32)
    });
    var cf = makeDict({ StdCF: stdcf });
    var dict = makeDict({
      Filter: nameVal('Standard'),
      V: numVal(5), R: numVal(6), Length: numVal(256),
      P: numVal(P),
      O: strVal(O), U: strVal(U), OE: strVal(OE), UE: strVal(UE), Perms: strVal(Perms),
      EncryptMetadata: { t: 'b', v: true },
      CF: cf, StmF: nameVal('StdCF'), StrF: nameVal('StdCF')
    });
    return {
      mode: 'aesv3', fileKey: fileKey, dict: dict,
      enc: { mode: 'aesv3', keyLen: 32, V: 5, R: 6 }
    };
  }

  async function makeLegacy(mode, userPw, ownerPw, P, id0) {
    var keyLen = 16;
    var R = mode === 'rc4' ? 3 : 4;
    var V = mode === 'rc4' ? 2 : 4;
    var upw = padPassword(userPw);
    var opw = padPassword(ownerPw);

    var okey = md5(opw);
    for (var i = 0; i < 50; i++) okey = md5(okey);
    okey = okey.subarray(0, keyLen);
    var O = rc4(okey, upw);
    for (var k = 1; k < 20; k++) O = rc4(xorKey(okey, k), O);

    /* 老式加密（R3/R4）的文件密钥由口令推导而来，不是随机的（算法 2） */
    var fileKey = await fileKeyR4(
      { R: R, keyLen: keyLen, O: O, P: P, encryptMetadata: true }, id0, upw);

    var u = md5(concat(PAD, id0));
    for (var j = 0; j < 20; j++) u = rc4(xorKey(fileKey, j), u);
    var U = concat(u, randomBytes(16));

    var dictMap = {
      Filter: nameVal('Standard'),
      V: numVal(V), R: numVal(R), Length: numVal(128), P: numVal(P),
      O: strVal(O), U: strVal(U)
    };
    var enc = { mode: 'rc4', keyLen: keyLen, V: V, R: R };
    if (mode === 'aes128') {
      var stdcf = makeDict({
        Type: nameVal('CryptFilter'),
        CFM: nameVal('AESV2'),
        AuthEvent: nameVal('DocOpen'),
        Length: numVal(16)
      });
      dictMap.CF = makeDict({ StdCF: stdcf });
      dictMap.StmF = nameVal('StdCF');
      dictMap.StrF = nameVal('StdCF');
      enc.mode = 'aesv2';
    }
    return {
      state: { mode: enc.mode, fileKey: fileKey, enc: enc },
      dict: makeDict(dictMap)
    };
  }

  /* 打开文件前的统一入口：加密就解密，没加密原样返回 */
  async function prepare(bytes, password) {
    var u8 = toU8(bytes);
    var doc = await readStructure(u8);
    if (!doc.trailer.v.get('Encrypt')) return { bytes: u8, info: { encrypted: false } };
    return await decrypt(u8, password == null ? '' : password);
  }

  /* 只做一次快速判断：尾部有 /Encrypt 才去完整解析 */
  function maybeEncrypted(bytes) {
    var u8 = toU8(bytes);
    var tail = bin(u8.subarray(Math.max(0, u8.length - 16384)));
    return tail.indexOf('/Encrypt') >= 0;
  }

  /* 损坏 PDF 修复：重建成一份结构干净的新文件。
     传了 password 就顺手解开；不传（undefined）只修结构、保留原密码，交给界面去问口令。 */
  async function repair(bytes, password) {
    var u8 = toU8(bytes);
    var doc = await readStructure(u8);
    if (!doc.recovered) return { bytes: u8, info: { repaired: false } };
    var enc = findEncrypt(doc);
    if (enc && password != null) {
      var r = await decrypt(u8, password);
      return { bytes: r.bytes, info: { repaired: true, decrypted: true, crypt: r.info, flatPages: !!doc.flatPages } };
    }
    /* 只修结构也要保住密码：先确认加密字典本身是完整的，否则产出的文件谁都打不开 */
    if (enc) parseEncrypt(enc.dict);
    var id = trailerId(doc) || randomBytes(16);
    var out = buildPdf(doc, { id: id, id2: id, keepEncrypt: !!enc });
    return { bytes: out, info: { repaired: true, objects: doc.objects.size, encrypted: !!enc, flatPages: !!doc.flatPages } };
  }

  /* ---------------- 结构体检：分级说清「坏在哪、能不能修」 ---------------- */
  /* 分档语义（错误 / 警告 / 提示 三档 + 「能不能修」的结论）对齐 qpdf --check 的报告风格，
     实现是这里现写的：先用标准交叉引用表判一遍，读不动就再试一次回捞，把回捞的结果当成「可修复」的依据。 */

  function catalogDict(doc) {
    var r = doc.trailer.v.get('Root');
    if (!r) return null;
    if (r.t === 'd') return r;
    if (r.t !== 'r') return null;
    var o = doc.objects.get(r.num);
    return o && o.value && o.value.t === 'd' ? o.value : null;
  }

  /* 沿 /Kids 数真正的页面叶子；对象流没展开时读不到就返回 null，不瞎猜 */
  function countLeaves(doc, fromNum, limit) {
    var seen = {}, n = 0, walked = 0, stack = [fromNum], lost = 0;
    while (stack.length && walked < limit) {
      var num = stack.pop();
      walked++;
      if (seen[num]) continue;
      seen[num] = 1;
      var o = doc.objects.get(num);
      var d = o && o.value && o.value.t === 'd' ? o.value : null;
      if (!d) { lost++; continue; }
      var ty = dictName(d, 'Type');
      if (ty === 'Page') { n++; continue; }
      var kids = d.v.get('Kids');
      if (!kids || kids.t !== 'a') continue;
      for (var i = kids.v.length - 1; i >= 0; i--) {
        var k = kids.v[i];
        if (k && k.t === 'r') stack.push(k.num);
      }
    }
    return { count: n, walked: walked, lost: lost, capped: walked >= limit };
  }

  /* 引用完整性：字典/数组里指向的间接对象，交叉引用表或对象表里必须真的有 */
  function scanRefs(doc, cap) {
    var missing = {}, total = 0, seenNodes = 0;
    var known = function (num) {
      if (doc.objects.has(num)) return true;
      var e = doc.entries.get(num);
      return !!(e && e.type !== 0);
    };
    var walk = function (v) {
      if (!v || seenNodes > cap) return;
      seenNodes++;
      if (v.t === 'r') { total++; if (!known(v.num)) missing[v.num + ' ' + (v.gen || 0) + ' R'] = 1; return; }
      if (v.t === 'a') { v.v.forEach(walk); return; }
      if (v.t === 'd') { v.v.forEach(function (x) { walk(x); }); return; }
    };
    doc.trailer.v.forEach(function (v, k) { if (k !== 'Prev' && k !== 'XRefStm') walk(v); });
    doc.objects.forEach(function (o) { walk(o.value); });
    var nums = Object.keys(missing);
    return { total: total, missing: nums.length, sample: nums.slice(0, 6) };
  }

  /* 特性 → 规范要求的最低版本。对齐 qpdf --check 里「文件自称的版本低于它用到的特性」这一项，
     只列有把握的几条：对象流 / 交叉引用流 / JPEG2000 要 1.5，软掩膜 / 透明组 / JBIG2 要 1.4。
     加密件的正文是密文，这些标记看不见就只按明文外壳判，宁可少报不误报。 */
  var FEATURE_FLOOR = [
    { re: /\/Type\s*\/ObjStm\b/, ver: 1.5, what: '对象流（/ObjStm）' },
    { re: /\/Type\s*\/XRef\b/, ver: 1.5, what: '交叉引用流（/Type /XRef）' },
    { re: /\/JPXDecode\b/, ver: 1.5, what: 'JPEG2000 图像（/JPXDecode）' },
    { re: /\/JBIG2Decode\b/, ver: 1.4, what: 'JBIG2 图像（/JBIG2Decode）' },
    { re: /\/SMask\b/, ver: 1.4, what: '透明软掩膜（/SMask）' },
    { re: /\/S\s*\/Transparency\b/, ver: 1.4, what: '透明组（/Group /S /Transparency）' }
  ];

  async function check(bytes) {
    var t0 = Date.now();
    var u8 = toU8(bytes);
    var s = bin(u8);
    var errors = [], warnings = [], notes = [];
    var bad = function (code, msg) { errors.push({ code: code, msg: msg }); };
    var warn = function (code, msg) { warnings.push({ code: code, msg: msg }); };
    var note = function (code, msg) { notes.push({ code: code, msg: msg }); };

    var head = s.slice(0, 1024);
    var vm = /%PDF-(\d+\.\d+)/.exec(head);
    if (!vm) bad('header', '文件开头没有 %PDF- 版本标记，可能不是 PDF，或头部已被覆盖');
    else note('version', 'PDF 版本 ' + vm[1]);
    if (!/%%EOF/.test(s.slice(Math.max(0, s.length - 1024)))) warn('eof', '结尾没有 %%EOF（多数阅读器仍能容忍）');

    var sx = s.lastIndexOf('startxref');
    if (sx < 0) bad('startxref', '找不到 startxref，交叉引用表的入口已经丢了');
    else {
      var off = readNum(new Lex(s, sx + 9));
      if (off == null) bad('startxref', 'startxref 后面没有偏移量');
      else if (off >= u8.length) bad('xref_offset', 'startxref 指到文件外（偏移 ' + off + '，文件只有 ' + u8.length + ' 字节）');
      else {
        var at = s.substr(off, 24);
        if (!/^xref\b/.test(at) && !/^\d+[ \t\r\n]+\d+[ \t\r\n]+obj/.test(at)) warn('xref_offset', 'startxref 指向的位置不像交叉引用表（这里读到「' + at.replace(/\s+/g, ' ').trim().slice(0, 12) + '」）');
      }
    }
    /* xref 流（PDF 1.5+）本来就没有 trailer 关键字，只有尾部确实找不到 /Type /XRef 才算缺 */
    if (s.indexOf('trailer') < 0 && !/\/Type\s*\/XRef\b/.test(s.slice(Math.max(0, s.length - 65536)))) warn('trailer', '文件里没有 trailer 段');

    if (vm) {
      var declaredVer = parseFloat(vm[1]);
      for (var fv = 0; fv < FEATURE_FLOOR.length; fv++) {
        var f = FEATURE_FLOOR[fv];
        if (declaredVer < f.ver && f.re.test(s)) {
          warn('version', '文件自称 ' + vm[1] + '，但里面的' + f.what + '要 ' + f.ver.toFixed(1) + ' 以上才合规（多数阅读器仍能读，严格的归档校验会拦）');
        }
      }
    }

    var doc = null, brokenWhy = null, enc = null, crypt = null;
    try {
      doc = await readStructByXref(u8);
    } catch (e) {
      brokenWhy = (e && e.message) || String(e);
      doc = null;
    }

    if (doc) {
      try {
        enc = findEncrypt(doc);
      } catch (e0) {
        bad('encrypt', (e0 && e0.message) || '加密字典读不通');
      }
      if (enc) {
        try {
          var encInfo = parseEncrypt(enc.dict);
          crypt = { r: encInfo.R, v: encInfo.V, bits: encInfo.bits, mode: encInfo.mode };
          note('encrypt', '带打开密码：' + encInfo.bits + ' 位（R' + encInfo.R + '）');
          var needVer = encInfo.R >= 5 ? 1.7 : (encInfo.V >= 4 ? 1.6 : (encInfo.R >= 3 ? 1.4 : 1.3));
          if (vm && needVer && parseFloat(vm[1]) < needVer) {
            warn('version', '加密方式是 R' + encInfo.R + '（' + encInfo.bits + ' 位），要 PDF ' + needVer.toFixed(1) + ' 以上才合规，但文件自称 ' + vm[1]);
          }
        } catch (e2) {
          bad('encrypt', (e2 && e2.message) || '加密字典读不通');
        }
      }
      /* 加密件的正文对象是密文，目录读不出 /Type 属正常，不能算结构损坏 */
      if (!hasCatalog(doc)) {
        if (enc) note('encrypt', '对象内容是密文，页数要解锁后才数得出，这次只体检外壳');
        else brokenWhy = '交叉引用表读得动，但找不到文档目录（/Root）';
      }
    }

    /* 对象流里的内层对象在没有口令时解不开，这时按引用判缺会误报，所以只按交叉引用表算 */
    var flatable = doc && !enc && doc.objStms && doc.objStms.length;
    if (flatable) {
      for (var fi = 0; fi < doc.objStms.length; fi++) {
        try { await flattenObjStm(doc, doc.objStms[fi]); } catch (e3) { /* 打不开就先不算它 */ }
      }
    }

    var pages = null, objects = null;
    if (doc) {
      objects = doc.objects.size;
      var sz = dictNum(doc.trailer, 'Size');
      if (sz != null && doc.maxNum >= sz) warn('size', 'trailer 的 /Size 写 ' + sz + '，但交叉引用表里出现更大的对象号 ' + doc.maxNum);
      var cat = catalogDict(doc);
      if (cat) {
        var ty = dictName(cat, 'Type');
        if (ty && ty !== 'Catalog') bad('root', '/Root 指向的对象是 /' + ty + '，不是 /Catalog');
        var pr = cat.v.get('Pages');
        if (!pr) bad('root', '文档目录里没有 /Pages，读不出页树');
        else if (pr.t === 'r') {
          var res = countLeaves(doc, pr.num, 20000);
          if (res.lost && !flatable) pages = null;
          else pages = res.count;
          if (res.capped) warn('pages', '页树节点超过 2 万，页数按上限截断统计');
          var declared = null;
          var po = doc.objects.get(pr.num);
          if (po && po.value && po.value.t === 'd') declared = dictNum(po.value, 'Count');
          if (declared != null && pages != null && declared !== pages) {
            bad('count', '/Pages 声明有 ' + declared + ' 页，实际沿 /Kids 数到 ' + pages + ' 页');
          }
        }
      }
      var refs = scanRefs(doc, 400000);
      if (refs.missing) {
        warn('ref', '有 ' + refs.missing + ' 个引用指向不存在的对象（如 ' + refs.sample.join('、') + '）');
      }
    }

    var rep = {
      ok: false, level: '', version: vm ? vm[1] : null,
      pages: pages, objects: objects,
      encrypted: !!enc, crypt: crypt,
      errors: errors, warnings: warnings, notes: notes,
      repair: null, ms: Date.now() - t0
    };

    /* 同一句「找不到 startxref」底层还会再抛一次，别在报告里重复列 */
    var dup = function (msg) {
      return errors.some(function (x) {
        return x.msg === msg || (x.code === 'startxref' && /startxref/.test(msg));
      });
    };
    if (brokenWhy && !dup(brokenWhy)) bad('xref', brokenWhy);

    if (errors.length) {
      var rec = null, recErr = null;
      try { rec = await recoverStructure(u8); } catch (e4) { recErr = (e4 && e4.message) || String(e4); }
      if (rec) {
        var rp = null;
        var cat2 = catalogDict(rec);
        if (cat2) {
          var pr2 = cat2.v.get('Pages');
          if (pr2 && pr2.t === 'r') rp = countLeaves(rec, pr2.num, 20000).count;
        }
        rep.repair = {
          possible: true, flatPages: !!rec.flatPages, objects: rec.objects.size, pages: rp,
          keptTrailer: !!(rec.trailer.v.get('Root') && rec.trailer.v.get('Root').t === 'r' && !isSynth(rec, rec.trailer.v.get('Root').num))
        };
        note('repair', '可以重建：扫回 ' + rec.objects.size + ' 个对象' +
          (rp != null ? '、认得出 ' + rp + ' 页' : '') +
          (rec.flatPages ? '；页树要按对象号合成（页序可能和原件目录不同）' : '；原来的页树还能接回去'));
      } else {
        rep.repair = { possible: false, objects: 0, pages: null, flatPages: false, why: recErr || '文件里扫不到任何可解析的对象' };
      }
    }

    rep.level = errors.length ? (rep.repair && rep.repair.possible ? '可修复' : '救不回')
      : (warnings.length ? '有警告' : '健康');
    rep.ok = !errors.length;
    return rep;
  }

  function isSynth(doc, num) {
    var o = doc.objects.get(num);
    return !!(o && o.synth);
  }

  PT.crypt = {
    info: info,
    decrypt: decrypt,
    encrypt: encrypt,
    prepare: prepare,
    repair: repair,
    check: check,
    maybeEncrypted: maybeEncrypted,
    decodePermissions: decodePermissions,
    _internals: {
      md5: md5, rc4: rc4, aesExpand: aesExpand,
      aesEncBlock: function (key, block) { return aesEncBlock(aesExpand(key), block); },
      aesDecBlock: function (key, block) { return aesDecBlock(aesExpand(key), block); },
      aesCbcEncrypt: aesCbcEncrypt, aesCbcDecrypt: aesCbcDecrypt,
      readStructure: readStructure, serialize: serialize,
      parseEncrypt: parseEncrypt, deriveKey: deriveKey, trailerId: trailerId
    }
  };
})(typeof window !== 'undefined' ? window : globalThis);
