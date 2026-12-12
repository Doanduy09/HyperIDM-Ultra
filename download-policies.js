'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');

const PROFILE_TTL = 24 * 60 * 60 * 1000;
const MAX_PROFILES = 128;
const RESUME_DELAYS = [3000, 10000, 30000, 60000, 120000];

function originOf(url) {
  try {
    const parsed = new URL(url);
    return /^https?:$/.test(parsed.protocol) ? parsed.origin : '';
  } catch {
    return '';
  }
}

function hasStrongETag(job) {
  return typeof job.etag === 'string' && /^"[^"]*"$/.test(job.etag);
}

function isNetworkError(error) {
  return /\b(?:EAI_AGAIN|ETIMEDOUT|ESOCKETTIMEDOUT|ECONNRESET|ECONNREFUSED|EHOSTUNREACH|ENETDOWN|ENETUNREACH|EPIPE|WSAECONNRESET|WSAENETUNREACH)\b|socket hang up|i\/o timeout|socket timed out|connection reset|connection refused|network is unreachable|network is down|no route to host|unexpected EOF|forcibly closed|connection was aborted|(?:^|:\s)EOF\s*$/i.test(String(error || ''));
}


function isStorageError(error) {
  return /\b(?:ENOSPC|EDQUOT|ENODEV|ENXIO|ESTALE)\b|no space left on device|not enough space|disk is full|disk quota exceeded|device is not ready|no such device|specified disk cannot be accessed|network name is no longer available/i.test(String(error || ''));
}

async function inspectStorage(directory, requiredBytes, { exactDirectory = false } = {}) {
  if (!directory) return { state: 'unknown', availableBytes: null };
  let candidate = path.resolve(directory);
  for (;;) {
    try {
      const info = await fs.statfs(candidate, { bigint: true });
      const bytes = info.bsize * info.bavail;
      const availableBytes = Number(bytes > BigInt(Number.MAX_SAFE_INTEGER) ? BigInt(Number.MAX_SAFE_INTEGER) : bytes);
      return { state: requiredBytes > availableBytes ? 'insufficient' : 'ready', availableBytes };
    } catch (error) {
      if (error.code !== 'ENOENT' || exactDirectory) {
        return { state: error.code === 'ENOENT' || isStorageError(error.message) ? 'unavailable' : 'unknown', availableBytes: null };
      }
      const parent = path.dirname(candidate);
      if (parent === candidate) return { state: 'unavailable', availableBytes: null };
      candidate = parent;
    }
  }
}

function retryDelay(header, fallback, now = Date.now()) {
  const value = String(header || '').trim();
  const seconds = /^\d+$/.test(value) ? Number(value) : NaN;
  if (Number.isFinite(seconds)) return Math.max(0, Math.min(seconds * 1000, 2147483647));
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) && timestamp > now ? Math.min(timestamp - now, 2147483647) : fallback;
}

function parseDownloadPack(raw) {
  if (!raw || raw.version !== 1 || typeof raw.name !== 'string' ||
      !Array.isArray(raw.files) || raw.files.length === 0 || raw.files.length > 100) {
    throw new Error('Gói tải cần version 1, tên và từ 1 đến 100 tệp');
  }
  const validName = (name) => name !== '.' && name !== '..' &&
    !/[<>:"/\\|?*\x00-\x1f]|[. ]$|^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name);
  const name = raw.name.trim();
  if (!name || name.length > 80 || !validName(name)) throw new Error('Tên gói không dùng được làm thư mục');
  const seen = new Set();
  const files = raw.files.map((file, index) => {
    let address;
    try { address = new URL(file?.url); } catch {}
    if (!address || !/^https?:$/.test(address.protocol) || address.username || address.password || address.href.length > 4096) {
      throw new Error('URL không hợp lệ ở tệp thứ ' + (index + 1));
    }
    address.hash = '';
    if (seen.has(address.href)) throw new Error('Gói có URL trùng ở tệp thứ ' + (index + 1));
    seen.add(address.href);
    const fileName = String(file.fileName || '').trim();
    if (fileName && (fileName.length > 180 || !validName(fileName))) {
      throw new Error('Tên tệp không hợp lệ ở mục thứ ' + (index + 1));
    }
    const expectedHash = String(file.sha256 || '').trim().toLowerCase();
    if (expectedHash && !/^[a-f0-9]{64}$/.test(expectedHash)) {
      throw new Error('SHA-256 không hợp lệ ở tệp thứ ' + (index + 1));
    }
    return { url: address.href, fileName, expectedHash };
  });
  return { name, files };
}


function allocateConnections(jobs, slots) {
  if (jobs.length === 0) return [];
  const remaining = Math.max(0, slots - jobs.length);
  const weights = jobs.map((job) => job.priority === 'high' ? 3 : 1);
  const total = weights.reduce((sum, weight) => sum + weight, 0);
  const shares = weights.map((weight, index) => ({ index, ideal: remaining * weight / total }));
  const caps = shares.map(({ ideal }) => 1 + Math.floor(ideal));
  const extra = remaining - caps.reduce((sum, cap) => sum + cap - 1, 0);
  shares.sort((a, b) => (b.ideal % 1) - (a.ideal % 1) || weights[b.index] - weights[a.index]);
  for (let i = 0; i < extra; i++) caps[shares[i].index]++;
  return caps;
}

function buildDownloadReport(job) {
  const state = job.toJSON();
  const number = (n) => Number.isFinite(n) && n >= 0 ? n : null;
  const protocol = /^(?:HTTP\/)?(?:1\.[01]|2(?:\.0)?|3(?:\.0)?)$/.test(job.transportProtocol || '') ? job.transportProtocol : null;
  const checksum = ['ok', 'verified', 'computed', 'mismatch', 'pending', 'verifying', 'error'].includes(job.idmChecksum?.status)
    ? job.idmChecksum.status : null;
  return {
    schemaVersion: 1,
    status: ['completed', 'downloading', 'probing', 'resolving', 'paused', 'queued', 'error', 'canceled', 'muxing'].includes(state.status) ? state.status : null,
    engine: ['go', 'js'].includes(state.engineUsed) ? state.engineUsed : null,
    protocol,
    mode: ['auto', 'manual'].includes(state.connectionMode) ? state.connectionMode : null,
    reason: ['measuring', 'manual', 'known-origin', 'parallel-scaling', 'throughput-plateau', 'disk-backpressure',
      'server-cooldown', 'shared-budget', 'connection-cap', 'single-stream'].includes(state.connectionReason) ? state.connectionReason : null,
    failure: isStorageError(job.error) ? 'storage' : isNetworkError(job.error) ? 'network' : job.error ? 'other' : null,
    sizes: { totalBytes: number(state.totalBytes), downloadedBytes: number(state.downloadedBytes), hedgeBytes: number(state.hedgeBytes) },
    elapsedMs: number(state.elapsedMs),
    peakSpeedBps: number(state.peakSpeedBps),
    peakWorkers: number(state.peakActiveWorkers),
    retryEvents: number(job.retryEvents),
    lastWriteMs: number(job.diskWriteLatencyMs),
    resumeSupported: state.acceptRanges === true,
    checksum,
    samples: (state.speedHistory || []).slice(-40).map(({ t, speedBps }) => ({ atMs: number(t), speedBps: number(speedBps) }))
  };
}

class OriginProfiles {
  constructor(network, now = Date.now) {
    this.network = network;
    this.now = now;
    this.entries = new Map();
  }

  get(url) {
    const key = `${this.network()}|${originOf(url)}`;
    const entry = this.entries.get(key);
    return entry && this.now() - entry.at < PROFILE_TTL ? entry.count : 4;
  }

  record(url, count) {
    const origin = originOf(url);
    if (!origin || !Number.isInteger(count) || count < 8) return;
    const key = `${this.network()}|${origin}`;
    this.entries.delete(key);
    this.entries.set(key, { at: this.now(), count: Math.min(count, 32) });
    if (this.entries.size > MAX_PROFILES) this.entries.delete(this.entries.keys().next().value);
  }

  forget(url) {
    return this.entries.delete(`${this.network()}|${originOf(url)}`);
  }

  restore(saved) {
    if (!Array.isArray(saved)) return;
    for (const item of saved.slice(-MAX_PROFILES)) {
      if (!Array.isArray(item) || item.length !== 2) continue;
      const [key, entry] = item;
      if (typeof key !== 'string' || key.length > 512 ||
          !Number.isFinite(entry?.at) || entry.at > this.now() || this.now() - entry.at >= PROFILE_TTL ||
          !Number.isInteger(entry.count) || entry.count < 8 || entry.count > 32) continue;
      this.entries.set(key, { at: entry.at, count: entry.count });
    }
  }

  snapshot() {
    return [...this.entries].filter(([, entry]) => this.now() - entry.at < PROFILE_TTL);
  }
}

function canResumePartial(job) {
  return job.acceptRanges && job.totalBytes > job.downloadedBytes && job.downloadedBytes > 0 && hasStrongETag(job);
}

function attachNetworkRecovery(job, isCurrent, delays = RESUME_DELAYS, checkStorage = inspectStorage) {
  let attempt = 0;
  let timer;
  let generation = 0;
  let checking = false;
  let stopped = false;
  let progressAtStart = 0;

  function clear(notify = true) {
    generation++;
    checking = false;
    clearTimeout(timer);
    timer = undefined;
    if (job.recoveryAt == null) return;
    job.recoveryAt = null;
    job.recoveryReason = null;
    if (notify) job.emit('update', job.toJSON());
  }

  function schedule(startup = false) {
    if (stopped || timer || checking || !isCurrent() || job.isLocalOnly ||
        (job.resolverType && job.resolverType !== 'direct')) return;
    const status = startup ? 'paused' : 'error';
    const storage = isStorageError(job.error);
    if (job.status !== status || job.linkExpired || (!startup && !storage && !isNetworkError(job.error))) return;
    if (job.downloadedBytes > 0 && !canResumePartial(job)) return;
    if (attempt >= delays.length) {
      clear();
      return;
    }
    const activeGeneration = generation;
    const stillCurrent = () => activeGeneration === generation && isCurrent() && job.status === status;
    const delay = delays[attempt++];
    job.recoveryAt = Date.now() + delay;
    job.recoveryReason = storage ? 'storage' : 'network';
    timer = setTimeout(async () => {
      timer = undefined;
      if (!stillCurrent()) return;
      checking = true;
      try {
        if (storage) {
          const capacity = await checkStorage(job.filePath ? path.dirname(job.filePath) : job.saveDir,
            Math.max(1, job.totalBytes - job.downloadedBytes), { exactDirectory: Boolean(job.filePath && job.downloadedBytes > 0) });
          if (!stillCurrent()) return;
          if (capacity.state !== 'ready') {
            checking = false;
            schedule(startup);
            return;
          }
          if (job.downloadedBytes > 0 && job.filePath) {
            const partial = await fs.stat(job.filePath).catch(() => null);
            if (!stillCurrent()) return;
            if (!partial?.isFile() || partial.size < job.downloadedBytes) {
              stopped = true;
              job.error = 'Không tìm thấy tệp tải dở trên ổ đĩa hiện tại.';
              clear();
              return;
            }
          }
        }
        if (job.downloadedBytes > 0) {
          const previous = new URL(job.finalUrl || job.url);
          const meta = await job._probeUrl(previous.href);
          if (!stillCurrent()) return;
          const final = new URL(meta.finalUrl || previous.href);
          if (!meta.acceptRanges || meta.totalBytes !== job.totalBytes || meta.etag !== job.etag ||
              final.origin !== previous.origin || final.pathname !== previous.pathname) {
            stopped = true;
            job.error = 'Nguồn tải đã thay đổi hoặc không thể xác minh. Đã giữ phần tệp đã tải.';
            clear();
            return;
          }
        }
      } catch (error) {
        if (!stillCurrent()) return;
        checking = false;
        if (isNetworkError(error?.message || error)) {
          schedule(startup);
        } else {
          stopped = true;
          job.error = error?.message || String(error);
          clear();
        }
        return;
      }
      checking = false;
      progressAtStart = job.downloadedBytes;
      job.recoveryAt = null;
      job.recoveryReason = null;
      for (const segment of job.segments) {
        segment.retries = 0;
        if (segment.status === 'error') segment.status = 'pending';
      }
      job.start().catch(() => {});
    }, delay);
    timer.unref?.();
    job.emit('update', job.toJSON());
  }

  job.on('update', () => {
    if (job.status === 'downloading' && job.downloadedBytes > progressAtStart) attempt = 0;
    if (job.status === 'error') schedule();
    else if (job.status !== 'paused' && job.recoveryAt != null) clear(false);
  });

  return {
    scheduleStartup: () => schedule(true),
    stop() {
      stopped = true;
      clear();
    },
    reset() {
      attempt = 0;
      stopped = true;
      clear(false);
      stopped = false;
    }
  };
}

module.exports = { OriginProfiles, attachNetworkRecovery, canResumePartial, isNetworkError, isStorageError, inspectStorage, retryDelay, allocateConnections, buildDownloadReport, parseDownloadPack };
