'use strict';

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

function attachNetworkRecovery(job, isCurrent, delays = RESUME_DELAYS) {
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
    if (notify) job.emit('update', job.toJSON());
  }

  function schedule(startup = false) {
    if (stopped || timer || checking || !isCurrent() || job.isLocalOnly ||
        (job.resolverType && job.resolverType !== 'direct')) return;
    const status = startup ? 'paused' : 'error';
    if (job.status !== status || job.linkExpired || (!startup && !isNetworkError(job.error))) return;
    if (job.downloadedBytes > 0 && !canResumePartial(job)) return;
    if (attempt >= delays.length) {
      clear();
      return;
    }
    const activeGeneration = generation;
    const stillCurrent = () => activeGeneration === generation && isCurrent() && job.status === status;
    const delay = delays[attempt++];
    job.recoveryAt = Date.now() + delay;
    timer = setTimeout(async () => {
      timer = undefined;
      if (!stillCurrent()) return;
      checking = true;
      try {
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

module.exports = { OriginProfiles, attachNetworkRecovery, canResumePartial, isNetworkError };
