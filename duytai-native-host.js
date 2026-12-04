// [VERIFIED-GOLDEN: part5-duytai-native-messaging-host | 2026-12-04 | DO NOT MODIFY UNLESS TARGETED]
// Duytai 64-Bit Native Messaging Host (Chrome / Edge / CocCoc / Brave / Firefox stdio bridge)
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const parsedPort = parseInt(process.env.HYPER_IDM_PORT || '17890', 10);
const PORT = Number.isFinite(parsedPort) && parsedPort > 0 && parsedPort < 65536 ? parsedPort : 17890;

function readAuthToken() {
  const userHome = process.env.USERPROFILE || process.env.HOME || os.homedir();
  const candidates = [
    process.env.DUYTAI_TOKEN_FILE,
    process.platform === 'win32'
      ? path.join(process.env.LOCALAPPDATA || __dirname, 'Duytai', 'auth.token')
      : process.platform === 'darwin'
        ? path.join(userHome, 'Library', 'Application Support', 'Duytai', 'auth.token')
        : path.join(userHome, '.config', 'duytai', 'auth.token'),
    path.join(__dirname, 'auth.token')
  ].filter(Boolean);
  for (const p of candidates) {
    try {
      if (fs.existsSync(p)) {
        const tok = fs.readFileSync(p, 'utf8').trim();
        if (tok) return tok;
      }
    } catch {}
  }
  return '';
}

let buf = Buffer.alloc(0);
let pendingCount = 0;
let stdinEnded = false;
let lastWakeAt = 0;

function maybeExit() {
  if (stdinEnded && pendingCount <= 0) {
    process.exitCode = 0;
    process.stdout.end();
  }
}

function sendNativeMessage(obj) {
  let payload = Buffer.from(JSON.stringify(obj), 'utf8');
  if (payload.length > 1024 * 1024 - 4) {
    payload = Buffer.from(JSON.stringify({ ok: false, error: 'Native response exceeded 1MB limit' }), 'utf8');
  }
  const header = Buffer.alloc(4);
  header.writeUInt32LE(payload.length, 0);
  process.stdout.write(Buffer.concat([header, payload]));
}

function postIntercept(msg) {
  return new Promise((resolve, reject) => {
    const token = readAuthToken();
    if (!token) return reject(new Error('Token unavailable'));
    const data = Buffer.from(JSON.stringify(msg), 'utf8');
    const req = http.request({
      hostname: '127.0.0.1',
      port: PORT,
      path: '/api/intercept',
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': data.length,
        'X-Duytai-Token': token,
        'X-Duytai-Extension': '1'
      },
      timeout: 2500
    }, (res) => {
      res.setEncoding('utf8');
      let body = '';
      res.on('data', d => { if (body.length < 256 * 1024) body += d; });
      res.on('end', () => {
        if (res.statusCode < 200 || res.statusCode >= 300) {
          const err = new Error(`HTTP ${res.statusCode}`);
          err.statusCode = res.statusCode;
          return reject(err);
        }
        try { resolve(JSON.parse(body)); } catch { resolve({ ok: true }); }
      });
    });
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.end(data);
  });
}

function tryWakeDuytai() {
  const now = Date.now();
  if (now - lastWakeAt < 5000) return;
  lastWakeAt = now;
  try {
    if (process.platform === 'win32') {
      const exe = path.join(__dirname, 'Duytai.exe');
      if (fs.existsSync(exe)) {
        spawn(exe, ['--tray'], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
      } else {
        spawn(process.execPath, ['--max-old-space-size=384', path.join(__dirname, 'server.js')], {
          detached: true,
          stdio: 'ignore',
          windowsHide: true
        }).unref();
      }
    } else if (process.platform === 'darwin') {
      spawn('open', ['-a', 'Duytai'], { detached: true, stdio: 'ignore' }).unref();
    } else {
      spawn(process.execPath, ['--max-old-space-size=384', path.join(__dirname, 'server.js')], { detached: true, stdio: 'ignore' }).unref();
    }
  } catch {}
}

async function handleMessage(msg) {
  pendingCount++;
  try {
    if (msg && msg.action === 'get-token') {
      let tok = readAuthToken();
      if (!tok && msg.allowWake === true) {
        tryWakeDuytai();
        for (let i = 0; i < 8; i++) {
          await new Promise(r => setTimeout(r, 450));
          tok = readAuthToken();
          if (tok) break;
        }
      }
      if (tok) return sendNativeMessage({ ok: true, token: tok });
      return sendNativeMessage({ ok: false, error: 'Duytai token unavailable' });
    }
    const res = await postIntercept(msg);
    sendNativeMessage({ ok: true, ...res });
  } catch (err) {
    if (err && (err.statusCode === 400 || err.statusCode === 403)) {
      return sendNativeMessage({ ok: false, error: err.message });
    }
    tryWakeDuytai();
    for (let i = 0; i < 8; i++) {
      await new Promise(r => setTimeout(r, 450));
      try {
        const res = await postIntercept(msg);
        sendNativeMessage({ ok: true, wokeApp: true, ...res });
        return;
      } catch (retryErr) {
        if (retryErr && (retryErr.statusCode === 400 || retryErr.statusCode === 403)) {
          return sendNativeMessage({ ok: false, error: retryErr.message });
        }
      }
    }
    sendNativeMessage({ ok: false, error: 'Duytai daemon unavailable' });
  } finally {
    pendingCount--;
    maybeExit();
  }
}

process.stdin.on('data', (chunk) => {
  buf = Buffer.concat([buf, chunk]);
  while (buf.length >= 4) {
    const len = buf.readUInt32LE(0);
    if (len === 0 || len > 1024 * 1024) { process.exit(0); }
    if (buf.length < 4 + len) break;
    const jsonBuf = buf.subarray(4, 4 + len);
    buf = buf.subarray(4 + len);
    try {
      handleMessage(JSON.parse(jsonBuf.toString('utf8')));
    } catch (e) {
      sendNativeMessage({ ok: false, error: e.message });
    }
  }
});

process.stdin.on('end', () => {
  stdinEnded = true;
  maybeExit();
});
// [/VERIFIED-GOLDEN]
