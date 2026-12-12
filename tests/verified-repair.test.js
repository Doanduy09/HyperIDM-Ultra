const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const { once } = require('node:events');
const { createHash } = require('node:crypto');
const { makeRepairManifest, readRepairManifest, repairWithManifest, requestBlock } = require('../verified-repair');

const sha = data => createHash('sha256').update(data).digest('hex');

test('Verified repair reuses good blocks, retries a bad mirror and leaves input unchanged', async (t) => {
  const blockSize = 64 * 1024;
  const correct = Buffer.concat([Buffer.alloc(blockSize, 0x41), Buffer.alloc(blockSize, 0x61), Buffer.alloc(123, 0x62)]);
  const corrupt = Buffer.from(correct);
  corrupt[blockSize + 7] ^= 0xff;
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'duytai-repair-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const good = path.join(dir, 'reference.bin'), manifest = path.join(dir, 'manifest.json');
  const source = path.join(dir, 'corrupt.bin'), output = path.join(dir, 'recovered.bin');
  await fs.writeFile(good, correct);
  await fs.writeFile(source, corrupt);
  const attempts = [];
  const server = http.createServer((req, res) => {
    const [, start, end] = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range).map(Number);
    attempts.push([req.url, start, end]);
    const data = req.url === '/mirror-bad' ? corrupt : correct;
    res.writeHead(206, { 'Content-Range': 'bytes ' + start + '-' + end + '/' + correct.length,
      'Content-Length': end - start + 1 });
    res.end(data.subarray(start, end + 1));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.closeAllConnections());
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = 'http://127.0.0.1:' + server.address().port;
  // The fixture supplies a pinned loopback address instead of invoking the production public-URL validator.
  const validate = async (url) => Object.assign(new URL(url), { _resolvedAddresses: ['127.0.0.1'] });
  await makeRepairManifest(good, manifest, [base + '/mirror-bad', base + '/mirror-good'], blockSize);
  const raw = await readRepairManifest(manifest);
  const repaired = await repairWithManifest(source, output, raw,
    (url, start, length, size) => requestBlock(url, start, length, size, { validate }));
  assert.equal(repaired.reusedBytes, blockSize + 123);
  assert.equal(repaired.downloadedBytes, blockSize);
  assert.deepEqual(attempts, [['/mirror-bad', blockSize, 2 * blockSize - 1], ['/mirror-good', blockSize, 2 * blockSize - 1]]);
  assert.deepEqual(await fs.readFile(output), correct);
  assert.deepEqual(await fs.readFile(source), corrupt);
  assert.equal(repaired.sha256, sha(correct));
  await assert.rejects(repairWithManifest(source, output, raw), /đã tồn tại/);
  await assert.rejects(repairWithManifest(source, path.join(dir, 'unverified.bin'), { ...raw, sha256: '0'.repeat(64) },
    (_url, start, length) => Promise.resolve(correct.subarray(start, start + length))), /SHA-256 toàn tệp/);
  assert.ok(!(await fs.readdir(dir)).some(name => name.includes('.duytai-repair-') || name === 'unverified.bin'));
});

test('Verified Range requests reject unsafe destinations and 200 responses instead of downloading everything', async (t) => {
  const server = http.createServer((_req, res) => res.writeHead(200).end('full response'));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const url = 'http://127.0.0.1:' + server.address().port + '/file';
  await assert.rejects(requestBlock(url, 0, 3, 13), /private|loopback/i);
  const validate = async (value) => Object.assign(new URL(value), { _resolvedAddresses: ['127.0.0.1'] });
  await assert.rejects(requestBlock(url, 0, 3, 13, { validate }), /phạm vi byte/);
});
