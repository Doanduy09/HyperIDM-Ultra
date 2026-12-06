// [VERIFIED-GOLDEN: part2-off-main-thread-hash-worker | 2026-12-06 | DO NOT MODIFY UNLESS TARGETED]
'use strict';
const { parentPort } = require('worker_threads');
const fs = require('fs');
const crypto = require('crypto');

const HASH_READ_CHUNK = 4 * 1024 * 1024;

let activeGen = 0;
let activeAlgo = 'sha256';
let activeHash = null;
let hashedOffset = 0;
let dirty = false;

function resetState(gen, algo) {
  activeGen = gen;
  activeAlgo = algo || 'sha256';
  activeHash = crypto.createHash(activeAlgo);
  hashedOffset = 0;
  dirty = false;
}

async function pumpRange(filePath, start, end) {
  if (end <= start) return 0;
  const stream = fs.createReadStream(filePath, {
    start,
    end: end - 1,
    highWaterMark: HASH_READ_CHUNK
  });
  let readTotal = 0;
  for await (const chunk of stream) {
    activeHash.update(chunk);
    readTotal += chunk.length;
  }
  return readTotal;
}

let queue = Promise.resolve();

parentPort.on('message', (msg) => {
  if (!msg || typeof msg !== 'object') return;
  if (msg.cmd === 'close') {
    process.exit(0);
  }
  queue = queue.then(async () => {
    const { id, cmd, gen, algo, filePath, start, end, totalBytes } = msg;
    try {
      if (cmd === 'reset') {
        resetState(gen, algo);
        parentPort.postMessage({ id, gen, ok: true });
        return;
      }

      if (cmd === 'pump') {
        if (!activeHash || gen !== activeGen || algo !== activeAlgo) {
          if (gen < activeGen) {
            parentPort.postMessage({ id, gen, ok: true, ignored: true, offset: hashedOffset });
            return;
          }
          resetState(gen, algo);
        }
        if (dirty || start !== hashedOffset) {
          resetState(gen, algo);
        }
        const from = hashedOffset;
        if (end <= from) {
          parentPort.postMessage({ id, gen, ok: true, bytesRead: 0, offset: hashedOffset });
          return;
        }
        try {
          const n = await pumpRange(filePath, from, end);
          hashedOffset += n;
          parentPort.postMessage({ id, gen, ok: true, bytesRead: n, offset: hashedOffset });
        } catch (err) {
          // Partial read error may have mutated digest; mark dirty so next call rehashes cleanly from byte 0.
          dirty = true;
          parentPort.postMessage({ id, gen, ok: false, error: err.message });
        }
        return;
      }

      if (cmd === 'finalize') {
        if (!activeHash || gen !== activeGen || algo !== activeAlgo || dirty || (totalBytes != null && totalBytes < hashedOffset)) {
          resetState(gen, algo);
        }
        if (totalBytes == null || totalBytes > hashedOffset) {
          const n = await pumpRange(filePath, hashedOffset, totalBytes);
          hashedOffset += n;
        }
        const hex = activeHash.digest('hex');
        activeHash = null;
        dirty = true;
        parentPort.postMessage({ id, gen, ok: true, hex, offset: hashedOffset });
      }
    } catch (err) {
      dirty = true;
      parentPort.postMessage({ id, gen, ok: false, error: err.message || String(err) });
    }
  });
});
// [/VERIFIED-GOLDEN]
