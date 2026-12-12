#!/usr/bin/env node
/**
 * Head-to-head download bench: curl / aria2 / Duytai CLI (JS + Native Turbo).
 */
import { spawn } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import fsp from 'fs/promises';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const URL = process.env.BENCH_URL || 'http://127.0.0.1:17991/bench.bin';
const OUT = process.env.BENCH_DIR || path.join(os.tmpdir(), `duytai-bench-${Date.now()}`);
const SIZE_HINT = parseInt(process.env.BENCH_SIZE_MB || '256', 10);
const EXPECTED_SHA256 = String(process.env.BENCH_SHA256 || '').trim().toLowerCase();

await fsp.mkdir(OUT, { recursive: true });

function run(cmd, args, opts = {}) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const child = spawn(cmd, args, {
      cwd: opts.cwd || ROOT,
      env: { ...process.env, DUYTAI_BENCH_METRICS: '1', ...(opts.env || {}) },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => {
      stdout += d.toString();
    });
    child.stderr.on('data', (d) => {
      stderr += d.toString();
    });
    child.on('error', (error) => resolve({ code: -1, ms: Date.now() - t0, stdout, stderr: error.message }));
    child.on('close', (code) => {
      resolve({
        code,
        ms: Date.now() - t0,
        stdout,
        stderr,
      });
    });
  });
}

async function sha256File(filePath) {
  const h = crypto.createHash('sha256');
  await new Promise((resolve, reject) => {
    const s = fs.createReadStream(filePath);
    s.on('data', (c) => h.update(c));
    s.on('end', resolve);
    s.on('error', reject);
  });
  return h.digest('hex');
}

function mbps(bytes, ms) {
  if (ms <= 0) return 0;
  return (bytes / (1024 * 1024)) / (ms / 1000);
}

const results = [];
let reference;

async function record(name, filePath, runResult, extra = {}) {
  const metricsLine = /^DUYTAI_METRICS (.+)$/m.exec(runResult.stdout)?.[1];
  const metrics = metricsLine ? JSON.parse(metricsLine) : {};
  const output = extra.engine ? metrics.filePath : filePath;
  const st = output && await fsp.stat(output).catch(() => null);
  const bytes = st ? st.size : 0;
  const sha = st?.isFile() ? await sha256File(output) : '';
  if (!reference && name === 'curl (1 conn)' && runResult.code === 0 && bytes > 0 &&
      (!EXPECTED_SHA256 || EXPECTED_SHA256 === sha)) {
    reference = { bytes, sha256: sha };
  }
  const integrity = Boolean(reference && bytes === reference.bytes && sha === reference.sha256);
  const actualEngine = metrics.engineUsed || null;
  const row = {
    name,
    ok: runResult.code === 0 && integrity && (!extra.engine || actualEngine === extra.engine),
    ms: runResult.ms,
    bytes,
    mbps: Number(mbps(bytes, runResult.ms).toFixed(2)),
    sha256: sha,
    actualEngine,
    peakActiveWorkers: metrics.peakActiveWorkers ?? null,
    ...extra,
  };
  results.push(row);
  console.log(
    `[${row.ok ? 'OK' : 'FAIL'}] ${name.padEnd(28)} ${String(row.ms).padStart(6)} ms  ${String(row.mbps).padStart(7)} MiB/s  sha=${row.sha256}`
  );
  return row;
}

console.log(`\n=== Duytai vs peers bench ===`);
console.log(`URL: ${URL}`);
console.log(`OUT: ${OUT}`);
console.log(`Hint size: ${SIZE_HINT} MB\n`);

// 1) curl single connection
{
  const file = path.join(OUT, 'curl.bin');
  try {
    await fsp.unlink(file);
  } catch {}
  const r = await run('curl', ['-fsSL', '-o', file, URL]);
  await record('curl (1 conn)', file, r, { conns: 1 });
}

// 2) aria2 16 connections
{
  const file = path.join(OUT, 'aria2-16.bin');
  try {
    await fsp.unlink(file);
  } catch {}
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
    OUT,
    '-o',
    'aria2-16.bin',
    URL,
  ]);
  await record('aria2c (16 conn)', file, r, { conns: 16 });
}

// 3) Duytai JS engine 64
{
  const dir = path.join(OUT, 'duytai-js-64');
  await fsp.mkdir(dir, { recursive: true });
  const r = await run('node', [path.join(ROOT, 'cli.js'), URL, '64', dir], {
    env: { DUYTAI_DISABLE_NATIVE: '1' },
  });
  await record('Duytai JS (64)', null, r, { conns: 64, engine: 'js' });
}

// 4) Duytai Native Turbo 64
{
  const dir = path.join(OUT, 'duytai-go-64');
  await fsp.mkdir(dir, { recursive: true });
  const r = await run('node', [path.join(ROOT, 'cli.js'), URL, '64', dir], {
    env: { DUYTAI_DISABLE_NATIVE: '0' },
  });
  await record('Duytai Native (64)', null, r, { conns: 64, engine: 'go' });
}

// 5) Duytai Native Turbo 128
{
  const dir = path.join(OUT, 'duytai-go-128');
  await fsp.mkdir(dir, { recursive: true });
  const r = await run('node', [path.join(ROOT, 'cli.js'), URL, '128', dir], {
    env: { DUYTAI_DISABLE_NATIVE: '0' },
  });
  await record('Duytai Native (128)', null, r, { conns: 128, engine: 'go' });
}

const ok = results.filter((r) => r.ok);
const best = ok.slice().sort((a, b) => b.mbps - a.mbps)[0];
const curl = results.find((r) => r.name.startsWith('curl'));
const aria16 = results.find((r) => r.name.includes('aria2c (16'));
const bestDuytai = ok.filter((r) => r.actualEngine).sort((a, b) => b.mbps - a.mbps)[0];
const duy128 = results.find((r) => r.name.includes('128'));

const summary = {
  url: URL,
  sizeHintMB: SIZE_HINT,
  results,
  winner: best ? best.name : null,
  vsCurl: curl?.ok && bestDuytai ? Number((bestDuytai.mbps / Math.max(0.01, curl.mbps)).toFixed(2)) : null,
  // aria2 hard-caps at 16 connections per server — compare against that fair peer only.
  duytaiVsAria16:
      duy128?.ok && aria16?.ok && aria16.mbps > 0
      ? Number((duy128.mbps / aria16.mbps).toFixed(2))
      : null,
  integrity: (() => {
    const shas = new Set(ok.map((r) => r.sha256));
    return { uniqueHashes: shas.size, allMatch: ok.length === results.length && shas.size === 1 };
  })(),
};

const outJson = path.join(OUT, 'bench-summary.json');
await fsp.writeFile(outJson, JSON.stringify(summary, null, 2));
console.log(`\nWinner: ${summary.winner}`);
console.log(`Speedup vs curl: ${summary.vsCurl}x`);
console.log(`Duytai-128 vs aria2-16: ${summary.duytaiVsAria16}x`);
console.log(`Integrity all-match: ${summary.integrity.allMatch}`);
if (!summary.integrity.allMatch) process.exitCode = 2;
console.log(`Wrote ${outJson}\n`);
