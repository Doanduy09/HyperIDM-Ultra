process.env.UV_THREADPOOL_SIZE = process.env.UV_THREADPOOL_SIZE || '32';
const http = require('http');
const https = require('https');
const net = require('net');
const dns = require('dns').promises;
const fs = require('fs');
const fsp = require('fs').promises;
const os = require('os');
const path = require('path');
const { retryDelay, isStorageError } = require('./download-policies');
const { EventEmitter } = require('events');
const crypto = require('crypto');
const { execFile, spawn } = require('child_process');
const { assertSafeRemoteUrl, isPrivateIpAddress } = require('./idm-features');

// Bounded DNS + Edge Latency Pool Cache (30s TTL, max 200 hostnames)
const DNS_POOL_CACHE = new Map();
const DNS_POOL_TTL_MS = 30000;
const RESERVED_TARGET_PATHS = new Map(); // normalizedPath -> jobId (prevents concurrent filename collisions)

function probeTcpLatency(ip, port, timeoutMs = 350) {
  return new Promise((resolve) => {
    const start = Date.now();
    let settled = false;
    const sock = net.createConnection({ host: ip, port });
    const done = (latency) => {
      if (settled) return;
      settled = true;
      try { sock.destroy(); } catch {}
      resolve(latency);
    };
    sock.setTimeout(timeoutMs);
    sock.once('connect', () => done(Date.now() - start));
    sock.once('timeout', () => done(Infinity));
    sock.once('error', () => done(Infinity));
  });
}

// Persistent Keep-Alive Connection Pools (0ms TLS/TCP reuse during Work-Stealing, LIFO picks warmest high-cwnd socket)
const sharedHttpAgent = new http.Agent({
  keepAlive: true,
  keepAliveMsecs: 30000,
  maxSockets: 512,
  maxFreeSockets: 256,
  scheduling: 'lifo',
  noDelay: true
});

const sharedHttpsAgent = new https.Agent({
  keepAlive: true,
  keepAliveMsecs: 30000,
  maxSockets: 512,
  maxFreeSockets: 256,
  scheduling: 'lifo',
  noDelay: true,
  maxCachedSessions: 256
});

function findBinary(name) {
  const exeName = process.platform === 'win32' || name.endsWith('.exe')
    ? (process.platform === 'win32' ? name : name.replace(/\.exe$/i, ''))
    : name;
  const candidates = [
    path.join(__dirname, 'bin', exeName),
    path.join(process.env.LOCALAPPDATA || '', 'Programs', 'Duytai', 'bin', exeName),
    path.join(process.env.LOCALAPPDATA || '', 'Programs', 'HyperIDM', 'bin', exeName),
    path.join(process.env.LOCALAPPDATA || '', 'hermes', 'tools', 'ffmpeg-9.0.1-win32-x64', 'bin', exeName),
    path.join(process.env.LOCALAPPDATA || '', 'hermes', 'tools', 'ffmpeg-9.0.1-win32-x64', exeName),
    path.join('/Applications/Duytai.app/Contents/Resources/bin', exeName),
    path.join(process.env.HOME || '', '.local', 'bin', exeName),
    path.join('/opt/homebrew/bin', exeName),
    path.join('/usr/local/bin', exeName),
    path.join('/usr/bin', exeName)
  ];
  for (const c of candidates) {
    if (c && fs.existsSync(c)) return c;
  }
  return exeName;
}

// Trusted-path-only lookup for bundled native Go Turbo data-plane binary (never falls back to untrusted PATH)
function findNativeTurboBinary() {
  const disabled = String(process.env.DUYTAI_DISABLE_NATIVE || '').trim().toLowerCase();
  if (disabled === '1' || disabled === 'true' || disabled === 'yes') return '';
  const exeName = process.platform === 'win32' ? 'duytai-turbo.exe' : 'duytai-turbo';
  const candidates = [
    path.join(__dirname, 'bin', exeName),
    path.join(__dirname, '..', '..', 'MacOS', exeName),
    path.join(process.env.LOCALAPPDATA || '', 'Programs', 'Duytai', 'bin', exeName),
    path.join(process.env.LOCALAPPDATA || '', 'Programs', 'HyperIDM', 'bin', exeName),
    '/Applications/Duytai.app/Contents/MacOS/duytai-turbo',
    path.join(process.env.HOME || '', 'Library', 'Application Support', 'Duytai', 'bin', exeName)
  ];
  for (const c of candidates) {
    try {
      if (c && path.isAbsolute(c) && fs.existsSync(c) && fs.statSync(c).isFile()) {
        return c;
      }
    } catch {}
  }
  return '';
}

const GENERIC_FILENAME_RE = /^(?:(?:download|downloading|download_file|uc|export|file|attachment|index|videoplayback)(?:\.(?:bin|php|html?|aspx?|jsp|cgi|tmp))?|latest|release|releases|stable|beta|nightly|canary|insiders?|current|installer|setup|update|updates|get|fetch|redirect|asset|artifact|raw|blob|default)$/i;
const REAL_FILE_EXT_RE = /^\.(?:[a-z][a-z0-9]{0,7}|7z|3gp|3g2|r\d{2,3}|\d{3})$/i;
const WIN_RESERVED_STEM_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

const MIME_TO_EXT_MAP = {
  'application/x-msdos-program': '.exe',
  'application/x-msdownload': '.exe',
  'application/vnd.microsoft.portable-executable': '.exe',
  'application/x-dosexec': '.exe',
  'application/exe': '.exe',
  'application/x-exe': '.exe',
  'application/x-msi': '.msi',
  'application/msi': '.msi',
  'application/x-apple-diskimage': '.dmg',
  'application/vnd.android.package-archive': '.apk',
  'application/x-debian-package': '.deb',
  'application/vnd.debian.binary-package': '.deb',
  'application/x-rpm': '.rpm',
  'application/zip': '.zip',
  'application/x-zip-compressed': '.zip',
  'application/x-7z-compressed': '.7z',
  'application/x-rar-compressed': '.rar',
  'application/vnd.rar': '.rar',
  'application/gzip': '.gz',
  'application/x-gzip': '.gz',
  'application/x-xz': '.xz',
  'application/x-bzip2': '.bz2',
  'application/zstd': '.zst',
  'application/x-tar': '.tar',
  'application/x-iso9660-image': '.iso',
  'application/pdf': '.pdf',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': '.docx',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': '.xlsx',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': '.pptx',
  'video/mp4': '.mp4',
  'video/x-matroska': '.mkv',
  'video/webm': '.webm',
  'video/quicktime': '.mov',
  'audio/mpeg': '.mp3',
  'audio/mp4': '.m4a',
  'audio/flac': '.flac',
  'audio/wav': '.wav',
  'audio/x-wav': '.wav',
  'audio/ogg': '.ogg',
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/gif': '.gif',
  'image/webp': '.webp',
  'image/svg+xml': '.svg',
  'image/avif': '.avif'
};

function isGenericFileName(name) {
  if (!name || typeof name !== 'string') return true;
  const base = path.posix.basename(name.trim().replace(/\\/g, '/'));
  if (!base || base === '.' || base === '/') return true;
  return GENERIC_FILENAME_RE.test(base);
}

function hasRealFileExt(name) {
  if (!name || typeof name !== 'string') return false;
  const ext = path.extname(name.trim());
  return Boolean(ext && REAL_FILE_EXT_RE.test(ext));
}

function mimeToExt(contentType) {
  const ct = String(contentType || '').split(';')[0].trim().toLowerCase();
  return MIME_TO_EXT_MAP[ct] || '';
}

function sanitizeDownloadFileName(name) {
  if (!name || typeof name !== 'string') return '';
  let clean = name.trim().replace(/\\/g, '/');
  const slashIdx = clean.lastIndexOf('/');
  if (slashIdx >= 0) clean = clean.slice(slashIdx + 1);
  clean = clean.replace(/[<>:"/\\|?*\x00-\x1F\u202A-\u202E\u2066-\u2069]/g, '_').trim();
  clean = clean.replace(/[. ]+$/, '');
  if (!clean || /^[. ]+$/.test(clean)) return '';
  const dotIdx = clean.indexOf('.');
  const stem = (dotIdx >= 0 ? clean.slice(0, dotIdx) : clean).trim();
  if (WIN_RESERVED_STEM_RE.test(stem)) clean = `_${clean}`;
  return clean;
}

function extractUrlFileName(urlStr) {
  try {
    const u = new URL(String(urlStr || '').trim());
    for (const key of ['filename', 'file', 'name']) {
      const qv = u.searchParams.get(key);
      if (qv) {
        let dec = qv;
        try { dec = decodeURIComponent(qv.replace(/\+/g, '%2B')); } catch {}
        const clean = sanitizeDownloadFileName(dec);
        if (clean && !isGenericFileName(clean)) return clean;
      }
    }
    const trimmedPath = u.pathname.replace(/\/+$/, '');
    if (!trimmedPath) return '';
    const lastSeg = trimmedPath.slice(trimmedPath.lastIndexOf('/') + 1);
    let dec = lastSeg;
    try { dec = decodeURIComponent(lastSeg); } catch {}
    return sanitizeDownloadFileName(dec);
  } catch {
    return '';
  }
}

function extractGoogleDriveFileId(urlStr) {
  if (!urlStr || typeof urlStr !== 'string') return '';
  const m1 = /drive\.google\.com\/file\/d\/([a-zA-Z0-9_-]{20,})/i.exec(urlStr);
  if (m1) return m1[1];
  const m2 = /drive\.google\.com\/(?:open|uc)\?(?:[^&]+&)*id=([a-zA-Z0-9_-]{20,})/i.exec(urlStr);
  if (m2) return m2[1];
  const m3 = /drive\.usercontent\.google\.com\/download\?(?:[^&]+&)*id=([a-zA-Z0-9_-]{20,})/i.exec(urlStr);
  if (m3) return m3[1];
  return '';
}

function decodeRfc2047(str) {
  if (!str || typeof str !== 'string' || !str.includes('=?')) return str;
  return str.replace(/=\?([^?]+)\?([BQbq])\?([^?]+)\?=/g, (_, charset, encoding, text) => {
    try {
      if (encoding.toUpperCase() === 'B') {
        return Buffer.from(text, 'base64').toString(charset.toLowerCase().includes('utf-8') ? 'utf8' : 'latin1');
      } else if (encoding.toUpperCase() === 'Q') {
        return text.replace(/_/g, ' ').replace(/=([0-9A-Fa-f]{2})/g, (__, hex) => String.fromCharCode(parseInt(hex, 16)));
      }
    } catch {}
    return text;
  });
}

async function parseGoogleDriveFolder(folderUrl) {
  try {
    const parsed = new URL(folderUrl);
    if (!parsed.hostname.includes('drive.google.com') || !parsed.pathname.includes('/folders/')) return [];
    return new Promise((resolve) => {
      const transport = parsed.protocol === 'https:' ? https : http;
      const req = transport.get(folderUrl, {
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
          'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8'
        },
        timeout: 10000
      }, res => {
        let html = '';
        res.on('data', d => { if (html.length < 2000000) html += d; });
        res.on('end', () => {
          const regex = /aria-label="([^"]+?)\s+(?:Unknown|Binary|Archive|Document|Spreadsheet|Video|Audio|PDF|Presentation|Shared|Google|Compressed)[^"]*"[^>]+ssk='[0-9]+:[^:]+:([a-zA-Z0-9_-]{25,45})/g;
          const results = [];
          let m;
          const seen = new Set();
          while ((m = regex.exec(html)) !== null) {
            const fileName = m[1].trim();
            const fileId = m[2].split('-')[0].trim();
            if (!seen.has(fileId)) {
              seen.add(fileId);
              results.push({
                fileName,
                fileId,
                url: `https://drive.usercontent.google.com/download?id=${fileId}&export=download`
              });
            }
          }
          resolve(results);
        });
      });
      req.on('error', () => resolve([]));
      req.on('timeout', () => { req.destroy(); resolve([]); });
    });
  } catch {
    return [];
  }
}

class CloudResolver {
  static resolveGoogle(urlStr) {
    if (!urlStr || typeof urlStr !== 'string') return null;
    const m1 = /drive\.google\.com\/file\/d\/([a-zA-Z0-9_-]{20,})/i.exec(urlStr);
    if (m1) return { type: 'gdrive', url: `https://drive.usercontent.google.com/download?id=${m1[1]}&export=download` };
    const m2 = /drive\.google\.com\/(?:open|uc)\?(?:[^&]+&)*id=([a-zA-Z0-9_-]{20,})/i.exec(urlStr);
    if (m2) return { type: 'gdrive', url: `https://drive.usercontent.google.com/download?id=${m2[1]}&export=download` };
    const docM = /docs\.google\.com\/document\/d\/([a-zA-Z0-9_-]{20,})/i.exec(urlStr);
    if (docM) return { type: 'gdoc', url: `https://docs.google.com/document/d/${docM[1]}/export?format=docx` };
    const sheetM = /docs\.google\.com\/spreadsheets\/d\/([a-zA-Z0-9_-]{20,})/i.exec(urlStr);
    if (sheetM) return { type: 'gsheet', url: `https://docs.google.com/spreadsheets/d/${sheetM[1]}/export?format=xlsx` };
    const slideM = /docs\.google\.com\/presentation\/d\/([a-zA-Z0-9_-]{20,})/i.exec(urlStr);
    if (slideM) return { type: 'gslide', url: `https://docs.google.com/presentation/d/${slideM[1]}/export/pptx` };
    return null;
  }

  static resolveDropbox(urlStr) {
    if (!urlStr || typeof urlStr !== 'string') return null;
    if (/^https?:\/\/(?:www\.)?dropbox\.com\/(?:s|scl\/fi)\//i.test(urlStr)) {
      try {
        const u = new URL(urlStr);
        u.searchParams.set('dl', '1');
        return { type: 'dropbox', url: u.toString() };
      } catch {}
    }
    return null;
  }

  static resolveGit(urlStr) {
    if (!urlStr || typeof urlStr !== 'string') return null;
    const ghM = /^https?:\/\/github\.com\/([^/]+)\/([^/]+)\/blob\/([^/]+)\/(.+)$/i.exec(urlStr);
    if (ghM) return { type: 'github-raw', url: `https://raw.githubusercontent.com/${ghM[1]}/${ghM[2]}/${ghM[3]}/${ghM[4]}` };
    const glM = /^https?:\/\/gitlab\.com\/([^/]+)\/([^/]+)\/-\/blob\/([^/]+)\/(.+)$/i.exec(urlStr);
    if (glM) return { type: 'gitlab-raw', url: `https://gitlab.com/${glM[1]}/${glM[2]}/-/raw/${glM[3]}/${glM[4]}` };
    const bbM = /^https?:\/\/bitbucket\.org\/([^/]+)\/([^/]+)\/src\/([^/]+)\/(.+)$/i.exec(urlStr);
    if (bbM) return { type: 'bitbucket-raw', url: `https://bitbucket.org/${bbM[1]}/${bbM[2]}/raw/${bbM[3]}/${bbM[4]}` };
    return null;
  }

  static resolvePixeldrain(urlStr) {
    if (!urlStr || typeof urlStr !== 'string') return null;
    const pdM = /^https?:\/\/(?:www\.)?pixeldrain\.com\/u\/([a-zA-Z0-9_-]+)(?:[/?#]|$)/i.exec(urlStr);
    if (pdM) return { type: 'pixeldrain', url: `https://pixeldrain.com/api/file/${pdM[1]}?download` };
    return null;
  }

  static resolveSourceForge(urlStr) {
    if (!urlStr || typeof urlStr !== 'string') return null;
    const sfM = /^https?:\/\/(?:www\.)?sourceforge\.net\/projects\/([^/]+)\/files\/(.+?)\/download(?:[?#]|$)/i.exec(urlStr);
    if (sfM) return { type: 'sourceforge', url: `https://downloads.sourceforge.net/project/${sfM[1]}/${sfM[2]}?use_mirror=autoselect` };
    return null;
  }

  static resolveSharePoint(urlStr) {
    if (!urlStr || typeof urlStr !== 'string') return null;
    if (/^https?:\/\/[^/]+\.sharepoint\.com\/:[ubxwp]:\/[a-z]\//i.test(urlStr)) {
      try {
        const u = new URL(urlStr);
        u.searchParams.set('download', '1');
        return { type: 'sharepoint', url: u.toString() };
      } catch {}
    }
    return null;
  }

  static resolveHuggingFace(urlStr) {
    if (!urlStr || typeof urlStr !== 'string') return null;
    const hfM = /^https?:\/\/huggingface\.co\/((?:[^/]+\/)?[^/]+)\/blob\/([^/]+)\/(.+)$/i.exec(urlStr);
    if (hfM) return { type: 'huggingface', url: `https://huggingface.co/${hfM[1]}/resolve/${hfM[2]}/${hfM[3]}?download=true` };
    return null;
  }

  static resolveOneDrive(urlStr) {
    if (!urlStr || typeof urlStr !== 'string') return null;
    if (/onedrive\.live\.com/i.test(urlStr)) {
      try {
        const u = new URL(urlStr);
        const cid = u.searchParams.get('cid');
        const resid = u.searchParams.get('resid') || u.searchParams.get('id');
        const authkey = u.searchParams.get('authkey');
        if (cid && resid) {
          let dlUrl = `https://onedrive.live.com/download?cid=${cid}&resid=${encodeURIComponent(resid)}`;
          if (authkey) dlUrl += `&authkey=${authkey}`;
          return { type: 'onedrive', url: dlUrl };
        }
        if (u.pathname.includes('view.aspx')) {
          u.pathname = u.pathname.replace('view.aspx', 'download.aspx');
          return { type: 'onedrive', url: u.toString() };
        }
      } catch {}
    }
    return null;
  }

  static resolveArchiveOrg(urlStr) {
    if (!urlStr || typeof urlStr !== 'string') return null;
    const arcM = /^https?:\/\/archive\.org\/details\/([^/?#]+)(?:\/(.+))?$/i.exec(urlStr);
    if (arcM) {
      const filePart = arcM[2] ? `/${arcM[2]}` : '';
      return { type: 'archiveorg', url: `https://archive.org/download/${arcM[1]}${filePart}` };
    }
    return null;
  }

  static async resolveMediaFire(urlStr, redirectCount = 0) {
    if (!urlStr || typeof urlStr !== 'string' || redirectCount > 4) return null;
    if (redirectCount === 0 && !/mediafire\.com\/file\//i.test(urlStr)) return null;
    try {
      await assertSafeRemoteUrl(urlStr);
      return new Promise((resolve) => {
        const parsed = new URL(urlStr);
        const mod = parsed.protocol === 'https:' ? https : http;
        const req = mod.get(urlStr, {
          headers: {
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
            'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8'
          },
          timeout: 8000
        }, res => {
          if ([301, 302, 303, 307, 308].includes(res.statusCode || 0) && res.headers.location) {
            res.resume();
            try {
              const nextUrl = new URL(res.headers.location, urlStr).toString();
              CloudResolver.resolveMediaFire(nextUrl, redirectCount + 1).then(resolve).catch(() => resolve(null));
            } catch { resolve(null); }
            return;
          }
          let html = '';
          res.on('data', d => { if (html.length < 500000) html += d; });
          res.on('end', () => {
            const dlMatch = /href="((?:https?:)?\/\/(?:download\d*\.mediafire\.com|www\.mediafire\.com\/file_download\/)[^"]+)"/i.exec(html) ||
                            /id="downloadButton"[^>]*href="([^"]+)"/i.exec(html) ||
                            /aria-label="Download file"[^>]*href="([^"]+)"/i.exec(html);
            if (dlMatch) {
              let target = dlMatch[1];
              if (target.startsWith('//')) target = 'https:' + target;
              resolve({ type: 'mediafire', url: target });
              return;
            }
            resolve(null);
          });
        });
        req.on('error', () => resolve(null));
        req.on('timeout', () => { req.destroy(); resolve(null); });
      });
    } catch {
      return null;
    }
  }

  static resolveSync(urlStr) {
    if (!urlStr || typeof urlStr !== 'string' || !/^https?:\/\//i.test(urlStr)) return null;
    return CloudResolver.resolveGoogle(urlStr) ||
           CloudResolver.resolveDropbox(urlStr) ||
           CloudResolver.resolveGit(urlStr) ||
           CloudResolver.resolveHuggingFace(urlStr) ||
           CloudResolver.resolveOneDrive(urlStr) ||
           CloudResolver.resolveSharePoint(urlStr) ||
           CloudResolver.resolvePixeldrain(urlStr) ||
           CloudResolver.resolveSourceForge(urlStr) ||
           CloudResolver.resolveArchiveOrg(urlStr) ||
           null;
  }

  static async resolve(urlStr) {
    if (!urlStr || typeof urlStr !== 'string' || !/^https?:\/\//i.test(urlStr)) return null;
    const syncRes = CloudResolver.resolveSync(urlStr);
    if (syncRes) return syncRes;
    if (/mediafire\.com\/file\//i.test(urlStr)) {
      const mf = await CloudResolver.resolveMediaFire(urlStr);
      if (mf) return mf;
    }
    return null;
  }
}

const YT_QUALITY_FORMATS = {
  best: 'bestvideo[protocol=https]+bestaudio[ext=m4a][protocol=https]/bestvideo[protocol=https]+bestaudio[protocol=https]/best[protocol=https]/best',
  '12k': 'bestvideo[height<=8640][protocol=https]+bestaudio[ext=m4a][protocol=https]/bestvideo[height<=8640][protocol=https]+bestaudio[protocol=https]/best[height<=8640][protocol=https]/best',
  '8k': 'bestvideo[height<=4320][protocol=https]+bestaudio[ext=m4a][protocol=https]/bestvideo[height<=4320][protocol=https]+bestaudio[protocol=https]/best[height<=4320][protocol=https]/best',
  '4k': 'bestvideo[height<=2160][protocol=https]+bestaudio[ext=m4a][protocol=https]/bestvideo[height<=2160][protocol=https]+bestaudio[protocol=https]/best[height<=2160][protocol=https]/best',
  '2k': 'bestvideo[height<=1440][protocol=https]+bestaudio[ext=m4a][protocol=https]/bestvideo[height<=1440][protocol=https]+bestaudio[protocol=https]/best[height<=1440][protocol=https]/best',
  '1080p': '299+140/137+140/bestvideo[height<=1080][protocol=https]+bestaudio[ext=m4a][protocol=https]/bestvideo[height<=1080][protocol=https]+bestaudio[protocol=https]/best[height<=1080][protocol=https]/best',
  '720p': '298+140/136+140/bestvideo[height<=720][protocol=https]+bestaudio[ext=m4a][protocol=https]/bestvideo[height<=720][protocol=https]+bestaudio[protocol=https]/best[height<=720][protocol=https]/best',
  '480p': '135+140/bestvideo[height<=480][protocol=https]+bestaudio[ext=m4a][protocol=https]/bestvideo[height<=480][protocol=https]+bestaudio[protocol=https]/best[height<=480][protocol=https]/best',
  '360p': '134+140/18/best[height<=360][protocol=https]/best[protocol=https]',
  audio: 'bestaudio[ext=m4a][protocol=https]/140/bestaudio[protocol=https]/bestaudio'
};

const YT_QUALITY_TIERS = [
  { key: '12k', minH: 5400, maxH: 8640, label: '12K Ultra HD (8640p)' },
  { key: '8k', minH: 3600, maxH: 4320, label: '8K Ultra HD (4320p)' },
  { key: '4k', minH: 1800, maxH: 2160, label: '4K Ultra HD (2160p)' },
  { key: '2k', minH: 1200, maxH: 1440, label: '2K QHD (1440p)' },
  { key: '1080p', minH: 900, maxH: 1080, label: 'Full HD (1080p)' },
  { key: '720p', minH: 600, maxH: 720, label: 'HD (720p)' },
  { key: '480p', minH: 400, maxH: 480, label: 'SD (480p)' },
  { key: '360p', minH: 300, maxH: 360, label: '360p' }
];

function normalizeVideoQuality(q) {
  const s = String(q || 'best').trim().toLowerCase();
  if (!s || s === 'auto' || s === 'max' || s === 'best') return 'best';
  if (s === '12k' || s === '6480p' || s === '6912p' || s === '8640p') return '12k';
  if (s === '8k' || s === '4320p' || s === '4320') return '8k';
  if (s === '4k' || s === 'uhd' || s === '2160p' || s === '2160') return '4k';
  if (s === '2k' || s === 'qhd' || s === '1440p' || s === '1440') return '2k';
  if (s === '1080p' || s === '1080' || s === 'fullhd' || s === 'full hd' || s === 'fhd') return '1080p';
  if (s === '720p' || s === '720' || s === 'hd') return '720p';
  if (s === '480p' || s === '480' || s === 'sd') return '480p';
  if (s === '360p' || s === '360') return '360p';
  if (s === 'audio' || s === 'm4a' || s === 'mp3') return 'audio';
  return YT_QUALITY_FORMATS[s] ? s : 'best';
}

function summarizeSegments(srcSegs, maxBuckets = 64, idOffset = 0) {
  if (!Array.isArray(srcSegs) || srcSegs.length === 0) return [];
  const total = srcSegs.length;
  const buckets = Math.min(maxBuckets, total);
  const out = [];
  for (let b = 0; b < buckets; b++) {
    const startIdx = Math.floor((b * total) / buckets);
    const endIdx = Math.floor(((b + 1) * total) / buckets);
    const first = srcSegs[startIdx];
    const last = srcSegs[Math.max(startIdx, endIdx - 1)];
    let done = 0;
    let totalLen = 0;
    let speedBps = 0;
    let allCompleted = true;
    let anyDownloading = false;
    let activeIp = '';
    for (let i = startIdx; i < endIdx; i++) {
      const s = srcSegs[i];
      if (s.end >= s.start) {
        totalLen += (s.end - s.start + 1);
      }
      done += Math.max(0, (s.current || s.start) - s.start);
      if (s.status !== 'completed') allCompleted = false;
      if (s.status === 'downloading') {
        anyDownloading = true;
        speedBps += (s.speedBps || 0);
        if (!activeIp && s.ip) activeIp = s.ip;
      }
    }
    const segStart = first.start;
    const segEnd = last.end >= segStart ? (segStart + Math.max(0, totalLen - 1)) : last.end;
    const segStatus = allCompleted ? 'completed' : (anyDownloading ? 'downloading' : 'pending');
    out.push({
      id: idOffset + b,
      start: segStart,
      current: allCompleted && segEnd >= segStart ? (segEnd + 1) : (segStart + done),
      end: segEnd,
      status: segStatus,
      speedBps,
      ip: activeIp,
      retries: 0,
      bytesInWindow: 0
    });
  }
  return out;
}

const YT_PROBE_CACHE = new Map();

/**
 * Duytai v7.7 — 64-Bit Core Engine (TitanFetch Architecture)
 * - Smart URL Resolver:
 *   1) Auto-resolves ipsw.me/download/<device>/<build> via official IPSW API v4 -> Apple CDN direct firmware
 *   2) Auto-resolves YouTube / Streaming URLs via bundled yt-dlp -> Dual 64-thread Range Engine + FFmpeg zero-reencode muxing
 * - Wave-0 Instant Parallel Connection Burst (up to 128 concurrent streams)
 * - Persistent Keep-Alive Socket Pool (0ms TCP/TLS handshake on Work-Stealing)
 * - Multi-IP DNS Edge Pool Round-Robin (defeats single-IP CDN throttling)
 * - YouTube Anti-Throttle 4MB Micro-Chunking (bypasses googlevideo.com per-range rate limiter)
 * - Zero-Rebuild In-Place Sparse Pre-Allocation (0ms stitch time at 100%, 1x SSD TBW)
 * - 1MB Write Coalescing Ring Buffer per worker (64x larger than IDM's 16KB SChannel buffer)
 * - Dynamic In-Flight Boundary Shrink & Straggler Watchdog
 */
function safeUrlOrigin(rawUrl) {
  try {
    return new URL(String(rawUrl || '')).origin.toLowerCase();
  } catch {
    return '';
  }
}

function stripCrossOriginSensitiveHeaders(headers, fromOrigin, toUrl) {
  const out = { ...(headers || {}) };
  const targetOrigin = safeUrlOrigin(toUrl);
  if (fromOrigin && targetOrigin && fromOrigin !== targetOrigin) {
    for (const k of Object.keys(out)) {
      const low = k.toLowerCase();
      if (low === 'cookie' || low === 'authorization' || low === 'proxy-authorization' ||
          low === 'x-api-key' || low === 'x-auth-token') {
        delete out[k];
      } else if (low === 'referer') {
        try {
          const rp = new URL(String(out[k] || ''));
          const tp = new URL(String(toUrl || ''));
          if (rp.protocol === 'https:' && tp.protocol === 'http:') {
            delete out[k];
          } else {
            out[k] = `${rp.origin}/`;
          }
        } catch {
          delete out[k];
        }
      }
    }
  }
  return out;
}

class DownloadJob extends EventEmitter {
  constructor(options) {
    super();
    this.id = options.id || crypto.randomUUID();
    this.url = options.url;
    this.finalUrl = options.url;
    this.saveDir = options.saveDir || path.join(os.homedir(), 'Downloads', 'Duytai');
    this.fileName = options.fileName || '';
    this.enforceSafeUrl = Boolean(options.enforceSafeUrl);
    this._rootIsPublic = false;
    this._runEpoch = 0;
    this._hlsAbortController = null;
    this.lastTryTime = options.lastTryTime || '';
    this.originProfiles = options.originProfiles;
    this.autoMax = options.connectionMode === 'auto' || options.maxConnections == null;
    this.maxConnections = Math.min(Math.max(parseInt(options.maxConnections, 10) || 128, 1), 128);
    this.connectionBudget = this.maxConnections;
    this.engineUsed = null;
    this.connectionReason = this.autoMax ? 'measuring' : 'manual';
    this.effectiveMaxConnections = this.maxConnections;
    this._targetMaxConnections = this.maxConnections;
    this._rateLimitUntil = 0;
    this._rateLimitTimer = null;
    this._badIps = new Map();
    this._ipStats = new Map();
    this._completedSinceDecrease = 0;
    this.hedgeWins = 0;
    this.hedgeBytes = 0;
    this.headers = { ...(options.headers || {}) };
    this._headersOrigin = safeUrlOrigin(options.headersOrigin || options.url);
    this.videoQuality = normalizeVideoQuality(options.videoQuality); // best | 12k | 8k | 4k | 2k | 1080p | 720p | 480p | 360p | audio
    this.maxBytesLimit = options.maxBytesLimit || 0; // Optional cap for partial benchmark tests
    this.allowInsecureTls = Boolean(options.allowInsecureTls);
    this._keepStateOnComplete = Boolean(options._keepStateOnComplete);
    this.userAgent = options.userAgent || 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

    this.status = 'queued'; // queued | resolving | probing | downloading | muxing | paused | completed | error | canceled
    this.resolverType = 'direct'; // direct | ipsw | youtube
    this.error = null;
    this.totalBytes = 0;
    this.probeTotalBytes = 0;
    this.downloadedBytes = 0;
    this.acceptRanges = false;
    this.etag = '';
    this.lastModified = '';
    this.expectedSha1 = '';
    this.mimeType = 'application/octet-stream';
    this.cdnIps = [];
    this.serverHeader = '';

    this.startTime = 0;
    this.endTime = 0;
    this.elapsedMs = 0;
    this.currentSpeedBps = 0;
    this.peakSpeedBps = 0;
    this.etaSeconds = null;
    this.speedHistory = [];
    this.stealCount = 0;
    this.recycleCount = 0;

    this.segments = [];
    this.activeWorkers = new Map();
    this.fileHandle = null;
    this._skipUniqueResolve = Boolean(options._skipUniqueResolve);
    this.filePath = (this._skipUniqueResolve && options.filePath) ? options.filePath : '';
    this.stateFilePath = '';

    this._speedTimer = null;
    this._stateTimer = null;
    this._retryTimers = new Set();
    this._probeSleepCancels = new Set();
    this._sessionStartBytes = 0;
    this._telemetryTick = 0;
    this._ewmaWriteMs = 0;
    this._speedWindow = [];
    this._etaSpeedEwma = 0;
    this._ytSubJobs = [];
    this._ytRunToken = 0;
    this._ytPipelineActive = false;
    this._ytUrlResolvedAt = 0;
    this._ytExpiredRetries = 0;
    this._ytProc = null;
    this._lastCongestionAt = 0;
    this._lastAimdStepAt = 0;
    this._activeHedges = 0;
    this._lastTickBytes = 0;
    this._lastTickTime = 0;
    this._minSplitSize = 512 * 1024; // 512 KB minimum steal size for aggressive tail parallelism
    this._writeBufferSize = 1024 * 1024; // 1 MB write coalescing buffer
    this._globalPendingWriteBytes = 0;
    this._maxGlobalPendingWriteBytes = 128 * 1024 * 1024; // 128 MB per-job write-queue RAM cap (prevents TCP ZeroWindow on 10Gbps)
    this._maxWorkerPendingWriteBytes = 8 * 1024 * 1024; // 8 MB per-worker write-queue cap
    this._savingState = false;
    this._stateSaveQueued = false;
    this._activeSavePromise = null;
    this._journalLoaded = false;
    this._firstPendingIdx = 0;
    this._nativeTurboProc = null;
    this._nativeTurboDonePromise = null;
    this._nativeStopLock = null;
    this._nativeLimitBps = 0;
    this._nativeActiveWorkers = 0;
    this._reusedConns = 0;
    this._admittedConnections = this.maxConnections;
    this._waveTimer = null;
    this.peakActiveWorkers = 0;
  }

  _isExtremeFullMax() {
    return this.maxConnections >= 128;
  }

  _noteActiveWorkers(n) {
    const v = Math.max(0, Number(n) || 0);
    if (v > (this.peakActiveWorkers || 0)) this.peakActiveWorkers = v;
  }

  toJSON() {
    const progress = this.totalBytes > 0
      ? Math.min(100, Number(((this.downloadedBytes / this.totalBytes) * 100).toFixed(2)))
      : 0;
    const segmentsSummarized = this.segments.length > 64;
    const displaySegs = segmentsSummarized
      ? summarizeSegments(this.segments, 64, 0)
      : this.segments;
    const liveWorkers = this._nativeTurboProc ? this._nativeActiveWorkers : this.activeWorkers.size;
    this._noteActiveWorkers(liveWorkers);
    const jobUrl = this.finalUrl || this.url;
    const localCooldown = safeUrlOrigin(jobUrl) === this._originCooldownKey ? this.originCooldownUntil : 0;
    const cooldownUntil = Math.max(this.getOriginCooldown?.(jobUrl) || 0, localCooldown || 0);
    return {
      id: this.id,
      url: this.url,
      finalUrl: this.finalUrl,
      resolverType: this.resolverType,
      fileName: this.fileName || path.basename(this.filePath || 'downloading.bin'),
      filePath: this.filePath,
      saveDir: this.saveDir,
      status: this.status,
      error: this.error,
      totalBytes: this.totalBytes,
      probeTotalBytes: this.probeTotalBytes,
      downloadedBytes: this.downloadedBytes,
      progress,
      maxConnections: this.maxConnections,
      connectionMode: this.autoMax ? 'auto' : 'manual',
      engineUsed: this.engineUsed,
      connectionReason: this.connectionReason,
      recoveryAt: this.recoveryAt ?? null,
      recoveryReason: this.recoveryReason ?? null,
      priority: this.priority || 'normal',
      retryEvents: this.retryEvents ?? null,
      diskWriteLatencyMs: this.diskWriteLatencyMs ?? null,
      transportProtocol: this.transportProtocol || '',
      originCooldownUntil: ['probing', 'resolving', 'downloading'].includes(this.status) && cooldownUntil > Date.now() ? cooldownUntil : null,
      effectiveMaxConnections: Math.min(this.effectiveMaxConnections || this.maxConnections, this.connectionBudget, this._admittedConnections || this.maxConnections),
      admittedConnections: this._admittedConnections || this.maxConnections,
      videoQuality: this.videoQuality,
      acceptRanges: this.acceptRanges,
      etag: this.etag,
      lastModified: this.lastModified,
      expectedSha1: this.expectedSha1,
      cdnIps: this.cdnIps,
      serverHeader: this.serverHeader,
      currentSpeedBps: this.currentSpeedBps,
      peakSpeedBps: this.peakSpeedBps,
      etaSeconds: this.etaSeconds,
      elapsedMs: (this.status === 'downloading' || this.status === 'muxing') && this.startTime
        ? this.elapsedMs + (Date.now() - this.startTime)
        : this.elapsedMs,
      endTime: this.endTime || 0,
      lastTryTime: this.lastTryTime || '',
      stealCount: this.stealCount,
      recycleCount: this.recycleCount,
      activeWorkers: liveWorkers,
      peakActiveWorkers: this.peakActiveWorkers || liveWorkers,
      reusedConns: this._reusedConns || 0,
      hedgeWins: this.hedgeWins || 0,
      hedgeBytes: this.hedgeBytes || 0,
      speedHistory: this.speedHistory.slice(-40),
      segmentsSummarized,
      segments: displaySegs.map(s => ({
        id: s.id,
        start: s.start,
        current: s.current,
        end: s.end,
        status: s.status,
        speedBps: s.speedBps || 0,
        ip: s.ip || '',
        progress: s.end >= s.start
          ? Math.min(100, Math.round(((s.current - s.start) / Math.max(1, (s.end - s.start + 1))) * 100))
          : 100
      }))
    };
  }

  _detectRootIsPublic(rawUrl) {
    try {
      const u = new URL(String(rawUrl || ''));
      const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, '');
      if (!host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) return false;
      if (netIsIp(host)) return !isPrivateIpAddress(host);
      return true;
    } catch {
      return false;
    }
  }

  async _assertSubresourceSafe(targetUrl) {
    if (!this.enforceSafeUrl && !this._rootIsPublic) return null;
    return assertSafeRemoteUrl(targetUrl);
  }

  async start() {
    if (this._failureCleanup) await this._failureCleanup;
    if (this._nativeStopLock) {
      await this._nativeStopLock.catch(() => {});
    }
    if (this._nativeTurboDonePromise) {
      await this._nativeTurboDonePromise.catch(() => {});
    }
    if (['downloading', 'probing', 'resolving', 'muxing', 'completed'].includes(this.status)) return;
    const epoch = ++this._runEpoch;
    this.error = null;
    this._autoVerifiedConnections = 0;
    this.retryEvents = 0;
    this.diskWriteLatencyMs = null;
    this.originCooldownUntil = 0;
    this.transportProtocol = '';
    this._autoProfileContext = this.originProfiles?.context?.();
    this._autoCongested = false;
    this._rateLimitUntil = 0;
    this._speedWindow = [];
    this._etaSpeedEwma = 0;
    this.lastTryTime = new Date().toLocaleString('vi-VN');
    this._rootIsPublic = this._detectRootIsPublic(this.finalUrl || this.url);

    // Fast in-memory resume for active YouTube dual-stream sub-jobs when signed URLs are still fresh (<5h)
    const ytAgeMs = this._ytUrlResolvedAt ? (Date.now() - this._ytUrlResolvedAt) : 0;
    if (this.resolverType === 'youtube' && this._ytPipelineActive && ytAgeMs < 5 * 60 * 60 * 1000 &&
        Array.isArray(this._ytSubJobs) && this._ytSubJobs.length > 0) {
      const unfinished = this._ytSubJobs.filter(s => s && s.status !== 'completed');
      if (unfinished.length > 0) {
        this.status = 'downloading';
        this.startTime = Date.now();
        this._sessionStartBytes = this.downloadedBytes;
        this.currentSpeedBps = 0;
        this.etaSeconds = null;
        for (const sub of unfinished) {
          sub.error = null;
          sub._rateLimitUntil = 0;
          if (Array.isArray(sub.segments)) {
            for (const seg of sub.segments) {
              seg.retries = 0;
              if (seg.status !== 'completed') seg.status = 'pending';
            }
          }
          sub.start().catch(() => {});
        }
        this.emit('update', this.toJSON());
        return;
      }
    }

    if (Array.isArray(this.segments) && this.segments.length > 0) {
      this._firstPendingIdx = 0;
      for (const seg of this.segments) {
        seg.retries = 0;
        seg.bytesInWindow = 0;
        if (typeof seg.committed !== 'number') seg.committed = seg.current;
        seg.current = Math.max(seg.start, Math.min(seg.current, seg.committed));
        if (seg.current <= seg.end || seg.end < 0) {
          seg.status = 'pending';
        }
      }
      this.downloadedBytes = this.segments.reduce((acc, s) => acc + Math.max(0, s.current - s.start), 0);
    }
    this.effectiveMaxConnections = Math.min(this.maxConnections, Math.max(1, this.effectiveMaxConnections || this.maxConnections));
    this._ytExpiredRetries = 0;
    this.status = 'resolving';
    this.emit('update', this.toJSON());

    try {
      await fsp.mkdir(this.saveDir, { recursive: true });
      if (epoch !== this._runEpoch) return;

      // 1. Check if URL is a Native HLS (.m3u8) Streaming Playlist
      if (this._isHlsManifestUrl(this.url)) {
        this.resolverType = 'hls';
        this.finalUrl = this.url;
        await this._executeHlsMultiSegmentPipeline(epoch);
        return;
      }

      // 2. Check if URL is a YouTube / Social Video Platform URL
      if (this._isYouTubeOrMediaUrl(this.url)) {
        await this._abortYoutubeSubJobs(false);
        if (epoch !== this._runEpoch) return;
        this.resolverType = 'youtube';
        await this._executeYouTubeMultiStreamPipeline();
        return;
      }

      // 2. Check if URL is an ipsw.me webpage link (e.g. https://ipsw.me/download/Mac15,12/23F79/)
      if (this._isIpswMeUrl(this.url)) {
        this.resolverType = 'ipsw';
        const resolved = await this._resolveIpswMeUrl(this.url);
        if (epoch !== this._runEpoch) return;
        this.finalUrl = resolved.url;
        this.expectedSha1 = resolved.sha1sum || '';
        if (!this.fileName && resolved.fileName) {
          this.fileName = resolved.fileName;
        }
      }

      // 3. Check if URL is a Cloud storage link (Google Drive, Dropbox, OneDrive, MediaFire, GitHub, GitLab, Hugging Face, Archive.org)
      const cloud = await CloudResolver.resolve(this.finalUrl || this.url);
      if (epoch !== this._runEpoch) return;
      if (cloud && cloud.url) {
        this.resolverType = cloud.type;
        this.headers = stripCrossOriginSensitiveHeaders(this.headers, this._headersOrigin, cloud.url);
        this.finalUrl = cloud.url;
        this._headersOrigin = safeUrlOrigin(this.finalUrl);
      }

      this.status = 'probing';
      this.emit('update', this.toJSON());

      // Fast Path (Option 2): Delegate direct HTTP/HTTPS downloads to Native Go Data-Plane (HTTP/2 + zero-tax Conn #1)
      this.engineUsed = 'js';
      if (!this._isHlsManifestUrl(this.finalUrl || this.url) && findNativeTurboBinary()) {
        await this._waitForOrigin(this.finalUrl || this.url, epoch);
      if (epoch !== this._runEpoch) return;
      const handledByNative = await this._executeNativeTurboPipeline(epoch);
        if (handledByNative || epoch !== this._runEpoch) return;
        this.engineUsed = 'js';
      }

      const hasExistingJournal = Boolean(
        this.stateFilePath && (fs.existsSync(this.stateFilePath) || fs.existsSync(`${this.stateFilePath}.tmp`))
      );
      let needFreshProbe = !this.filePath || this.segments.length === 0;
      if (!needFreshProbe && !this._journalLoaded && hasExistingJournal) {
        const loadedFromDisk = await this._tryLoadStateJournal();
        if (epoch !== this._runEpoch) return;
        if (!loadedFromDisk) {
          this.segments = [];
          needFreshProbe = true;
        }
      }

      if (needFreshProbe) {
        const preProbeUrl = this.finalUrl;
        // Resolve CDN edge pool asynchronously so TCP latency probing never stalls Wave-0 startup
        this._resolveCdnPool(preProbeUrl).catch(() => {});
        const meta = await this._probeUrl(preProbeUrl, 0, null, 0, epoch);
        if (epoch !== this._runEpoch) return;
        this.finalUrl = meta.finalUrl;
        try {
          if (new URL(this.finalUrl).hostname !== new URL(preProbeUrl).hostname) {
            this._resolveCdnPool(this.finalUrl).catch(() => {});
          }
        } catch {}
        this.probeTotalBytes = meta.totalBytes || 0;
        this.totalBytes = this.maxBytesLimit > 0 ? Math.min(meta.totalBytes, this.maxBytesLimit) : meta.totalBytes;
        this.acceptRanges = meta.acceptRanges;
        this.etag = meta.etag;
        this.lastModified = meta.lastModified;
        this.mimeType = meta.mimeType;
        this.serverHeader = meta.serverHeader;

        if (this._isHlsManifestUrl(this.finalUrl) || /mpegurl/i.test(this.mimeType || '')) {
          this.resolverType = 'hls';
          await this._executeHlsMultiSegmentPipeline(epoch);
          return;
        }

        if (!this.filePath) {
          this.fileName = this._sanitizeFileName(this.fileName);
          const cdFn = this._sanitizeFileName(meta.fileName || '');
          const finalFn = extractUrlFileName(this.finalUrl);
          const origFn = extractUrlFileName(this.url);
          if (cdFn && !isGenericFileName(cdFn) && (!this.fileName || isGenericFileName(this.fileName) || (!hasRealFileExt(this.fileName) && hasRealFileExt(cdFn)))) {
            this.fileName = cdFn;
          }
          if (!this.fileName || isGenericFileName(this.fileName)) {
            if (cdFn && !isGenericFileName(cdFn)) {
              this.fileName = cdFn;
            } else if (finalFn && !isGenericFileName(finalFn)) {
              this.fileName = finalFn;
            } else if (origFn && !isGenericFileName(origFn)) {
              this.fileName = origFn;
            } else {
              this.fileName = cdFn || finalFn || origFn || this._inferFileName(this.finalUrl);
            }
          } else if (!hasRealFileExt(this.fileName) && finalFn && !isGenericFileName(finalFn) && hasRealFileExt(finalFn) && this.fileName.toLowerCase() === origFn.toLowerCase()) {
            this.fileName = finalFn;
          }
          if (!this.fileName) {
            const ext = mimeToExt(this.mimeType) || '.bin';
            this.fileName = `download_${Date.now()}${ext}`;
          } else if (!hasRealFileExt(this.fileName)) {
            const ext = mimeToExt(this.mimeType);
            if (ext) this.fileName = this._sanitizeFileName(`${this.fileName}${ext}`);
          }
        }
        if (this._skipUniqueResolve && this.filePath) {
          RESERVED_TARGET_PATHS.set(this.filePath.toLowerCase(), this.id);
        } else if (!this.filePath) {
          this.filePath = await this._resolveUniqueFilePath(path.join(this.saveDir, this.fileName));
          if (epoch !== this._runEpoch) {
            this._releaseReservedPath();
            return;
          }
        } else {
          RESERVED_TARGET_PATHS.set(this.filePath.toLowerCase(), this.id);
        }
        this.fileName = path.basename(this.filePath);
        this.stateFilePath = `${this.filePath}.hyper.json`;

        const resumed = await this._tryLoadStateJournal();
        if (epoch !== this._runEpoch) return;
        if (!resumed) {
          this._initializeSegments();
          this._journalLoaded = true;
        }
        this.peakActiveWorkers = 0;
      } else {
        this._resolveCdnPool(this.finalUrl).catch(() => {});
      }

      const preStat = this.segments.length > 0 && this.segments.every(s => s.status === 'completed') && fs.existsSync(this.filePath)
        ? await fsp.stat(this.filePath).catch(() => null)
        : null;
      if (epoch !== this._runEpoch) return;
      if (preStat && (this.totalBytes <= 0 || preStat.size === this.totalBytes)) {
        this.status = 'downloading';
        await this._checkCompletion();
        return;
      }

      let truncateExisting = false;
      if (!this.acceptRanges) {
        const hasPartialNonRange = this.downloadedBytes > 0 ||
          this.segments.some(s => (s.current || 0) > 0 || (s.committed || 0) > 0 || s.start > 0);
        if (hasPartialNonRange || this.segments.length !== 1) {
          this._initializeSegments();
          truncateExisting = true;
        }
      }

      const opened = await this._openAndPreallocateTargetFile(truncateExisting, epoch);
      if (!opened || epoch !== this._runEpoch) return;

      this.status = 'downloading';
      this._globalPendingWriteBytes = 0;
      this.startTime = Date.now();
      this._sessionStartBytes = this.downloadedBytes;
      this._lastTickTime = Date.now();
      this._lastTickBytes = this.downloadedBytes;

      this._startPacedWaveAdmission();
      this._startTelemetryLoop();
      this._scheduleWorkers();
      this.emit('update', this.toJSON());
    } catch (err) {
      if (epoch !== this._runEpoch || this.status === 'paused' || this.status === 'canceled') return;
      this.status = 'error';
      this.error = err.message || String(err);
      this.currentSpeedBps = 0;
      this.etaSeconds = null;
      await this._abortYoutubeSubJobs(false);
      await this._cleanupHandles();
      this.emit('update', this.toJSON());
    }
  }

  setNativeSpeedLimit(bps) {
    const clean = Math.max(0, Math.round(Number(bps) || 0));
    if (this._nativeLimitBps === clean && !this._nativeTurboProc) return;
    const prev = this._nativeLimitBps;
    this._nativeLimitBps = clean;
    const proc = this._nativeTurboProc;
    if (proc && proc.stdin && !proc.stdin.destroyed && proc.stdin.writable && prev !== clean) {
      try {
        proc.stdin.write(`${JSON.stringify({ cmd: 'limit', bps: clean })}\n`);
      } catch {}
    }
  }

  setOriginCooldown(url, until) {
    const origin = safeUrlOrigin(url);
    if (!origin || origin !== safeUrlOrigin(this.finalUrl || this.url) ||
        (this._originCooldownKey === origin && until <= (this.originCooldownUntil || 0))) return;
    this._originCooldownKey = origin;
    this.originCooldownUntil = until;
    const stdin = this._nativeTurboProc?.stdin;
    if (stdin?.writable && !stdin.destroyed) {
      try { stdin.write(JSON.stringify({ cmd: 'origin-cooldown', bps: until }) + '\n'); } catch {}
    }
  }

  _recordOriginCooldown(url, until) {
    if (!Number.isFinite(until) || until <= Date.now()) return;
    this.setOriginCooldown(url, until);
    this.emit('origin-cooldown', url, until);
  }

  async _waitForOrigin(url, epoch) {
    let until = this.getOriginCooldown?.(url) || 0;
    while (until > Date.now()) {
      this.setOriginCooldown(url, until);
      const finished = await this._sleepForProbe(until - Date.now());
      if (!finished || epoch !== this._runEpoch || this.status === 'canceled') throw new Error('Probe aborted');
      until = this.getOriginCooldown?.(url) || 0;
    }
  }

  _sleepForProbe(ms) {
    return new Promise((resolve) => {
      const settle = (value) => {
        clearTimeout(timer);
        this._probeSleepCancels.delete(cancel);
        resolve(value);
      };
      const cancel = () => settle(false);
      const timer = setTimeout(() => settle(true), ms);
      timer.unref?.();
      this._probeSleepCancels.add(cancel);
    });
  }

  setConnectionBudget(value) {
    const cap = Math.max(1, Math.min(this.maxConnections, Math.floor(value) || this.maxConnections));
    if (cap === this.connectionBudget) return;
    this.connectionBudget = cap;
    this._autoSample = null;
    const proc = this._nativeTurboProc;
    if (proc?.stdin?.writable && !proc.stdin.destroyed) {
      try {
        proc.stdin.write(`${JSON.stringify({ cmd: 'connections', bps: cap })}\n`);
      } catch {}
    } else if (this.engineUsed === 'js') {
      this._scheduleWorkers();
    }
  }

  async _stopNativeTurbo(cmd = 'pause') {
    const proc = this._nativeTurboProc;
    const doneP = this._nativeTurboDonePromise;
    if (!proc) {
      if (doneP) await doneP.catch(() => {});
      return;
    }
    try {
      if (proc.stdin && !proc.stdin.destroyed && proc.stdin.writable) {
        proc.stdin.write(`${JSON.stringify({ cmd })}\n`);
      }
    } catch {}

    const waitExit = doneP || new Promise((resolve) => proc.once('close', resolve));
    let timedOut = false;
    await Promise.race([
      waitExit.catch(() => {}),
      new Promise((resolve) => {
        const t = setTimeout(() => { timedOut = true; resolve(); }, 2500);
        t.unref?.();
      })
    ]);
    if (timedOut && this._nativeTurboProc === proc) {
      try { proc.kill(); } catch {}
      await Promise.race([
        waitExit.catch(() => {}),
        new Promise((resolve) => {
          const t = setTimeout(resolve, 1500);
          t.unref?.();
        })
      ]);
    }
  }

  async _executeNativeTurboPipeline(epoch = this._runEpoch) {
    const binPath = findNativeTurboBinary();
    if (!binPath) return false;
    if (epoch !== this._runEpoch) return true;

    const targetUrl = this.finalUrl || this.url;
    if (!/^https?:\/\//i.test(targetUrl)) return false;

    if (this.filePath) {
      RESERVED_TARGET_PATHS.set(this.filePath.toLowerCase(), this.id);
      if (!this.stateFilePath) this.stateFilePath = `${this.filePath}.hyper.json`;
      if (this.segments.length > 0 && !fs.existsSync(this.stateFilePath) && !fs.existsSync(`${this.stateFilePath}.tmp`)) {
        await this._saveStateJournal(false).catch(() => {});
      }
    }

    const reservedPaths = [];
    for (const [k, ownerId] of RESERVED_TARGET_PATHS.entries()) {
      if (ownerId !== this.id) reservedPaths.push(k);
    }

    const startCfg = {
      id: this.id,
      url: this.url,
      finalUrl: targetUrl,
      filePath: this.filePath || '',
      saveDir: this.saveDir,
      fileName: this.fileName || '',
      stateFilePath: this.stateFilePath || '',
      maxConnections: this.maxConnections,
      autoMax: this.autoMax,
      autoStartConnections: this._autoStartConnections(targetUrl),
      connectionBudget: this.connectionBudget,
      initialOriginCooldown: this.getOriginCooldown?.(targetUrl) || 0,
      maxBytesLimit: this.maxBytesLimit || 0,
      headers: stripCrossOriginSensitiveHeaders(this.headers, this._headersOrigin, targetUrl),
      headersOrigin: this._headersOrigin || safeUrlOrigin(targetUrl),
      userAgent: this.userAgent,
      allowInsecureTls: Boolean(this.allowInsecureTls),
      enforceSafeUrl: Boolean(this.enforceSafeUrl || this._rootIsPublic),
      keepStateOnComplete: Boolean(this._keepStateOnComplete),
      initialLimitBps: Math.max(0, Math.round(this._nativeLimitBps || 0)),
      reservedPaths
    };

    return new Promise((resolve, reject) => {
      let child = null;
      let settled = false;
      let receivedMeta = false;
      let shouldFallback = false;
      let spawnErr = null;
      let completedEvent = null;
      let pausedEvent = null;
      let nativeError = '';
      let stdoutBuf = '';
      let stderrBuf = '';

      const finish = (isErr, val) => {
        if (settled) return;
        settled = true;
        if (this._nativeTurboProc === child) this._nativeTurboProc = null;
        if (this._nativeTurboDonePromise === donePromise) this._nativeTurboDonePromise = null;
        if (isErr) reject(val);
        else resolve(val);
      };

      try {
        child = spawn(binPath, [], {
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true
        });
      } catch {
        return resolve(false);
      }

      let resolveDone;
      const donePromise = new Promise((r) => { resolveDone = r; });
      this._nativeTurboProc = child;
      this._nativeTurboDonePromise = donePromise;

      if (child.stdin) {
        child.stdin.on('error', () => {});
      }

      const handleEvent = (ev) => {
        if (!ev || typeof ev !== 'object') return;
        if (ev.type === 'hello') {
          if (ev.proto !== 1) {
            shouldFallback = true;
            try { child.kill(); } catch {}
          }
          return;
        }
        if (ev.type === 'fallback') {
          if (!receivedMeta) {
            shouldFallback = true;
          }
          return;
        }
        if (ev.type === 'meta') {
          this.engineUsed = 'go';
          receivedMeta = true;
          // Always record Go-created filePath even if cancel() invalidated epoch mid-flight so cancel can clean it up.
          if (ev.filePath && !this.filePath) {
            this.filePath = ev.filePath;
            this.fileName = ev.fileName || path.basename(ev.filePath);
            this.stateFilePath = `${this.filePath}.hyper.json`;
            RESERVED_TARGET_PATHS.set(this.filePath.toLowerCase(), this.id);
          }
          if (epoch !== this._runEpoch) return;
          if (ev.finalUrl) {
            this.headers = stripCrossOriginSensitiveHeaders(this.headers, this._headersOrigin, ev.finalUrl);
            this.finalUrl = ev.finalUrl;
            this._headersOrigin = safeUrlOrigin(ev.finalUrl);
          }
          if (ev.filePath) {
            this.filePath = ev.filePath;
            this.fileName = ev.fileName || path.basename(ev.filePath);
            this.stateFilePath = `${this.filePath}.hyper.json`;
            RESERVED_TARGET_PATHS.set(this.filePath.toLowerCase(), this.id);
          } else if (ev.fileName) {
            this.fileName = ev.fileName;
          }
          if (typeof ev.totalBytes === 'number') this.totalBytes = ev.totalBytes;
          if (typeof ev.probeTotalBytes === 'number') this.probeTotalBytes = ev.probeTotalBytes;
          if (typeof ev.acceptRanges === 'boolean') this.acceptRanges = ev.acceptRanges;
          if (ev.etag) this.etag = ev.etag;
          if (ev.lastModified) this.lastModified = ev.lastModified;
          if (ev.mimeType) this.mimeType = ev.mimeType;
          if (ev.serverHeader) this.serverHeader = ev.serverHeader;
          if (Array.isArray(ev.cdnIps) && ev.cdnIps.length > 0) this.cdnIps = ev.cdnIps;
          if (this.status !== 'paused' && this.status !== 'canceled') {
            this.status = 'downloading';
            this.startTime = Date.now();
            this._sessionStartBytes = this.downloadedBytes;
            this._journalLoaded = true;
            this.emit('update', this.toJSON());
          }
          return;
        }

        if (ev.type === 'origin-cooldown' && epoch === this._runEpoch) {
          this._recordOriginCooldown(ev.finalUrl || this.finalUrl || this.url, ev.cooldownUntil);
          return;
        }

        if (ev.type === 'progress') {
          if (epoch !== this._runEpoch || this.status !== 'downloading') return;
          if (typeof ev.downloadedBytes === 'number') this.downloadedBytes = ev.downloadedBytes;
          if (typeof ev.totalBytes === 'number' && ev.totalBytes > 0) this.totalBytes = ev.totalBytes;
          if (typeof ev.currentSpeedBps === 'number') this.currentSpeedBps = ev.currentSpeedBps;
          if (typeof ev.peakSpeedBps === 'number' && ev.peakSpeedBps > this.peakSpeedBps) {
            this.peakSpeedBps = ev.peakSpeedBps;
          }
          this.etaSeconds = typeof ev.etaSeconds === 'number' ? ev.etaSeconds : null;
          if (typeof ev.stealCount === 'number') this.stealCount = ev.stealCount;
          if (typeof ev.recycleCount === 'number') this.recycleCount = ev.recycleCount;
          if (typeof ev.activeWorkers === 'number') {
            this._nativeActiveWorkers = ev.activeWorkers;
            this._noteActiveWorkers(ev.activeWorkers);
          }
          if (typeof ev.effectiveConnections === 'number') this.effectiveMaxConnections = ev.effectiveConnections;
          if (typeof ev.connectionReason === 'string') this.connectionReason = ev.connectionReason;
          if (typeof ev.protocol === 'string' && ev.protocol) this.transportProtocol = ev.protocol;
          if (typeof ev.retryEvents === 'number') this.retryEvents = ev.retryEvents;
          if (typeof ev.lastWriteMs === 'number') this.diskWriteLatencyMs = ev.lastWriteMs;
          if (ev.autoCongested) this._noteAutoCongestion();
          if (typeof ev.cooldownUntil === 'number') this._recordOriginCooldown(this.finalUrl || this.url, ev.cooldownUntil);
          if (typeof ev.peakActiveWorkers === 'number') {
            this.peakActiveWorkers = Math.max(this.peakActiveWorkers || 0, ev.peakActiveWorkers);
          }
          if (typeof ev.reusedConns === 'number') this._reusedConns = ev.reusedConns;
          if (typeof ev.hedgeWins === 'number') this.hedgeWins = ev.hedgeWins;
          if (typeof ev.hedgeBytes === 'number') this.hedgeBytes = ev.hedgeBytes;
          if (Array.isArray(ev.cdnIps) && ev.cdnIps.length > 0) this.cdnIps = ev.cdnIps;
          if (Array.isArray(ev.segments)) this.segments = ev.segments;
          this.speedHistory.push({ t: Date.now(), speedBps: this.currentSpeedBps });
          if (this.speedHistory.length > 60) this.speedHistory.shift();
          this.emit('update', this.toJSON());
          return;
        }

        if (ev.type === 'paused') {
          if (epoch !== this._runEpoch && this.status !== 'paused') return;
          pausedEvent = ev;
          if (typeof ev.downloadedBytes === 'number') this.downloadedBytes = ev.downloadedBytes;
          if (typeof ev.totalBytes === 'number' && ev.totalBytes > 0) this.totalBytes = ev.totalBytes;
          if (typeof ev.peakSpeedBps === 'number' && ev.peakSpeedBps > this.peakSpeedBps) {
            this.peakSpeedBps = ev.peakSpeedBps;
          }
          if (typeof ev.elapsedMs === 'number' && ev.elapsedMs > this.elapsedMs) {
            this.elapsedMs = ev.elapsedMs;
          }
          if (typeof ev.stealCount === 'number') this.stealCount = ev.stealCount;
          if (typeof ev.recycleCount === 'number') this.recycleCount = ev.recycleCount;
          if (Array.isArray(ev.cdnIps) && ev.cdnIps.length > 0) this.cdnIps = ev.cdnIps;
          if (Array.isArray(ev.segments)) this.segments = ev.segments;
          // Force reload of exact unsummarized .hyper.json journal on next resume (cross-engine JS/Go parity)
          this._journalLoaded = false;
          return;
        }

        if (ev.type === 'completed') {
          if (epoch !== this._runEpoch) return;
          completedEvent = ev;
          return;
        }

        if (ev.type === 'error') {
          if (epoch !== this._runEpoch) return;
          nativeError = ev.error || 'Native turbo download failed';
        }
      };

      child.stdout.on('data', (chunk) => {
        stdoutBuf += chunk.toString('utf8');
        let idx;
        while ((idx = stdoutBuf.indexOf('\n')) !== -1) {
          const line = stdoutBuf.slice(0, idx).trim();
          stdoutBuf = stdoutBuf.slice(idx + 1);
          if (!line) continue;
          try {
            handleEvent(JSON.parse(line));
          } catch {}
        }
      });

      child.stderr.on('data', (chunk) => {
        if (stderrBuf.length < 4096) stderrBuf += chunk.toString('utf8');
      });

      child.on('error', (err) => {
        spawnErr = err;
        resolveDone();
        if (!receivedMeta) {
          finish(false, false);
        } else {
          finish(true, err);
        }
      });

      child.on('close', (code) => {
        if (stdoutBuf.trim()) {
          try { handleEvent(JSON.parse(stdoutBuf.trim())); } catch {}
          stdoutBuf = '';
        }
        resolveDone();

        if (shouldFallback || (spawnErr && !receivedMeta)) {
          return finish(false, false);
        }

        if (epoch !== this._runEpoch || this.status === 'paused' || this.status === 'canceled') {
          if (pausedEvent && typeof pausedEvent.elapsedMs === 'number' && pausedEvent.elapsedMs > this.elapsedMs) {
            this.elapsedMs = pausedEvent.elapsedMs;
          }
          this.startTime = 0;
          this.currentSpeedBps = 0;
          this.etaSeconds = null;
          this._journalLoaded = false;
          return finish(false, true);
        }

        if (completedEvent) {
          const ev = completedEvent;
          if (ev.finalUrl) this.finalUrl = ev.finalUrl;
          if (ev.filePath) {
            this.filePath = ev.filePath;
            this.fileName = ev.fileName || path.basename(ev.filePath);
            this.stateFilePath = `${this.filePath}.hyper.json`;
          }
          if (typeof ev.totalBytes === 'number' && ev.totalBytes >= 0) this.totalBytes = ev.totalBytes;
          if (typeof ev.probeTotalBytes === 'number' && ev.probeTotalBytes >= 0) this.probeTotalBytes = ev.probeTotalBytes;
          this.downloadedBytes = this.totalBytes > 0 ? this.totalBytes : (ev.downloadedBytes || this.downloadedBytes);
          if (typeof ev.acceptRanges === 'boolean') this.acceptRanges = ev.acceptRanges;
          if (ev.etag) this.etag = ev.etag;
          if (ev.lastModified) this.lastModified = ev.lastModified;
          if (ev.mimeType) this.mimeType = ev.mimeType;
          if (ev.serverHeader) this.serverHeader = ev.serverHeader;
          if (typeof ev.peakSpeedBps === 'number' && ev.peakSpeedBps > this.peakSpeedBps) {
            this.peakSpeedBps = ev.peakSpeedBps;
          }
          if (typeof ev.elapsedMs === 'number' && ev.elapsedMs >= 0) {
            this.elapsedMs = Math.max(this.elapsedMs, ev.elapsedMs);
          } else if (this.startTime) {
            this.elapsedMs += Date.now() - this.startTime;
          }
          if (typeof ev.stealCount === 'number') this.stealCount = ev.stealCount;
          if (typeof ev.recycleCount === 'number') this.recycleCount = ev.recycleCount;
          if (typeof ev.reusedConns === 'number') this._reusedConns = ev.reusedConns;
          if (typeof ev.hedgeWins === 'number') this.hedgeWins = ev.hedgeWins;
          if (typeof ev.hedgeBytes === 'number') this.hedgeBytes = ev.hedgeBytes;
          if (typeof ev.peakActiveWorkers === 'number') {
            this.peakActiveWorkers = Math.max(this.peakActiveWorkers || 0, ev.peakActiveWorkers);
          }
          this._nativeActiveWorkers = 0;
          if (Array.isArray(ev.cdnIps) && ev.cdnIps.length > 0) this.cdnIps = ev.cdnIps;
          if (Array.isArray(ev.segments) && ev.segments.length > 0) this.segments = ev.segments;

          this.startTime = 0;
          this.endTime = Date.now();
          this.currentSpeedBps = 0;
          this._speedWindow = [];
          this._activeHedges = 0;
          this.etaSeconds = 0;
          this._releaseReservedPath();
          if (ev.protocol) this.transportProtocol = ev.protocol;
          if (typeof ev.retryEvents === 'number') this.retryEvents = ev.retryEvents;
          if (typeof ev.lastWriteMs === 'number') this.diskWriteLatencyMs = ev.lastWriteMs;
          if (ev.autoCongested) this._noteAutoCongestion();
          this._autoVerifiedConnections = ev.autoVerifiedConnections || 0;
          this.engineUsed = 'go';
          this.status = 'completed';
          this.emit('update', this.toJSON());
          this.emit('completed', this.toJSON());
          return finish(false, true);
        }

        if (!receivedMeta && !nativeError && code !== 0) {
          // Binary failed to initialize before any HTTP progress -> safe fallback to Option 1 JS engine
          return finish(false, false);
        }

        const errMsg = nativeError || stderrBuf.trim() || `Native turbo exited with code ${code}`;
        return finish(true, new Error(errMsg));
      });

      try {
        child.stdin.write(`${JSON.stringify(startCfg)}\n`);
      } catch {
        try { child.kill(); } catch {}
        finish(false, false);
      }
    });
  }

  _isIpswMeUrl(u) {
    return /^https?:\/\/(www\.)?ipsw\.me\/download\/([^/]+)\/([^/?#]+)/i.test(u);
  }

  async _resolveIpswMeUrl(u) {
    const m = /^https?:\/\/(www\.)?ipsw\.me\/download\/([^/]+)\/([^/?#]+)/i.exec(u);
    if (!m) throw new Error('Invalid ipsw.me URL format');
    const identifier = m[2];
    const buildid = m[3];
    const apiUrl = `https://api.ipsw.me/v4/ipsw/${encodeURIComponent(identifier)}/${encodeURIComponent(buildid)}`;

    return new Promise((resolve, reject) => {
      const req = https.get(apiUrl, {
        headers: { 'User-Agent': this.userAgent, 'Accept': 'application/json' },
        timeout: 12000
      }, (res) => {
        if ((res.statusCode || 0) < 200 || (res.statusCode || 0) >= 300) {
          res.resume();
          return reject(new Error(`IPSW API HTTP ${res.statusCode}`));
        }
        let raw = '';
        res.on('data', d => {
          if (raw.length + d.length > 2 * 1024 * 1024) {
            req.destroy(new Error('IPSW API response exceeded 2MB'));
            return;
          }
          raw += d.toString();
        });
        res.on('end', () => {
          try {
            const data = JSON.parse(raw);
            if (!data.url) return reject(new Error('IPSW API did not return a direct firmware URL'));
            resolve({
              url: data.url,
              filesize: data.filesize || 0,
              sha1sum: data.sha1sum || '',
              fileName: path.basename(new URL(data.url).pathname)
            });
          } catch (e) {
            reject(new Error(`Failed to parse IPSW API response: ${e.message}`));
          }
        });
      });
      req.on('timeout', () => req.destroy(new Error('IPSW API request timed out')));
      req.on('error', reject);
    });
  }

  _isHlsManifestUrl(u) {
    return /^https?:\/\/[^?#]+\.m3u8(?:$|[?#])/i.test(String(u || ''));
  }

  _isYouTubeOrMediaUrl(u) {
    return /^https?:\/\/(?:www\.|m\.|vt\.|vm\.)?(?:youtube\.com\/(?:watch|shorts|live)|youtu\.be\/|tiktok\.com\/.+|facebook\.com\/(?:watch|reel|[^/]+\/videos\/)|fb\.watch\/|vimeo\.com\/\d+|bilibili\.com\/video\/|dailymotion\.com\/video\/|twitch\.tv\/videos\/)/i.test(String(u || ''));
  }

  async _fetchBuffer(targetUrl, timeoutMs = 15000, redirectCount = 0, reqHeaders = null, signal = null) {
    if (redirectCount > 8) throw new Error('Too many redirects in HLS fetch');
    if (signal && signal.aborted) throw new Error('HLS fetch aborted');
    await this._assertSubresourceSafe(targetUrl);
    if (signal && signal.aborted) throw new Error('HLS fetch aborted');
    const parsed = new URL(targetUrl);
    const isHttps = parsed.protocol === 'https:';
    const transport = isHttps ? https : http;
    const baseHeaders = reqHeaders
      ? { ...reqHeaders }
      : stripCrossOriginSensitiveHeaders(this.headers, this._headersOrigin, targetUrl);
    const headers = {
      'User-Agent': this.userAgent,
      'Accept': '*/*',
      'Connection': 'keep-alive',
      ...baseHeaders
    };
    if (!headers.Referer && !headers.referer) {
      headers['Referer'] = `${parsed.protocol}//${parsed.host}/`;
    }
    return new Promise((resolve, reject) => {
      let settled = false;
      const done = (fn, val) => {
        if (settled) return;
        settled = true;
        if (signal && onAbort) signal.removeEventListener('abort', onAbort);
        fn(val);
      };
      const req = transport.request(targetUrl, {
        method: 'GET',
        agent: isHttps ? sharedHttpsAgent : sharedHttpAgent,
        headers,
        timeout: timeoutMs,
        rejectUnauthorized: !this.allowInsecureTls
      }, (res) => {
        const code = res.statusCode || 0;
        if ([301, 302, 303, 307, 308].includes(code) && res.headers.location) {
          res.resume();
          const nextUrl = new URL(res.headers.location, targetUrl).toString();
          const nextHeaders = stripCrossOriginSensitiveHeaders(baseHeaders, safeUrlOrigin(targetUrl), nextUrl);
          return this._fetchBuffer(nextUrl, timeoutMs, redirectCount + 1, nextHeaders, signal)
            .then(v => done(resolve, v), e => done(reject, e));
        }
        if (code < 200 || code >= 300) {
          res.resume();
          return done(reject, new Error(`HTTP ${code}`));
        }
        const chunks = [];
        res.on('data', c => chunks.push(c));
        res.on('end', () => done(resolve, Buffer.concat(chunks)));
        res.on('error', e => done(reject, e));
      });
      const onAbort = () => {
        req.destroy(new Error('HLS fetch aborted'));
        done(reject, new Error('HLS fetch aborted'));
      };
      req.on('error', e => done(reject, e));
      req.on('timeout', () => req.destroy(new Error('HLS segment timeout')));
      if (signal) {
        if (signal.aborted) return onAbort();
        signal.addEventListener('abort', onAbort, { once: true });
      }
      req.end();
    });
  }

  async _executeHlsMultiSegmentPipeline(epoch = this._runEpoch) {
    this.status = 'probing';
    this.serverHeader = 'Duytai Native HLS 64-Thread Engine';
    this.emit('update', this.toJSON());

    if (this._hlsAbortController) {
      try { this._hlsAbortController.abort(); } catch {}
    }
    const ac = new AbortController();
    this._hlsAbortController = ac;
    const signal = ac.signal;

    let manifestUrl = this.finalUrl || this.url;
    let manifestText = (await this._fetchBuffer(manifestUrl, 15000, 0, null, signal)).toString('utf8');
    if (epoch !== this._runEpoch || signal.aborted) return;

    // 1. Resolve Master Playlist (#EXT-X-STREAM-INF) -> pick highest BANDWIDTH variant
    if (manifestText.includes('#EXT-X-STREAM-INF')) {
      const lines = manifestText.split(/\r?\n/);
      let bestBw = -1;
      let bestVariant = '';
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i].trim();
        if (line.startsWith('#EXT-X-STREAM-INF:')) {
          const bwM = /BANDWIDTH=(\d+)/i.exec(line);
          const bw = bwM ? parseInt(bwM[1], 10) : 0;
          for (let j = i + 1; j < lines.length; j++) {
            const nextLine = lines[j].trim();
            if (!nextLine) continue;
            if (!nextLine.startsWith('#')) {
              if (bw >= bestBw) {
                bestBw = bw;
                bestVariant = new URL(nextLine, manifestUrl).toString();
              }
            }
            break;
          }
        }
      }
      if (bestVariant) {
        manifestUrl = bestVariant;
        this.finalUrl = bestVariant;
        manifestText = (await this._fetchBuffer(manifestUrl, 15000, 0, null, signal)).toString('utf8');
        if (epoch !== this._runEpoch || signal.aborted) return;
      }
    }

    // [VERIFIED-GOLDEN: part5-hls-rfc8216-aes128-ext-x-map | 2026-12-04 | DO NOT MODIFY UNLESS TARGETED]
    // 2. Parse Media Playlist segments, fMP4 init map (#EXT-X-MAP), and AES-128 encryption keys
    const lines = manifestText.split(/\r?\n/);
    const segItems = [];
    let currentKey = null;
    let mediaSequence = 0;
    let mediaIndex = 0;
    let seenInitMapUrl = '';
    const seqM = /#EXT-X-MEDIA-SEQUENCE:(\d+)/i.exec(manifestText);
    if (seqM) mediaSequence = parseInt(seqM[1], 10);

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].trim();
      if (!line) continue;
      if (line.startsWith('#EXT-X-KEY:')) {
        const methodM = /METHOD=([^,\s]+)/i.exec(line);
        const uriM = /URI="([^"]+)"/i.exec(line);
        const ivM = /IV=0x([0-9a-fA-F]+)/i.exec(line);
        const method = methodM ? methodM[1].toUpperCase() : 'NONE';
        if (method === 'AES-128' && uriM) {
          const keyUrl = new URL(uriM[1], manifestUrl).toString();
          const keyBuf = await this._fetchBuffer(keyUrl, 15000, 0, null, signal);
          if (epoch !== this._runEpoch || signal.aborted) return;
          const ivHex = ivM ? ivM[1].slice(-32).padStart(32, '0') : '';
          const ivBuf = ivHex ? Buffer.from(ivHex, 'hex') : null;
          currentKey = { keyBuf, ivBuf };
        } else {
          currentKey = null;
        }
        continue;
      }
      if (line.startsWith('#EXT-X-MAP:')) {
        const mapUriM = /URI="([^"]+)"/i.exec(line);
        if (mapUriM) {
          const mapUrl = new URL(mapUriM[1], manifestUrl).toString();
          if (mapUrl !== seenInitMapUrl) {
            seenInitMapUrl = mapUrl;
            // RFC 8216 §4.3.2.5: EXT-X-MAP does NOT increment mediaSequence, and is encrypted ONLY when explicit IV= is present
            segItems.push({
              index: segItems.length,
              seq: -1,
              isInitMap: true,
              url: mapUrl,
              key: (currentKey && currentKey.ivBuf) ? currentKey : null
            });
          }
        }
        continue;
      }
      if (line.startsWith('#')) continue;
      segItems.push({
        index: segItems.length,
        seq: mediaSequence + mediaIndex,
        isInitMap: false,
        url: new URL(line, manifestUrl).toString(),
        key: currentKey
      });
      mediaIndex++;
    }

    if (segItems.length === 0) {
      throw new Error('HLS playlist contains no downloadable media segments');
    }

    if (!this.fileName || isGenericFileName(this.fileName) || /\.m3u8$/i.test(this.fileName)) {
      const base = this._inferFileName(manifestUrl).replace(/\.m3u8$/i, '') || `hls_stream_${Date.now()}`;
      this.fileName = `${base}.mp4`;
    }
    if (!this.filePath) {
      this.filePath = await this._resolveUniqueFilePath(path.join(this.saveDir, this.fileName));
    } else {
      RESERVED_TARGET_PATHS.set(this.filePath.toLowerCase(), this.id);
    }
    this.fileName = path.basename(this.filePath);
    const rawTsPath = `${this.filePath}.hls.tmp`;

    if (epoch !== this._runEpoch || signal.aborted) {
      this._releaseReservedPath();
      return;
    }

    this.acceptRanges = true;
    this.status = 'downloading';
    this.startTime = Date.now();
    this._sessionStartBytes = 0;
    this._lastTickTime = Date.now();
    this._lastTickBytes = 0;
    this.downloadedBytes = 0;
    this.totalBytes = 0;

    const rawSegments = segItems.map((it, idx) => ({
      id: idx,
      start: idx * 100,
      current: idx * 100,
      end: idx * 100 + 99,
      status: 'pending',
      speedBps: 0,
      ip: '',
      retries: 0,
      bytesInWindow: 0
    }));
    const updateHlsProgress = () => {
      this.segments = summarizeSegments(rawSegments, 64, 0);
    };
    updateHlsProgress();
    this.emit('update', this.toJSON());

    const outHandle = await fsp.open(rawTsPath, 'w');
    const reorderBuffer = new Map();
    let nextWriteIndex = 0;
    let completedCount = 0;
    let cursor = 0;
    let fatalErr = null;
    const concurrency = Math.min(this.maxConnections || 64, 64, segItems.length);

    const decryptIfNeeded = (buf, item) => {
      if (!item.key || !item.key.keyBuf || item.key.keyBuf.length !== 16) return buf;
      let iv = item.key.ivBuf;
      if (!iv) {
        iv = Buffer.alloc(16, 0);
        iv.writeBigUInt64BE(BigInt(Math.max(0, item.seq)), 8);
      }
      const decipher = crypto.createDecipheriv('aes-128-cbc', item.key.keyBuf, iv);
      return Buffer.concat([decipher.update(buf), decipher.final()]);
    };

    let flushChain = Promise.resolve();
    const flushOrderedChunks = () => {
      flushChain = flushChain.then(async () => {
        if (fatalErr) return;
        while (reorderBuffer.has(nextWriteIndex)) {
          const chunk = reorderBuffer.get(nextWriteIndex);
          reorderBuffer.delete(nextWriteIndex);
          try {
            await outHandle.write(chunk);
          } catch (writeErr) {
            fatalErr = writeErr;
            try { ac.abort(); } catch {}
            return;
          }
          nextWriteIndex++;
        }
      });
      return flushChain;
    };

    const hlsSpeedTimer = setInterval(() => {
      if (this.status !== 'downloading') return;
      const now = Date.now();
      const dt = Math.max(0.1, (now - this._lastTickTime) / 1000);
      const dBytes = Math.max(0, this.downloadedBytes - this._lastTickBytes);
      this.currentSpeedBps = Math.round(dBytes / dt);
      if (this.currentSpeedBps > this.peakSpeedBps) this.peakSpeedBps = this.currentSpeedBps;
      this._lastTickTime = now;
      this._lastTickBytes = this.downloadedBytes;
      if (completedCount > 0) {
        const avgSegSize = this.downloadedBytes / completedCount;
        this.totalBytes = Math.round(avgSegSize * segItems.length);
        if (this.currentSpeedBps > 0) {
          this.etaSeconds = Math.ceil(Math.max(0, this.totalBytes - this.downloadedBytes) / this.currentSpeedBps);
        }
      }
      updateHlsProgress();
      this.emit('update', this.toJSON());
    }, 500);

    try {
      const workers = Array.from({ length: concurrency }, async () => {
        while (!fatalErr && !signal.aborted && epoch === this._runEpoch && this.status === 'downloading') {
          const idx = cursor++;
          if (idx >= segItems.length) break;
          const item = segItems[idx];
          const segState = rawSegments[idx];
          segState.status = 'downloading';

          // Backpressure guard: if out-of-order buffer holds > 96 segments, pause worker briefly
          while (idx - nextWriteIndex > 96 && !fatalErr && !signal.aborted && this.status === 'downloading') {
            await new Promise(r => setTimeout(r, 40));
          }

          let success = false;
          for (let attempt = 0; attempt < 6; attempt++) {
            if (fatalErr || signal.aborted || epoch !== this._runEpoch || this.status !== 'downloading') break;
            try {
              const rawBuf = await this._fetchBuffer(item.url, 15000, 0, null, signal);
              const plainBuf = decryptIfNeeded(rawBuf, item);
              reorderBuffer.set(idx, plainBuf);
              await flushOrderedChunks();
              if (fatalErr) break;
              this.downloadedBytes += plainBuf.length;
              completedCount++;
              segState.current = segState.end + 1;
              segState.status = 'completed';
              success = true;
              break;
            } catch (e) {
              if (signal.aborted || epoch !== this._runEpoch) break;
              if (attempt === 5) fatalErr = e;
              else await new Promise(r => setTimeout(r, 150 * (attempt + 1)));
            }
          }
          if (!success && !fatalErr && !signal.aborted && epoch === this._runEpoch) {
            fatalErr = new Error(`Failed HLS segment #${idx}`);
          }
        }
      });

      await Promise.all(workers);
      await flushOrderedChunks();
    } finally {
      clearInterval(hlsSpeedTimer);
      reorderBuffer.clear();
      if (this._hlsAbortController === ac) this._hlsAbortController = null;
      await outHandle.close().catch(() => {});
    }

    if (epoch !== this._runEpoch || this.status === 'paused' || this.status === 'canceled') {
      await fsp.unlink(rawTsPath).catch(() => {});
      this._releaseReservedPath();
      return;
    }
    if (fatalErr) {
      await fsp.unlink(rawTsPath).catch(() => {});
      this._releaseReservedPath();
      throw fatalErr;
    }

    // 3. Remux concatenated TS/fMP4 stream into clean MP4 container via FFmpeg -c copy if targeting .mp4
    const ffmpeg = findBinary('ffmpeg.exe');
    if (ffmpeg && this.filePath.toLowerCase().endsWith('.mp4')) {
      this.status = 'muxing';
      this.currentSpeedBps = 0;
      this.emit('update', this.toJSON());
      const muxedOk = await new Promise((resolve) => {
        try {
          const child = execFile(ffmpeg, ['-y', '-loglevel', 'error', '-i', rawTsPath, '-c', 'copy', '-bsf:a', 'aac_adtstoasc', this.filePath], {
            maxBuffer: 16 * 1024 * 1024,
            timeout: 120000
          }, (err) => {
            if (this._ytProc === child) this._ytProc = null;
            resolve(!err && fs.existsSync(this.filePath));
          });
          this._ytProc = child;
        } catch {
          resolve(false);
        }
      });
      if (epoch !== this._runEpoch || this.status === 'paused' || this.status === 'canceled') {
        await fsp.unlink(rawTsPath).catch(() => {});
        this._releaseReservedPath();
        return;
      }
      if (muxedOk) {
        await fsp.unlink(rawTsPath).catch(() => {});
      } else {
        await fsp.rename(rawTsPath, this.filePath).catch(() => {});
      }
    } else {
      await fsp.rename(rawTsPath, this.filePath).catch(() => {});
    }
    // [/VERIFIED-GOLDEN]

    const st = await fsp.stat(this.filePath).catch(() => null);
    if (st) {
      this.totalBytes = st.size;
      this.downloadedBytes = st.size;
    }
    updateHlsProgress();
    this._releaseReservedPath();
    this.status = 'completed';
    this.endTime = Date.now();
    const hlsSessionMs = Math.max(50, this.startTime ? (this.endTime - this.startTime) : this.elapsedMs);
    this.elapsedMs = this.endTime - this.startTime;
    if (this.downloadedBytes > 0) {
      const avgBps = Math.round(this.downloadedBytes / (hlsSessionMs / 1000));
      if (Number.isFinite(avgBps) && avgBps > this.peakSpeedBps) this.peakSpeedBps = avgBps;
    }
    this.currentSpeedBps = 0;
    this.etaSeconds = 0;
    this.emit('update', this.toJSON());
    this.emit('completed', this.toJSON());
  }

  async _abortYoutubeSubJobs(deleteFiles = false) {
    this._ytRunToken++;
    this._ytPipelineActive = false;
    if (this._ytProc) {
      try { this._ytProc.kill(); } catch {}
      this._ytProc = null;
    }
    const subs = Array.isArray(this._ytSubJobs) ? this._ytSubJobs.slice() : [];
    this._ytSubJobs = [];
    for (const sub of subs) {
      if (!sub) continue;
      if (sub._parentSyncListener) {
        sub.removeListener('update', sub._parentSyncListener);
        sub._parentSyncListener = null;
      }
      try {
        await sub.cancel(Boolean(deleteFiles));
      } catch {}
    }
    if (deleteFiles && this.filePath) {
      const stalePaths = [
        `${this.filePath}.video.tmp`,
        `${this.filePath}.video.tmp.hyper.json`,
        `${this.filePath}.audio.tmp`,
        `${this.filePath}.audio.tmp.hyper.json`
      ];
      for (const p of stalePaths) {
        if (fs.existsSync(p)) {
          await fsp.unlink(p).catch(() => {});
        }
      }
    }
  }

  async _executeYouTubeMultiStreamPipeline() {
    const runToken = ++this._ytRunToken;
    const ytdlp = findBinary('yt-dlp.exe');
    const ffmpeg = findBinary('ffmpeg.exe');

    // Choose optimal high-speed direct HTTPS byte-range formats (avoids slow HLS m3u8 playlists)
    this.videoQuality = normalizeVideoQuality(this.videoQuality);
    const formatSelector = YT_QUALITY_FORMATS[this.videoQuality] || YT_QUALITY_FORMATS.best;

    const info = await new Promise((resolve, reject) => {
      const child = execFile(ytdlp, ['--no-warnings', '--no-playlist', '-f', formatSelector, '--dump-single-json', this.url], {
        maxBuffer: 32 * 1024 * 1024
      }, (err, stdout, stderr) => {
        if (this._ytProc === child) this._ytProc = null;
        if (this._ytRunToken !== runToken || this.status === 'paused' || this.status === 'canceled') {
          return resolve(null);
        }
        if (err) return reject(new Error(stderr || err.message));
        try {
          resolve(JSON.parse(stdout));
        } catch (e) {
          reject(new Error(`Cannot parse YouTube stream metadata: ${e.message}`));
        }
      });
      this._ytProc = child;
    });

    if (!info || this._ytRunToken !== runToken || this.status === 'paused' || this.status === 'canceled') {
      return;
    }

    const formats = Array.isArray(info.requested_formats) && info.requested_formats.length > 0
      ? info.requested_formats
      : [{ url: info.url, filesize: info.filesize || info.filesize_approx || 0, ext: info.ext || (this.videoQuality === 'audio' ? 'm4a' : 'mp4') }];

    const isAudioOnly = this.videoQuality === 'audio';
    const targetExt = isAudioOnly ? `.${String(formats[0].ext || 'm4a').replace(/^\./, '').toLowerCase()}` : '.mp4';
    const cleanTitle = this._sanitizeFileName(info.title || `youtube_${info.id || Date.now()}`);
    if (!this.fileName) {
      this.fileName = `${cleanTitle}${targetExt}`;
    } else if (isAudioOnly && this.fileName.toLowerCase().endsWith('.mp4')) {
      this.fileName = `${this.fileName.slice(0, -4)}${targetExt}`;
    } else if (!this.fileName.toLowerCase().endsWith(targetExt) && !/\.(mp4|mkv|webm|m4a|mp3)$/i.test(this.fileName)) {
      this.fileName = `${this.fileName}${targetExt}`;
    }

    if (!this.filePath || fs.existsSync(this.filePath)) {
      this.filePath = await this._resolveUniqueFilePath(path.join(this.saveDir, this.fileName));
    }
    this.fileName = path.basename(this.filePath);
    this.serverHeader = 'YouTube Googlevideo Multi-Range Engine';
    this.startTime = Date.now();
    this._sessionStartBytes = 0;

    if (formats.length === 1) {
      this.finalUrl = formats[0].url;
      this.stateFilePath = `${this.filePath}.hyper.json`;
      const meta = await this._probeUrl(this.finalUrl);
      if (this._ytRunToken !== runToken || this.status === 'paused' || this.status === 'canceled') return;
      this.totalBytes = meta.totalBytes;
      this.acceptRanges = meta.acceptRanges;
      await this._resolveCdnPool(this.finalUrl);
      if (this._ytRunToken !== runToken || this.status === 'paused' || this.status === 'canceled') return;
      const resumed = await this._tryLoadStateJournal();
      if (!resumed) {
        this._initializeSegments();
      }
      const preStat = this.segments.length > 0 && this.segments.every(s => s.status === 'completed') && fs.existsSync(this.filePath)
        ? await fsp.stat(this.filePath).catch(() => null)
        : null;
      if (preStat && (this.totalBytes <= 0 || preStat.size === this.totalBytes)) {
        this.status = 'downloading';
        await this._checkCompletion();
        return;
      }

      let truncateExisting = false;
      if (!this.acceptRanges) {
        const hasPartialNonRange = this.downloadedBytes > 0 ||
          this.segments.some(s => (s.current || 0) > 0 || (s.committed || 0) > 0 || s.start > 0);
        if (hasPartialNonRange || this.segments.length !== 1) {
          this._initializeSegments();
          truncateExisting = true;
        }
      }

      await this._openAndPreallocateTargetFile(truncateExisting);
      if (this._ytRunToken !== runToken || this.status === 'paused' || this.status === 'canceled') {
        await this._cleanupHandles();
        return;
      }
      this.status = 'downloading';
      this._sessionStartBytes = this.downloadedBytes;
      this._lastTickTime = Date.now();
      this._lastTickBytes = this.downloadedBytes;
      this._startTelemetryLoop();
      this._scheduleWorkers();
      this.emit('update', this.toJSON());
      return;
    }

    this._ytUrlResolvedAt = Date.now();
    if (this.filePath) RESERVED_TARGET_PATHS.set(this.filePath.toLowerCase(), this.id);

    // Dual Parallel 64-Thread Engine for Video Track + Audio Track -> Fast FFmpeg Copy Mux
    const vTrack = formats[0];
    const aTrack = formats[1];
    const vTempPath = `${this.filePath}.video.tmp`;
    const aTempPath = `${this.filePath}.audio.tmp`;

    const vJob = new DownloadJob({
      url: vTrack.url,
      saveDir: this.saveDir,
      fileName: path.basename(vTempPath),
      filePath: vTempPath,
      _skipUniqueResolve: true,
      _keepStateOnComplete: true,
      allowInsecureTls: this.allowInsecureTls,
      maxConnections: Math.max(16, Math.floor(this.maxConnections * 0.75))
    });
    const aJob = new DownloadJob({
      url: aTrack.url,
      saveDir: this.saveDir,
      fileName: path.basename(aTempPath),
      filePath: aTempPath,
      _skipUniqueResolve: true,
      _keepStateOnComplete: true,
      allowInsecureTls: this.allowInsecureTls,
      maxConnections: Math.max(8, Math.floor(this.maxConnections * 0.25))
    });

    this._ytSubJobs = [vJob, aJob];
    this._ytPipelineActive = true;
    this.status = 'downloading';
    let lastSyncEmitAt = 0;

    const syncSubJobs = (forceEmit = false) => {
      if (runToken !== this._ytRunToken || !this._ytPipelineActive) return;
      if (this.status !== 'downloading' && this.status !== 'resolving' && this.status !== 'probing') return;

      const now = Date.now();
      if (!forceEmit && (now - lastSyncEmitAt) < 450) return;
      lastSyncEmitAt = now;

      this.totalBytes = (vJob.totalBytes || vTrack.filesize || 0) + (aJob.totalBytes || aTrack.filesize || 0);
      this.downloadedBytes = (vJob.downloadedBytes || 0) + (aJob.downloadedBytes || 0);
      this.currentSpeedBps = (vJob.currentSpeedBps || 0) + (aJob.currentSpeedBps || 0);
      if (this.currentSpeedBps > this.peakSpeedBps) this.peakSpeedBps = this.currentSpeedBps;
      if (vJob.acceptRanges || aJob.acceptRanges) this.acceptRanges = true;
      this.stealCount = (vJob.stealCount || 0) + (aJob.stealCount || 0);
      this.recycleCount = (vJob.recycleCount || 0) + (aJob.recycleCount || 0);
      this.cdnIps = Array.from(new Set([...(vJob.cdnIps || []), ...(aJob.cdnIps || [])]));

      // Aggregate 5,000+ micro-chunks evenly into <= 64 crisp progress segments
      this.segments = [
        ...summarizeSegments(vJob.segments, 48, 0),
        ...summarizeSegments(aJob.segments, 16, 48)
      ];

      if (this.currentSpeedBps > 0) {
        this._etaSpeedEwma = this._etaSpeedEwma > 0
          ? Math.round(this._etaSpeedEwma * 0.78 + this.currentSpeedBps * 0.22)
          : this.currentSpeedBps;
      }
      if (this.totalBytes > 0 && this._etaSpeedEwma > 0) {
        this.etaSeconds = Math.ceil(Math.max(0, this.totalBytes - this.downloadedBytes) / this._etaSpeedEwma);
      } else {
        this.etaSeconds = null;
      }
      this.emit('update', this.toJSON());
    };

    vJob._parentSyncListener = () => syncSubJobs(false);
    aJob._parentSyncListener = () => syncSubJobs(false);
    vJob.on('update', vJob._parentSyncListener);
    aJob.on('update', aJob._parentSyncListener);

    try {
      await Promise.all([
        new Promise((res, rej) => {
          vJob.on('completed', res);
          vJob.on('update', s => { if (s.status === 'error') rej(new Error(s.error || 'Video stream failed')); });
          vJob.start();
        }),
        new Promise((res, rej) => {
          aJob.on('completed', res);
          aJob.on('update', s => { if (s.status === 'error') rej(new Error(s.error || 'Audio stream failed')); });
          aJob.start();
        })
      ]);
    } catch (subErr) {
      if (this._ytRunToken === runToken && this.status === 'downloading' &&
          this._ytExpiredRetries < 1 && /HTTP (403|410)\b/i.test(subErr.message || '')) {
        this._ytExpiredRetries++;
        await Promise.all([vJob.pause().catch(() => {}), aJob.pause().catch(() => {})]);
        this._ytPipelineActive = false;
        this._ytSubJobs = [];
        return this._executeYouTubeMultiStreamPipeline();
      }
      throw subErr;
    } finally {
      if (this._ytRunToken === runToken) {
        this._ytPipelineActive = false;
      }
      if (vJob._parentSyncListener) { vJob.removeListener('update', vJob._parentSyncListener); vJob._parentSyncListener = null; }
      if (aJob._parentSyncListener) { aJob.removeListener('update', aJob._parentSyncListener); aJob._parentSyncListener = null; }
    }

    if (this._ytRunToken !== runToken || this.status === 'canceled' || this.status === 'paused') {
      return;
    }

    this.status = 'muxing';
    this.currentSpeedBps = 0;
    this.etaSeconds = null;
    this.emit('update', this.toJSON());

    const totalMuxBytes = (vJob.totalBytes || 0) + (aJob.totalBytes || 0);
    const ffArgs = [
      '-y',
      '-loglevel', 'error',
      '-i', vJob.filePath,
      '-i', aJob.filePath,
      '-c:v', 'copy',
      '-c:a', 'copy'
    ];
    // For <= 2 GB MP4, relocate moov atom for instant web playback; skip 2nd pass on > 2 GB files to avoid 2x SSD rewrite
    if (totalMuxBytes > 0 && totalMuxBytes <= 2 * 1024 * 1024 * 1024) {
      ffArgs.push('-movflags', '+faststart');
    }
    ffArgs.push(this.filePath);

    await new Promise((resolve, reject) => {
      if (this._ytRunToken !== runToken || this.status === 'canceled') return resolve();
      const child = execFile(ffmpeg, ffArgs, { maxBuffer: 32 * 1024 * 1024 }, (err, stdout, stderr) => {
        if (this._ytProc === child) this._ytProc = null;
        if (this._ytRunToken !== runToken || this.status === 'canceled') return resolve();
        if (err) return reject(new Error(`FFmpeg mux error: ${stderr || err.message}`));
        resolve();
      });
      this._ytProc = child;
    });

    if (this._ytRunToken !== runToken || this.status === 'canceled') {
      return;
    }

    this._ytSubJobs = [];
    for (const p of [vJob.filePath, `${vJob.filePath}.hyper.json`, aJob.filePath, `${aJob.filePath}.hyper.json`]) {
      if (p) await fsp.unlink(p).catch(() => {});
    }

    const finalStat = await fsp.stat(this.filePath).catch(() => null);
    if (finalStat) {
      this.totalBytes = finalStat.size;
      this.downloadedBytes = finalStat.size;
    }

    this._releaseReservedPath();
    this.status = 'completed';
    this.endTime = Date.now();
    const ytSessionMs = Math.max(50, this.startTime ? (this.endTime - this.startTime) : this.elapsedMs);
    this.elapsedMs = this.endTime - this.startTime;
    const ytSessionBytes = Math.max(0, this.downloadedBytes - (this._sessionStartBytes || 0));
    if (ytSessionBytes > 0) {
      const avgBps = Math.round(ytSessionBytes / (ytSessionMs / 1000));
      if (Number.isFinite(avgBps) && avgBps > this.peakSpeedBps) this.peakSpeedBps = avgBps;
    }
    this.currentSpeedBps = 0;
    this._speedWindow = [];
    this._etaSpeedEwma = 0;
    this._activeHedges = 0;
    this.etaSeconds = 0;
    this.emit('update', this.toJSON());
    this.emit('completed', this.toJSON());
  }

  async pause() {
    if (!['downloading', 'probing', 'resolving', 'muxing'].includes(this.status)) return;
    this._runEpoch++;
    const wasResolvingPreSubJobs = this.resolverType === 'youtube' && (!this._ytSubJobs || this._ytSubJobs.length === 0);
    if (wasResolvingPreSubJobs || this.status === 'muxing') {
      this._ytRunToken++;
    }
    this.status = 'paused';
    if (this._hlsAbortController) {
      try { this._hlsAbortController.abort(); } catch {}
      this._hlsAbortController = null;
    }
    if (this.startTime) {
      this.elapsedMs += Date.now() - this.startTime;
      this.startTime = 0;
    }
    this.currentSpeedBps = 0;
    this._speedWindow = [];
    this._etaSpeedEwma = 0;
    this.etaSeconds = null;
    this._activeHedges = 0;

    if (this._ytProc) {
      try { this._ytProc.kill(); } catch {}
      this._ytProc = null;
    }

    if (this._ytSubJobs && this._ytSubJobs.length > 0) {
      await Promise.all(this._ytSubJobs.map(j => j.pause().catch(() => {})));
      let sumDl = 0;
      let sumTot = 0;
      for (const j of this._ytSubJobs) {
        sumDl += (j.downloadedBytes || 0);
        sumTot += (j.totalBytes || 0);
      }
      if (sumTot > 0) this.totalBytes = sumTot;
      if (sumDl > 0) this.downloadedBytes = sumDl;
      const vJob = this._ytSubJobs[0];
      const aJob = this._ytSubJobs[1];
      this.segments = [
        ...summarizeSegments(vJob ? vJob.segments : [], aJob ? 48 : 64, 0),
        ...(aJob ? summarizeSegments(aJob.segments, 16, 48) : [])
      ];
      this.currentSpeedBps = 0;
      this.etaSeconds = null;
      this.emit('update', this.toJSON());
      return;
    }

    const wasNative = Boolean(this._nativeTurboProc || this._nativeTurboDonePromise);
    if (wasNative) {
      const stopTask = (async () => {
        await this._stopNativeTurbo('pause');
        // Hydrate exact unsummarized segments from Go's durable .hyper.json so refreshJobUrl() & JS resume never overwrite with display buckets
        await this._tryLoadStateJournal().catch(() => {});
        await this._cleanupHandles();
      })();
      this._nativeStopLock = stopTask;
      try {
        await stopTask;
      } finally {
        if (this._nativeStopLock === stopTask) this._nativeStopLock = null;
      }
      this.emit('update', this.toJSON());
      return;
    }

    await this._abortAllWorkers();
    await this._saveStateJournal(true);
    await this._cleanupHandles();
    this.emit('update', this.toJSON());
  }

  async restart() {
    if (!/^https?:\/\//i.test(this.url || '')) {
      throw new Error('Không thể tải lại từ đầu khi chưa có URL HTTP/HTTPS hợp lệ');
    }
    this._runEpoch++;
    this.status = 'paused';
    if (this._hlsAbortController) {
      try { this._hlsAbortController.abort(); } catch {}
      this._hlsAbortController = null;
    }
    if (this._rateLimitTimer) {
      clearTimeout(this._rateLimitTimer);
      this._rateLimitTimer = null;
    }
    await this._stopNativeTurbo('cancel');
    await this._abortYoutubeSubJobs(true);
    await this._abortAllWorkers();
    await this._cleanupHandles();

    const oldFilePath = this.filePath;
    const oldStatePath = this.stateFilePath || (oldFilePath ? `${oldFilePath}.hyper.json` : '');
    if (oldFilePath && fs.existsSync(oldFilePath)) {
      await fsp.unlink(oldFilePath).catch(() => {});
    }
    if (oldStatePath && fs.existsSync(oldStatePath)) {
      await fsp.unlink(oldStatePath).catch(() => {});
    }

    this.error = null;
    this.finalUrl = this.url;
    this.downloadedBytes = 0;
    this.totalBytes = 0;
    this.probeTotalBytes = 0;
    this.acceptRanges = false;
    this.startTime = 0;
    this.endTime = 0;
    this.elapsedMs = 0;
    this.currentSpeedBps = 0;
    this.peakSpeedBps = 0;
    this.etaSeconds = null;
    this._etaSpeedEwma = 0;
    this.speedHistory = [];
    this.stealCount = 0;
    this.recycleCount = 0;
    this.hedgeWins = 0;
    this.hedgeBytes = 0;
    this.segments = [];
    this._journalLoaded = false;
    this._headersOrigin = safeUrlOrigin(this.url);
    this.activeWorkers.clear();
    this._badIps.clear();
    this._ipStats.clear();
    this._ewmaWriteMs = 0;
    this.filePath = '';
    this.stateFilePath = '';
    this._lastTickBytes = 0;
    this._lastTickTime = 0;
    this._lastCongestionAt = 0;
    this._lastAimdStepAt = 0;
    this._globalPendingWriteBytes = 0;
    this._rateLimitUntil = 0;
    this.effectiveMaxConnections = this.maxConnections;
    this.status = 'queued';

    this.emit('update', this.toJSON());
    this.start().catch(() => {});
  }

  async cancel(deleteFile = true, options = {}) {
    const prevStatus = this.status;
    this._runEpoch++;
    if (this._hlsAbortController) {
      try { this._hlsAbortController.abort(); } catch {}
      this._hlsAbortController = null;
    }
    const wasActive = ['downloading', 'probing', 'resolving', 'muxing'].includes(prevStatus);
    const hasCustomTrash = Boolean(deleteFile && options && typeof options.moveToTrashFn === 'function');
    if (wasActive) {
      this.status = 'paused';
      if (this.startTime) {
        this.elapsedMs += Date.now() - this.startTime;
        this.startTime = 0;
      }
    }
    this.currentSpeedBps = 0;
    this._speedWindow = [];
    this._etaSpeedEwma = 0;
    this.etaSeconds = null;
    this._activeHedges = 0;
    const wasNative = Boolean(this._nativeTurboProc || this._nativeTurboDonePromise);
    if (wasNative) {
      await this._stopNativeTurbo(hasCustomTrash ? 'pause' : 'cancel');
    }
    if (hasCustomTrash && this._ytSubJobs && this._ytSubJobs.length > 0) {
      await Promise.all(this._ytSubJobs.map(j => j.pause().catch(() => {})));
    } else if (!hasCustomTrash) {
      await this._abortYoutubeSubJobs(false);
    }
    await this._abortAllWorkers();
    if (wasActive && hasCustomTrash && !wasNative) {
      await this._saveStateJournal(true).catch(() => {});
    }
    await this._cleanupHandles();

    const baseFile = this.filePath || '';
    const journalsToDelete = [
      this.stateFilePath,
      baseFile ? `${baseFile}.hyper.json` : '',
      baseFile ? `${baseFile}.hyper.json.tmp` : '',
      baseFile ? `${baseFile}.hls.tmp` : '',
      baseFile ? `${baseFile}.video.tmp.hyper.json` : '',
      baseFile ? `${baseFile}.audio.tmp.hyper.json` : ''
    ].filter(Boolean);

    if (deleteFile) {
      const filesToRemove = [
        baseFile,
        baseFile ? `${baseFile}.video.tmp` : '',
        baseFile ? `${baseFile}.audio.tmp` : ''
      ].filter(p => p && fs.existsSync(p));

      if (filesToRemove.length > 0) {
        if (options && typeof options.moveToTrashFn === 'function') {
          try {
            await options.moveToTrashFn(filesToRemove);
          } catch (trashErr) {
            if (options.allowPermanentFallback === true) {
              for (const p of filesToRemove) await fsp.unlink(p).catch(() => {});
            } else {
              this.status = wasActive ? 'paused' : prevStatus;
              this.emit('update', this.toJSON());
              throw trashErr;
            }
          }
        } else {
          for (const p of filesToRemove) {
            await fsp.unlink(p).catch(() => {});
          }
        }
      }
      if (hasCustomTrash) {
        await this._abortYoutubeSubJobs(false);
      }
      this.status = 'canceled';
      for (const jp of journalsToDelete) {
        if (fs.existsSync(jp)) await fsp.unlink(jp).catch(() => {});
      }
    } else {
      if (prevStatus !== 'completed') {
        this.status = 'canceled';
        for (const jp of journalsToDelete) {
          if (fs.existsSync(jp)) await fsp.unlink(jp).catch(() => {});
        }
      }
    }
    this.emit('update', this.toJSON());
  }

  async _probeUrl(targetUrl, redirectCount = 0, reqHeaders = null, rateRetryCount = 0, epoch = this._runEpoch, signal) {
    if (redirectCount > 10) throw new Error('Too many redirects');
    if (signal?.aborted || epoch !== this._runEpoch || this.status === 'canceled') {
      throw new Error('Probe aborted');
    }
    if (redirectCount === 0 && !this._rootIsPublic) {
      this._rootIsPublic = this._detectRootIsPublic(targetUrl);
    }
    const safeParsed = await this._assertSubresourceSafe(targetUrl);
    await this._waitForOrigin(targetUrl, epoch);
    if (signal?.aborted || epoch !== this._runEpoch || this.status === 'canceled') {
      throw new Error('Probe aborted');
    }
    const parsed = new URL(targetUrl);
    const isHttps = parsed.protocol === 'https:';
    const transport = isHttps ? https : http;
    const pinnedAddrs = safeParsed && Array.isArray(safeParsed._resolvedAddresses) && safeParsed._resolvedAddresses.length > 0
      ? safeParsed._resolvedAddresses
      : null;
    const pinnedLookup = pinnedAddrs
      ? (hostname, opts, cb) => {
          const callback = typeof opts === 'function' ? opts : cb;
          const wantAll = Boolean(opts && typeof opts === 'object' && opts.all);
          if (wantAll) {
            return callback(null, pinnedAddrs.map(a => ({ address: a, family: net.isIPv6(a) ? 6 : 4 })));
          }
          const addr = pinnedAddrs[0];
          return callback(null, addr, net.isIPv6(addr) ? 6 : 4);
        }
      : undefined;

    const activeHeaders = reqHeaders
      ? { ...reqHeaders }
      : stripCrossOriginSensitiveHeaders(this.headers, this._headersOrigin, targetUrl);
    const probeHeaders = {
      'User-Agent': this.userAgent,
      'Accept': '*/*',
      'Range': 'bytes=0-0',
      'Connection': 'keep-alive',
      ...activeHeaders
    };
    if (!probeHeaders.Referer && !probeHeaders.referer) {
      try { const p = new URL(targetUrl); probeHeaders['Referer'] = `${p.protocol}//${p.host}/`; } catch (_) {}
    }
    if (!probeHeaders.Origin && !probeHeaders.origin) {
      try { const p = new URL(targetUrl); probeHeaders['Origin'] = `${p.protocol}//${p.host}`; } catch (_) {}
    }

    return new Promise((resolve, reject) => {
      const req = transport.request(targetUrl, {
        method: 'GET',
        agent: isHttps ? sharedHttpsAgent : sharedHttpAgent,
        headers: probeHeaders,
        signal,
        timeout: 15000,
        rejectUnauthorized: !this.allowInsecureTls,
        ...(pinnedLookup ? { lookup: pinnedLookup } : {})
      }, (res) => {
        const code = res.statusCode || 0;
        if ([301, 302, 303, 307, 308].includes(code) && res.headers.location) {
          res.resume();
          const nextUrl = new URL(res.headers.location, targetUrl).toString();
          const curOrigin = safeUrlOrigin(targetUrl);
          const nextOrigin = safeUrlOrigin(nextUrl);
          const nextHeaders = stripCrossOriginSensitiveHeaders(activeHeaders, curOrigin, nextUrl);
          const setCookie = res.headers['set-cookie'];
          if (curOrigin && curOrigin === nextOrigin && setCookie && Array.isArray(setCookie)) {
            const newCookies = setCookie.map(c => c.split(';')[0]).join('; ');
            const prevKey = Object.keys(nextHeaders).find(k => k.toLowerCase() === 'cookie') || 'Cookie';
            nextHeaders[prevKey] = nextHeaders[prevKey] ? `${nextHeaders[prevKey]}; ${newCookies}` : newCookies;
          }
          this._probeUrl(nextUrl, redirectCount + 1, nextHeaders, 0, epoch, signal).then(resolve).catch(reject);
          return;
        }

        const contentType = (res.headers['content-type'] || '').toLowerCase();
        const isHtml = contentType.includes('text/html');
        if (code === 200 && isHtml && redirectCount < 8) {
          let bodyBuf = '';
          res.on('data', chunk => {
            if (bodyBuf.length < 65536) bodyBuf += chunk.toString();
          });
          res.on('end', () => {
            let nextTargetUrl = '';

            // A) Google Drive virus warning confirmation
            if (/drive\.(?:usercontent\.)?google\.com/i.test(targetUrl)) {
              const linkMatch = /href="([^"]*(?:confirm=[a-zA-Z0-9_-]+|uuid=[a-zA-Z0-9_-]+)[^"]*)"/i.exec(bodyBuf) ||
                                /action="([^"]+)"/i.exec(bodyBuf);
              if (linkMatch) {
                let rawLink = linkMatch[1].replace(/&amp;/g, '&');
                if (rawLink.startsWith('/')) {
                  const u = new URL(targetUrl);
                  nextTargetUrl = `${u.protocol}//${u.host}${rawLink}`;
                } else if (/^https?:\/\//i.test(rawLink)) {
                  nextTargetUrl = rawLink;
                }
                const idM = /name="id"\s+value="([^"]+)"/i.exec(bodyBuf);
                const exportM = /name="export"\s+value="([^"]+)"/i.exec(bodyBuf);
                const confirmM = /name="confirm"\s+value="([^"]+)"/i.exec(bodyBuf);
                const uuidM = /name="uuid"\s+value="([^"]+)"/i.exec(bodyBuf);
                if (idM && confirmM) {
                  const u = new URL(nextTargetUrl || 'https://drive.usercontent.google.com/download');
                  u.searchParams.set('id', idM[1]);
                  u.searchParams.set('export', exportM ? exportM[1] : 'download');
                  u.searchParams.set('confirm', confirmM[1]);
                  if (uuidM) u.searchParams.set('uuid', uuidM[1]);
                  nextTargetUrl = u.toString();
                }
              }
            }

            // B) Universal HTML Landing Page File Link Extractor (Meta refresh or Direct Download button)
            if (!nextTargetUrl) {
              const metaRefresh = /<meta[^>]+http-equiv=["']?refresh["']?[^>]+content=["']?[^;]+;\s*url=([^"'>\s]+)["']?/i.exec(bodyBuf);
              if (metaRefresh && /^https?:\/\//i.test(metaRefresh[1])) {
                nextTargetUrl = metaRefresh[1];
              }
            }
            if (!nextTargetUrl) {
              const buttonMatch = /id=["']downloadButton["'][^>]*href=["']([^"']+)["']/i.exec(bodyBuf) ||
                                  /class=["'][^"']*(?:btn-download|download-btn|download_button)[^"']*["'][^>]*href=["']([^"']+)["']/i.exec(bodyBuf) ||
                                  /href=["'](https?:\/\/[^"']+\.(?:zip|rar|7z|bin|iso|exe|msi|dmg|pkg|apk|pdf|docx|xlsx|tar|gz|ubi|ipsw|mp4|mkv|webm)(?:\?[^"']*)?)["']/i.exec(bodyBuf);
              if (buttonMatch && /^https?:\/\//i.test(buttonMatch[1])) {
                nextTargetUrl = buttonMatch[1];
              }
            }

            if (nextTargetUrl) {
              const curOrigin = safeUrlOrigin(targetUrl);
              const nextOrigin = safeUrlOrigin(nextTargetUrl);
              const nextHeaders = stripCrossOriginSensitiveHeaders(activeHeaders, curOrigin, nextTargetUrl);
              const setCookie = res.headers['set-cookie'];
              if (curOrigin && curOrigin === nextOrigin && setCookie && Array.isArray(setCookie)) {
                const newCookies = setCookie.map(c => c.split(';')[0]).join('; ');
                const prevKey = Object.keys(nextHeaders).find(k => k.toLowerCase() === 'cookie') || 'Cookie';
                nextHeaders[prevKey] = nextHeaders[prevKey] ? `${nextHeaders[prevKey]}; ${newCookies}` : newCookies;
              }
              this._probeUrl(nextTargetUrl, redirectCount + 1, nextHeaders, 0, epoch, signal).then(resolve).catch(reject);
              return;
            }

            this.headers = activeHeaders;
            this._headersOrigin = safeUrlOrigin(targetUrl);
            resolve({
              finalUrl: targetUrl,
              totalBytes: 0,
              acceptRanges: false,
              etag: res.headers['etag'] || '',
              lastModified: res.headers['last-modified'] || '',
              mimeType: contentType,
              serverHeader: res.headers['server'] || 'Web',
              fileName: ''
            });
          });
          return;
        }

        if ((code === 429 || code === 503) && rateRetryCount < 3) {
          const waitMs = retryDelay(res.headers['retry-after'], 500 * (rateRetryCount + 1));
          this.retryEvents = (this.retryEvents || 0) + 1;
          res.resume();
          this._recordOriginCooldown(targetUrl, Date.now() + waitMs);
          this._sleepForProbe(waitMs).then((ok) => {
            if (!ok || epoch !== this._runEpoch || this.status === 'canceled') {
              return reject(new Error('Probe aborted'));
            }
            return this._probeUrl(targetUrl, redirectCount, activeHeaders, rateRetryCount + 1, epoch, signal).then(resolve, reject);
          });
          return;
        }

        if (code < 200 || code >= 400) {
          res.resume();
          reject(new Error(`HTTP Error ${code} (${res.statusMessage || 'Failed'})`));
          return;
        }

        let totalBytes = 0;
        let acceptRanges = false;
        const contentRange = res.headers['content-range'];
        if (code === 206 && contentRange) {
          acceptRanges = true;
          const match = /\/(\d+)$/.exec(contentRange);
          if (match) totalBytes = parseInt(match[1], 10);
        } else if (res.headers['content-length']) {
          totalBytes = parseInt(res.headers['content-length'], 10);
          acceptRanges = (res.headers['accept-ranges'] || '').toLowerCase() === 'bytes';
        }

        const cd = res.headers['content-disposition'] || '';
        let fileName = '';
        const fnStar = /filename\*=(?:UTF-8|utf-8|ISO-8859-1|US-ASCII)?''"?([^";\r\n]+)"?/i.exec(cd);
        const fnPlain = /filename="?([^";\r\n]+)"?/i.exec(cd);
        if (fnStar) {
          try { fileName = decodeURIComponent(fnStar[1]); } catch { fileName = fnStar[1]; }
        } else if (fnPlain) {
          let rawPlain = fnPlain[1].trim();
          if (/[\x80-\xFF]/.test(rawPlain) && !/[^\x00-\xFF]/.test(rawPlain)) {
            try {
              rawPlain = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.from(rawPlain, 'latin1'));
            } catch {}
          }
          fileName = rawPlain;
        }
        fileName = decodeRfc2047(fileName).replace(/^["']|["']$/g, '').trim();

        // Zero-RTT Warm Socket Reuse: for 1-byte HTTP 206 probe, drain 1 byte so Keep-Alive Agent parks the warm TLS socket in LIFO pool for Worker #0
        if (code === 206) {
          try { res.resume(); } catch {}
        } else {
          try { res.destroy(); } catch {}
          try { req.destroy(); } catch {}
        }

        this.headers = activeHeaders;
        this._headersOrigin = safeUrlOrigin(targetUrl);
        const resolvedMime = res.headers['content-type'] || 'application/octet-stream';
        let resolvedFn = this._sanitizeFileName(fileName);
        if (!resolvedFn || isGenericFileName(resolvedFn)) {
          const urlFn = extractUrlFileName(targetUrl);
          if (urlFn && !isGenericFileName(urlFn)) resolvedFn = urlFn;
          else if (!resolvedFn && urlFn) resolvedFn = urlFn;
        }
        if (resolvedFn && !hasRealFileExt(resolvedFn)) {
          const mExt = mimeToExt(resolvedMime);
          if (mExt) resolvedFn = this._sanitizeFileName(`${resolvedFn}${mExt}`);
        }
        resolve({
          finalUrl: targetUrl,
          totalBytes: Number.isFinite(totalBytes) ? totalBytes : 0,
          acceptRanges,
          etag: res.headers['etag'] || '',
          lastModified: res.headers['last-modified'] || '',
          mimeType: resolvedMime,
          serverHeader: res.headers['server'] || res.headers['via'] || 'CDN',
          fileName: resolvedFn
        });
      });

      req.on('error', reject);
      req.on('timeout', () => {
        req.destroy(new Error('Probe connection timed out'));
      });
      req.end();
    });
  }

  async _resolveCdnPool(targetUrl) {
    try {
      const parsed = new URL(targetUrl);
      const cleanHost = parsed.hostname.replace(/^\[|\]$/g, '');
      if (netIsIp(cleanHost) || cleanHost.toLowerCase() === 'localhost') {
        this.cdnIps = [cleanHost];
        return;
      }
      const port = Number(parsed.port) || (parsed.protocol === 'https:' ? 443 : 80);
      const restrictPrivate = Boolean(this.enforceSafeUrl || this._rootIsPublic);
      const cacheKey = `${parsed.hostname}:${port}`;
      const cached = DNS_POOL_CACHE.get(cacheKey);
      if (cached && cached.expiresAt > Date.now() && cached.ips.length > 0) {
        const filtered = cached.ips.filter((ip) => !restrictPrivate || !isPrivateIpAddress(ip));
        if (filtered.length > 0 || restrictPrivate) {
          this.cdnIps = filtered;
          return;
        }
      }

      const unique = new Set();
      try {
        const all = await dns.lookup(parsed.hostname, { all: true });
        if (Array.isArray(all)) for (const entry of all) if (entry && entry.address) unique.add(entry.address);
      } catch {}
      if (unique.size === 0) {
        try {
          const ips4 = await dns.resolve4(parsed.hostname);
          if (Array.isArray(ips4)) for (const ip of ips4) unique.add(ip);
        } catch {}
      }

      let pool = Array.from(unique).filter((ip) => !restrictPrivate || !isPrivateIpAddress(ip));
      if (pool.length === 0) {
        pool = restrictPrivate ? [] : [parsed.hostname];
      }
      if (pool.length > 1) {
        const probeTargets = pool.slice(0, 8);
        const latResults = await Promise.all(probeTargets.map(async (ip) => ({
          ip,
          rtt: await probeTcpLatency(ip, port, 350)
        })));
        latResults.sort((a, b) => a.rtt - b.rtt);
        const sortedSet = new Set(latResults.map(r => r.ip));
        pool = [...latResults.map(r => r.ip), ...pool.filter(ip => !sortedSet.has(ip))];
      }

      if (pool.length > 0) {
        if (DNS_POOL_CACHE.size >= 200) {
          const firstKey = DNS_POOL_CACHE.keys().next().value;
          if (firstKey !== undefined) DNS_POOL_CACHE.delete(firstKey);
        }
        DNS_POOL_CACHE.set(cacheKey, { ips: pool.slice(), expiresAt: Date.now() + DNS_POOL_TTL_MS });
      }
      this.cdnIps = pool;
    } catch {
      try {
        const parsed = new URL(targetUrl);
        this.cdnIps = [parsed.hostname];
      } catch {
        this.cdnIps = [];
      }
    }
  }

  _pickHealthyIp(seg, excludeIp = '') {
    const pool = this.cdnIps;
    if (!pool || pool.length === 0) return '';
    const now = Date.now();
    const healthy = [];
    for (const ip of pool) {
      if (now >= (this._badIps.get(ip) || 0)) healthy.push(ip);
    }
    const candidates = healthy.length > 0 ? healthy : pool;
    const filtered = (excludeIp && candidates.length > 1)
      ? candidates.filter(ip => ip !== excludeIp)
      : candidates;
    if (filtered.length === 1) return filtered[0];

    // Epsilon-greedy (85% fastest EWMA IP, 15% explore other PoPs)
    const explore = ((seg.id + (seg.retries || 0)) % 7) === 0;
    if (!explore && this._ipStats.size > 0) {
      let bestIp = null;
      let bestScore = -1;
      for (const ip of filtered) {
        const st = this._ipStats.get(ip);
        if (!st) return ip; // Optimistically probe unmeasured IP first
        if (st.ewmaBps > bestScore) {
          bestScore = st.ewmaBps;
          bestIp = ip;
        }
      }
      if (bestIp && bestScore > 0) return bestIp;
    }
    const startIdx = (seg.id + (seg.retries || 0)) % filtered.length;
    return filtered[startIdx];
  }

  _initializeSegments() {
    this.segments = [];
    this.downloadedBytes = 0;

    if (!this.acceptRanges || this.totalBytes <= 0) {
      this.effectiveMaxConnections = 1;
      this._targetMaxConnections = 1;
      this.segments.push({
        id: 0,
        start: 0,
        current: 0,
        committed: 0,
        end: this.totalBytes > 0 ? this.totalBytes - 1 : -1,
        status: 'pending',
        speedBps: 0,
        ip: '',
        retries: 0,
        bytesInWindow: 0
      });
      return;
    }

    // Smart Auto-Scaling (parity JS ↔ Go ↔ Android):
    // Soft-cap tiny/medium objects to avoid TLS/429 tax; Extreme still gets FULL 128 on large files.
    //   <256KB → 1 | <2MB → ≤16 | <16MB → ≤32 | ≥16MB → full maxConnections (128 Extreme / 64 Hyper)
    let smartCap = this.maxConnections;
    if (this.totalBytes < 256 * 1024) {
      smartCap = 1;
    } else if (this.totalBytes < 2 * 1024 * 1024) {
      smartCap = Math.min(this.maxConnections, 16);
    } else if (this.totalBytes < 16 * 1024 * 1024) {
      smartCap = Math.min(this.maxConnections, 32);
    }
    this._targetMaxConnections = Math.max(1, smartCap);
    this.effectiveMaxConnections = this._targetMaxConnections;

    // For googlevideo.com, slice into bounded range chunks (2MB..8MB) to bypass YouTube per-connection throttling without segment bloat
    const isGoogleVideo = this.finalUrl.includes('googlevideo.com');
    if (isGoogleVideo && this.totalBytes > 2 * 1024 * 1024) {
      const microSize = Math.max(2 * 1024 * 1024, Math.min(8 * 1024 * 1024, Math.ceil(this.totalBytes / 1024)));
      const numChunks = Math.ceil(this.totalBytes / microSize);
      this._firstPendingIdx = 0;
      for (let i = 0; i < numChunks; i++) {
        const start = i * microSize;
        const end = Math.min(this.totalBytes - 1, (i + 1) * microSize - 1);
        this.segments.push({
          id: i,
          start,
          current: start,
          committed: start,
          end,
          status: 'pending',
          speedBps: 0,
          ip: '',
          retries: 0,
          bytesInWindow: 0
        });
      }
      return;
    }

    this._firstPendingIdx = 0;
    // Option 1 Bounded Keep-Alive Work-Queue:
    // Extreme Full-Max opens the frontier earlier (>=4MB) so 128 workers have work immediately.
    const boundedFloor = this._isExtremeFullMax() ? (4 * 1024 * 1024) : (16 * 1024 * 1024);
    if (this.totalBytes >= boundedFloor && this._targetMaxConnections > 1) {
      const targetCap = this._targetMaxConnections || this.maxConnections;
      const fair = Math.floor(this.totalBytes / (targetCap * 4));
      // Extreme Full-Max: smaller chunks so >= targetCap parallel pieces stay available immediately
      const extreme = this._isExtremeFullMax();
      const minB = extreme
        ? (this.totalBytes >= 256 * 1024 * 1024
          ? (512 * 1024)
          : (this.totalBytes >= 32 * 1024 * 1024 ? (256 * 1024) : (64 * 1024)))
        : (this.totalBytes >= 256 * 1024 * 1024 ? (2 * 1024 * 1024) : (1024 * 1024));
      const maxB = extreme
        ? (this.totalBytes >= 1024 * 1024 * 1024 ? (4 * 1024 * 1024) : (2 * 1024 * 1024))
        : (this.totalBytes >= 1024 * 1024 * 1024 ? (8 * 1024 * 1024) : (4 * 1024 * 1024));
      const rawChunk = Math.max(minB, Math.min(maxB, fair));
      const minPieces = extreme ? Math.max(targetCap * 2, 256) : 256;
      let boundedChunk = Math.max(rawChunk, Math.ceil(this.totalBytes / minPieces));
      if (extreme) {
        // Cap piece size so we can open >= targetCap parallel sockets whenever the file is large enough.
        const maxPieceForFullCap = Math.max(64 * 1024, Math.floor(this.totalBytes / targetCap));
        boundedChunk = Math.max(64 * 1024, Math.min(boundedChunk, maxPieceForFullCap));
      }
      const numChunks = Math.max(1, Math.ceil(this.totalBytes / boundedChunk));
      for (let i = 0; i < numChunks; i++) {
        const start = i * boundedChunk;
        const end = Math.min(this.totalBytes - 1, (i + 1) * boundedChunk - 1);
        this.segments.push({
          id: i,
          start,
          current: start,
          committed: start,
          end,
          status: 'pending',
          speedBps: 0,
          ip: '',
          retries: 0,
          bytesInWindow: 0
        });
      }
      return;
    }

    let splitMin = this._minSplitSize;
    if (this._isExtremeFullMax()) {
      // Pack as many pieces as maxConnections allows (floor 64KB) so Extreme saturates immediately.
      const targetCap = this._targetMaxConnections || this.maxConnections;
      splitMin = Math.max(64 * 1024, Math.floor(this.totalBytes / Math.max(1, targetCap)));
      splitMin = Math.min(splitMin, 256 * 1024);
    } else if (this.totalBytes < 4 * 1024 * 1024) {
      splitMin = 128 * 1024;
    } else if (this.totalBytes < 16 * 1024 * 1024) {
      splitMin = 256 * 1024;
    }
    const count = Math.min(
      this._targetMaxConnections || this.maxConnections,
      Math.max(1, Math.floor(this.totalBytes / splitMin))
    );
    const chunkSize = Math.floor(this.totalBytes / count);

    for (let i = 0; i < count; i++) {
      const start = i * chunkSize;
      const end = (i === count - 1) ? (this.totalBytes - 1) : ((i + 1) * chunkSize - 1);
      this.segments.push({
        id: i,
        start,
        current: start,
        committed: start,
        end,
        status: 'pending',
        speedBps: 0,
        ip: '',
        retries: 0,
        bytesInWindow: 0
      });
    }
  }

  async _openAndPreallocateTargetFile(truncateExisting = false, epoch = this._runEpoch) {
    const prev = this.fileHandle;
    this.fileHandle = null;
    if (prev) {
      try { await prev.close(); } catch {}
    }
    if (epoch !== this._runEpoch) return false;

    const exists = fs.existsSync(this.filePath);
    const shouldCreateFresh = !exists || truncateExisting;
    const fh = await fsp.open(this.filePath, shouldCreateFresh ? 'w+' : 'r+');
    if (epoch !== this._runEpoch) {
      try { await fh.close(); } catch {}
      return false;
    }

    if (shouldCreateFresh && this.totalBytes > 0) {
      // Only spawn fsutil sparse on large files (>= 32MB); skips 50-250ms process tax on small/medium files
      if (process.platform === 'win32' && this.totalBytes >= 32 * 1024 * 1024) {
        await new Promise((resolve) => {
          const t = setTimeout(resolve, 250);
          try {
            execFile('fsutil', ['sparse', 'setflag', this.filePath], () => {
              clearTimeout(t);
              resolve();
            });
          } catch {
            clearTimeout(t);
            resolve();
          }
        });
      }
      if (epoch !== this._runEpoch) {
        try { await fh.close(); } catch {}
        return false;
      }
      try {
        await fh.truncate(this.totalBytes);
      } catch {}
    }
    if (epoch !== this._runEpoch) {
      try { await fh.close(); } catch {}
      return false;
    }
    this.fileHandle = fh;
    return true;
  }

  _autoStartConnections(url) {
    if (!this.autoMax || this._nativeLimitBps > 0) return 4;
    return Math.max(4, Math.min(32, this.originProfiles?.get(url) || 4));
  }

  _noteAutoCongestion() {
    if (!this.autoMax || this._autoCongested) return;
    this._autoCongested = true;
    this.originProfiles?.forget(this.finalUrl || this.url);
  }

  _startPacedWaveAdmission() {
    if (this._waveTimer) {
      clearInterval(this._waveTimer);
      this._waveTimer = null;
    }
    const targetCap = this._targetMaxConnections || this.maxConnections;
    if (this.autoMax) {
      this._admittedConnections = targetCap;
      const start = this.acceptRanges && this.totalBytes >= 16 * 1024 * 1024 ? this._autoStartConnections(this.finalUrl) : 4;
      this.effectiveMaxConnections = Math.min(targetCap, start);
      this.connectionReason = !this.acceptRanges ? 'single-stream' : start > 4 ? 'known-origin' : 'measuring';
      this._autoSample = null;
      return;
    }
    // Extreme Full-Max: admit ALL sockets immediately so peakActiveWorkers == maxConnections
    if (!this.acceptRanges || targetCap <= 16 || this._isExtremeFullMax()) {
      this._admittedConnections = targetCap;
      return;
    }
    this._admittedConnections = 16;
    this._waveTimer = setInterval(() => {
      if (this.status !== 'downloading') {
        clearInterval(this._waveTimer);
        this._waveTimer = null;
        return;
      }
      const cap = this._targetMaxConnections || this.maxConnections;
      this._admittedConnections = Math.min(cap, (this._admittedConnections || 16) + 16);
      this._scheduleWorkers();
      if (this._admittedConnections >= cap) {
        clearInterval(this._waveTimer);
        this._waveTimer = null;
      }
    }, 50);
    this._waveTimer.unref?.();
  }

  _scheduleWorkers() {
    if (this.status !== 'downloading') return;

    const now = Date.now();
    const cooldownUntil = Math.max(this._rateLimitUntil, this.getOriginCooldown?.(this.finalUrl || this.url) || 0);
    if (now < cooldownUntil) {
      if (!this._rateLimitTimer) {
        this._rateLimitTimer = setTimeout(() => {
          this._rateLimitTimer = null;
          if (this.status === 'downloading') this._scheduleWorkers();
        }, Math.max(50, cooldownUntil - now));
      }
      return;
    }

    const rawLimit = this.effectiveMaxConnections || this.maxConnections;
    const connLimit = Math.max(1, Math.min(rawLimit, this.connectionBudget, this._admittedConnections || rawLimit));
    let spawnedThisWave = 0;
    const waveBatch = this._isExtremeFullMax() ? 128 : 32;
    let hasMorePending = false;

    for (const seg of this.segments) {
      if (seg.status === 'pending') {
        if (this.activeWorkers.size < connLimit && spawnedThisWave < waveBatch) {
          this._spawnWorker(seg);
          spawnedThisWave++;
        } else if (this.activeWorkers.size < connLimit) {
          hasMorePending = true;
        }
      }
    }

    if (hasMorePending && this.status === 'downloading') {
      setTimeout(() => {
        if (this.status === 'downloading') this._scheduleWorkers();
      }, 15).unref?.();
    }

    while (!hasMorePending && this.acceptRanges && this.activeWorkers.size < connLimit) {
      const stolenSeg = this._tryStealFromLargestSegment();
      if (!stolenSeg) break;
      this._spawnWorker(stolenSeg);
    }

    this._checkCompletion();
  }

  _compactCompletedSegments() {
    if (!Array.isArray(this.segments) || this.segments.length < 64) return;
    const sorted = this.segments.slice().sort((a, b) => a.start - b.start);
    const compacted = [];
    for (const seg of sorted) {
      const prev = compacted[compacted.length - 1];
      if (prev && prev.status === 'completed' && seg.status === 'completed' &&
          !this.activeWorkers.has(prev.id) && !this.activeWorkers.has(seg.id) &&
          (prev.end + 1 === seg.start)) {
        prev.end = seg.end;
        prev.current = Math.max(prev.current, seg.current);
        prev.committed = Math.max(prev.committed || prev.current, seg.committed || seg.current);
      } else {
        compacted.push(seg);
      }
    }
    if (compacted.length < this.segments.length) {
      this.segments = compacted;
    }
  }

  _tryStealFromLargestSegment() {
    const remainingTotal = this.totalBytes > 0 ? Math.max(0, this.totalBytes - this.downloadedBytes) : 0;
    const inTailZone = this.totalBytes > 0 && (this.downloadedBytes / this.totalBytes) >= 0.85 && remainingTotal <= 32 * 1024 * 1024;
    const isFinalPhase = this.totalBytes > 0 && (this.downloadedBytes / this.totalBytes) >= 0.92 && remainingTotal <= 16 * 1024 * 1024;
    const isEndSprint = this.totalBytes > 0 && (this.downloadedBytes / this.totalBytes) >= 0.98 && remainingTotal <= 4 * 1024 * 1024;
    const isHugeFile = this.totalBytes > 2 * 1024 * 1024 * 1024;
    if (this.segments.length >= 1024) {
      this._compactCompletedSegments();
      if (this.segments.length >= 1024) return null;
    }
    const minSplit = isEndSprint
      ? (64 * 1024)
      : (isHugeFile
        ? (isFinalPhase ? (256 * 1024) : (inTailZone ? (1024 * 1024) : (2 * 1024 * 1024)))
        : (isFinalPhase ? (128 * 1024) : (inTailZone ? (256 * 1024) : this._minSplitSize)));

    let largest = null;
    let maxRemaining = 0;
    let maxScore = -1;
    const minEtaToSteal = inTailZone ? 0.25 : 0.45;

    for (const seg of this.segments) {
      if (seg.status === 'downloading' && seg.end > seg.current) {
        const remaining = seg.end - seg.current + 1;
        if (remaining < minSplit * 2) continue;
        // Skip fast warm sockets that will finish naturally within <450ms (250ms in tail sprint)
        const effSpeed = (seg.speedBps && seg.speedBps > 0) ? Math.max(32 * 1024, seg.speedBps) : (512 * 1024);
        const etaSec = remaining / effSpeed;
        if (seg.speedBps && seg.speedBps > 0 && etaSec < minEtaToSteal) continue;
        const score = inTailZone ? etaSec : remaining;
        if (score > maxScore) {
          maxScore = score;
          maxRemaining = remaining;
          largest = seg;
        }
      }
    }

    if (!largest || maxRemaining < minSplit * 2) {
      return null;
    }

    const half = Math.floor(maxRemaining / 2);
    const newStart = largest.current + half;
    const oldEnd = largest.end;

    largest.end = newStart - 1;

    this._nextSegId = Math.max(this._nextSegId || 0, this.segments.length) + 1;
    const newSeg = {
      id: this._nextSegId,
      start: newStart,
      current: newStart,
      committed: newStart,
      end: oldEnd,
      status: 'pending',
      speedBps: 0,
      ip: '',
      retries: 0,
      bytesInWindow: 0
    };

    this.segments.push(newSeg);
    this.stealCount++;
    return newSeg;
  }

  _validate206ContentRange(contentRangeHeader, expectedStart, expectedEnd) {
    const raw = String(contentRangeHeader || '').trim();
    const m = /^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i.exec(raw);
    if (!m) return false;
    const actualStart = parseInt(m[1], 10);
    const actualEnd = parseInt(m[2], 10);
    if (!Number.isFinite(actualStart) || !Number.isFinite(actualEnd)) return false;
    if (actualStart !== expectedStart || actualEnd < actualStart) return false;
    if (typeof expectedEnd === 'number' && expectedEnd >= expectedStart && actualEnd !== expectedEnd) {
      return false;
    }
    const expectedTotal = this.probeTotalBytes > 0 ? this.probeTotalBytes : this.totalBytes;
    if (m[3] !== '*' && expectedTotal > 0) {
      const reportedTotal = parseInt(m[3], 10);
      if (reportedTotal !== expectedTotal) return false;
    }
    return true;
  }

  _buildRequestOptions(seg, targetIp, rangeStart) {
    const parsed = new URL(this.finalUrl);
    const isHttps = parsed.protocol === 'https:';
    const safeHeaders = stripCrossOriginSensitiveHeaders(this.headers, this._headersOrigin, this.finalUrl);
    const headers = {
      'User-Agent': this.userAgent,
      'Accept': '*/*',
      'Host': parsed.host,
      'Connection': 'keep-alive',
      ...safeHeaders
    };
    if (!headers.Referer && !headers.referer) {
      try { headers['Referer'] = `${parsed.protocol}//${parsed.host}/`; } catch (_) {}
    }
    if (!headers.Origin && !headers.origin) {
      try { headers['Origin'] = `${parsed.protocol}//${parsed.host}`; } catch (_) {}
    }
    if (this.acceptRanges && seg.end >= rangeStart) {
      headers['Range'] = `bytes=${rangeStart}-${seg.end}`;
      const strongEtag = this.etag && !/^W\//i.test(String(this.etag).trim()) ? String(this.etag).trim() : '';
      if (strongEtag) {
        headers['If-Range'] = strongEtag;
      } else if (this.lastModified) {
        headers['If-Range'] = String(this.lastModified).trim();
      }
    }
    return {
      isHttps,
      transport: isHttps ? https : http,
      reqOptions: {
        protocol: parsed.protocol,
        hostname: netIsIp(targetIp) ? targetIp : parsed.hostname,
        port: parsed.port || (isHttps ? 443 : 80),
        path: parsed.pathname + parsed.search,
        method: 'GET',
        agent: isHttps ? sharedHttpsAgent : sharedHttpAgent,
        headers,
        servername: parsed.hostname,
        rejectUnauthorized: !this.allowInsecureTls,
        highWaterMark: this._writeBufferSize
      }
    };
  }

  async _writeVectorAtOffset(buffers, totalBytes, offsetToWrite) {
    let idx = 0;
    let writtenTotal = 0;
    while (writtenTotal < totalBytes) {
      const slice = idx === 0 ? buffers : buffers.slice(idx);
      const { bytesWritten } = await this.fileHandle.writev(slice, offsetToWrite + writtenTotal);
      if (!bytesWritten || bytesWritten <= 0) {
        throw new Error('Zero-byte scatter writev stalled');
      }
      writtenTotal += bytesWritten;
      let rem = bytesWritten;
      while (idx < buffers.length && rem > 0) {
        if (rem >= buffers[idx].length) {
          rem -= buffers[idx].length;
          idx++;
        } else {
          buffers[idx] = buffers[idx].subarray(rem);
          rem = 0;
        }
      }
    }
  }

  _consumeSegmentStream(seg, req, res, initialChain = Promise.resolve(), initialChunk = null, wireEnd = seg.end) {
    let writeBuffers = [];
    let bufferedBytes = 0;
    let pendingWriteBytes = 0;
    let writeOffset = seg.current;
    let writeChain = initialChain || Promise.resolve();
    let finalized = false;
    let workerSettled = false;
    let pausedForDisk = false;
    const diskWriteError = { err: null };

    const maybeResumeDisk = () => {
      if (pausedForDisk && res && !res.destroyed &&
          pendingWriteBytes <= (this._maxWorkerPendingWriteBytes >> 1) &&
          this._globalPendingWriteBytes <= (this._maxGlobalPendingWriteBytes >> 1)) {
        pausedForDisk = false;
        res.resume();
      }
    };

    const flushBuffer = () => {
      if (bufferedBytes === 0 || !this.fileHandle || diskWriteError.err) return writeChain;
      const bufs = writeBuffers;
      const offsetToWrite = writeOffset;
      const lenToWrite = bufferedBytes;

      writeBuffers = [];
      bufferedBytes = 0;
      writeOffset += lenToWrite;
      pendingWriteBytes += lenToWrite;
      this._globalPendingWriteBytes += lenToWrite;

      writeChain = writeChain.then(async () => {
        const writeStart = Date.now();
        try {
          if (diskWriteError.err) return;
          if (this.fileHandle && (this.status === 'downloading' || this.status === 'paused')) {
            await this._writeVectorAtOffset(bufs, lenToWrite, offsetToWrite);
            const flushedEnd = offsetToWrite + lenToWrite;
            if (typeof seg.committed !== 'number' || flushedEnd > seg.committed) {
              seg.committed = flushedEnd;
            }
            const writeMs = Date.now() - writeStart;
            this.diskWriteLatencyMs = writeMs;
            this._ewmaWriteMs = this._ewmaWriteMs ? (this._ewmaWriteMs * 0.8 + writeMs * 0.2) : writeMs;
          }
        } catch (err) {
          diskWriteError.err = err;
          if (this.status === 'downloading') {
            this.status = 'error';
            this.error = `Lỗi ghi ổ đĩa tại byte ${offsetToWrite}: ${err.message}`;
            this._abortAllWorkers().then(() => this._cleanupHandles());
            this.emit('update', this.toJSON());
          }
        } finally {
          pendingWriteBytes = Math.max(0, pendingWriteBytes - lenToWrite);
          this._globalPendingWriteBytes = Math.max(0, this._globalPendingWriteBytes - lenToWrite);
          maybeResumeDisk();
          if (this._globalPendingWriteBytes <= (this._maxGlobalPendingWriteBytes >> 1)) {
            for (const w of this.activeWorkers.values()) {
              if (w !== workerEntry && w.maybeResumeDisk) w.maybeResumeDisk();
            }
          }
        }
      });
      return writeChain;
    };

    const noopErr = () => {};
    let detached = false;
    const detachListeners = () => {
      if (detached) return;
      detached = true;
      try {
        if (res) {
          res.removeListener('data', onChunk);
          res.removeListener('end', onEnd);
          res.removeListener('error', settleFailure);
          res.once('error', noopErr);
        }
        if (req) {
          req.removeListener('error', settleFailure);
          req.once('error', noopErr);
        }
      } catch {}
    };

    const workerEntry = {
      req,
      flushBuffer,
      getWriteChain: () => writeChain,
      isDiskPaused: () => pausedForDisk,
      maybeResumeDisk,
      abortSilently: () => {
        if (finalized || workerSettled) return writeChain;
        finalized = true;
        workerSettled = true;
        detachListeners();
        try { if (res && !res.destroyed) res.destroy(); } catch {}
        try { if (req && !req.destroyed) req.destroy(); } catch {}
        return flushBuffer();
      }
    };
    this.activeWorkers.set(seg.id, workerEntry);

    const settleFailure = (err) => {
      if (workerSettled || finalized) return;
      workerSettled = true;
      detachListeners();
      if (this.activeWorkers.get(seg.id) !== workerEntry) return;
      flushBuffer().then(() => {
        if (this.activeWorkers.get(seg.id) === workerEntry) {
          this._handleWorkerFailure(seg, err);
        }
      });
    };

    const onChunk = (chunk) => {
      if (this.status !== 'downloading' || finalized || workerSettled) {
        detachListeners();
        if (res && !res.destroyed) res.destroy();
        return;
      }

      let usableLen = chunk.length;
      if (seg.end >= 0) {
        const remainingAllowed = seg.end - seg.current + 1;
        if (remainingAllowed <= 0) {
          finalized = true;
          detachListeners();
          if (res && !res.destroyed) res.destroy();
          this._completeSegment(seg, flushBuffer, workerEntry);
          return;
        }
        if (usableLen > remainingAllowed) {
          usableLen = remainingAllowed;
        }
      }

      const slice = usableLen === chunk.length ? chunk : chunk.subarray(0, usableLen);
      writeBuffers.push(slice);
      bufferedBytes += usableLen;

      seg.current += usableLen;
      if (usableLen > 0) {
        seg.retries = 0; // Forward progress clears transient failure streak
      }
      seg.bytesInWindow += usableLen;
      seg.lastDataTime = Date.now();
      this.downloadedBytes += usableLen;

      if (bufferedBytes >= this._writeBufferSize) {
        flushBuffer();
        if (this.fileHandle && res && !res.destroyed &&
            (pendingWriteBytes >= this._maxWorkerPendingWriteBytes ||
             this._globalPendingWriteBytes >= this._maxGlobalPendingWriteBytes)) {
          pausedForDisk = true;
          res.pause();
        }
      }

      if (seg.end >= 0 && seg.current > seg.end) {
        finalized = true;
        detachListeners();
        const shortenedBySteal = wireEnd < 0 || seg.end < wireEnd;
        if (usableLen < chunk.length || shortenedBySteal) {
          if (res && !res.destroyed) res.destroy();
        } else {
          try { if (res && !res.destroyed) res.resume(); } catch {}
        }
        this._completeSegment(seg, flushBuffer, workerEntry);
      }
    };

    const onEnd = () => {
      detachListeners();
      if (finalized || workerSettled || this.status !== 'downloading') return;
      if (seg.end < 0 || seg.current > seg.end) {
        finalized = true;
        this._completeSegment(seg, flushBuffer, workerEntry);
      } else {
        settleFailure(new Error('Stream ended prematurely'));
      }
    };

    if (initialChunk && initialChunk.length > 0) {
      onChunk(initialChunk);
      if (finalized) return workerEntry;
    }

    res.on('data', onChunk);
    res.on('end', onEnd);
    res.on('error', settleFailure);
    req.on('error', settleFailure);
    return workerEntry;
  }

  _spawnWorker(seg) {
    if (this.status !== 'downloading') return;
    if (seg.end >= 0 && seg.current > seg.end) {
      seg.status = 'completed';
      seg.speedBps = 0;
      return;
    }

    seg.status = 'downloading';
    seg.lastDataTime = Date.now();
    const parsed = new URL(this.finalUrl);
    const targetIp = this._pickHealthyIp(seg) || parsed.hostname;
    seg.ip = targetIp;

    const expectedStart = seg.current;
    const expectedEnd = seg.end;
    const { transport, reqOptions } = this._buildRequestOptions(seg, targetIp, expectedStart);
    let workerEntry = null;
    let settledEarly = false;

    const failEarly = (err) => {
      if (settledEarly) return;
      settledEarly = true;
      if (workerEntry) return;
      if (this.activeWorkers.get(seg.id)?.req === req) {
        this.activeWorkers.delete(seg.id);
        this._handleWorkerFailure(seg, err);
      }
    };

    const req = transport.request(reqOptions, (res) => {
      const code = res.statusCode || 0;
      const sentRange = Boolean(reqOptions.headers['Range']);
      if (sentRange && code === 200) {
        const canFallbackSingle = seg.id === 0 && seg.current === 0 && this.downloadedBytes === 0 &&
          this.segments.every(s => s.current === s.start);
        if (canFallbackSingle) {
          this.acceptRanges = false;
          for (const s of this.segments) {
            if (s !== seg && this.activeWorkers.has(s.id)) {
              const other = this.activeWorkers.get(s.id);
              this.activeWorkers.delete(s.id);
              try { if (other && other.req) other.req.destroy(); } catch {}
            }
          }
          seg.start = 0;
          seg.current = 0;
          seg.committed = 0;
          seg.end = this.totalBytes > 0 ? (this.totalBytes - 1) : -1;
          this.segments = [seg];
          if (this.status === 'downloading' && seg.status === 'downloading') {
            workerEntry = this._consumeSegmentStream(seg, req, res, Promise.resolve(), null, seg.end);
          } else {
            try { res.destroy(); } catch {}
            try { req.destroy(); } catch {}
          }
          return;
        }
        try { res.destroy(); } catch {}
        try { req.destroy(); } catch {}
        const rangeErr = new Error('Server returned HTTP 200 instead of 206 Partial Content');
        rangeErr.fatalRangeError = true;
        failEarly(rangeErr);
        return;
      }
      if (sentRange && code === 206 && !this._validate206ContentRange(res.headers['content-range'], expectedStart, expectedEnd)) {
        try { res.destroy(); } catch {}
        try { req.destroy(); } catch {}
        const rangeErr = new Error(`Invalid Content-Range in HTTP 206 response (${res.headers['content-range'] || 'missing'}) for expected start ${expectedStart}`);
        rangeErr.fatalRangeError = true;
        failEarly(rangeErr);
        return;
      }
      if (sentRange && code >= 200 && code < 300 && code !== 206) {
        try { res.destroy(); } catch {}
        try { req.destroy(); } catch {}
        const rangeErr = new Error(`Unexpected HTTP ${code} for ranged request`);
        rangeErr.fatalRangeError = true;
        failEarly(rangeErr);
        return;
      }
      if (code < 200 || code >= 300) {
        const retryAfterRaw = res.headers['retry-after'];
        try { res.destroy(); } catch {}
        try { req.destroy(); } catch {}
        const err = new Error(`HTTP ${code}`);
        err.statusCode = code;
        if (retryAfterRaw) err.retryAfterMs = retryDelay(retryAfterRaw, 0);
        failEarly(err);
        return;
      }
      this.transportProtocol = res.httpVersion || this.transportProtocol;
      if (this.status !== 'downloading' || seg.status !== 'downloading') {
        try { res.destroy(); } catch {}
        try { req.destroy(); } catch {}
        return;
      }
      let initialChain = Promise.resolve();
      if (!sentRange && code === 200) {
        if (seg.start !== 0 || seg.current !== 0 || seg.committed !== 0 || this.downloadedBytes !== 0) {
          seg.start = 0;
          seg.current = 0;
          seg.committed = 0;
          this.downloadedBytes = 0;
          if (this.fileHandle) {
            initialChain = this.fileHandle.truncate(0).catch(() => {});
          }
        }
      }
      workerEntry = this._consumeSegmentStream(seg, req, res, initialChain, null, expectedEnd);
    });

    this.activeWorkers.set(seg.id, { req, isDiskPaused: () => false });

    req.on('socket', (sock) => {
      try {
        sock.setNoDelay(true);
        sock.setKeepAlive(true, 2000);
      } catch {}
    });

    req.on('error', failEarly);
    req.setTimeout(30000, () => {
      if (this.status === 'downloading') {
        req.destroy(new Error('Socket read timeout'));
      }
    });

    req.end();
  }

  // Google "The Tail at Scale" Hedged Race: phóng request song song trên CDN IP khác nếu 1 kết nối kẹt
  _spawnHedgedRace(seg) {
    if (this.status !== 'downloading' || seg.status !== 'downloading' || !this.acceptRanges || seg._hedging) return;
    if (this._activeHedges >= 8) return;
    if (seg.end >= 0 && seg.current >= seg.end) return;

    seg._hedging = true;
    this._activeHedges++;
    const expectedStart = seg.current;
    const expectedEnd = seg.end;
    const altIp = this._pickHealthyIp(seg, seg.ip);
    const { transport, reqOptions } = this._buildRequestOptions(seg, altIp || seg.ip, expectedStart);

    let claimed = false;
    let hedgeFinished = false;
    let streamPos = expectedStart;

    const releaseHedgeSlot = () => {
      if (!hedgeFinished) {
        hedgeFinished = true;
        this._activeHedges = Math.max(0, this._activeHedges - 1);
      }
    };

    const stopHedge = (res) => {
      seg._hedging = false;
      seg._abortHedge = null;
      releaseHedgeSlot();
      try { if (res && !res.destroyed) res.destroy(); } catch {}
      try { if (!req.destroyed) req.destroy(); } catch {}
    };
    seg._abortHedge = () => stopHedge(null);

    const req = transport.request(reqOptions, (res) => {
      const code = res.statusCode || 0;
      if ((reqOptions.headers['Range'] && (code !== 206 || !this._validate206ContentRange(res.headers['content-range'], expectedStart, expectedEnd))) ||
          code < 200 || code >= 300 || this.status !== 'downloading' || seg.status !== 'downloading') {
        return stopHedge(res);
      }

      const onFirstHedgeData = (chunk) => {
        this.hedgeBytes += chunk.length;
        if (claimed) return;
        if (this.status !== 'downloading' || seg.status !== 'downloading') {
          return stopHedge(res);
        }
        const curr = seg.current;
        if (seg.end >= 0 && curr > seg.end) {
          return stopHedge(res);
        }
        const endOfChunk = streamPos + chunk.length;
        if (endOfChunk <= curr) {
          streamPos = endOfChunk;
          return;
        }
        // Hedge đến điểm mới trước primary -> chiếm quyền ghi nguyên tử
        claimed = true;
        seg._hedging = false;
        seg._abortHedge = null;
        releaseHedgeSlot();
        res.removeListener('data', onFirstHedgeData);
        const firstSlice = curr > streamPos ? chunk.subarray(curr - streamPos) : chunk;
        const oldW = this.activeWorkers.get(seg.id);
        let priorChain = Promise.resolve();
        if (oldW && oldW.abortSilently) {
          priorChain = oldW.abortSilently();
        } else if (oldW && oldW.req) {
          try { oldW.req.destroy(); } catch {}
        }
        if (altIp) seg.ip = altIp;
        this.hedgeWins++;
        this._consumeSegmentStream(seg, req, res, priorChain, firstSlice, expectedEnd);
      };

      res.on('data', onFirstHedgeData);
      res.once('end', () => { if (!claimed) stopHedge(res); });
      res.once('error', () => { if (!claimed) stopHedge(res); });
    });

    req.on('socket', (sock) => {
      try {
        sock.setNoDelay(true);
        sock.setKeepAlive(true, 2000);
      } catch {}
    });
    req.on('error', () => {
      if (!claimed) {
        seg._hedging = false;
        releaseHedgeSlot();
      }
    });
    req.setTimeout(3500, () => { if (!claimed) stopHedge(null); });
    req.end();
  }

  _completeSegment(seg, flushBuffer, workerEntry) {
    if (seg._abortHedge) {
      seg._abortHedge();
      seg._abortHedge = null;
    }
    flushBuffer().then(() => {
      if (!workerEntry || this.activeWorkers.get(seg.id) === workerEntry) {
        this.activeWorkers.delete(seg.id);
      }
      if (this.status !== 'downloading') return;
      seg.status = 'completed';
      seg.speedBps = 0;
      this._compactCompletedSegments();
      // AIMD Slow-Start Recovery: khôi phục dần số luồng khi kết nối ổn định trở lại
      const targetCap = this._targetMaxConnections || this.maxConnections;
      if (!this.autoMax && this.effectiveMaxConnections < targetCap) {
        this._completedSinceDecrease++;
        if (this._completedSinceDecrease >= 4) {
          this._completedSinceDecrease = 0;
          this.effectiveMaxConnections = Math.min(targetCap, this.effectiveMaxConnections + 2);
        }
      }
      this._scheduleWorkers();
    });
  }

  _handleWorkerFailure(seg, err) {
    if (seg._abortHedge) {
      seg._abortHedge();
      seg._abortHedge = null;
    }
    this.activeWorkers.delete(seg.id);
    if (this.status !== 'downloading') return;

    if (seg.end >= 0 && seg.current > seg.end) {
      seg.status = 'completed';
      seg.speedBps = 0;
      this._scheduleWorkers();
      return;
    }

    const isSelfRecycle = Boolean(err && err._selfRecycled);
    if (isSelfRecycle) {
      // Intentional watchdog recycle MUST NOT penalize retry count, halve connections, or stall the pool
      if (seg.ip && this.cdnIps.length > 1) {
        this._badIps.set(seg.ip, Date.now() + 4000);
      }
      seg.speedBps = 0;
      seg.status = 'pending';
      this._scheduleWorkers();
      return;
    }

    if (seg.ip && this.cdnIps.length > 1) {
      this._badIps.set(seg.ip, Date.now() + 15000);
    }

    seg.retries = (seg.retries || 0) + 1;
    this.retryEvents = (this.retryEvents || 0) + 1;
    seg.speedBps = 0;

    const code = err && err.statusCode;
    const msg = (err && err.message) || '';
    const isRateLimited = code === 429 || code === 503;

    if (isRateLimited) {
      this._noteAutoCongestion();
      this._completedSinceDecrease = 0;
      this._lastCongestionAt = Date.now();
      const targetCap = this._targetMaxConnections || this.maxConnections;
      this.effectiveMaxConnections = Math.max(this.autoMax ? 1 : Math.min(8, targetCap), Math.floor((this.effectiveMaxConnections || targetCap) / 2));
      if (this.autoMax) {
        this._autoSample = null;
        this.connectionReason = 'server-cooldown';
      }
      const cooldown = (err && err.retryAfterMs) || Math.min(5000, 1000 * Math.min(seg.retries, 5));
      this._rateLimitUntil = Math.max(this._rateLimitUntil, Date.now() + cooldown);
      this._recordOriginCooldown(this.finalUrl || this.url, this._rateLimitUntil);
    }

    // Track consecutive zero-progress failures; max 30/45 avoids killing large downloads on transient Wi-Fi/ISP hiccups
    const maxRetries = isStorageError(msg) ? 0 : (err && err.fatalRangeError) ? Math.max(0, (this.cdnIps.length || 1) - 1) : (isRateLimited ? 45 : 30);
    if (seg.retries > maxRetries) {
      this.status = 'error';
      this.error = `Segment #${seg.id} failed after ${maxRetries} retries: ${msg}`;
      this._failureCleanup = this._abortAllWorkers()
        .then(() => this._saveStateJournal(true))
        .finally(() => this._cleanupHandles())
        .catch(() => {})
        .finally(() => { this._failureCleanup = null; });
      this.emit('update', this.toJSON());
      return;
    }

    seg.status = 'pending';
    const expStep = Math.min(seg.retries, 14);
    const backoffMs = isRateLimited
      ? Math.min(12000, (err && err.retryAfterMs) || Math.round(800 * Math.pow(1.2, expStep)))
      : (seg.retries === 1 && this.cdnIps.length > 1
        ? 25 // Fast 25ms Multi-IP Edge Failover on first transient socket error
        : Math.min(1500, Math.round(150 * Math.pow(1.15, expStep))));
    const retryTimer = setTimeout(() => {
      this._retryTimers.delete(retryTimer);
      if (this.status === 'downloading') {
        this._scheduleWorkers();
      }
    }, backoffMs);
    retryTimer.unref?.();
    this._retryTimers.add(retryTimer);
  }

  _tuneAutoMax(now) {
    if (!this.acceptRanges || this._nativeLimitBps > 0) return;
    const remaining = this.totalBytes - this.downloadedBytes;
    const cap = Math.min(this._targetMaxConnections, this.connectionBudget);
    if (remaining < 2 * 1024 * 1024 || cap < 2) return;
    if (!this._autoSample) {
      this._autoSample = { at: now, bytes: this.downloadedBytes, baseline: 0, previous: 0, hold: 0 };
      return;
    }
    const sample = this._autoSample;
    if (now - sample.at < 500) return;
    const rate = (this.downloadedBytes - sample.bytes) * 1000 / (now - sample.at);
    sample.at = now;
    sample.bytes = this.downloadedBytes;
    if (this._ewmaWriteMs > 75) {
      this.effectiveMaxConnections = Math.max(1, Math.floor(Math.min(cap, this.effectiveMaxConnections) * 0.75));
      this.connectionReason = 'disk-backpressure';
      sample.baseline = 0;
      sample.hold = now + 3000;
      return;
    }
    if (rate <= 0 || now < sample.hold) return;
    if (sample.baseline > 0 && rate <= sample.baseline * 1.08) {
      this.effectiveMaxConnections = Math.min(cap, sample.previous);
      this.connectionReason = 'throughput-plateau';
      sample.baseline = 0;
      sample.hold = now + 12000;
      return;
    }
    const count = Math.min(cap, this.effectiveMaxConnections);
    if (sample.baseline > 0 && this.activeWorkers.size >= count && cap === this._targetMaxConnections) {
      this._autoVerifiedConnections = count;
    }
    if (count >= cap) {
      sample.baseline = 0;
      this.connectionReason = cap < this._targetMaxConnections ? 'shared-budget' : 'connection-cap';
      return;
    }
    const strongScaling = sample.baseline > 0 && rate >= sample.baseline * 1.5 && count <= 32 && this.activeWorkers.size >= count;
    sample.baseline = rate;
    sample.previous = count;
    this.effectiveMaxConnections = Math.min(cap, strongScaling ? count * 3 : count < 32 ? count * 2 : count + Math.ceil(count / 2));
    this.connectionReason = strongScaling ? 'parallel-scaling' : 'measuring';
  }

  _startTelemetryLoop() {
    this._stopTelemetryLoop();

    this._speedTimer = setInterval(() => {
      if (this.status !== 'downloading') return;
      const now = Date.now();
      const dt = Math.max(0.1, (now - this._lastTickTime) / 1000);
      const dBytes = Math.max(0, this.downloadedBytes - this._lastTickBytes);
      const instBps = Math.round(dBytes / dt);

      // Snappy 1.5s sliding byte-integral + responsive EWMA blend (matches IDM responsiveness)
      this._speedWindow.push({ bytes: dBytes, dt });
      if (this._speedWindow.length > 3) this._speedWindow.shift();
      let winBytes = 0;
      let winDt = 0;
      for (const s of this._speedWindow) {
        winBytes += s.bytes;
        winDt += s.dt;
      }
      const winBps = winDt > 0 ? Math.round(winBytes / winDt) : instBps;
      this.currentSpeedBps = this._speedWindow.length >= 2
        ? Math.round(winBps * 0.60 + instBps * 0.40)
        : instBps;
      if (this.currentSpeedBps > this.peakSpeedBps) {
        this.peakSpeedBps = this.currentSpeedBps;
      }

      if (this.currentSpeedBps > 0) {
        this._etaSpeedEwma = this._etaSpeedEwma > 0
          ? Math.round(this._etaSpeedEwma * 0.78 + this.currentSpeedBps * 0.22)
          : this.currentSpeedBps;
      }
      if (this.totalBytes > 0 && this._etaSpeedEwma > 0) {
        const rem = Math.max(0, this.totalBytes - this.downloadedBytes);
        this.etaSeconds = Math.ceil(rem / this._etaSpeedEwma);
      } else {
        this.etaSeconds = null;
      }

      this.speedHistory.push({
        t: now,
        speedBps: this.currentSpeedBps
      });
      if (this.speedHistory.length > 60) this.speedHistory.shift();

      const activeSegs = [];
      const ipAgg = new Map();
      for (const seg of this.segments) {
        if (seg.status === 'downloading') {
          const segInstBps = Math.round(seg.bytesInWindow / dt);
          seg.speedBps = seg.speedBps > 0 ? Math.round(seg.speedBps * 0.55 + segInstBps * 0.45) : segInstBps;
          seg.bytesInWindow = 0;
          activeSegs.push(seg);
          if (seg.ip) {
            ipAgg.set(seg.ip, (ipAgg.get(seg.ip) || 0) + seg.speedBps);
          }
        } else {
          seg.speedBps = 0;
          seg.bytesInWindow = 0;
        }
      }

      // Time-based AIMD slow-start recovery: recover +2 connections every 5s of clean streaming
      const targetCap = this._targetMaxConnections || this.maxConnections;
      const cooldown = Math.max(this._rateLimitUntil || 0, this.getOriginCooldown?.(this.finalUrl || this.url) || 0);
      if (this.autoMax && now >= cooldown) {
        this._tuneAutoMax(now);
      } else if (!this.autoMax && this.effectiveMaxConnections < targetCap && now >= cooldown) {
        if (now - (this._lastCongestionAt || 0) >= 5000 && now - (this._lastAimdStepAt || 0) >= 5000) {
          this._lastAimdStepAt = now;
          this.effectiveMaxConnections = Math.min(targetCap, this.effectiveMaxConnections + 2);
        }
      }

      // Update EWMA per CDN Edge IP
      for (const [ip, bps] of ipAgg) {
        const prev = this._ipStats.get(ip);
        const ewma = prev ? Math.round(prev.ewmaBps * 0.7 + bps * 0.3) : bps;
        this._ipStats.set(ip, { ewmaBps: ewma, updatedAt: now });
      }

      // Adaptive Write-Coalescing Buffer Auto-Tuner (NVMe burst + slow HDD backpressure guard)
      if (this.currentSpeedBps > 100 * 1024 * 1024) {
        this._writeBufferSize = 2 * 1024 * 1024;
      } else if (this.currentSpeedBps > 10 * 1024 * 1024 || this._ewmaWriteMs > 35) {
        this._writeBufferSize = 1024 * 1024;
      } else {
        this._writeBufferSize = 512 * 1024;
      }

      // Periodically prune expired IP health/telemetry entries (zero unbounded Map growth)
      this._telemetryTick++;
      if (this._telemetryTick % 10 === 0) {
        for (const [ip, until] of this._badIps.entries()) {
          if (now >= until) this._badIps.delete(ip);
        }
        if (this._ipStats.size > 64) {
          for (const [ip, st] of this._ipStats.entries()) {
            if (now - st.updatedAt > 120000) this._ipStats.delete(ip);
          }
        }
      }

      const connLimit = this.effectiveMaxConnections || this.maxConnections;
      let medianSegSpeed = 0;
      if (activeSegs.length >= 3) {
        const sorted = activeSegs.map(s => s.speedBps).sort((a, b) => a - b);
        medianSegSpeed = sorted[sorted.length >> 1] || 0;
      }

      // Tail-Latency, Hedged Racing & Bounded Straggler Watchdog (max 2 recycles/tick)
      let recycledThisTick = 0;
      for (const seg of activeSegs) {
        const w = this.activeWorkers.get(seg.id);
        if (w && w.isDiskPaused && w.isDiskPaused()) {
          seg.lastDataTime = now;
          seg.slowTicks = 0;
          continue;
        }
        const idleMs = now - (seg.lastDataTime || now);
        const rem = seg.end - seg.current + 1;

        // 0) Google "The Tail at Scale" Hedged Request (dual-guarded Tail Zone: >=85% AND <=32MB left)
        const avgSegSpeed = (activeSegs.length >= 2 && this.currentSpeedBps > 512 * 1024)
          ? (this.currentSpeedBps / activeSegs.length)
          : 0;
        const remTotal = this.totalBytes > 0 ? Math.max(0, this.totalBytes - this.downloadedBytes) : 0;
        const inTailZone = this.totalBytes > 0 && (this.downloadedBytes / this.totalBytes) >= 0.85 && remTotal <= 32 * 1024 * 1024;
        const inFinalTail = this.totalBytes > 0 && (this.downloadedBytes / this.totalBytes) >= 0.90 && remTotal <= 16 * 1024 * 1024;
        const maxHedgesAllowed = inTailZone ? 8 : 4;
        const hedgeTrigger = (idleMs > 900 && rem > 64 * 1024) ||
          (inTailZone && rem > 64 * 1024 && avgSegSpeed > 0 && seg.speedBps < Math.max(64 * 1024, avgSegSpeed * 0.35));

        const canHedge = this.autoMax
          ? inFinalTail && this._activeHedges === 0 && !this._nativeLimitBps &&
            this.activeWorkers.size < Math.min(connLimit, this.connectionBudget)
          : this._activeHedges < maxHedgesAllowed &&
            (this.activeWorkers.size < connLimit || this.cdnIps.length > 1 || inTailZone);
        if (this.acceptRanges && !seg._hedging && hedgeTrigger && canHedge) {
          this._spawnHedgedRace(seg);
        }

        // 1) Recycle truly silent stalled socket (Wi-Fi-safe 6.0s main body, snappy 2.2s in final 16MB tail)
        const stallThresholdMs = inFinalTail ? 2200 : 6000;
        if (idleMs > stallThresholdMs && rem > 0) {
          seg.lastDataTime = now;
          this.recycleCount++;
          if (w && w.req) {
            const recycleErr = new Error(`Stalled socket recycled (>${(stallThresholdMs / 1000).toFixed(1)}s idle)`);
            recycleErr._selfRecycled = true;
            w.req.destroy(recycleErr);
          }
          continue;
        }
        // 2) Only recycle genuinely crippled stragglers (<32 KB/s AND <5% avg for 5.0s, max 2/tick)
        if (recycledThisTick < 2 && activeSegs.length >= 3 && this.currentSpeedBps > 2 * 1024 * 1024) {
          const crippledFloor = Math.min(32 * 1024, Math.max(8 * 1024, avgSegSpeed * 0.05));
          const threshold = medianSegSpeed > 0
            ? Math.min(crippledFloor, medianSegSpeed * 0.08)
            : crippledFloor;
          if (rem > 1024 * 1024 && seg.speedBps < threshold) {
            seg.slowTicks = (seg.slowTicks || 0) + 1;
            if (seg.slowTicks >= 10) {
              seg.slowTicks = 0;
              recycledThisTick++;
              this.recycleCount++;
              if (w && w.req) {
                const stragglerErr = new Error('Straggler connection recycled to faster CDN edge');
                stragglerErr._selfRecycled = true;
                w.req.destroy(stragglerErr);
              }
            }
          } else {
            seg.slowTicks = 0;
          }
        }
      }

      if (this.acceptRanges && this.activeWorkers.size < connLimit) {
        this._scheduleWorkers();
      }

      this._lastTickTime = now;
      this._lastTickBytes = this.downloadedBytes;
      this.emit('update', this.toJSON());
    }, 500);

    this._stateTimer = setInterval(() => {
      if (this.status === 'downloading') {
        this._saveStateJournal().catch(() => {});
      }
    }, 1500);
  }

  _stopTelemetryLoop() {
    if (this._speedTimer) {
      clearInterval(this._speedTimer);
      this._speedTimer = null;
    }
    if (this._stateTimer) {
      clearInterval(this._stateTimer);
      this._stateTimer = null;
    }
    if (this._waveTimer) {
      clearInterval(this._waveTimer);
      this._waveTimer = null;
    }
    if (this._rateLimitTimer) {
      clearTimeout(this._rateLimitTimer);
      this._rateLimitTimer = null;
    }
    if (this._retryTimers && this._retryTimers.size > 0) {
      for (const t of this._retryTimers) {
        clearTimeout(t);
      }
      this._retryTimers.clear();
    }
    if (this._probeSleepCancels && this._probeSleepCancels.size > 0) {
      for (const fn of Array.from(this._probeSleepCancels)) {
        try { fn(); } catch {}
      }
      this._probeSleepCancels.clear();
    }
  }

  async _checkCompletion() {
    if (this.status !== 'downloading') return;
    const allDone = this.segments.length > 0 && this.segments.every(s => s.status === 'completed');
    if (!allDone || this.activeWorkers.size > 0) return;

    this.status = 'completed';
    this.endTime = Date.now();
    const sessionMs = Math.max(50, this.startTime ? (this.endTime - this.startTime) : this.elapsedMs);
    if (this.startTime) {
      this.elapsedMs += this.endTime - this.startTime;
      this.startTime = 0;
    }
    if (this.totalBytes <= 0) {
      this.totalBytes = this.downloadedBytes;
    } else {
      this.downloadedBytes = this.totalBytes;
    }
    const sessionBytes = Math.max(0, this.downloadedBytes - (this._sessionStartBytes || 0));
    if (sessionBytes > 0) {
      const avgBps = Math.round(sessionBytes / (sessionMs / 1000));
      if (Number.isFinite(avgBps) && avgBps > this.peakSpeedBps) this.peakSpeedBps = avgBps;
    }
    this.currentSpeedBps = 0;
    this._speedWindow = [];
    this._activeHedges = 0;
    this.etaSeconds = 0;

    await this._cleanupHandles();
    if (this._keepStateOnComplete) {
      if (this.stateFilePath) {
        const payload = {
          id: this.id,
          url: this.url,
          finalUrl: this.finalUrl,
          fileName: this.fileName,
          filePath: this.filePath,
          totalBytes: this.totalBytes,
          probeTotalBytes: this.probeTotalBytes,
          downloadedBytes: this.downloadedBytes,
          acceptRanges: this.acceptRanges,
          etag: this.etag,
          lastModified: this.lastModified,
          segments: this.segments.map(s => ({
            id: s.id,
            start: s.start,
            current: s.end >= s.start ? s.end + 1 : s.current,
            end: s.end,
            status: 'completed'
          }))
        };
        await fsp.writeFile(this.stateFilePath, JSON.stringify(payload), 'utf8').catch(() => {});
      }
    } else if (this.stateFilePath && fs.existsSync(this.stateFilePath)) {
      await fsp.unlink(this.stateFilePath).catch(() => {});
    }
    if (this.filePath) {
      const key = this.filePath.toLowerCase();
      if (RESERVED_TARGET_PATHS.get(key) === this.id) RESERVED_TARGET_PATHS.delete(key);
    }

    this.emit('update', this.toJSON());
    this.emit('completed', this.toJSON());
  }

  async _abortAllWorkers() {
    this._stopTelemetryLoop();
    for (const seg of this.segments) {
      if (seg._abortHedge) {
        seg._abortHedge();
        seg._abortHedge = null;
      }
    }
    const flushes = [];
    for (const [, worker] of this.activeWorkers.entries()) {
      if (worker.abortSilently) {
        flushes.push(worker.abortSilently());
      } else {
        if (worker.flushBuffer) flushes.push(worker.flushBuffer());
        if (worker.req) worker.req.destroy();
        if (worker.getWriteChain) flushes.push(worker.getWriteChain());
      }
    }
    this.activeWorkers.clear();
    await Promise.allSettled(flushes);

    for (const seg of this.segments) {
      if (seg.status === 'downloading') {
        seg.status = 'pending';
        seg.speedBps = 0;
      }
    }
  }

  _releaseReservedPath() {
    if (this.filePath) {
      const key = this.filePath.toLowerCase();
      if (RESERVED_TARGET_PATHS.get(key) === this.id) RESERVED_TARGET_PATHS.delete(key);
    }
  }

  async _cleanupHandles() {
    this._stopTelemetryLoop();
    this._releaseReservedPath();
    const fh = this.fileHandle;
    this.fileHandle = null;
    if (fh) {
      try {
        if (this.totalBytes > 0 && this.totalBytes <= 512 * 1024 * 1024) {
          await fh.datasync().catch(() => {});
        }
        await fh.close();
      } catch {}
    }
  }

  async _saveStateJournal(force = false) {
    if (!this.stateFilePath || this.status === 'completed' || this.status === 'canceled') return;
    if (this._savingState) {
      this._stateSaveQueued = true;
      if (!force) return;
      while (this._activeSavePromise) {
        await this._activeSavePromise.catch(() => {});
      }
      if (!this.stateFilePath || this.status === 'completed' || this.status === 'canceled') return;
    }
    this._savingState = true;
    this._stateSaveQueued = false;
    const saveTask = (async () => {
      try {
        const payload = {
          id: this.id,
          url: this.url,
          finalUrl: this.finalUrl,
          fileName: this.fileName,
          filePath: this.filePath,
          totalBytes: this.totalBytes,
          probeTotalBytes: this.probeTotalBytes,
          downloadedBytes: this.downloadedBytes,
          acceptRanges: this.acceptRanges,
          etag: this.etag,
          lastModified: this.lastModified,
          maxConnections: this.maxConnections,
          elapsedMs: this.elapsedMs,
          segments: this.segments.map(s => {
            const safeCur = typeof s.committed === 'number'
              ? Math.max(s.start, Math.min(s.current, s.committed))
              : s.current;
            const clampedCur = s.end >= s.start ? Math.min(safeCur, s.end + 1) : safeCur;
            return {
              id: s.id,
              start: s.start,
              current: clampedCur,
              committed: clampedCur,
              end: s.end,
              status: clampedCur > s.end && s.end >= 0 ? 'completed' : 'pending'
            };
          })
        };
        const jsonStr = this.segments.length > 128 ? JSON.stringify(payload) : JSON.stringify(payload, null, 2);
        // Sync payload file AFTER snapshotting committed offsets; abort journal publish if payload sync fails!
        if (this.fileHandle) {
          try {
            await this.fileHandle.datasync();
          } catch {
            return;
          }
        }
        const tmpPath = `${this.stateFilePath}.tmp`;
        try {
          await fsp.writeFile(tmpPath, jsonStr, 'utf8');
          await fsp.rename(tmpPath, this.stateFilePath);
        } catch {
          await fsp.writeFile(this.stateFilePath, jsonStr, 'utf8').catch(() => {});
        }
      } finally {
        this._savingState = false;
        this._activeSavePromise = null;
      }
      if (this._stateSaveQueued && (this.status === 'downloading' || this.status === 'paused')) {
        this._stateSaveQueued = false;
        await this._saveStateJournal(false).catch(() => {});
      } else {
        this._stateSaveQueued = false;
      }
    })();
    this._activeSavePromise = saveTask;
    await saveTask;
  }

  async _tryLoadStateJournal() {
    if (!fs.existsSync(this.filePath)) {
      return false;
    }
    const candidates = [this.stateFilePath, `${this.stateFilePath}.tmp`].filter(p => p && fs.existsSync(p));
    for (const targetPath of candidates) {
      try {
        const raw = await fsp.readFile(targetPath, 'utf8');
        const data = JSON.parse(raw);
        if (!Array.isArray(data.segments) || data.segments.length === 0) continue;
        if (data.acceptRanges === false) return false;
        if (data.id && this.id && data.id !== this.id) {
          const sameUrl = (data.url && (data.url === this.url || data.url === this.finalUrl)) ||
            (data.finalUrl && (data.finalUrl === this.url || data.finalUrl === this.finalUrl));
          if (!sameUrl) continue;
        }
        if (this.totalBytes > 0 && data.totalBytes !== this.totalBytes) return false;
        if (this.totalBytes <= 0 && data.totalBytes > 0) this.totalBytes = data.totalBytes;
        if (data.probeTotalBytes > 0) this.probeTotalBytes = data.probeTotalBytes;
        if (this.etag && data.etag && data.etag !== this.etag) return false;
        if (this.lastModified && data.lastModified && data.lastModified !== this.lastModified) return false;

        // Strict symmetric geometry check matching Go Native (unique IDs, contiguous [0..totalBytes-1], committed <= fileSize)
        const fileStat = await fsp.stat(this.filePath).catch(() => null);
        if (!fileStat) return false;
        const sortedSegs = data.segments.slice().sort((a, b) => a.start - b.start);
        const seenIds = new Set();
        let cursor = 0;
        let geomOk = true;
        for (const s of sortedSegs) {
          if (typeof s.id !== 'number' || seenIds.has(s.id)) { geomOk = false; break; }
          seenIds.add(s.id);
          if (typeof s.start !== 'number' || typeof s.end !== 'number' || s.start !== cursor || s.end < s.start) {
            geomOk = false;
            break;
          }
          const resumeCur = typeof s.committed === 'number'
            ? Math.max(s.start, Math.min(s.current, s.committed))
            : s.current;
          if (!Number.isFinite(resumeCur) || resumeCur < s.start || resumeCur > s.end + 1 || resumeCur > fileStat.size) {
            geomOk = false;
            break;
          }
          cursor = s.end + 1;
        }
        if (!geomOk || (this.totalBytes > 0 && cursor !== this.totalBytes)) continue;

        if (!this.etag && data.etag) this.etag = data.etag;
        if (!this.lastModified && data.lastModified) this.lastModified = data.lastModified;
        if (typeof data.acceptRanges === 'boolean') this.acceptRanges = data.acceptRanges;

        let maxSegId = 0;
        this.segments = sortedSegs.map(s => {
          if (s.id > maxSegId) maxSegId = s.id;
          const resumeCur = typeof s.committed === 'number'
            ? Math.max(s.start, Math.min(s.current, s.committed))
            : s.current;
          return {
            id: s.id,
            start: s.start,
            current: resumeCur,
            committed: resumeCur,
            end: s.end,
            status: resumeCur > s.end && s.end >= 0 ? 'completed' : 'pending',
            speedBps: 0,
            ip: '',
            retries: 0,
            bytesInWindow: 0
          };
        });
        this._nextSegId = maxSegId + 1;
        this.downloadedBytes = this.segments.reduce((acc, s) => acc + Math.max(0, s.current - s.start), 0);
        this._journalLoaded = true;
        return true;
      } catch {}
    }
    return false;
  }

  _inferFileName(urlStr) {
    const fn = extractUrlFileName(urlStr);
    if (fn && !isGenericFileName(fn)) return fn;
    const ext = mimeToExt(this.mimeType) || '.bin';
    return `download_${Date.now()}${ext}`;
  }

  _sanitizeFileName(name) {
    return sanitizeDownloadFileName(name);
  }

  async _resolveUniqueFilePath(initialPath) {
    const reserve = (chosenPath) => {
      RESERVED_TARGET_PATHS.set(chosenPath.toLowerCase(), this.id);
      return chosenPath;
    };
    const isTakenByOther = (candidatePath) => {
      const owner = RESERVED_TARGET_PATHS.get(candidatePath.toLowerCase());
      if (owner && owner !== this.id) return true;
      return fs.existsSync(candidatePath) || fs.existsSync(`${candidatePath}.hyper.json`);
    };

    const journalPath = `${initialPath}.hyper.json`;
    const journalCandidates = [journalPath, `${journalPath}.tmp`];
    let matchedJournal = false;
    for (const jp of journalCandidates) {
      if (!fs.existsSync(jp)) continue;
      try {
        const meta = JSON.parse(fs.readFileSync(jp, 'utf8'));
        const existingOwner = RESERVED_TARGET_PATHS.get(initialPath.toLowerCase());
        if (meta && (meta.id === this.id || (!existingOwner && meta.url === this.url))) {
          matchedJournal = true;
          return reserve(initialPath);
        }
      } catch {}
    }
    if (!matchedJournal && this.filePath === initialPath && this.downloadedBytes > 0 && fs.existsSync(initialPath)) {
      return reserve(initialPath);
    }
    if (!isTakenByOther(initialPath)) return reserve(initialPath);

    const dir = path.dirname(initialPath);
    const ext = path.extname(initialPath);
    const base = path.basename(initialPath, ext);
    for (let i = 1; i < 1000; i++) {
      const candidate = path.join(dir, `${base} (${i})${ext}`);
      if (!isTakenByOther(candidate)) return reserve(candidate);
    }
    return reserve(path.join(dir, `${base}_${Date.now()}${ext}`));
  }

  static async probeYoutubeInfo(url, timeoutMs = 8000) {
    const cleanUrl = String(url || '').trim();
    const cached = YT_PROBE_CACHE.get(cleanUrl);
    if (cached && (Date.now() - cached.ts) < 10 * 60 * 1000) {
      return cached.data;
    }

    const ytdlp = findBinary('yt-dlp.exe');
    const info = await new Promise((resolve, reject) => {
      execFile(ytdlp, ['--no-warnings', '--no-playlist', '--dump-single-json', cleanUrl], {
        maxBuffer: 16 * 1024 * 1024,
        timeout: timeoutMs
      }, (err, stdout, stderr) => {
        if (err) return reject(new Error(stderr || err.message));
        try {
          resolve(JSON.parse(stdout));
        } catch (e) {
          reject(e);
        }
      });
    });

    const formats = Array.isArray(info.formats) ? info.formats : [];
    const httpsAudio = formats.filter(f => f.vcodec === 'none' && f.acodec && f.acodec !== 'none' && /^https?$/i.test(f.protocol || ''));
    const m4aAudio = httpsAudio.filter(f => f.ext === 'm4a').sort((a, b) => (b.abr || 0) - (a.abr || 0));
    const bestAudio = m4aAudio[0] || httpsAudio.sort((a, b) => (b.abr || 0) - (a.abr || 0))[0] || null;
    const audioBytes = Number((bestAudio && (bestAudio.filesize || bestAudio.filesize_approx)) || 0);

    let videoPool = formats.filter(f => f.vcodec && f.vcodec !== 'none' && (f.height || f.width) && /^https?$/i.test(f.protocol || ''));
    if (videoPool.length === 0) {
      videoPool = formats.filter(f => f.vcodec && f.vcodec !== 'none' && (f.height || f.width));
    }

    const getEffH = (f) => Math.max(Number(f.height || 0), Math.round(Number(f.width || 0) * 9 / 16));
    const pickBest = (list) => {
      if (!list.length) return null;
      return list.slice().sort((a, b) => {
        const dh = getEffH(b) - getEffH(a);
        if (dh !== 0) return dh;
        const df = Number(b.fps || 0) - Number(a.fps || 0);
        if (df !== 0) return df;
        return Number(b.tbr || 0) - Number(a.tbr || 0);
      })[0];
    };

    const topVideo = pickBest(videoPool);
    const qualities = [{
      key: 'best',
      label: topVideo ? `Tối đa tự động (${topVideo.height || getEffH(topVideo)}p${topVideo.fps >= 50 ? Math.round(topVideo.fps) : ''})` : 'Tối đa tự động (Cao nhất)',
      available: Boolean(topVideo),
      bytes: topVideo ? Number(topVideo.filesize || topVideo.filesize_approx || 0) + audioBytes : 0,
      height: topVideo ? getEffH(topVideo) : 0
    }];

    for (const tier of YT_QUALITY_TIERS) {
      const matched = pickBest(videoPool.filter(f => {
        const eh = getEffH(f);
        return eh >= tier.minH && eh <= tier.maxH;
      }));
      qualities.push({
        key: tier.key,
        label: tier.label,
        available: Boolean(matched),
        bytes: matched ? Number(matched.filesize || matched.filesize_approx || 0) + audioBytes : 0,
        height: matched ? getEffH(matched) : 0,
        fps: matched ? Number(matched.fps || 0) : 0
      });
    }

    qualities.push({
      key: 'audio',
      label: 'Chỉ Âm thanh (M4A)',
      available: Boolean(bestAudio),
      bytes: audioBytes,
      height: 0
    });

    const sanitizedTitle = String(info.title || '').replace(/[<>:"/\\|?*\x00-\x1F]/g, '_').trim();
    const data = {
      title: sanitizedTitle,
      fileName: sanitizedTitle ? `${sanitizedTitle}.mp4` : '',
      totalBytes: qualities[0].bytes || 0,
      maxHeight: topVideo ? getEffH(topVideo) : 0,
      qualities
    };

    if (YT_PROBE_CACHE.size >= 50) {
      const oldestKey = YT_PROBE_CACHE.keys().next().value;
      if (oldestKey) YT_PROBE_CACHE.delete(oldestKey);
    }
    YT_PROBE_CACHE.set(cleanUrl, { ts: Date.now(), data });
    return data;
  }

  static async resolveYoutubeDirectUrl(url, videoQuality = 'best', timeoutMs = 12000) {
    const cleanUrl = String(url || '').trim();
    const ytdlp = findBinary('yt-dlp.exe');
    const qKey = normalizeVideoQuality(videoQuality);
    const fmt = YT_QUALITY_FORMATS[qKey] || YT_QUALITY_FORMATS.best;
    return new Promise((resolve) => {
      execFile(ytdlp, ['--no-warnings', '--no-playlist', '-f', fmt, '--get-url', cleanUrl], {
        maxBuffer: 4 * 1024 * 1024,
        timeout: timeoutMs
      }, (err, stdout) => {
        if (err || !stdout) return resolve(null);
        const firstUrl = stdout.split(/\r?\n/).map(s => s.trim()).find(s => /^https?:\/\//i.test(s));
        resolve(firstUrl || null);
      });
    });
  }
}

function netIsIp(host) {
  return net.isIP(host) !== 0;
}

module.exports = {
  DownloadJob,
  findNativeTurboBinary,
  isGenericFileName,
  extractGoogleDriveFileId,
  decodeRfc2047,
  parseGoogleDriveFolder,
  CloudResolver
};
