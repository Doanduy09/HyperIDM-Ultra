const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter, once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');
const { OriginProfiles, attachNetworkRecovery } = require('../download-policies');

test('Auto Max profiles expire and are isolated by origin and network across restart', () => {
  let now = 1000;
  let network = 'wifi';
  const profile = new OriginProfiles(() => network, () => now);
  profile.record('https://example.test/file.bin?signature=secret', 48);
  assert.equal(profile.get('https://example.test/another.bin'), 32);
  assert.equal(profile.get('https://elsewhere.test/file.bin'), 4);
  assert.doesNotMatch(JSON.stringify(profile.snapshot()), /signature|secret/);

  const restored = new OriginProfiles(() => network, () => now);
  restored.restore(profile.snapshot());
  assert.equal(restored.get('https://example.test/'), 32);
  network = 'ethernet';
  assert.equal(restored.get('https://example.test/'), 4);
  network = 'wifi';
  assert.equal(restored.forget('https://example.test/'), true);
  assert.equal(restored.get('https://example.test/'), 4);
  now += 24 * 60 * 60 * 1000;
  assert.equal(profile.get('https://example.test/'), 4);
});

function partialJob(overrides = {}) {
  return Object.assign(new EventEmitter(), {
    url: 'https://example.test/archive.zip',
    status: 'error',
    error: 'read ECONNRESET',
    segments: [{ status: 'completed', retries: 0 }, { status: 'error', retries: 30 }],
    etag: '"release-1"',
    totalBytes: 100,
    downloadedBytes: 30,
    acceptRanges: true,
    toJSON() { return { status: this.status, recoveryAt: this.recoveryAt }; },
    async _probeUrl() { return { etag: this.etag, acceptRanges: true, totalBytes: 100 }; },
    async start() { this.emit('started'); },
    ...overrides
  });
}

test('Network recovery verifies the partial representation and resets only unfinished segments', async () => {
  const job = partialJob();
  attachNetworkRecovery(job, () => true, [5]);
  const started = once(job, 'started');
  job.emit('update');
  assert.ok(job.recoveryAt);
  await Promise.race([started, delay(1000, null).then(() => { throw Error('Recovery did not start'); })]);
  assert.equal(job.recoveryAt, null);
  assert.equal(job.downloadedBytes, 30);
  assert.deepEqual(job.segments.map((segment) => segment.status), ['completed', 'pending']);
});

test('Network recovery preserves a changed partial file and respects a manual stop during validation', async () => {
  const changed = partialJob({ async _probeUrl() { return { etag: '"release-2"', acceptRanges: true, totalBytes: 100 }; } });
  changed.on('started', () => assert.fail('Changed file must not be resumed'));
  attachNetworkRecovery(changed, () => true, [5]);
  changed.emit('update');
  await delay(25);
  assert.match(changed.error, /giữ phần tệp/i);
  assert.equal(changed.recoveryAt, null);

  let completeProbe;
  const pending = partialJob({ _probeUrl() { this.emit('validating'); return new Promise((resolve) => { completeProbe = resolve; }); } });
  pending.on('started', () => assert.fail('Manual stop must cancel recovery'));
  const control = attachNetworkRecovery(pending, () => true, [5]);
  const validating = once(pending, 'validating');
  pending.emit('update');
  await Promise.race([validating, delay(1000, null).then(() => { throw Error('Probe never started'); })]);
  control.stop();
  completeProbe({ etag: pending.etag, acceptRanges: true, totalBytes: 100 });
  await delay(10);
  assert.equal(pending.recoveryAt, null);
});

test('Unverified partial files and permanent failures never schedule a retry', () => {
  for (const options of [{ etag: 'W/"release-1"' }, { error: 'HTTP 403 Forbidden' }, { error: 'EACCES: permission denied' }]) {
    const job = partialJob(options);
    attachNetworkRecovery(job, () => true, [5]);
    job.emit('update');
    assert.equal(job.recoveryAt, undefined);
  }
});

test('Retry-After accepts seconds and date values and priority keeps a minimum for other jobs', () => {
  const { retryDelay, allocateConnections } = require('../download-policies');
  const now = Date.parse('Sat, 12 Dec 2026 02:00:00 GMT');
  assert.equal(retryDelay('120', 500, now), 120000);
  assert.equal(retryDelay('Sat, 12 Dec 2026 02:00:15 GMT', 500, now), 15000);
  assert.equal(retryDelay('invalid', 500, now), 500);
  assert.deepEqual(allocateConnections([{ priority: 'high' }, {}, {}], 10), [5, 3, 2]);
  assert.deepEqual(allocateConnections([{ priority: 'high' }, {}], 1), [1, 1]);
});

test('Storage recovery waits for available capacity and can be stopped', async () => {
  const job = partialJob({
    error: 'ENOSPC: no space left on device',
    saveDir: 'testing',
    downloadedBytes: 0
  });
  let observations = 0;
  const start = once(job, 'started');
  attachNetworkRecovery(job, () => true, [5, 5], async () => ({
    state: ++observations === 1 ? 'insufficient' : 'ready',
    availableBytes: 0
  }));
  job.emit('update');
  assert.equal(job.recoveryReason, 'storage');
  await Promise.race([start, delay(1000).then(() => { throw Error('Disk recovery never started'); })]);
  assert.equal(observations, 2);
  assert.equal(job.recoveryReason, null);
});

test('Download report exports measured numbers and no URL, headers or paths', () => {
  const { buildDownloadReport } = require('../download-policies');
  const job = partialJob({ transportProtocol: 'HTTP/2.0', retryEvents: 4, diskWriteLatencyMs: 0.5 });
  job.idmChecksum = { status: 'ok', actual: 'private-checksum-value' };
  job.toJSON = () => ({
    status: 'error', engineUsed: 'go', connectionMode: 'auto', connectionReason: 'server-cooldown',
    acceptRanges: true, totalBytes: 100, downloadedBytes: 30, speedHistory: [{ t: 10, speedBps: 10 }],
    finalUrl: 'https://example.test/signed?token=abc', filePath: 'C:/private/archive.zip', headers: { authorization: 'token' }
  });
  const report = buildDownloadReport(job);
  assert.equal(report.protocol, 'HTTP/2.0');
  assert.equal(report.retryEvents, 4);
  assert.equal(report.checksum, 'ok');
  assert.doesNotMatch(JSON.stringify(report), /example\.test|private|authorization|token/);
});

test('Download packs retain independent SHA-256 values and validate each entry before enqueue', () => {
  const { parseDownloadPack } = require('../download-policies');
  const input = { version: 1, name: 'Firmware test', files: [
    { url: 'https://example.test/a.bin#ignore', fileName: 'a.bin', sha256: 'a'.repeat(64) },
    { url: 'https://example.test/b.bin', fileName: 'b.bin', sha256: 'b'.repeat(64) }
  ] };
  const result = parseDownloadPack(input);
  assert.deepEqual(result.files.map(file => file.expectedHash), ['a'.repeat(64), 'b'.repeat(64)]);
  assert.equal(result.files[0].url, 'https://example.test/a.bin');
  assert.throws(() => parseDownloadPack({ ...input, name: '../escape' }), /thư mục/);
  assert.throws(() => parseDownloadPack({ ...input, files: [input.files[0], { ...input.files[0], url: 'https://example.test/a.bin#other' }] }), /trùng/);
  assert.throws(() => parseDownloadPack({ ...input, files: [{ url: 'https://name:password@example.test/path' }] }), /URL/);
  assert.throws(() => parseDownloadPack({ ...input, files: [{ url: 'https://example.test/path', sha256: 'a' }] }), /SHA-256/);
});
