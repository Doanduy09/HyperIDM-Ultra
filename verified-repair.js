'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
const { assertSafeRemoteUrl, hashFile } = require('./idm-features');

const MIN_BLOCK = 64 * 1024;
const MAX_BLOCK = 1024 * 1024;
const MAX_PARTS = 65536;
const MAX_MANIFEST_BYTES = 5 * 1024 * 1024;
const SHA256 = /^[a-f0-9]{64}$/i;

function parseRepairManifest(input) {
  if (!input || input.version !== 1 || typeof input.sha256 !== 'string' || !SHA256.test(input.sha256) ||
      !Number.isSafeInteger(input.size) || input.size < 1 ||
      !Number.isSafeInteger(input.blockSize) || input.blockSize < MIN_BLOCK || input.blockSize > MAX_BLOCK ||
      !Array.isArray(input.blocks) || input.blocks.length !== Math.ceil(input.size / input.blockSize) ||
      input.blocks.length > MAX_PARTS || !input.blocks.every(hash => typeof hash === 'string' && SHA256.test(hash)) ||
      !Array.isArray(input.mirrors) || input.mirrors.length < 1 || input.mirrors.length > 8) {
    throw new Error('Bản kê cần version 1, kích thước, SHA-256 toàn tệp, SHA-256 từng khối và 1–8 mirror');
  }
  const mirrors = input.mirrors.map((value) => {
    if (typeof value !== 'string' || value.length > 4096) throw new Error('URL mirror không hợp lệ');
    const url = new URL(value);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
      throw new Error('Mirror phải là URL HTTP/HTTPS không có thông tin đăng nhập');
    }
    url.hash = '';
    return url.href;
  });
  return { size: input.size, blockSize: input.blockSize, sha256: input.sha256.toLowerCase(),
    blocks: input.blocks.map(hash => hash.toLowerCase()), mirrors: [...new Set(mirrors)] };
}

async function readRepairManifest(file) {
  const handle = await fs.open(file, 'r');
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > MAX_MANIFEST_BYTES) throw new Error('Tệp bản kê vượt giới hạn 5 MiB hoặc không phải tệp thường');
    const buffer = Buffer.alloc(stat.size);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    if (bytesRead !== buffer.length) throw new Error('Tệp bản kê đã thay đổi khi đọc');
    return JSON.parse(buffer.toString('utf8').replace(/^\uFEFF/, ''));
  } finally {
    await handle.close();
  }
}

async function requestBlock(url, start, length, size, { validate = assertSafeRemoteUrl, redirects = 0 } = {}) {
  const parsed = await validate(url);
  if (parsed.username || parsed.password || !['http:', 'https:'].includes(parsed.protocol) || !parsed._resolvedAddresses?.length) {
    throw new Error('Không xác minh được địa chỉ mirror');
  }
  const end = start + length - 1;
  const result = await new Promise((resolve, reject) => {
    const transport = parsed.protocol === 'https:' ? https : http;
    const addresses = parsed._resolvedAddresses.map(address => ({ address, family: net.isIP(address) }));
    const req = transport.get(parsed, {
      agent: false,
      signal: AbortSignal.timeout(15000),
      headers: { Range: 'bytes=' + start + '-' + end, 'Accept-Encoding': 'identity' },
      lookup(_hostname, options, callback) {
        if (options.all) callback(null, addresses);
        else callback(null, addresses[0].address, addresses[0].family);
      }
    }, (res) => {
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
        res.destroy();
        try { resolve({ redirect: new URL(res.headers.location, parsed) }); } catch (error) { reject(error); }
        return;
      }
      const encoding = String(res.headers['content-encoding'] || 'identity').toLowerCase();
      if (res.statusCode !== 206 || res.headers['content-range'] !== 'bytes ' + start + '-' + end + '/' + size ||
          encoding !== 'identity' || (res.headers['content-length'] && Number(res.headers['content-length']) !== length)) {
        res.destroy();
        reject(new Error('Mirror trả sai phạm vi byte'));
        return;
      }
      const buffer = Buffer.allocUnsafe(length);
      let received = 0;
      res.on('data', chunk => {
        if (received + chunk.length > length) {
          res.destroy(new Error('Mirror gửi quá số byte yêu cầu'));
          return;
        }
        chunk.copy(buffer, received);
        received += chunk.length;
      });
      res.on('end', () => {
        if (received !== length) reject(new Error('Khối tải về chưa đủ byte'));
        else resolve({ buffer });
      });
      res.on('error', reject);
    });
    req.on('error', reject);
  });
  if (!result.redirect) return result.buffer;
  if (redirects >= 4 || parsed.protocol === 'https:' && result.redirect.protocol !== 'https:') {
    throw new Error('Mirror chuyển hướng không hợp lệ');
  }
  return requestBlock(result.redirect.href, start, length, size, { validate, redirects: redirects + 1 });
}

const digest = buffer => crypto.createHash('sha256').update(buffer).digest('hex');

async function makeRepairManifest(inputFile, manifestFile, mirrors, blockSize = MAX_BLOCK) {
  if (!Number.isSafeInteger(blockSize) || blockSize < MIN_BLOCK || blockSize > MAX_BLOCK ||
      !Array.isArray(mirrors) || mirrors.length < 1 || mirrors.length > 8) {
    throw new Error('Kích thước khối không hợp lệ hoặc thiếu mirror');
  }
  const source = await fs.open(inputFile, 'r');
  try {
    const initial = await source.stat();
    if (!initial.isFile() || initial.size < 1 || Math.ceil(initial.size / blockSize) > MAX_PARTS) {
      throw new Error('Nguồn tạo bản kê phải là tệp thường có kích thước trong giới hạn');
    }
    const hash = crypto.createHash('sha256');
    const blocks = [];
    const buffer = Buffer.allocUnsafe(blockSize);
    for (let offset = 0; offset < initial.size;) {
      const length = Math.min(blockSize, initial.size - offset);
      const { bytesRead } = await source.read(buffer, 0, length, offset);
      if (bytesRead <= 0) throw new Error('Tệp gốc đã thay đổi trong lúc tạo bản kê');
      let filled = bytesRead;
      while (filled < length) {
        const more = await source.read(buffer, filled, length - filled, offset + filled);
        if (more.bytesRead <= 0) throw new Error('Tệp gốc đã thay đổi trong lúc tạo bản kê');
        filled += more.bytesRead;
      }
      const piece = buffer.subarray(0, length);
      hash.update(piece);
      blocks.push(digest(piece));
      offset += length;
    }
    const final = await source.stat();
    if (initial.size !== final.size || initial.mtimeMs !== final.mtimeMs || initial.ctimeMs !== final.ctimeMs) {
      throw new Error('Tệp gốc đã thay đổi trong lúc tạo bản kê');
    }
    const raw = { version: 1, size: initial.size, blockSize, mirrors, blocks, sha256: hash.digest('hex') };
    const checked = parseRepairManifest(raw);
    await fs.writeFile(manifestFile, JSON.stringify(raw, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    return { size: checked.size, blocks: checked.blocks.length, sha256: checked.sha256 };
  } finally {
    await source.close().catch(() => {});
  }
}


async function repairWithManifest(inputFile, outputFile, rawManifest, fetchBlock = requestBlock) {
  const manifest = parseRepairManifest(rawManifest);
  const input = path.resolve(inputFile);
  const output = path.resolve(outputFile);
  if (process.platform === 'win32' ? input.toLowerCase() === output.toLowerCase() : input === output) {
    throw new Error('Tệp đầu ra phải khác tệp gốc');
  }
  const existing = await fs.lstat(output).catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return null;
  });
  if (existing) throw new Error('Tệp đầu ra đã tồn tại');
  const partial = output + '.duytai-repair-' + crypto.randomUUID();
  const source = await fs.open(input, 'r');
  let target;
  let ownsPartial = false;
  let reusedBytes = 0;
  let downloadedBytes = 0;
  let preferredMirror = 0;
  try {
    const stat = await source.stat();
    if (!stat.isFile()) throw new Error('Đầu vào phải là tệp thường');
    target = await fs.open(partial, 'wx', 0o600);
    ownsPartial = true;
    for (let index = 0; index < manifest.blocks.length; index++) {
      const start = index * manifest.blockSize;
      const length = Math.min(manifest.blockSize, manifest.size - start);
      const expected = manifest.blocks[index];
      let data = Buffer.allocUnsafe(length);
      const { bytesRead } = await source.read(data, 0, length, start);
      if (bytesRead === length && digest(data) === expected) {
        reusedBytes += length;
      } else {
        data = null;
        for (let attempt = 0; attempt < manifest.mirrors.length; attempt++) {
          const mirror = (preferredMirror + attempt) % manifest.mirrors.length;
          const block = await fetchBlock(manifest.mirrors[mirror], start, length, manifest.size).catch(() => null);
          if (Buffer.isBuffer(block) && block.length === length && digest(block) === expected) {
            data = block;
            preferredMirror = mirror;
            break;
          }
        }
        if (!data) throw new Error('Không tìm được dữ liệu đúng SHA-256 cho khối ' + (index + 1));
        downloadedBytes += length;
      }
      let written = 0;
      while (written < length) {
        const result = await target.write(data, written, length - written, start + written);
        if (result.bytesWritten <= 0) throw new Error('Không ghi được khối đã xác minh');
        written += result.bytesWritten;
      }
    }
    await target.sync();
    await target.close();
    target = null;
    const hashes = await hashFile(partial, ['sha256']);
    if (hashes.sha256 !== manifest.sha256) throw new Error('SHA-256 toàn tệp không khớp bản kê');
    await fs.link(partial, output);
    return { output, reusedBytes, downloadedBytes, sha256: hashes.sha256 };
  } finally {
    await target?.close().catch(() => {});
    await source.close().catch(() => {});
    if (ownsPartial) await fs.unlink(partial).catch(() => {});
  }
}

module.exports = { parseRepairManifest, readRepairManifest, makeRepairManifest, repairWithManifest, requestBlock };
