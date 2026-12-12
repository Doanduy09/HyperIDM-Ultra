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

test('Unverified partial files and non-network failures never schedule a retry', () => {
  for (const options of [{ etag: 'W/"release-1"' }, { error: 'HTTP 403 Forbidden' }, { error: 'ENOSPC: disk full' }]) {
    const job = partialJob(options);
    attachNetworkRecovery(job, () => true, [5]);
    job.emit('update');
    assert.equal(job.recoveryAt, undefined);
  }
});
