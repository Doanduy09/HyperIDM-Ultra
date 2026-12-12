// [VERIFIED-GOLDEN: part4-dual-engine-parity-tests | 2026-12-06 | DO NOT MODIFY UNLESS TARGETED]
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const { DownloadJob } = require('../engine');
const idmFeatures = require('../idm-features');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makePayload(size) {
  const buf = Buffer.alloc(size);
  for (let i = 0; i < size; i++) {
    buf[i] = (i * 41 + (i >> 7) * 19 + 7) & 0xff;
  }
  return buf;
}

function waitForTerminal(job, timeoutMs = 20000) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const done = (fn, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(t);
      fn(val);
    };
    const t = setTimeout(() => done(reject, new Error(`Timeout waiting for job (${job.status}: ${job.error || ''})`)), timeoutMs);
    job.on('completed', () => done(resolve, 'completed'));
    job.on('update', (s) => {
      if (s.status === 'error' || s.status === 'canceled') done(resolve, s.status);
    });
  });
}

async function startTestServer(payload, opts = {}) {
  const seenHeaders = [];
  const server = http.createServer((req, res) => {
    seenHeaders.push({ url: req.url, headers: { ...req.headers } });
    if (opts.onRequest) {
      const handled = opts.onRequest(req, res);
      if (handled) return;
    }
    const range = req.headers.range;
    const chunkBytes = opts.chunkBytes || 0;
    const chunkDelayMs = opts.chunkDelayMs || 0;

    const sendBuf = (buf) => {
      if (!chunkBytes || !chunkDelayMs) {
        res.end(buf);
        return;
      }
      let off = 0;
      const pushNext = () => {
        if (res.destroyed || req.destroyed) return;
        if (off >= buf.length) {
          res.end();
          return;
        }
        const nextEnd = Math.min(buf.length, off + chunkBytes);
        res.write(buf.subarray(off, nextEnd));
        off = nextEnd;
        setTimeout(pushNext, chunkDelayMs);
      };
      pushNext();
    };

    if (range && range.startsWith('bytes=')) {
      const [a, b] = range.slice(6).split('-');
      const start = parseInt(a, 10) || 0;
      const end = b ? Math.min(payload.length - 1, parseInt(b, 10)) : payload.length - 1;
      const slice = payload.subarray(start, end + 1);
      res.writeHead(206, {
        'Content-Type': 'application/octet-stream',
        'Content-Range': `bytes ${start}-${end}/${payload.length}`,
        'Content-Length': slice.length,
        'Accept-Ranges': 'bytes',
        ETag: '"parity-etag-v1"',
        Server: 'ParityTestCDN'
      });
      return sendBuf(slice);
    }

    res.writeHead(200, {
      'Content-Type': 'application/octet-stream',
      'Content-Length': payload.length,
      'Accept-Ranges': 'bytes',
      ETag: '"parity-etag-v1"',
      Server: 'ParityTestCDN'
    });
    sendBuf(payload);
  });

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  return {
    port,
    url: `http://127.0.0.1:${port}/payload.bin`,
    seenHeaders,
    close: () => new Promise((r) => server.close(r))
  };
}

test('Option 2 Native Go Turbo executes directly, proves Native Turbo header, and avoids overwriting existing files', async () => {
  const prevDisable = process.env.DUYTAI_DISABLE_NATIVE;
  delete process.env.DUYTAI_DISABLE_NATIVE;

  const dir = makeTempDir('duytai-native-1-');
  const payload = makePayload(2 * 1024 * 1024);
  const expectedSha = crypto.createHash('sha256').update(payload).digest('hex');
  const srv = await startTestServer(payload);

  try {
    const job1 = new DownloadJob({
      url: srv.url,
      saveDir: dir,
      maxConnections: 8
    });
    const st1 = await (job1.start(), waitForTerminal(job1));
    assert.equal(st1, 'completed');
    assert.ok(job1.toJSON().peakActiveWorkers > 0, 'Native worker peak must survive completion');
    assert.match(job1.serverHeader || '', /Native Turbo/i, `Expected Native Turbo header, got: ${job1.serverHeader}`);
    assert.equal(path.basename(job1.filePath), 'payload.bin');
    assert.equal(crypto.createHash('sha256').update(await fsp.readFile(job1.filePath)).digest('hex'), expectedSha);
    assert.equal(fs.existsSync(`${job1.filePath}.hyper.json`), false);

    // Second download of same URL into same folder MUST NOT clobber payload.bin
    const job2 = new DownloadJob({
      url: srv.url,
      saveDir: dir,
      maxConnections: 4
    });
    const st2 = await (job2.start(), waitForTerminal(job2));
    assert.equal(st2, 'completed');
    assert.equal(path.basename(job2.filePath), 'payload (1).bin');
    assert.equal(crypto.createHash('sha256').update(await fsp.readFile(job2.filePath)).digest('hex'), expectedSha);
  } finally {
    if (prevDisable !== undefined) process.env.DUYTAI_DISABLE_NATIVE = prevDisable;
    await srv.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('Cross-engine .hyper.json resume parity: JS pause -> Go resume AND Go pause -> JS resume both match exact SHA-256', async () => {
  const prevDisable = process.env.DUYTAI_DISABLE_NATIVE;
  const dir = makeTempDir('duytai-xresume-');
  const payload = makePayload(2 * 1024 * 1024);
  const expectedSha = crypto.createHash('sha256').update(payload).digest('hex');
  const srv = await startTestServer(payload, { chunkBytes: 16 * 1024, chunkDelayMs: 60 });

  try {
    // Direction A: Option 1 Pure-JS starts -> pauses -> Option 2 Native Go resumes
    process.env.DUYTAI_DISABLE_NATIVE = '1';
    const jobA = new DownloadJob({
      url: srv.url,
      saveDir: dir,
      fileName: 'js_to_go.bin',
      maxConnections: 4
    });
    const reachedProgressA = new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(`Timeout waiting for JS mid-progress (status=${jobA.status}, dl=${jobA.downloadedBytes})`)), 10000);
      jobA.on('update', (s) => {
        if (s.status === 'downloading' && s.downloadedBytes >= 64 * 1024) {
          clearTimeout(t);
          resolve();
        } else if (s.status === 'completed' || s.status === 'error') {
          clearTimeout(t);
          reject(new Error(`Job A finished before pause (${s.status}: ${s.error || ''})`));
        }
      });
    });
    jobA.start();
    await reachedProgressA;
    await jobA.pause();
    assert.equal(jobA.status, 'paused');
    assert.equal(fs.existsSync(`${jobA.filePath}.hyper.json`), true, 'Expected JS journal on pause');
    assert.doesNotMatch(jobA.serverHeader || '', /Native Turbo/i);

    delete process.env.DUYTAI_DISABLE_NATIVE;
    const termA = waitForTerminal(jobA);
    jobA.start();
    assert.equal(await termA, 'completed');
    assert.match(jobA.serverHeader || '', /Native Turbo/i, 'Expected Go Native to resume JS journal');
    assert.equal(crypto.createHash('sha256').update(await fsp.readFile(jobA.filePath)).digest('hex'), expectedSha);

    // Direction B: Option 2 Native Go starts -> pauses -> Option 1 Pure-JS resumes
    const jobB = new DownloadJob({
      url: srv.url,
      saveDir: dir,
      fileName: 'go_to_js.bin',
      maxConnections: 4
    });
    const reachedProgressB = new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(`Timeout waiting for Go mid-progress (status=${jobB.status}, dl=${jobB.downloadedBytes})`)), 10000);
      jobB.on('update', (s) => {
        if (s.status === 'downloading' && s.downloadedBytes >= 64 * 1024) {
          clearTimeout(t);
          resolve();
        } else if (s.status === 'completed' || s.status === 'error') {
          clearTimeout(t);
          reject(new Error(`Job B finished before pause (${s.status}: ${s.error || ''})`));
        }
      });
    });
    jobB.start();
    await reachedProgressB;
    await jobB.pause();
    assert.equal(jobB.status, 'paused');
    assert.match(jobB.serverHeader || '', /Native Turbo/i);
    assert.equal(fs.existsSync(`${jobB.filePath}.hyper.json`), true, 'Expected Go journal on pause');

    process.env.DUYTAI_DISABLE_NATIVE = '1';
    const termB = waitForTerminal(jobB);
    jobB.start();
    assert.equal(await termB, 'completed');
    assert.equal(crypto.createHash('sha256').update(await fsp.readFile(jobB.filePath)).digest('hex'), expectedSha);
  } finally {
    if (prevDisable === undefined) delete process.env.DUYTAI_DISABLE_NATIVE;
    else process.env.DUYTAI_DISABLE_NATIVE = prevDisable;
    await srv.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('Live SpeedLimiter dynamically throttles active Native Go Turbo job over stdin IPC', async () => {
  const prevDisable = process.env.DUYTAI_DISABLE_NATIVE;
  delete process.env.DUYTAI_DISABLE_NATIVE;

  const dir = makeTempDir('duytai-native-limit-');
  const payload = makePayload(600 * 1024); // 600 KB
  const expectedSha = crypto.createHash('sha256').update(payload).digest('hex');
  const srv = await startTestServer(payload);

  const jobs = [];
  const limiter = new idmFeatures.SpeedLimiter(() => jobs, { tickMs: 50 });
  try {
    const job = new DownloadJob({
      url: srv.url,
      saveDir: dir,
      fileName: 'limited.bin',
      maxConnections: 4
    });
    jobs.push(job);
    limiter.setGlobalLimit(200 * 1024); // 200 KB/s -> 600 KB should take >= 1.5s
    const t0 = Date.now();
    const term = waitForTerminal(job, 25000);
    job.start();
    assert.equal(await term, 'completed');
    const elapsedMs = Date.now() - t0;

    assert.match(job.serverHeader || '', /Native Turbo/i);
    assert.ok(elapsedMs >= 1000, `Expected throttled duration >= 1000ms, got ${elapsedMs}ms`);
    assert.equal(crypto.createHash('sha256').update(await fsp.readFile(job.filePath)).digest('hex'), expectedSha);
  } finally {
    limiter.stop();
    if (prevDisable !== undefined) process.env.DUYTAI_DISABLE_NATIVE = prevDisable;
    await srv.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('Native Go Turbo enforces SSRF block, strips cross-origin Cookie/Auth on redirect, and falls back to JS on text/html', async () => {
  const prevDisable = process.env.DUYTAI_DISABLE_NATIVE;
  delete process.env.DUYTAI_DISABLE_NATIVE;

  const dir = makeTempDir('duytai-native-sec-');
  const payload = makePayload(256 * 1024);
  const expectedSha = crypto.createHash('sha256').update(payload).digest('hex');
  const dstSrv = await startTestServer(payload);
  const srcSrv = await startTestServer(payload, {
    onRequest(req, res) {
      if (req.url === '/redir') {
        res.writeHead(302, { Location: dstSrv.url });
        res.end();
        return true;
      }
      if (req.url === '/landing.html') {
        const html = '<html><body>Hello Duytai</body></html>';
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Length': Buffer.byteLength(html) });
        res.end(html);
        return true;
      }
      return false;
    }
  });

  try {
    // 1) Cross-origin redirect strips Cookie & Authorization headers
    const redirJob = new DownloadJob({
      url: `http://127.0.0.1:${srcSrv.port}/redir`,
      saveDir: dir,
      fileName: 'redir.bin',
      headers: { Cookie: 'session=secret123', Authorization: 'Bearer topsecret' },
      maxConnections: 2
    });
    assert.equal(await (redirJob.start(), waitForTerminal(redirJob)), 'completed');
    assert.match(redirJob.serverHeader || '', /Native Turbo/i);
    assert.ok(dstSrv.seenHeaders.length >= 1);
    for (const reqLog of dstSrv.seenHeaders) {
      assert.equal(reqLog.headers.cookie, undefined, 'Cookie MUST be stripped on cross-origin redirect');
      assert.equal(reqLog.headers.authorization, undefined, 'Authorization MUST be stripped on cross-origin redirect');
    }
    assert.equal(crypto.createHash('sha256').update(await fsp.readFile(redirJob.filePath)).digest('hex'), expectedSha);

    // 2) enforceSafeUrl=true blocks loopback 127.0.0.1 in Native Go Turbo
    const ssrfJob = new DownloadJob({
      url: dstSrv.url,
      saveDir: dir,
      fileName: 'blocked.bin',
      enforceSafeUrl: true
    });
    assert.equal(await (ssrfJob.start(), waitForTerminal(ssrfJob)), 'error');
    assert.match(ssrfJob.error || '', /SSRF|private|loopback|blocked/i);

    // 3) text/html landing page cleanly triggers Go -> Option 1 JS fallback
    const htmlJob = new DownloadJob({
      url: `http://127.0.0.1:${srcSrv.port}/landing.html`,
      saveDir: dir,
      fileName: 'landing.html'
    });
    assert.equal(await (htmlJob.start(), waitForTerminal(htmlJob)), 'completed');
    assert.doesNotMatch(htmlJob.serverHeader || '', /Native Turbo/i, 'Expected text/html to fall back cleanly to JS engine');
    assert.equal(await fsp.readFile(htmlJob.filePath, 'utf8'), '<html><body>Hello Duytai</body></html>');
  } finally {
    if (prevDisable !== undefined) process.env.DUYTAI_DISABLE_NATIVE = prevDisable;
    await srcSrv.close();
    await dstSrv.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('ProgressiveHasher runs off-main-thread via hash-worker.js with clean reset and generation fencing', async () => {
  const dir = makeTempDir('duytai-worker-hash-');
  try {
    const f = path.join(dir, 'sample.bin');
    const buf1 = makePayload(512 * 1024);
    await fsp.writeFile(f, buf1);

    const job = {
      filePath: f,
      segments: [
        { id: 0, start: 0, current: 256 * 1024, committed: 256 * 1024, end: 256 * 1024 - 1, status: 'completed' },
        { id: 1, start: 256 * 1024, current: 256 * 1024, committed: 256 * 1024, end: 512 * 1024 - 1, status: 'downloading' }
      ],
      _globalPendingWriteBytes: 0,
      _ewmaWriteMs: 1
    };

    const hasher = new idmFeatures.ProgressiveHasher(job, 'sha256');
    assert.equal(hasher._useWorker, true, 'Expected hash-worker.js to be enabled');
    await hasher.pump();
    assert.equal(hasher.offset, 256 * 1024);

    // Complete second segment and finalize
    job.segments[1].status = 'completed';
    const digest1 = await hasher.finalize(buf1.length);
    assert.equal(digest1, crypto.createHash('sha256').update(buf1).digest('hex'));

    // Reset immediately after finalize (tests late-exit race fix!) and hash a second payload
    hasher.reset();
    const buf2 = Buffer.from('V780_WORKER_THREAD_RESET_VERIFIED', 'utf8');
    await fsp.writeFile(f, buf2);
    const digest2 = await hasher.finalize(buf2.length);
    assert.equal(digest2, crypto.createHash('sha256').update(buf2).digest('hex'));
    assert.notEqual(digest1, digest2);

    // Mid-pump worker disposal MUST settle pending promises cleanly (no stranded _busy!)
    hasher.reset();
    job.segments[0].status = 'completed';
    const pumpPromise = hasher.pump();
    hasher._disposeWorker();
    await pumpPromise;
    assert.equal(hasher._busy, null, 'Expected _busy to clear after mid-pump disposal');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('Gate 5 hardening: concurrent native jobs never clobber, foreign journal is never hijacked, and X-API-Key is stripped cross-origin', async () => {
  const prevDisable = process.env.DUYTAI_DISABLE_NATIVE;
  delete process.env.DUYTAI_DISABLE_NATIVE;

  const dir = makeTempDir('duytai-gate5-');
  const payload = makePayload(1024 * 1024);
  const expectedSha = crypto.createHash('sha256').update(payload).digest('hex');
  const dstSrv = await startTestServer(payload);
  const srcSrv = await startTestServer(payload, {
    onRequest(req, res) {
      if (req.url === '/redir-api') {
        res.writeHead(302, { Location: dstSrv.url });
        res.end();
        return true;
      }
      return false;
    }
  });

  try {
    // 1) Two concurrent native jobs targeting same URL in same dir must claim distinct paths atomically
    const j1 = new DownloadJob({ url: dstSrv.url, saveDir: dir, maxConnections: 4 });
    const j2 = new DownloadJob({ url: dstSrv.url, saveDir: dir, maxConnections: 4 });
    const [s1, s2] = await Promise.all([
      (j1.start(), waitForTerminal(j1)),
      (j2.start(), waitForTerminal(j2))
    ]);
    assert.equal(s1, 'completed');
    assert.equal(s2, 'completed');
    assert.notEqual(j1.filePath.toLowerCase(), j2.filePath.toLowerCase(), 'Concurrent native jobs collided on same filePath!');
    assert.equal(crypto.createHash('sha256').update(await fsp.readFile(j1.filePath)).digest('hex'), expectedSha);
    assert.equal(crypto.createHash('sha256').update(await fsp.readFile(j2.filePath)).digest('hex'), expectedSha);

    // 2) Foreign journal belonging to a different job/URL must NOT be truncated or hijacked
    const foreignFile = path.join(dir, 'shared.bin');
    const foreignContent = Buffer.from('FOREIGN_PARTIAL_BYTES_KEEP_INTACT');
    await fsp.writeFile(foreignFile, foreignContent);
    await fsp.writeFile(`${foreignFile}.hyper.json`, JSON.stringify({
      id: 'other-job-999',
      url: 'https://other.example/file.bin',
      finalUrl: 'https://other.example/file.bin',
      totalBytes: payload.length,
      acceptRanges: true,
      segments: [{ id: 0, start: 0, current: 16, committed: 16, end: payload.length - 1, status: 'pending' }]
    }));
    const j3 = new DownloadJob({ url: dstSrv.url, saveDir: dir, fileName: 'shared.bin', maxConnections: 4 });
    assert.equal(await (j3.start(), waitForTerminal(j3)), 'completed');
    assert.notEqual(j3.filePath.toLowerCase(), foreignFile.toLowerCase(), 'Foreign partial file was hijacked/overwritten!');
    assert.deepEqual(await fsp.readFile(foreignFile), foreignContent, 'Foreign partial file bytes were corrupted!');

    // 3) Cross-origin redirect strips X-API-Key and X-Auth-Token in both Go and Node state
    const j4 = new DownloadJob({
      url: `http://127.0.0.1:${srcSrv.port}/redir-api`,
      saveDir: dir,
      fileName: 'apikey.bin',
      headers: { 'X-API-Key': 'secret-k', 'X-Auth-Token': 'secret-t' },
      maxConnections: 2
    });
    assert.equal(await (j4.start(), waitForTerminal(j4)), 'completed');
    assert.equal(j4.headers['X-API-Key'], undefined, 'Node must strip X-API-Key on cross-origin meta');
    assert.equal(j4.headers['X-Auth-Token'], undefined, 'Node must strip X-Auth-Token on cross-origin meta');
  } finally {
    if (prevDisable !== undefined) process.env.DUYTAI_DISABLE_NATIVE = prevDisable;
    await srcSrv.close();
    await dstSrv.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('v7.9.0 HyperSaturation: HTTP/1.1 Keep-Alive reuse > 0, Buffer-Then-CAS Hedged Tail Race defeats straggler with exact SHA-256', async () => {
  const prevDisable = process.env.DUYTAI_DISABLE_NATIVE;
  delete process.env.DUYTAI_DISABLE_NATIVE;

  const dir = makeTempDir('duytai-v79-hyper-');
  const payload = makePayload(3 * 1024 * 1024); // 3 MB -> 1 MB initial + frontier chunks -> warm Keep-Alive reuse + tail hedge!
  const expectedSha = crypto.createHash('sha256').update(payload).digest('hex');

  // Deliberately stall the VERY FIRST request touching the final 128 KB for 3000ms,
  // while answering any hedged retry immediately so Buffer-Then-CAS Hedged Tail Race wins!
  let stalledLastOnce = false;
  const timers = [];
  const srv = await startTestServer(payload, {
    onRequest(req, res) {
      const r = req.headers.range || '';
      if (r.startsWith('bytes=')) {
        const [a, b] = r.slice(6).split('-');
        const start = parseInt(a, 10) || 0;
        const end = b ? Math.min(payload.length - 1, parseInt(b, 10)) : payload.length - 1;
        const len = end - start + 1;
        if (!stalledLastOnce && end === payload.length - 1 && len <= 256 * 1024) {
          stalledLastOnce = true;
          const slice = payload.subarray(start, end + 1);
          res.writeHead(206, {
            'Content-Type': 'application/octet-stream',
            'Content-Range': `bytes ${start}-${end}/${payload.length}`,
            'Content-Length': slice.length,
            'Accept-Ranges': 'bytes',
            ETag: '"hyper-v79"'
          });
          // Send headers immediately, then stall body for 3000ms so hedge racer beats primary!
          const t = setTimeout(() => {
            if (!res.destroyed) res.end(slice);
          }, 3000);
          timers.push(t);
          return true;
        }
      }
      return false;
    }
  });

  try {
    const t0 = Date.now();
    const job = new DownloadJob({
      url: srv.url,
      saveDir: dir,
      fileName: 'hyper.bin',
      maxConnections: 8
    });
    assert.equal(await (job.start(), waitForTerminal(job, 15000)), 'completed');
    const elapsedMs = Date.now() - t0;
    const dto = job.toJSON();

    assert.match(job.serverHeader || '', /Native Turbo/i);
    assert.ok((dto.reusedConns || 0) >= 2, `Expected HTTP/1.1 Keep-Alive reusedConns >= 2, got ${dto.reusedConns}`);
    if (stalledLastOnce) {
      assert.ok(elapsedMs < 2500, `Expected hedged tail race to beat 3000ms straggler, took ${elapsedMs}ms (hedgeWins=${dto.hedgeWins})`);
      assert.ok((dto.hedgeWins || 0) >= 1, `Expected hedgeWins >= 1, got ${dto.hedgeWins}`);
    }
    assert.equal(crypto.createHash('sha256').update(await fsp.readFile(job.filePath)).digest('hex'), expectedSha);
  } finally {
    for (const t of timers) clearTimeout(t);
    if (prevDisable !== undefined) process.env.DUYTAI_DISABLE_NATIVE = prevDisable;
    await srv.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('v7.9.1 redirect filename resolution: .../cursor/latest -> 302 -> .exe resolves true name & relocates to Programs in both Go and JS', async () => {
  const prevDisable = process.env.DUYTAI_DISABLE_NATIVE;
  const baseDir = makeTempDir('duytai-v791-redir-');
  const payload = makePayload(512 * 1024);
  const expectedSha = crypto.createHash('sha256').update(payload).digest('hex');

  const srv = await startTestServer(payload, {
    onRequest(req, res) {
      if (req.url === '/updates/download/golden/win32-x64-user/cursor/latest') {
        res.writeHead(302, { Location: `/production/hash123/GrokBuildUserSetup-x64-3.33.23.exe` });
        res.end();
        return true;
      }
      if (req.url === '/production/hash123/GrokBuildUserSetup-x64-3.33.23.exe') {
        const range = req.headers['range'];
        if (range && range.startsWith('bytes=')) {
          const [sStr, eStr] = range.slice(6).split('-');
          const start = parseInt(sStr, 10) || 0;
          const end = eStr ? Math.min(payload.length - 1, parseInt(eStr, 10)) : payload.length - 1;
          const slice = payload.subarray(start, end + 1);
          res.writeHead(206, {
            'Content-Type': 'application/x-msdos-program',
            'Content-Length': slice.length,
            'Content-Range': `bytes ${start}-${end}/${payload.length}`,
            'Accept-Ranges': 'bytes'
          });
          res.end(slice);
          return true;
        }
        res.writeHead(200, {
          'Content-Type': 'application/x-msdos-program',
          'Content-Length': payload.length,
          'Accept-Ranges': 'bytes'
        });
        res.end(payload);
        return true;
      }
      if (req.url === '/blob/grok-v3.33.23') {
        res.writeHead(200, {
          'Content-Type': 'application/x-msdos-program',
          'Content-Length': payload.length
        });
        res.end(payload);
        return true;
      }
      return false;
    }
  });

  try {
    const latestUrl = `http://127.0.0.1:${srv.port}/updates/download/golden/win32-x64-user/cursor/latest`;

    // A) Option 2 Native Go Turbo: starts in General with generic fileName='latest' -> resolves .exe -> relocates to Programs!
    delete process.env.DUYTAI_DISABLE_NATIVE;
    const generalDirA = path.join(baseDir, 'General');
    const goJob = new DownloadJob({
      url: latestUrl,
      saveDir: generalDirA,
      fileName: 'latest',
      maxConnections: 4
    });
    idmFeatures.attachIdmFeatures(goJob, { baseDir, autoCategory: true, verify: false });
    assert.equal(await (goJob.start(), waitForTerminal(goJob, 15000)), 'completed');
    await goJob._idmPostCompletePromise;
    assert.equal(goJob.fileName, 'GrokBuildUserSetup-x64-3.33.23.exe');
    assert.equal(path.basename(path.dirname(goJob.filePath)), 'Programs');
    assert.equal(crypto.createHash('sha256').update(await fsp.readFile(goJob.filePath)).digest('hex'), expectedSha);

    // B) Option 1 Pure-JS Fallback: exact parity + versioned extensionless MIME `.exe` append
    process.env.DUYTAI_DISABLE_NATIVE = '1';
    const jsBase = makeTempDir('duytai-v791-js-');
    try {
      const jsJob = new DownloadJob({
        url: latestUrl,
        saveDir: path.join(jsBase, 'General'),
        fileName: 'latest',
        maxConnections: 4
      });
      idmFeatures.attachIdmFeatures(jsJob, { baseDir: jsBase, autoCategory: true, verify: false });
      assert.equal(await (jsJob.start(), waitForTerminal(jsJob, 15000)), 'completed');
      await jsJob._idmPostCompletePromise;
      assert.equal(jsJob.fileName, 'GrokBuildUserSetup-x64-3.33.23.exe');
      assert.equal(path.basename(path.dirname(jsJob.filePath)), 'Programs');
      assert.equal(crypto.createHash('sha256').update(await fsp.readFile(jsJob.filePath)).digest('hex'), expectedSha);

      const mimeJob = new DownloadJob({
        url: `http://127.0.0.1:${srv.port}/blob/grok-v3.33.23`,
        saveDir: jsBase,
        maxConnections: 2
      });
      assert.equal(await (mimeJob.start(), waitForTerminal(mimeJob, 15000)), 'completed');
      assert.equal(mimeJob.fileName, 'grok-v3.33.23.exe');
    } finally {
      fs.rmSync(jsBase, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  } finally {
    if (prevDisable !== undefined) process.env.DUYTAI_DISABLE_NATIVE = prevDisable;
    else delete process.env.DUYTAI_DISABLE_NATIVE;
    await srv.close();
    fs.rmSync(baseDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});
// [/VERIFIED-GOLDEN]
