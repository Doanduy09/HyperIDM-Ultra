// [VERIFIED-GOLDEN: part5-core-automated-test-lab | 2026-12-04 | DO NOT MODIFY UNLESS TARGETED]
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const net = require('node:net');
const fs = require('node:fs');
const fsp = require('node:fs').promises;
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');

const { DownloadJob, CloudResolver } = require('../engine');
const idmFeatures = require('../idm-features');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.unref();
    s.on('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const addr = s.address();
      s.close(() => resolve(addr.port));
    });
  });
}

function makePayload(sizeBytes) {
  const buf = Buffer.allocUnsafe(sizeBytes);
  for (let i = 0; i < sizeBytes; i += 4) {
    buf.writeUInt32LE((i * 2654435761) >>> 0, i);
  }
  return buf;
}

function startRangeServer(payload, { getMode = () => 'range' } = {}) {
  const etag = '"duytai-test-v1"';
  const requestedRanges = [];
  const srv = http.createServer((req, res) => {
    const mode = getMode(req);
    const range = req.headers['range'];

    if (req.method === 'HEAD') {
      res.writeHead(200, {
        'Content-Length': payload.length,
        'Accept-Ranges': mode === 'ignore-range' ? 'none' : 'bytes',
        'ETag': etag,
        'Last-Modified': 'Wed, 01 Jan 2025 00:00:00 GMT',
        'Content-Type': 'application/octet-stream'
      });
      return res.end();
    }

    if (range) requestedRanges.push(range);

    if (mode === 'ignore-range' || (mode === 'reject-nonzero-range' && range && !range.startsWith('bytes=0-'))) {
      res.writeHead(200, {
        'Content-Length': payload.length,
        'ETag': etag,
        'Content-Type': 'application/octet-stream'
      });
      return res.end(payload);
    }

    if (range && range.startsWith('bytes=')) {
      const [sStr, eStr] = range.slice(6).split('-');
      const start = parseInt(sStr, 10) || 0;
      const end = eStr ? Math.min(payload.length - 1, parseInt(eStr, 10)) : payload.length - 1;
      if (start >= payload.length || start > end) {
        res.writeHead(416, { 'Content-Range': `bytes */${payload.length}` });
        return res.end();
      }
      const slice = payload.subarray(start, end + 1);
      res.writeHead(206, {
        'Content-Length': slice.length,
        'Content-Range': `bytes ${start}-${end}/${payload.length}`,
        'Accept-Ranges': 'bytes',
        'ETag': etag,
        'Last-Modified': 'Wed, 01 Jan 2025 00:00:00 GMT',
        'Content-Type': 'application/octet-stream'
      });
      return res.end(slice);
    }

    res.writeHead(200, {
      'Content-Length': payload.length,
      'Accept-Ranges': mode === 'ignore-range' ? 'none' : 'bytes',
      'ETag': etag,
      'Content-Type': 'application/octet-stream'
    });
    return res.end(payload);
  });

  return new Promise((resolve) => {
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      resolve({
        url: `http://127.0.0.1:${port}/payload.bin`,
        requestedRanges,
        close: () => new Promise((r) => srv.close(r))
      });
    });
  });
}

function waitForJobTerminal(job, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    if (job.status === 'completed' || job.status === 'error' || job.status === 'canceled') {
      return resolve(job.status);
    }
    const t = setTimeout(() => reject(new Error(`Timeout waiting for job (${job.status}: ${job.error || ''})`)), timeoutMs);
    const onUpdate = () => {
      if (job.status === 'completed' || job.status === 'error' || job.status === 'canceled') {
        clearTimeout(t);
        job.off('update', onUpdate);
        resolve(job.status);
      }
    };
    job.on('update', onUpdate);
  });
}

test('DownloadJob completes 206 multi-segment download with exact SHA-256 and removes journal', async () => {
  const dir = makeTempDir('duytai-t1-');
  const payload = makePayload(2 * 1024 * 1024);
  const expectedSha = crypto.createHash('sha256').update(payload).digest('hex');
  const srv = await startRangeServer(payload);

  try {
    const job = new DownloadJob({
      url: srv.url,
      saveDir: dir,
      fileName: 'multi.bin',
      maxConnections: 4
    });
    idmFeatures.attachIdmFeatures(job, {
      baseDir: dir,
      autoCategory: false,
      verify: true,
      expectedHash: expectedSha
    });

    const terminal = waitForJobTerminal(job);
    job.start();
    const st = await terminal;

    assert.equal(st, 'completed');
    assert.equal(job.status, 'completed');
    assert.equal(job.toJSON().progress, 100);
    assert.ok(srv.requestedRanges.length >= 2, 'Expected ranged requests');

    const actualBuf = await fsp.readFile(path.join(dir, 'multi.bin'));
    const actualSha = crypto.createHash('sha256').update(actualBuf).digest('hex');
    assert.equal(actualSha, expectedSha);
    assert.equal(fs.existsSync(path.join(dir, 'multi.bin.hyper.json')), false);
  } finally {
    await srv.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('DownloadJob cleanly handles HTTP 200 on Range-ignoring server without corruption', async () => {
  const dir = makeTempDir('duytai-t2-');
  const payload = makePayload(512 * 1024);
  const expectedSha = crypto.createHash('sha256').update(payload).digest('hex');
  const srv = await startRangeServer(payload, { getMode: () => 'ignore-range' });

  try {
    const job = new DownloadJob({
      url: srv.url,
      saveDir: dir,
      fileName: 'norange.bin',
      maxConnections: 4
    });

    const terminal = waitForJobTerminal(job);
    job.start();
    const st = await terminal;

    assert.equal(st, 'completed');
    assert.equal(job.acceptRanges, false);
    const actualSha = crypto.createHash('sha256').update(await fsp.readFile(path.join(dir, 'norange.bin'))).digest('hex');
    assert.equal(actualSha, expectedSha);
  } finally {
    await srv.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('DownloadJob rejects mid-segment HTTP 200 and resumes strictly from committed cursor on HTTP 206', async () => {
  const dir = makeTempDir('duytai-t3-');
  const payload = makePayload(1024 * 1024);
  const expectedSha = crypto.createHash('sha256').update(payload).digest('hex');
  const half = 512 * 1024;
  let serverMode = 'reject-nonzero-range';
  const srv = await startRangeServer(payload, { getMode: () => serverMode });

  try {
    const targetFile = path.join(dir, 'resume.bin');
    const journalFile = path.join(dir, 'resume.bin.hyper.json');

    // Simulate crash where 128KB of seg0 was committed to disk while buffered `current` was ahead (256KB)
    const diskBuf = Buffer.alloc(payload.length, 0);
    payload.copy(diskBuf, 0, 0, 128 * 1024);
    await fsp.writeFile(targetFile, diskBuf);
    await fsp.writeFile(journalFile, JSON.stringify({
      id: 'res-job-1',
      version: 2,
      url: srv.url,
      finalUrl: srv.url,
      totalBytes: payload.length,
      acceptRanges: true,
      etag: '"duytai-test-v1"',
      lastModified: 'Wed, 01 Jan 2025 00:00:00 GMT',
      fileName: 'resume.bin',
      filePath: targetFile,
      segments: [
        { id: 0, start: 0, current: 256 * 1024, committed: 128 * 1024, end: half - 1, status: 'paused' },
        { id: 1, start: half, current: half, committed: half, end: payload.length - 1, status: 'paused' }
      ]
    }));

    // 1) Server returns HTTP 200 on non-zero resume -> MUST abort instead of overwriting offset 0
    const badJob = new DownloadJob({
      id: 'res-job-1',
      url: srv.url,
      saveDir: dir,
      fileName: 'resume.bin',
      maxConnections: 2
    });
    const badTerm = waitForJobTerminal(badJob);
    badJob.start();
    const badSt = await badTerm;
    assert.equal(badSt, 'error');
    assert.match(badJob.error || '', /HTTP 200|Range|206/i);

    // 2) Flip server back to proper 206 -> MUST resume segment 0 from committed (131072), NOT buffered 262144
    serverMode = 'range';
    srv.requestedRanges.length = 0;

    const okJob = new DownloadJob({
      id: 'res-job-1',
      url: srv.url,
      saveDir: dir,
      fileName: 'resume.bin',
      maxConnections: 2
    });
    const okTerm = waitForJobTerminal(okJob);
    okJob.start();
    const okSt = await okTerm;

    assert.equal(okSt, 'completed');
    assert.ok(srv.requestedRanges.some(r => r.startsWith('bytes=131072-')), `Expected Range starting at 131072, got: ${srv.requestedRanges.join(', ')}`);
    const actualSha = crypto.createHash('sha256').update(await fsp.readFile(targetFile)).digest('hex');
    assert.equal(actualSha, expectedSha);
  } finally {
    await srv.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('idm-features blocks SSRF URLs, expands batch patterns, categorizes files, and SpeedLimiter respects disk pause', async () => {
  for (const blocked of [
    'http://127.0.0.1:17890/api/jobs',
    'http://localhost/test',
    'http://169.254.169.254/latest/meta-data/',
    'http://10.0.0.5/internal.zip',
    'http://[::1]/secret',
    'file:///C:/Windows/win.ini'
  ]) {
    await assert.rejects(() => idmFeatures.assertSafeRemoteUrl(blocked));
  }

  const safe = await idmFeatures.assertSafeRemoteUrl('https://93.184.216.34/archive.zip');
  assert.equal(safe.hostname, '93.184.216.34');

  assert.deepEqual(
    idmFeatures.expandBatchPattern('https://cdn.example.com/part[01-03].zip'),
    [
      'https://cdn.example.com/part01.zip',
      'https://cdn.example.com/part02.zip',
      'https://cdn.example.com/part03.zip'
    ]
  );

  assert.equal(idmFeatures.categorize({ fileName: 'iPhone_Restore.ipsw' }), 'Firmware_ISO');
  assert.equal(idmFeatures.categorize({ fileName: 'bundle.7z' }), 'Compressed');

  let normalResumed = 0;
  let diskPausedResumed = 0;
  const res1 = { destroyed: false, isPaused: () => true, pause: () => {}, resume: () => { normalResumed++; } };
  const res2 = { destroyed: false, isPaused: () => true, pause: () => {}, resume: () => { diskPausedResumed++; } };
  const w1 = { req: { res: res1 }, isDiskPaused: () => false };
  const w2 = { req: { res: res2 }, isDiskPaused: () => true };
  const fakeJob = {
    id: 'j1',
    status: 'downloading',
    downloadedBytes: 0,
    segments: [{ id: 1 }, { id: 2 }],
    activeWorkers: new Map([[1, w1], [2, w2]])
  };
  const limiter = new idmFeatures.SpeedLimiter(() => [fakeJob]);
  limiter._paused.set(res1, w1);
  limiter._paused.set(res2, w2);
  limiter._tick();
  assert.equal(normalResumed, 1);
  assert.equal(diskPausedResumed, 0);

  // Verify cancel() supports both list-only removal (deleteFile=false) and Recycle Bin handler (deleteFile=true)
  const cancelDir = makeTempDir('duytai-cancel-');
  try {
    const dummyJob = new DownloadJob({
      id: 'cancel-test-1',
      url: 'https://93.184.216.34/video.mp4',
      saveDir: cancelDir,
      fileName: 'video.mp4',
      maxConnections: 2
    });
    const baseFile = path.join(cancelDir, 'video.mp4');
    dummyJob.filePath = baseFile;
    fs.writeFileSync(baseFile, 'main', 'utf8');
    fs.writeFileSync(`${baseFile}.video.tmp`, 'vtrack', 'utf8');
    fs.writeFileSync(`${baseFile}.audio.tmp`, 'atrack', 'utf8');
    fs.writeFileSync(`${baseFile}.video.tmp.hyper.json`, '{}', 'utf8');

    const trashed = [];
    await dummyJob.cancel(true, {
      moveToTrashFn: async (files) => {
        for (const f of files) {
          trashed.push(path.basename(f));
          await fsp.unlink(f);
        }
      }
    });
    assert.deepEqual(trashed.sort(), ['video.mp4', 'video.mp4.audio.tmp', 'video.mp4.video.tmp']);
    assert.equal(fs.existsSync(`${baseFile}.video.tmp.hyper.json`), false);
  } finally {
    fs.rmSync(cancelDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('server.js enforces token auth, Host/Origin checks, safe zip-preview, single token on EADDRINUSE, and clean shutdown', async () => {
  const dataDir = makeTempDir('duytai-srv-');
  const histFile = path.join(dataDir, 'jobs-history.json');
  const tokenFile = path.join(dataDir, 'auth.token');
  fs.writeFileSync(histFile, '[]', 'utf8');
  const port = await getFreePort();
  const baseEnv = {
    ...process.env,
    HYPER_IDM_PORT: String(port),
    DUYTAI_DATA_DIR: dataDir,
    HYPER_IDM_HISTORY_FILE: histFile,
    DUYTAI_TOKEN_FILE: tokenFile
  };

  const serverPath = path.join(__dirname, '..', 'server.js');
  const proc = spawn(process.execPath, [serverPath], {
    env: baseEnv,
    stdio: ['ignore', 'pipe', 'pipe']
  });

  try {
    // Wait until auth.token exists and server accepts connections
    let token = '';
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      if (fs.existsSync(tokenFile)) {
        const candidate = fs.readFileSync(tokenFile, 'utf8').trim();
        if (candidate) {
          token = candidate;
          try {
            const ping = await fetch(`http://127.0.0.1:${port}/api/jobs`);
            if (ping.status === 401) break;
          } catch {}
        }
      }
      await new Promise(r => setTimeout(r, 100));
    }
    assert.ok(token.length >= 32, 'Expected generated auth.token');

    // 1) Missing token -> 401
    const unauthRes = await fetch(`http://127.0.0.1:${port}/api/jobs`);
    assert.equal(unauthRes.status, 401);

    // 2) Untrusted Origin -> 403
    const evilOriginRes = await fetch(`http://127.0.0.1:${port}/api/jobs`, {
      headers: { Origin: 'https://evil.example', 'X-Duytai-Token': token }
    });
    assert.equal(evilOriginRes.status, 403);

    // 3) Valid token -> 200
    const authRes = await fetch(`http://127.0.0.1:${port}/api/jobs`, {
      headers: { 'X-Duytai-Token': token }
    });
    assert.equal(authRes.status, 200);
    const authBody = await authRes.json();
    assert.ok(Array.isArray(authBody.jobs));

    // 4) Index HTML injects meta duytai-token
    const htmlRes = await fetch(`http://127.0.0.1:${port}/`);
    assert.equal(htmlRes.status, 200);
    const htmlText = await htmlRes.text();
    assert.ok(htmlText.includes(`<meta name="duytai-token" content="${token}"`));

    // 5) Arbitrary local filePath in /api/zip-preview blocked
    const zipBad = await fetch(`http://127.0.0.1:${port}/api/zip-preview`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Duytai-Token': token },
      body: JSON.stringify({ filePath: path.join(dataDir, 'secret.zip') })
    });
    assert.equal(zipBad.status, 400);

    // 6) Spawning second server on same port exits non-zero without overwriting auth.token
    const dupProc = spawn(process.execPath, [serverPath], {
      env: baseEnv,
      stdio: 'ignore'
    });
    const dupExit = await new Promise((resolve) => dupProc.once('exit', code => resolve(code)));
    assert.notEqual(dupExit, 0);
    assert.equal(fs.readFileSync(tokenFile, 'utf8').trim(), token);

    // 7) Graceful /api/shutdown exits process cleanly and cleans token file
    const shutRes = await fetch(`http://127.0.0.1:${port}/api/shutdown`, {
      method: 'POST',
      headers: { 'X-Duytai-Token': token }
    });
    assert.equal(shutRes.status, 200);
    const mainExit = await new Promise((resolve) => proc.once('exit', code => resolve(code)));
    assert.equal(mainExit, 0);
    assert.equal(fs.existsSync(tokenFile), false);
  } finally {
    if (proc.exitCode === null) proc.kill();
    fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('CloudResolver resolves Google Drive, Docs, Dropbox, GitHub, GitLab, Hugging Face, OneDrive, and Archive.org', async () => {
  const g1 = CloudResolver.resolveSync('https://drive.google.com/file/d/18xuxRBUnxstFx_PaCOlJadHIUMR51a8G/view');
  assert.equal(g1.type, 'gdrive');
  assert.ok(g1.url.includes('drive.usercontent.google.com'));

  const gdoc = CloudResolver.resolveSync('https://docs.google.com/document/d/1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms/edit');
  assert.equal(gdoc.type, 'gdoc');
  assert.ok(gdoc.url.includes('export?format=docx'));

  const drop = CloudResolver.resolveSync('https://www.dropbox.com/scl/fi/abc123xyz/sample.zip?rlkey=key123&dl=0');
  assert.equal(drop.type, 'dropbox');
  assert.ok(drop.url.includes('dl=1'));

  const gh = CloudResolver.resolveSync('https://github.com/torvalds/linux/blob/master/Makefile');
  assert.equal(gh.type, 'github-raw');
  assert.equal(gh.url, 'https://raw.githubusercontent.com/torvalds/linux/master/Makefile');

  const gl = CloudResolver.resolveSync('https://gitlab.com/gitlab-org/gitlab/-/blob/master/README.md');
  assert.equal(gl.type, 'gitlab-raw');
  assert.equal(gl.url, 'https://gitlab.com/gitlab-org/gitlab/-/raw/master/README.md');

  const hf = CloudResolver.resolveSync('https://huggingface.co/bert-base-uncased/blob/main/config.json');
  assert.equal(hf.type, 'huggingface');
  assert.ok(hf.url.includes('/resolve/main/config.json?download=true'));

  const one = CloudResolver.resolveSync('https://onedrive.live.com/?cid=1234567890ABCDEF&resid=1234567890ABCDEF%21105&authkey=Key123');
  assert.equal(one.type, 'onedrive');
  assert.ok(one.url.includes('/download?cid='));

  const arc = CloudResolver.resolveSync('https://archive.org/details/msdos_Oregon_Trail_The_1990/Oregon_Trail_1990.zip');
  assert.equal(arc.type, 'archiveorg');
  assert.equal(arc.url, 'https://archive.org/download/msdos_Oregon_Trail_The_1990/Oregon_Trail_1990.zip');

  const pd = CloudResolver.resolveSync('https://pixeldrain.com/u/AbCdEf123');
  assert.equal(pd.type, 'pixeldrain');
  assert.equal(pd.url, 'https://pixeldrain.com/api/file/AbCdEf123?download');

  const bb = CloudResolver.resolveSync('https://bitbucket.org/owner/repo/src/main/firmware.bin');
  assert.equal(bb.type, 'bitbucket-raw');
  assert.equal(bb.url, 'https://bitbucket.org/owner/repo/raw/main/firmware.bin');

  const sf = CloudResolver.resolveSync('https://sourceforge.net/projects/sevenzip/files/7-Zip/24.08/7z2408-x64.exe/download');
  assert.equal(sf.type, 'sourceforge');
  assert.ok(sf.url.includes('downloads.sourceforge.net/project/sevenzip/7-Zip/24.08/7z2408-x64.exe'));

  const sp = CloudResolver.resolveSync('https://contoso.sharepoint.com/:u:/s/eng/Eabc123');
  assert.equal(sp.type, 'sharepoint');
  assert.ok(sp.url.includes('download=1'));
});

test('DownloadJob Native HLS (.m3u8) 64-Thread Engine downloads master/media playlist and reorders segments sequentially', async () => {
  const dir = makeTempDir('duytai-hls-');
  const seg0 = Buffer.from('SEGMENT_ZERO_PAYLOAD_');
  const seg1 = Buffer.from('SEGMENT_ONE_PAYLOAD_');
  const seg2 = Buffer.from('SEGMENT_TWO_PAYLOAD');
  const expected = Buffer.concat([seg0, seg1, seg2]);

  const srv = http.createServer((req, res) => {
    if (req.url === '/master.m3u8') {
      res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl' });
      return res.end('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=800000\nlow.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=4500000\nhigh.m3u8\n');
    }
    if (req.url === '/high.m3u8') {
      res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl' });
      return res.end('#EXTM3U\n#EXT-X-TARGETDURATION:4\nseg0.ts\nseg1.ts\nseg2.ts\n#EXT-X-ENDLIST\n');
    }
    if (req.url === '/seg0.ts') return res.end(seg0);
    if (req.url === '/seg1.ts') return res.end(seg1);
    if (req.url === '/seg2.ts') return res.end(seg2);
    res.writeHead(404);
    res.end();
  });

  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;

  try {
    const job = new DownloadJob({
      url: `http://127.0.0.1:${port}/master.m3u8`,
      saveDir: dir,
      fileName: 'stream.ts',
      maxConnections: 16
    });
    const terminal = waitForJobTerminal(job);
    job.start();
    const st = await terminal;
    assert.equal(st, 'completed');
    const actual = await fsp.readFile(path.join(dir, 'stream.ts'));
    assert.deepEqual(actual, expected);
  } finally {
    await new Promise(r => srv.close(r));
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('DownloadJob HLS RFC 8216 AES-128 + EXT-X-MAP fMP4 preserves plaintext init.mp4, Media-Sequence IV, out-of-order flush, and cleans .hls.tmp on failure', async () => {
  const dir = makeTempDir('duytai-hls-aes-');
  const aesKey = crypto.randomBytes(16);
  const initMp4 = Buffer.from('FTYP_MOOV_PLAIN_FMP4_HEADER_DO_NOT_DECRYPT');
  const baseSeq = 108;
  const plainSegs = Array.from({ length: 12 }, (_, i) =>
    Buffer.from(`FMP4_MOOF_MDAT_SEGMENT_${String(i).padStart(2, '0')}_` + 'X'.repeat(200 + i * 17))
  );
  const encSegs = plainSegs.map((plain, i) => {
    const iv = Buffer.alloc(16, 0);
    iv.writeBigUInt64BE(BigInt(baseSeq + i), 8);
    const cipher = crypto.createCipheriv('aes-128-cbc', aesKey, iv);
    return Buffer.concat([cipher.update(plain), cipher.final()]);
  });
  const expected = Buffer.concat([initMp4, ...plainSegs]);

  const srv = http.createServer((req, res) => {
    if (req.url === '/fmp4.m3u8') {
      res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl' });
      const body = [
        '#EXTM3U',
        '#EXT-X-VERSION:7',
        `#EXT-X-MEDIA-SEQUENCE:${baseSeq}`,
        '#EXT-X-KEY:METHOD=AES-128,URI="enc.key"',
        '#EXT-X-MAP:URI="init.mp4"',
        ...encSegs.map((_, i) => `#EXTINF:2.0,\nseg_${i}.m4s`),
        '#EXT-X-ENDLIST'
      ].join('\n');
      return res.end(body);
    }
    if (req.url === '/broken.m3u8') {
      res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl' });
      return res.end('#EXTM3U\n#EXTINF:2.0,\nok.ts\n#EXTINF:2.0,\nmissing.ts\n#EXT-X-ENDLIST\n');
    }
    if (req.url === '/ok.ts') return res.end(Buffer.from('PARTIAL_OK'));
    if (req.url === '/enc.key') return res.end(aesKey);
    if (req.url === '/init.mp4') return res.end(initMp4);
    const m = /^\/seg_(\d+)\.m4s$/.exec(req.url || '');
    if (m) {
      const idx = Number(m[1]);
      // Deliberately reverse response latency so later segments arrive before earlier ones
      const delayMs = (12 - idx) * 6;
      return setTimeout(() => res.end(encSegs[idx]), delayMs);
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;

  try {
    const job = new DownloadJob({
      url: `http://127.0.0.1:${port}/fmp4.m3u8`,
      saveDir: dir,
      fileName: 'movie.m4s',
      maxConnections: 16
    });
    const terminal = waitForJobTerminal(job);
    job.start();
    const st = await terminal;
    assert.equal(st, 'completed');
    const actual = await fsp.readFile(path.join(dir, 'movie.m4s'));
    assert.equal(
      crypto.createHash('sha256').update(actual).digest('hex'),
      crypto.createHash('sha256').update(expected).digest('hex')
    );

    // Failing HLS stream must clean up .hls.tmp and not leak partial temp file
    const badJob = new DownloadJob({
      url: `http://127.0.0.1:${port}/broken.m3u8`,
      saveDir: dir,
      fileName: 'broken.ts',
      maxConnections: 4
    });
    const badTerm = waitForJobTerminal(badJob);
    badJob.start();
    const badSt = await badTerm;
    assert.equal(badSt, 'error');
    assert.equal(fs.existsSync(path.join(dir, 'broken.ts.hls.tmp')), false);
  } finally {
    await new Promise(r => srv.close(r));
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('P1 hardening: cancel never permanent-deletes on Recycle Bin failure, pause flushes last journal, If-Range & 206 Content-Range validated, cross-origin Cookie/Auth stripped', async () => {
  const dir = makeTempDir('duytai-p1-');

  // 1) cancel() MUST NOT permanently delete files when moveToTrashFn fails
  const protectedFile = path.join(dir, 'important.bin');
  fs.writeFileSync(protectedFile, 'DO_NOT_WIPE', 'utf8');
  const trashJob = new DownloadJob({
    id: 'trash-safe-1',
    url: 'https://93.184.216.34/important.bin',
    saveDir: dir,
    fileName: 'important.bin',
    maxConnections: 2
  });
  trashJob.filePath = protectedFile;
  await assert.rejects(
    () => trashJob.cancel(true, { moveToTrashFn: async () => { throw new Error('Recycle Bin unavailable'); } }),
    /Recycle Bin unavailable/
  );
  assert.equal(fs.existsSync(protectedFile), true, 'File must remain intact when Recycle Bin fails');

  // 2) toJSON() marks segmentsSummarized when >64 segments, _tryLoadStateJournal sets _journalLoaded=true, and forced pause flush is never dropped
  const journalJob = new DownloadJob({
    id: 'journal-p1-1',
    url: 'http://127.0.0.1:1/big.bin',
    saveDir: dir,
    fileName: 'big.bin',
    maxConnections: 64
  });
  journalJob.filePath = path.join(dir, 'big.bin');
  journalJob.stateFilePath = `${journalJob.filePath}.hyper.json`;
  journalJob.totalBytes = 70 * 1024;
  journalJob.acceptRanges = true;
  journalJob.etag = '"etag-strong-1"';
  journalJob.segments = Array.from({ length: 70 }, (_, i) => ({
    id: i, start: i * 1024, current: i * 1024 + 512, committed: i * 1024 + 512, end: (i + 1) * 1024 - 1, status: 'pending'
  }));
  assert.equal(journalJob.toJSON().segmentsSummarized, true);
  assert.equal(journalJob.toJSON().segments.length, 64);

  fs.writeFileSync(journalJob.filePath, Buffer.alloc(journalJob.totalBytes));
  journalJob.status = 'downloading';
  const firstSave = journalJob._saveStateJournal(false);
  journalJob.segments[0].current = 1024;
  journalJob.segments[0].committed = 1024;
  journalJob.status = 'paused';
  await journalJob._saveStateJournal(true);
  await firstSave;
  const savedDisk = JSON.parse(fs.readFileSync(journalJob.stateFilePath, 'utf8'));
  assert.equal(savedDisk.segments[0].current, 1024, 'Final pause journal flush must not be dropped while a save is in flight');

  const reloadedJob = new DownloadJob({ id: 'journal-p1-1', url: 'http://127.0.0.1:1/big.bin', saveDir: dir, fileName: 'big.bin' });
  reloadedJob.filePath = journalJob.filePath;
  reloadedJob.stateFilePath = journalJob.stateFilePath;
  reloadedJob.totalBytes = journalJob.totalBytes;
  assert.equal(await reloadedJob._tryLoadStateJournal(), true);
  assert.equal(reloadedJob._journalLoaded, true);
  assert.equal(reloadedJob.etag, '"etag-strong-1"');

  // 3) _buildRequestOptions attaches If-Range, and misaligned 206 Content-Range is rejected as fatal
  reloadedJob.finalUrl = 'http://127.0.0.1:1/big.bin';
  const built = reloadedJob._buildRequestOptions(reloadedJob.segments[1], '127.0.0.1', reloadedJob.segments[1].current);
  assert.equal(built.reqOptions.headers['If-Range'], '"etag-strong-1"');
  assert.equal(reloadedJob._validate206ContentRange('bytes 1536-2047/71680', 1536, 2047), true);
  assert.equal(reloadedJob._validate206ContentRange('bytes 0-2047/71680', 1536, 2047), false);
  assert.equal(reloadedJob._validate206ContentRange('bytes 1536-2047/99999', 1536, 2047), false);

  // 4) Misaligned 206 server response aborts job instead of silently writing wrong bytes
  const payload = makePayload(256 * 1024);
  const badRangeSrv = http.createServer((req, res) => {
    const r = req.headers['range'] || '';
    if (r === 'bytes=0-0') {
      res.writeHead(206, { 'Content-Length': 1, 'Content-Range': `bytes 0-0/${payload.length}`, 'ETag': '"bad-206"' });
      return res.end(payload.subarray(0, 1));
    }
    // Deliberately return misaligned Content-Range starting at 0 for non-zero ranges
    res.writeHead(206, { 'Content-Length': 1024, 'Content-Range': `bytes 0-1023/${payload.length}`, 'ETag': '"bad-206"' });
    return res.end(payload.subarray(0, 1024));
  });
  await new Promise(r => badRangeSrv.listen(0, '127.0.0.1', r));
  const badPort = badRangeSrv.address().port;

  // 5) Cross-origin redirect (portA -> portB) strips Cookie & Authorization
  let seenAtB = null;
  const srvB = http.createServer((req, res) => {
    seenAtB = { cookie: req.headers['cookie'], auth: req.headers['authorization'], referer: req.headers['referer'] };
    res.writeHead(206, { 'Content-Length': 1, 'Content-Range': 'bytes 0-0/1024', 'ETag': '"b1"' });
    res.end('X');
  });
  await new Promise(r => srvB.listen(0, '127.0.0.1', r));
  const portB = srvB.address().port;

  const srvA = http.createServer((req, res) => {
    res.writeHead(302, {
      'Location': `http://127.0.0.1:${portB}/target.bin`,
      'Set-Cookie': 'originA_secret=leaked; Path=/'
    });
    res.end();
  });
  await new Promise(r => srvA.listen(0, '127.0.0.1', r));
  const portA = srvA.address().port;

  try {
    const badJob = new DownloadJob({
      url: `http://127.0.0.1:${badPort}/corrupt.bin`,
      saveDir: dir,
      fileName: 'corrupt.bin',
      maxConnections: 2
    });
    const badTerm = waitForJobTerminal(badJob);
    badJob.start();
    const badSt = await badTerm;
    assert.equal(badSt, 'error');
    assert.match(badJob.error || '', /Content-Range/i);

    const redirJob = new DownloadJob({
      url: `http://127.0.0.1:${portA}/start.bin`,
      saveDir: dir,
      fileName: 'redir.bin',
      headers: {
        Cookie: 'session=TOPSECRET',
        Authorization: 'Bearer SECRET_TOK',
        Referer: `http://127.0.0.1:${portA}/private/page?token=SECRET_REF`
      }
    });
    const meta = await redirJob._probeUrl(redirJob.url);
    assert.equal(meta.finalUrl, `http://127.0.0.1:${portB}/target.bin`);
    assert.equal(seenAtB.cookie, undefined, 'Cookie must be stripped on cross-origin redirect');
    assert.equal(seenAtB.auth, undefined, 'Authorization must be stripped on cross-origin redirect');
    assert.equal(seenAtB.referer, `http://127.0.0.1:${portA}/`, 'Cross-origin redirect Referer must strip path/query');
  } finally {
    await new Promise(r => badRangeSrv.close(r));
    await new Promise(r => srvA.close(r));
    await new Promise(r => srvB.close(r));
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('Red-team Round 2: non-range reset, legacy 64-bucket history drop, capped 206 Content-Range + expectedEnd, Recycle Bin preserves job', async () => {
  const dir = makeTempDir('duytai-r2-');

  // 1) Non-range resume MUST reset offset & file to 0 instead of writing byte 0 at stale non-zero offset
  const nrPayload = makePayload(384 * 1024);
  const nrExpectedSha = crypto.createHash('sha256').update(nrPayload).digest('hex');
  let nrAttempts = 0;
  const nrSrv = http.createServer((req, res) => {
    if (req.method === 'HEAD') {
      res.writeHead(200, { 'Content-Length': nrPayload.length, 'Accept-Ranges': 'none' });
      return res.end();
    }
    nrAttempts++;
    res.writeHead(200, { 'Content-Length': nrPayload.length, 'Accept-Ranges': 'none' });
    if (nrAttempts === 1) {
      // Simulate mid-stream drop after 128KB so worker retries without Range
      res.write(nrPayload.subarray(0, 128 * 1024));
      setTimeout(() => res.destroy(), 20);
      return;
    }
    res.end(nrPayload);
  });
  await new Promise(r => nrSrv.listen(0, '127.0.0.1', r));
  const nrPort = nrSrv.address().port;

  // 2) Capped maxBytesLimit server (512KB total on server, client caps to 256KB)
  const capPayload = makePayload(512 * 1024);
  const capLimit = 256 * 1024;
  const capSrv = await startRangeServer(capPayload);

  // 3) Legacy 64-bucket history reload via real server.js
  const histDataDir = path.join(dir, 'srv-data');
  fs.mkdirSync(histDataDir, { recursive: true });
  const histFile = path.join(histDataDir, 'jobs-history.json');
  const tokenFile = path.join(histDataDir, 'auth.token');
  const legacySegments = Array.from({ length: 64 }, (_, i) => ({
    id: i, start: i * 1024, current: i * 1024 + 512, end: (i + 1) * 1024 - 1, status: 'pending'
  }));
  fs.writeFileSync(histFile, JSON.stringify([{
    id: 'legacy-64-job',
    url: 'http://127.0.0.1:1/legacy.bin',
    fileName: 'legacy.bin',
    filePath: path.join(dir, 'legacy.bin'),
    saveDir: dir,
    status: 'paused',
    totalBytes: 64 * 1024,
    downloadedBytes: 32 * 1024,
    acceptRanges: true,
    segments: legacySegments
  }]), 'utf8');
  const srvPort = await getFreePort();
  const serverProc = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: {
      ...process.env,
      HYPER_IDM_PORT: String(srvPort),
      DUYTAI_DATA_DIR: histDataDir,
      HYPER_IDM_HISTORY_FILE: histFile,
      DUYTAI_TOKEN_FILE: tokenFile
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });

  try {
    // 1a) Non-range resume starting from pre-existing stale partial state + mid-stream retry
    const nrFile = path.join(dir, 'norange_resume.bin');
    await fsp.writeFile(nrFile, Buffer.alloc(nrPayload.length + 4096, 0xAA));
    const nrJob = new DownloadJob({
      id: 'nr-reset-1',
      url: `http://127.0.0.1:${nrPort}/norange_resume.bin`,
      saveDir: dir,
      fileName: 'norange_resume.bin',
      maxConnections: 4
    });
    nrJob.filePath = nrFile;
    nrJob.totalBytes = nrPayload.length;
    nrJob.acceptRanges = false;
    nrJob.downloadedBytes = 100 * 1024;
    nrJob.segments = [{
      id: 0, start: 0, current: 100 * 1024, committed: 100 * 1024, end: nrPayload.length - 1,
      status: 'pending', speedBps: 0, ip: '', retries: 0, bytesInWindow: 0
    }];
    const nrTerm = waitForJobTerminal(nrJob);
    nrJob.start();
    const nrSt = await nrTerm;
    assert.equal(nrSt, 'completed');
    assert.ok(nrAttempts >= 2, 'Expected retry after mid-stream non-range drop');
    const nrActual = await fsp.readFile(nrFile);
    assert.equal(nrActual.length, nrPayload.length);
    assert.equal(crypto.createHash('sha256').update(nrActual).digest('hex'), nrExpectedSha);

    // Also verify non-range journal is rejected by _tryLoadStateJournal()
    const nrJournalPath = `${nrFile}.hyper.json`;
    await fsp.writeFile(nrJournalPath, JSON.stringify({
      id: 'nr-j-1', totalBytes: nrPayload.length, acceptRanges: false,
      segments: [{ id: 0, start: 0, current: 4096, committed: 4096, end: nrPayload.length - 1, status: 'pending' }]
    }));
    const nrJournalJob = new DownloadJob({ id: 'nr-j-1', url: `http://127.0.0.1:${nrPort}/norange_resume.bin`, saveDir: dir, fileName: 'norange_resume.bin' });
    nrJournalJob.filePath = nrFile;
    nrJournalJob.stateFilePath = nrJournalPath;
    assert.equal(await nrJournalJob._tryLoadStateJournal(), false);

    // 2) Capped maxBytesLimit compares 206 total against uncapped probeTotalBytes AND enforces expectedEnd
    const capJob = new DownloadJob({
      id: 'cap-206-1',
      url: capSrv.url,
      saveDir: dir,
      fileName: 'capped.bin',
      maxConnections: 2,
      maxBytesLimit: capLimit
    });
    const capTerm = waitForJobTerminal(capJob);
    capJob.start();
    const capSt = await capTerm;
    assert.equal(capSt, 'completed');
    assert.equal(capJob.probeTotalBytes, capPayload.length);
    assert.equal(capJob.totalBytes, capLimit);
    const capActual = await fsp.readFile(path.join(dir, 'capped.bin'));
    assert.equal(capActual.length, capLimit);
    assert.equal(
      crypto.createHash('sha256').update(capActual).digest('hex'),
      crypto.createHash('sha256').update(capPayload.subarray(0, capLimit)).digest('hex')
    );
    assert.equal(capJob._validate206ContentRange(`bytes 0-${capLimit - 1}/${capPayload.length}`, 0, capLimit - 1), true);
    assert.equal(capJob._validate206ContentRange(`bytes 0-${capLimit - 2}/${capPayload.length}`, 0, capLimit - 1), false, 'Mismatched expectedEnd must be rejected');

    // 3) Recycle Bin failure in cancel() preserves job status (not canceled) and keeps file + journal intact
    const keepFile = path.join(dir, 'keepme.bin');
    const keepJournal = `${keepFile}.hyper.json`;
    fs.writeFileSync(keepFile, 'KEEP_BYTES', 'utf8');
    fs.writeFileSync(keepJournal, '{"ok":true}', 'utf8');
    const keepJob = new DownloadJob({
      id: 'keep-on-trash-err',
      url: 'https://93.184.216.34/keepme.bin',
      saveDir: dir,
      fileName: 'keepme.bin'
    });
    keepJob.filePath = keepFile;
    keepJob.stateFilePath = keepJournal;
    keepJob.status = 'downloading';
    await assert.rejects(
      () => keepJob.cancel(true, { moveToTrashFn: async () => { throw new Error('Shell trash busy'); } }),
      /Shell trash busy/
    );
    assert.equal(keepJob.status, 'paused', 'Active job must transition to paused (not canceled) when Recycle Bin fails');
    assert.equal(fs.existsSync(keepFile), true);
    assert.equal(fs.existsSync(keepJournal), true);

    // 4) Legacy 64-bucket history entry without segmentsSummarized must drop segments on loadHistory
    let token = '';
    let checkedLegacy = false;
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      if (fs.existsSync(tokenFile)) {
        token = fs.readFileSync(tokenFile, 'utf8').trim();
        if (token) {
          let ping = null;
          try {
            ping = await fetch(`http://127.0.0.1:${srvPort}/api/jobs`, { headers: { 'X-Duytai-Token': token } });
          } catch {}
          if (ping && ping.status === 200) {
            const payload = await ping.json();
            const list = Array.isArray(payload.jobs) ? payload.jobs : [];
            const legacy = list.find(j => j.id === 'legacy-64-job');
            assert.ok(legacy, 'Expected legacy-64-job to load');
            assert.equal(legacy.segments.length, 0, 'Legacy 64-bucket history without segmentsSummarized must drop segments');
            checkedLegacy = true;
            break;
          }
        }
      }
      await new Promise(r => setTimeout(r, 100));
    }
    assert.equal(checkedLegacy, true, 'Legacy 64-bucket assertion must have executed');
    assert.ok(token.length >= 32, 'Expected test server token');
  } finally {
    serverProc.kill();
    await new Promise(r => serverProc.once('exit', r));
    await new Promise(r => nrSrv.close(r));
    await capSrv.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('v7.7.0 regression: IPv6-mapped hex SSRF, ProgressiveHasher reset, Grabber Images, and cancel(false) preservation', async () => {
  for (const blocked of [
    'http://[::ffff:127.0.0.1]/secret',
    'http://[::ffff:7f00:1]/secret',
    'http://[::ffff:a9fe:a9fe]/latest/meta-data/',
    'http://[::ffff:0a00:0001]/internal',
    'http://[fe80::1]/link-local',
    'http://[fc00::1]/ula'
  ]) {
    await assert.rejects(() => idmFeatures.assertSafeRemoteUrl(blocked), `Expected SSRF block for ${blocked}`);
  }
  assert.equal(idmFeatures.isPrivateIpAddress('::ffff:7f00:1'), true);
  assert.equal(idmFeatures.isPrivateIpAddress('[::1]'), true);
  assert.equal(idmFeatures.isPrivateIpAddress('2606:4700:4700::1111'), false);

  const allowedV6 = await idmFeatures.assertSafeRemoteUrl('https://[2606:4700:4700::1111]/test.zip');
  assert.equal(allowedV6.protocol, 'https:');

  // ProgressiveHasher reset after finalize + cancel(false) preservation
  const dir = makeTempDir('duytai-v77-cancel-');
  try {
    const f = path.join(dir, 'done.bin');
    fs.writeFileSync(f, 'DONE_DATA', 'utf8');
    const j = new DownloadJob({ id: 'done-1', url: 'https://93.184.216.34/done.bin', saveDir: dir, fileName: 'done.bin' });
    j.filePath = f;
    j.status = 'completed';

    const hasher = new idmFeatures.ProgressiveHasher(j, 'sha256');
    const d1 = await hasher.finalize(fs.statSync(f).size);
    assert.equal(d1, crypto.createHash('sha256').update('DONE_DATA').digest('hex'));
    hasher.reset();
    fs.writeFileSync(f, 'SECOND_DATA', 'utf8');
    const d2 = await hasher.finalize(fs.statSync(f).size);
    assert.equal(d2, crypto.createHash('sha256').update('SECOND_DATA').digest('hex'));
    assert.notEqual(d1, d2);

    await j.cancel(false);
    assert.equal(j.status, 'completed');
    assert.equal(fs.existsSync(f), true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('v7.7.0 regression: start+pause epoch race, server /api/health, /api/jobs/:id, checksum DTO, Firefox handshake, logo MIME & scheduler persistence', async () => {
  const dir = makeTempDir('duytai-v77-srv-');
  const dataDir = path.join(dir, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  const histFile = path.join(dataDir, 'jobs-history.json');
  const tokenFile = path.join(dataDir, 'auth.token');
  const sampleFile = path.join(dir, 'sample.bin');
  const payload = makePayload(256 * 1024);
  const expectedSha = crypto.createHash('sha256').update(payload).digest('hex');
  fs.writeFileSync(sampleFile, payload);
  fs.writeFileSync(histFile, JSON.stringify([{
    id: 'chk-job-1',
    url: 'https://93.184.216.34/sample.bin',
    fileName: 'sample.bin',
    filePath: sampleFile,
    saveDir: dir,
    status: 'completed',
    totalBytes: payload.length,
    downloadedBytes: payload.length
  }]), 'utf8');

  // 1) Rapid start()+pause() epoch cancellation test (no GC FileHandle leak)
  const rangeSrv = await startRangeServer(payload);
  const raceJob = new DownloadJob({ id: 'epoch-race', url: rangeSrv.url, saveDir: dir, fileName: 'race.bin', maxConnections: 4 });
  raceJob.start();
  await raceJob.pause();
  assert.equal(raceJob.status, 'paused');
  assert.equal(raceJob.fileHandle, null);

  // 2) Server v7.7.0 endpoints
  const srvPort = await getFreePort();
  const serverProc = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: {
      ...process.env,
      HYPER_IDM_PORT: String(srvPort),
      DUYTAI_DATA_DIR: dataDir,
      HYPER_IDM_HISTORY_FILE: histFile,
      DUYTAI_TOKEN_FILE: tokenFile
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });

  try {
    let token = '';
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      if (fs.existsSync(tokenFile)) {
        token = fs.readFileSync(tokenFile, 'utf8').trim();
        if (token) {
          try {
            const h = await fetch(`http://127.0.0.1:${srvPort}/api/health`, {
              headers: { 'X-Duytai-Token': token, 'X-Duytai-Extension': '1' }
            });
            if (h.status === 200) break;
          } catch {}
        }
      }
      await new Promise(r => setTimeout(r, 100));
    }
    assert.ok(token.length >= 32, 'Token must exist');

    // /api/health + extensionConnected + revision
    const healthRes = await fetch(`http://127.0.0.1:${srvPort}/api/health`, {
      headers: { 'X-Duytai-Token': token, 'X-Duytai-Extension': '1' }
    });
    assert.equal(healthRes.status, 200);
    const health = await healthRes.json();
    assert.equal(health.ok, true);
    assert.equal(typeof health.revision, 'number');
    assert.equal(health.extensionConnected, true);

    // /api/jobs/:id
    const singleRes = await fetch(`http://127.0.0.1:${srvPort}/api/jobs/chk-job-1`, {
      headers: { 'X-Duytai-Token': token }
    });
    assert.equal(singleRes.status, 200);
    const singleData = await singleRes.json();
    assert.equal(singleData.job.id, 'chk-job-1');

    // /api/jobs/:id/checksum writes job.idm.checksum
    const chkRes = await fetch(`http://127.0.0.1:${srvPort}/api/jobs/chk-job-1/checksum`, {
      method: 'POST',
      headers: { 'X-Duytai-Token': token, 'Content-Type': 'application/json' },
      body: '{}'
    });
    assert.equal(chkRes.status, 200);
    const chkData = await chkRes.json();
    assert.equal(chkData.ok, true);
    assert.equal(chkData.sha256, expectedSha);
    const afterChk = await (await fetch(`http://127.0.0.1:${srvPort}/api/jobs/chk-job-1`, {
      headers: { 'X-Duytai-Token': token }
    })).json();
    assert.equal(afterChk.job.idm.checksum.status, 'computed');
    assert.equal(afterChk.job.idm.checksum.actual, expectedSha);

    // Handshake accepts ONLY pinned Duytai Chrome extension ID and rejects arbitrary moz-extension origins (Firefox uses pinned Native Messaging)
    const trustedRes = await fetch(`http://127.0.0.1:${srvPort}/api/auth/handshake`, {
      method: 'POST',
      headers: { Origin: 'chrome-extension://knpgakkbngbpcijjehpjflnflccdlaon' }
    });
    assert.equal(trustedRes.status, 200);
    const trustedData = await trustedRes.json();
    assert.equal(trustedData.token, token);

    const ffRes = await fetch(`http://127.0.0.1:${srvPort}/api/auth/handshake`, {
      method: 'POST',
      headers: { Origin: 'moz-extension://12345678-1234-1234-1234-1234567890ab' }
    });
    assert.equal(ffRes.status, 403);

    // /logo.png MIME & security headers
    const logoRes = await fetch(`http://127.0.0.1:${srvPort}/logo.png`);
    assert.equal(logoRes.status, 200);
    assert.match(logoRes.headers.get('content-type') || '', /^image\/png/i);
    assert.equal(logoRes.headers.get('x-content-type-options'), 'nosniff');

    // Scheduler persistence to scheduler-config.json
    const schedRes = await fetch(`http://127.0.0.1:${srvPort}/api/scheduler`, {
      method: 'POST',
      headers: { 'X-Duytai-Token': token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ maxConcurrent: 6, onCompleteAction: 'open-folder', autoAntivirusScan: false })
    });
    assert.equal(schedRes.status, 200);
    const persistedSched = JSON.parse(fs.readFileSync(path.join(dataDir, 'scheduler-config.json'), 'utf8'));
    assert.equal(persistedSched.maxConcurrent, 6);
    assert.equal(persistedSched.onCompleteAction, 'open-folder');
    assert.equal(persistedSched.autoAntivirusScan, false);
  } finally {
    serverProc.kill();
    await new Promise(r => serverProc.once('exit', r));
    await rangeSrv.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('v7.7.0 regression: cli.js flags/error exit code and duytai-native-host allowWake=false', async () => {
  const runProc = (script, args, stdinBuf = null) => new Promise((resolve) => {
    const p = spawn(process.execPath, [path.join(__dirname, '..', script), ...args], {
      env: { ...process.env, HYPER_IDM_PORT: '19991', DUYTAI_DATA_DIR: os.tmpdir() },
      stdio: ['pipe', 'pipe', 'pipe']
    });
    const out = [];
    const err = [];
    p.stdout.on('data', c => out.push(c));
    p.stderr.on('data', c => err.push(c));
    p.on('close', code => resolve({ code, stdout: Buffer.concat(out), stderr: Buffer.concat(err) }));
    if (stdinBuf) p.stdin.write(stdinBuf);
    p.stdin.end();
  });

  const helpRes = await runProc('cli.js', ['--help']);
  assert.equal(helpRes.code, 0);
  assert.match(helpRes.stdout.toString('utf8'), /Usage:/i);

  const badUrlRes = await runProc('cli.js', ['ftp://invalid-scheme.example/file.zip']);
  assert.equal(badUrlRes.code, 1);

  // Native host framed message { action: 'get-token', allowWake: false } against closed port 19991
  const payloadBuf = Buffer.from(JSON.stringify({ action: 'get-token', allowWake: false }), 'utf8');
  const frame = Buffer.alloc(4 + payloadBuf.length);
  frame.writeUInt32LE(payloadBuf.length, 0);
  payloadBuf.copy(frame, 4);
  const nhRes = await runProc('duytai-native-host.js', [], frame);
  assert.equal(nhRes.code, 0);
  assert.ok(nhRes.stdout.length >= 4, 'Expected framed native host reply');
  const replyLen = nhRes.stdout.readUInt32LE(0);
  const replyObj = JSON.parse(nhRes.stdout.subarray(4, 4 + replyLen).toString('utf8'));
  assert.equal(typeof replyObj.ok, 'boolean');
});

test('v7.7.1 regression: probe 429 Retry-After, .hyper.json.tmp resume, sub-500ms peakSpeedBps, and UTF-8 Content-Disposition recovery', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'duytai-v771-'));
  const payload = Buffer.alloc(1024 * 1024);
  for (let i = 0; i < payload.length; i++) payload[i] = (i * 17 + 9) & 0xff;
  const expectedSha = crypto.createHash('sha256').update(payload).digest('hex');

  // Raw TCP server to emit real wire bytes (RFC-non-compliant UTF-8 & pure Latin-1 in Content-Disposition)
  const rawSrv = net.createServer((sock) => {
    sock.once('data', (chunk) => {
      const firstLine = chunk.toString('latin1').split('\r\n')[0] || '';
      if (firstLine.includes('/utf8-mojibake')) {
        const hdr = Buffer.concat([
          Buffer.from('HTTP/1.1 206 Partial Content\r\nContent-Range: bytes 0-0/10\r\nContent-Length: 1\r\nContent-Disposition: attachment; filename="', 'ascii'),
          Buffer.from('Google_AI_Ultra_三步法.zip', 'utf8'),
          Buffer.from('"\r\nConnection: close\r\n\r\nx', 'ascii')
        ]);
        sock.end(hdr);
      } else {
        const hdr = Buffer.from('HTTP/1.1 206 Partial Content\r\nContent-Range: bytes 0-0/10\r\nContent-Length: 1\r\nContent-Disposition: attachment; filename="caf\u00e9.pdf"\r\nConnection: close\r\n\r\nx', 'latin1');
        sock.end(hdr);
      }
    });
  });
  await new Promise(r => rawSrv.listen(0, '127.0.0.1', r));
  const rawPort = rawSrv.address().port;

  let probe429Left = 2;
  let worker429Left = 1;
  const srv = http.createServer((req, res) => {
    const r = req.headers.range || '';
    if (req.url === '/rate429.bin') {
      const isInitialReq = r === 'bytes=0-0' || r === 'bytes=0-' || r === 'bytes=0-1048575';
      if (isInitialReq && probe429Left > 0) {
        probe429Left--;
        res.writeHead(429, { 'Retry-After': '1' });
        return res.end('slow down probe');
      }
      if (!isInitialReq && worker429Left > 0) {
        worker429Left--;
        res.writeHead(429, { 'Retry-After': '1' });
        return res.end('slow down worker');
      }
    }
    if (r.startsWith('bytes=')) {
      const [a, b] = r.slice(6).split('-');
      const start = parseInt(a, 10) || 0;
      const end = b ? Math.min(payload.length - 1, parseInt(b, 10)) : payload.length - 1;
      const slice = payload.subarray(start, end + 1);
      res.writeHead(206, {
        'Content-Range': `bytes ${start}-${end}/${payload.length}`,
        'Content-Length': slice.length,
        ETag: '"v771"'
      });
      return res.end(slice);
    }
    res.writeHead(200, { 'Content-Length': payload.length, 'Accept-Ranges': 'bytes', ETag: '"v771"' });
    res.end(payload);
  });

  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;
  try {
    // 1) Content-Disposition UTF-8-as-Latin-1 recovery + pure Latin-1 preservation
    const probeJob = new DownloadJob({ url: `http://127.0.0.1:${rawPort}/utf8-mojibake`, saveDir: dir });
    const m1 = await probeJob._probeUrl(`http://127.0.0.1:${rawPort}/utf8-mojibake`);
    assert.equal(m1.fileName, 'Google_AI_Ultra_三步法.zip');
    const m2 = await probeJob._probeUrl(`http://127.0.0.1:${rawPort}/pure-latin1`);
    assert.equal(m2.fileName, 'café.pdf');

    // 2) Probe + Worker HTTP 429 Retry-After recovery + peakSpeedBps > 0 on fast completion
    const job429 = new DownloadJob({ url: `http://127.0.0.1:${port}/rate429.bin`, saveDir: dir, fileName: 'rate429.bin', maxConnections: 4 });
    const done429 = new Promise((resolve, reject) => {
      job429.on('completed', resolve);
      job429.on('update', s => { if (s.status === 'error') reject(new Error(s.error)); });
    });
    job429.start();
    const fin429 = await done429;
    assert.equal(probe429Left, 0);
    assert.equal(worker429Left, 0);
    assert.ok(fin429.peakSpeedBps > 0, `Expected peakSpeedBps > 0, got ${fin429.peakSpeedBps}`);
    const sha429 = crypto.createHash('sha256').update(fs.readFileSync(path.join(dir, 'rate429.bin'))).digest('hex');
    assert.equal(sha429, expectedSha);

    // 3) Corrupt .hyper.json + valid .hyper.json.tmp resumes exact file without renaming to (1)
    const target = path.join(dir, 'crash-recover.bin');
    const half = 512 * 1024;
    const partial = Buffer.alloc(payload.length, 0);
    payload.copy(partial, 0, 0, half);
    fs.writeFileSync(target, partial);
    fs.writeFileSync(`${target}.hyper.json`, '{BROKEN_MID_WRITE');
    fs.writeFileSync(`${target}.hyper.json.tmp`, JSON.stringify({
      id: 'tmp-recover-1',
      url: `http://127.0.0.1:${port}/crash-recover.bin`,
      finalUrl: `http://127.0.0.1:${port}/crash-recover.bin`,
      totalBytes: payload.length,
      acceptRanges: true,
      etag: '"v771"',
      fileName: 'crash-recover.bin',
      filePath: target,
      segments: [
        { id: 0, start: 0, current: half, committed: half, end: half - 1, status: 'completed' },
        { id: 1, start: half, current: half, committed: half, end: payload.length - 1, status: 'pending' }
      ]
    }));
    const recJob = new DownloadJob({ id: 'tmp-recover-1', url: `http://127.0.0.1:${port}/crash-recover.bin`, saveDir: dir, fileName: 'crash-recover.bin', maxConnections: 2 });
    const doneRec = new Promise((resolve, reject) => {
      recJob.on('completed', resolve);
      recJob.on('update', s => { if (s.status === 'error') reject(new Error(s.error)); });
    });
    recJob.start();
    const finRec = await doneRec;
    assert.equal(finRec.filePath, target, 'Must resume original file path rather than creating (1)');
    assert.ok(finRec.peakSpeedBps > 0, 'Resumed fast completion must report non-zero peakSpeedBps');
    const shaRec = crypto.createHash('sha256').update(fs.readFileSync(target)).digest('hex');
    assert.equal(shaRec, expectedSha);
  } finally {
    await new Promise(r => rawSrv.close(r));
    await new Promise(r => srv.close(r));
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});
// [/VERIFIED-GOLDEN]

test('v7.9.4 Extreme SmartCap: soft-cap mid files; Full-Max 128 only on >=16MB', () => {
  const mid = new DownloadJob({ url: 'http://127.0.0.1/x.bin', maxConnections: 128 });
  mid.totalBytes = 8 * 1024 * 1024;
  mid.acceptRanges = true;
  mid._initializeSegments();
  mid._startPacedWaveAdmission();
  assert.equal(mid._targetMaxConnections, 32);
  assert.equal(mid._admittedConnections, 32);

  for (const mb of [32, 256]) {
    const job = new DownloadJob({ url: 'http://127.0.0.1/x.bin', maxConnections: 128 });
    job.totalBytes = mb * 1024 * 1024;
    job.acceptRanges = true;
    job._initializeSegments();
    job._startPacedWaveAdmission();
    assert.equal(job._targetMaxConnections, 128);
    assert.equal(job._admittedConnections, 128);
    assert.ok(job.segments.length >= 128, `${mb}MB expected >=128 pieces, got ${job.segments.length}`);
  }
  const soft = new DownloadJob({ url: 'http://127.0.0.1/y.bin', maxConnections: 64 });
  soft.totalBytes = 8 * 1024 * 1024;
  soft.acceptRanges = true;
  soft._initializeSegments();
  assert.equal(soft._targetMaxConnections, 32);
});

test('Auto Max raises measured throughput, backs off on a plateau and preserves the manual mode', () => {
  const job = new DownloadJob({ url: 'http://127.0.0.1/auto.bin', connectionMode: 'auto', maxConnections: 128 });
  job.acceptRanges = true;
  job.totalBytes = 64 * 1024 * 1024;
  job._initializeSegments();
  job._startPacedWaveAdmission();
  assert.equal(job.effectiveMaxConnections, 4);
  job._tuneAutoMax(1000);
  job.downloadedBytes += 1024 * 1024;
  job._tuneAutoMax(2000);
  assert.equal(job.effectiveMaxConnections, 8);
  job.downloadedBytes += 1024 * 1024;
  job._tuneAutoMax(3000);
  assert.equal(job.effectiveMaxConnections, 4);
  assert.equal(job.connectionReason, 'throughput-plateau');
  job.setConnectionBudget(2);
  assert.equal(job.connectionBudget, 2);
});

test('Refreshing a partial download requires proof of the original representation', async () => {
  const job = new DownloadJob({ url: 'https://example.com/file.bin?old=1', saveDir: os.tmpdir() });
  job.finalUrl = job.url;
  job.etag = '"original"';
  job.totalBytes = 4096;
  job.downloadedBytes = 2048;
  job._saveStateJournal = async () => {};
  job._probeUrl = async (url) => ({ finalUrl: url, etag: null, totalBytes: 4096, acceptRanges: true });
  await assert.rejects(idmFeatures.refreshJobUrl(job, 'https://example.com/file.bin?new=1'), /Chưa xác minh/);
  assert.equal(job.downloadedBytes, 2048);
  job._probeUrl = async (url) => ({ finalUrl: url, etag: '"original"', totalBytes: 4096, acceptRanges: true });
  await idmFeatures.refreshJobUrl(job, 'https://example.com/file.bin?new=1');
  assert.equal(job.finalUrl, 'https://example.com/file.bin?new=1');
  assert.equal(job.downloadedBytes, 2048);
});
