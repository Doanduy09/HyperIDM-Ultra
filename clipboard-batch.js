// [VERIFIED-GOLDEN: part5-duytai-clipboard-batch | 2026-12-04 | DO NOT MODIFY UNLESS TARGETED]
const { EventEmitter } = require('events');
const { execFile } = require('child_process');
const https = require('https');
const http = require('http');
const idmFeatures = require('./idm-features');

const DIRECT_FILE_RE = /\.(?:zip|rar|7z|mp4|mkv|avi|mov|flv|webm|pdf|exe|msi|iso|ipsw|dmg|apk|bin|img|tar|gz|xz|zst|m3u8)(?:$|[?#])/i;

/**
 * Cross-platform clipboard monitor with non-overlapping polling, bounded batch expansion, and SSRF-safe link grabbing.
 */
class ClipboardBatchMonitor extends EventEmitter {
  constructor(pollInterval = 1000) {
    super();
    this.pollInterval = Math.max(500, pollInterval);
    this.lastText = '';
    this.timer = null;
    this._polling = false;
  }

  start() {
    if (this.timer) return;
    this.timer = setInterval(() => this._checkClipboard(), this.pollInterval);
    this.timer.unref?.();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  _readClipboard(cb) {
    if (process.platform === 'win32') {
      const ps = process.env.SystemRoot
        ? `${process.env.SystemRoot}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`
        : 'powershell.exe';
      execFile(ps, ['-NoProfile', '-NonInteractive', '-Command', 'Get-Clipboard -Raw'], {
        windowsHide: true,
        timeout: 3000,
        maxBuffer: 512 * 1024
      }, cb);
    } else if (process.platform === 'darwin') {
      execFile('pbpaste', [], { timeout: 3000, maxBuffer: 512 * 1024 }, cb);
    } else {
      execFile('xclip', ['-o', '-selection', 'clipboard'], { timeout: 3000, maxBuffer: 512 * 1024 }, cb);
    }
  }

  _checkClipboard() {
    if (this._polling) return;
    this._polling = true;
    this._readClipboard((err, stdout) => {
      this._polling = false;
      if (err) return;
      const text = String(stdout || '').trim();
      if (!text || text === this.lastText) return;
      this.lastText = text;
      const urls = this._extractUrls(text);
      for (const url of urls) {
        if (this._hasRangePattern(url)) {
          const expanded = this._expandRange(url);
          for (const u of expanded) this.emit('url', u);
          continue;
        }
        this.emit('url', url);
        if (this._isHttpUrl(url) && !DIRECT_FILE_RE.test(url)) {
          this._grabSiteLinks(url).catch(() => {});
        }
      }
    });
  }

  _extractUrl(text) {
    const urls = this._extractUrls(text);
    return urls.length > 0 ? urls[0] : null;
  }

  _extractUrls(text) {
    const matches = String(text || '').match(/https?:\/\/[^\s<>'"]+/gi) || [];
    const seen = new Set();
    const out = [];
    for (const raw of matches) {
      const clean = raw.replace(/[),.;\]"'>]+$/, '');
      if (clean && !seen.has(clean)) {
        seen.add(clean);
        out.push(clean);
      }
    }
    return out;
  }

  _isHttpUrl(str) {
    return /^https?:\/\//i.test(str);
  }

  _hasRangePattern(str) {
    return /\[(\d+-\d+(?::\d+)?|[a-zA-Z]-[a-zA-Z])\]/.test(str);
  }

  _expandRange(pattern) {
    return idmFeatures.expandBatchPattern(pattern);
  }

  async _grabSiteLinks(pageUrl) {
    let parsed;
    try {
      parsed = await idmFeatures.assertSafeRemoteUrl(pageUrl);
    } catch {
      return;
    }
    const lib = parsed.protocol === 'https:' ? https : http;
    const req = lib.get(parsed, { timeout: 8000 }, res => {
      if (res.statusCode !== 200) { res.resume(); return; }
      const ct = String(res.headers['content-type'] || '');
      if (ct && !/(?:html|xml)/i.test(ct)) { res.destroy(); req.destroy(); return; }
      let data = '';
      res.setEncoding('utf8');
      res.on('data', chunk => {
        if (data.length + chunk.length > 512 * 1024) {
          res.destroy();
          req.destroy();
          return;
        }
        data += chunk;
      });
      res.on('end', () => {
        const regex = /href=["']?(https?:\/\/[^"'\s>]+)["']?/gi;
        let m;
        while ((m = regex.exec(data)) !== null) {
          const link = m[1];
          if (DIRECT_FILE_RE.test(link) || /youtube\.com|youtu\.be/i.test(link)) {
            this.emit('url', link);
          }
        }
      });
    });
    req.on('timeout', () => req.destroy());
    req.on('error', () => {});
  }
}

module.exports = ClipboardBatchMonitor;
// [/VERIFIED-GOLDEN]
