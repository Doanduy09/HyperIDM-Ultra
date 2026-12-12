import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomFillSync } from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { DownloadJob } from '../engine.js';

const mib = 1024 * 1024;
const payload = randomFillSync(Buffer.alloc(24 * mib));
const expected = createHash('sha256').update(payload).digest('hex');
const engine = process.env.BENCH_ENGINE || 'js';
const idm = process.env.BENCH_IDM_EXE;
assert.ok(['js', 'go'].includes(engine), 'BENCH_ENGINE must be js or go');
process.env.DUYTAI_DISABLE_NATIVE = engine === 'go' ? '0' : '1';
const rounds = Number(process.env.BENCH_ROUNDS || 1);
assert.ok(Number.isInteger(rounds) && rounds >= 1 && rounds <= 10);

function originFixture(shared) {
  const streams = new Set();
  const server = http.createServer((req, res) => {
    const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range || '');
    const start = range ? Number(range[1]) : 0;
    if (start >= payload.length) {
      res.writeHead(416, { 'Content-Range': `bytes */${payload.length}` }).end();
      return;
    }
    const end = Math.min(payload.length - 1, range?.[2] ? Number(range[2]) : payload.length - 1);
    const headers = { 'Content-Length': end - start + 1, 'Accept-Ranges': 'bytes', ETag: '"bench-auto"' };
    if (range) headers['Content-Range'] = `bytes ${start}-${end}/${payload.length}`;
    res.writeHead(range ? 206 : 200, headers);
    const stream = { res, offset: start, end };
    streams.add(stream);
    res.on('close', () => streams.delete(stream));
  });
  const timer = setInterval(() => {
    const slots = [...streams].filter(({ res }) => !res.destroyed && !res.writableNeedDrain);
    const allowance = shared ? Math.floor((8 * mib / 50) / Math.max(1, slots.length)) : Math.floor(2 * mib / 50);
    for (const stream of slots) {
      const end = Math.min(stream.end + 1, stream.offset + allowance);
      const data = payload.subarray(stream.offset, end);
      stream.offset = end;
      if (end > stream.end) {
        streams.delete(stream);
        stream.res.end(data);
      } else {
        stream.res.write(data);
      }
    }
  }, 20);
  server.once('close', () => clearInterval(timer));
  return server;
}

async function runIdm(url, file) {
  const child = spawn(idm, ['/d', url, '/p', path.dirname(file), '/f', path.basename(file), '/n', '/q'], {
    windowsHide: true, stdio: 'ignore'
  });
  let spawnError;
  child.once('error', (error) => { spawnError = error; });
  child.unref();
  const deadline = performance.now() + 45000;
  while (performance.now() < deadline) {
    if (spawnError) throw spawnError;
    const st = await fs.stat(file).catch(() => null);
    if (st?.size === payload.length) {
      const data = await fs.readFile(file).catch(() => null);
      if (data && createHash('sha256').update(data).digest('hex') === expected) return;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error('IDM did not produce the expected file within 45 seconds');
}

const results = [];
for (const shared of [true, false]) {
  const server = originFixture(shared);
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  try {
    const url = `http://127.0.0.1:${server.address().port}/bench.bin`;
    const modes = idm ? ['auto', 4, 128, 'IDM'] : ['auto', 4, 128];
    for (let round = 0; round < rounds; round++) {
      for (const mode of [...modes.slice(round % modes.length), ...modes.slice(0, round % modes.length)]) {
        const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'duytai-auto-'));
        if (mode === 'IDM') {
          const file = path.join(dir, 'bench.bin');
          try {
            const start = performance.now();
            await runIdm(url, file);
            const ms = Math.round(performance.now() - start);
            results.push({ scenario: shared ? 'shared-8-MiB/s' : 'per-connection-2-MiB/s', round: round + 1,
              mode, engine: 'IDM', ms, mibPerSecond: Number((payload.length / mib * 1000 / ms).toFixed(2)),
              peakWorkers: null, hedgeBytes: null });
          } catch (error) {
            console.error(error.message);
            process.exitCode = 1;
          } finally {
            await fs.unlink(file).catch(() => {});
            await fs.rmdir(dir).catch(() => {});
          }
          continue;
        }
        const job = new DownloadJob({
          url, saveDir: dir, fileName: 'bench.bin',
          maxConnections: mode === 'auto' ? 128 : mode,
          connectionMode: mode === 'auto' ? 'auto' : 'manual'
        });
        try {
          const start = performance.now();
          const state = await new Promise((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error('Download exceeded 45 seconds')), 45000);
            job.once('completed', (result) => { clearTimeout(timer); resolve(result); });
            job.on('update', (result) => {
              if (result.status === 'error') { clearTimeout(timer); reject(new Error(result.error)); }
            });
            job.start().catch((error) => { clearTimeout(timer); reject(error); });
          });
          const ms = Math.round(performance.now() - start);
          const data = await fs.readFile(state.filePath);
          assert.equal(data.length, payload.length);
          assert.equal(createHash('sha256').update(data).digest('hex'), expected);
          assert.equal(state.engineUsed, engine, 'benchmark must use the requested engine');
          assert.ok(state.peakActiveWorkers > 0, 'benchmark must record the worker peak');
          results.push({ scenario: shared ? 'shared-8-MiB/s' : 'per-connection-2-MiB/s', round: round + 1,
            mode, engine, ms, mibPerSecond: Number((payload.length / mib * 1000 / ms).toFixed(2)),
            peakWorkers: state.peakActiveWorkers, hedgeBytes: state.hedgeBytes });
        } finally {
          if (job.status !== 'completed') await job.pause().catch(() => {});
          // The directory is unique to the run. Only remove direct children created by this fixture.
          for (const name of await fs.readdir(dir)) await fs.unlink(path.join(dir, name));
          await fs.rmdir(dir);
        }
      }
    }
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}
console.table(results);
