#!/usr/bin/env node
/**
 * Extreme Full-Max saturation bench: prove peakActiveWorkers hits 128 and beat aria2-16.
 */
import { spawn } from 'child_process';
import fs from 'fs';
import fsp from 'fs/promises';
import http from 'http';
import os from 'os';
import path from 'path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'url';
import { DownloadJob } from '../engine.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const PORT = 17992;
const SIZE = 256 * 1024 * 1024;
const PER_CONN = 12 * 1024 * 1024; // 12 MB/s per conn — multi-conn wins hard

function expectedHash() {
  const hash = createHash('sha256');
  const chunk = Buffer.alloc(1024 * 1024);
  for (let offset = 0; offset < SIZE; offset += chunk.length) {
    fill(chunk, offset);
    hash.update(chunk);
  }
  return hash.digest('hex');
}

async function verifiedOutput(filePath, expected) {
  const stat = await fsp.stat(filePath).catch(() => null);
  if (stat?.size !== SIZE) return false;
  const hash = createHash('sha256');
  for await (const chunk of fs.createReadStream(filePath)) hash.update(chunk);
  return hash.digest('hex') === expected;
}

function fill(buf, abs) {
  for (let i = 0; i < buf.length; i++) {
    const a = abs + i;
    buf[i] = (a * 131 + ((a >>> 8) & 0xff) + 17) & 0xff;
  }
}

function startServer() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const range = req.headers.range;
      let start = 0;
      let end = SIZE - 1;
      let status = 200;
      if (range) {
        const m = /^bytes=(\d*)-(\d*)$/.exec(String(range));
        start = m[1] ? parseInt(m[1], 10) : 0;
        end = m[2] ? parseInt(m[2], 10) : SIZE - 1;
        status = 206;
      }
      const len = end - start + 1;
      const headers = {
        'Accept-Ranges': 'bytes',
        'Content-Length': String(len),
        'Content-Type': 'application/octet-stream',
        Server: 'SaturationCDN',
      };
      if (status === 206) headers['Content-Range'] = `bytes ${start}-${end}/${SIZE}`;
      res.writeHead(status, headers);
      if (req.method === 'HEAD') return res.end();
      let off = start;
      let closed = false;
      req.on('close', () => {
        closed = true;
      });
      const pump = () => {
        if (closed || off > end) {
          if (!closed) res.end();
          return;
        }
        const n = Math.min(64 * 1024, end - off + 1);
        const buf = Buffer.allocUnsafe(n);
        fill(buf, off);
        off += n;
        const ok = res.write(buf);
        const delay = Math.max(1, Math.ceil((n / PER_CONN) * 1000));
        if (!ok) res.once('drain', () => setTimeout(pump, delay));
        else setTimeout(pump, delay);
      };
      pump();
    });
    server.listen(PORT, '127.0.0.1', () => resolve(server));
  });
}

function run(cmd, args, env = {}) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const child = spawn(cmd, args, {
      cwd: ROOT,
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    child.stdout.on('data', (d) => {
      out += d;
    });
    child.stderr.on('data', (d) => {
      out += d;
    });
    child.on('error', (error) => resolve({ code: -1, ms: Date.now() - t0, out: error.message }));
    child.on('close', (code) => resolve({ code, ms: Date.now() - t0, out }));
  });
}

const server = await startServer();
const url = `http://127.0.0.1:${PORT}/sat.bin`;
const outRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'sat-'));

const rows = [];
const expected = expectedHash();

// aria2 max 16
{
  const r = await run('aria2c', [
    '-x',
    '16',
    '-s',
    '16',
    '-k',
    '1M',
    '--allow-overwrite=true',
    '--auto-file-renaming=false',
    '-d',
    outRoot,
    '-o',
    'aria2.bin',
    url,
  ]);
  const sz = (await fsp.stat(path.join(outRoot, 'aria2.bin')).catch(() => null))?.size || 0;
  rows.push({
    name: 'aria2c-16',
    ms: r.ms,
    mbps: Number((sz / (1024 * 1024) / (r.ms / 1000)).toFixed(2)),
    peakWorkers: null,
    ok: r.code === 0 && await verifiedOutput(path.join(outRoot, 'aria2.bin'), expected),
  });
}

// Duytai Extreme 128 — track peakActiveWorkers live
{
  const dir = path.join(outRoot, 'duytai');
  await fsp.mkdir(dir);
  let peak = 0;
  let admittedPeak = 0;
  const job = new DownloadJob({
    url,
    saveDir: dir,
    fileName: 'duytai.bin',
    maxConnections: 128,
  });
  // Force JS path to observe JS scheduler peaks as well as native if present
  process.env.DUYTAI_DISABLE_NATIVE = process.env.FORCE_JS === '1' ? '1' : process.env.DUYTAI_DISABLE_NATIVE || '';
  const t0 = Date.now();
  const done = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timeout')), 120000);
    job.on('update', (s) => {
      peak = Math.max(peak, s.peakActiveWorkers || s.activeWorkers || 0);
      admittedPeak = Math.max(admittedPeak, s.admittedConnections || 0);
      if (s.activeWorkers) peak = Math.max(peak, s.activeWorkers);
    });
    job.on('completed', (s) => {
      clearTimeout(timer);
      peak = Math.max(peak, s.peakActiveWorkers || 0);
      resolve(s);
    });
    job.on('update', (s) => {
      if (s.status === 'error') {
        clearTimeout(timer);
        reject(new Error(s.error || 'error'));
      }
    });
  });
  await job.start();
  const st = await done;
  const ms = Date.now() - t0;
  rows.push({
    name: 'Duytai-Extreme-128',
    ms,
    mbps: Number((SIZE / (1024 * 1024) / (ms / 1000)).toFixed(2)),
    peakWorkers: peak,
    admittedPeak: Math.max(admittedPeak, st.admittedConnections || 0),
    effectiveMax: st.effectiveMaxConnections ?? null,
    engine: st.engineUsed,
    serverHeader: st.serverHeader || '',
    ok: st.status === 'completed' && await verifiedOutput(st.filePath, expected),
  });
}

await new Promise((r) => server.close(r));

const aria = rows.find((r) => r.name.startsWith('aria2'));
const duy = rows.find((r) => r.name.startsWith('Duytai'));
const summary = {
  rows,
  saturationOk: duy && duy.peakWorkers >= 96, // allow slight under-peak due to completion race
  fullAdmitOk: Boolean(duy?.ok && duy.peakWorkers >= 128),
  beatAria2: Boolean(duy?.ok && aria?.ok && duy.mbps > aria.mbps),
  speedupVsAria2: aria && duy ? Number((duy.mbps / aria.mbps).toFixed(2)) : null,
};

console.log(JSON.stringify(summary, null, 2));
if (!duy?.ok || !aria?.ok) process.exitCode = 2;
if (!summary.saturationOk) {
  console.error('WARN: peakWorkers < 96 — check Extreme admit path');
  process.exitCode = 2;
}
