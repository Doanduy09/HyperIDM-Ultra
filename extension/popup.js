const API = 'http://127.0.0.1:17890/api/jobs';
const $ = id => document.getElementById(id);
const ACTIVE_STATUSES = new Set(['downloading', 'resolving', 'probing', 'muxing']);

chrome.storage.local.get(['autoCapture', 'showFloatBtn']).then(({ autoCapture = true, showFloatBtn = true }) => {
  $('auto').checked = autoCapture;
  if ($('floatBtn')) $('floatBtn').checked = showFloatBtn;
});
$('auto').onchange = e => chrome.storage.local.set({ autoCapture: e.target.checked });
if ($('floatBtn')) {
  $('floatBtn').onchange = e => chrome.storage.local.set({ showFloatBtn: e.target.checked });
}

let cachedToken = '';
let inFlight = false;

async function fetchTimed(url, headers, timeoutMs = 2500) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    return await fetch(url, { headers, signal: ac.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function getToken(refreshToken = false) {
  if (cachedToken && !refreshToken) return cachedToken;
  const resp = await chrome.runtime.sendMessage({ type: 'get-token', refresh: refreshToken }).catch(() => ({}));
  cachedToken = (resp && resp.token) || '';
  return cachedToken;
}

async function refresh() {
  if (inFlight) return;
  inFlight = true;
  try {
    let token = await getToken(false);
    const makeHeaders = t => (t ? { 'X-Duytai-Token': t, 'X-Duytai-Extension': '1' } : { 'X-Duytai-Extension': '1' });
    let res = await fetchTimed(API, makeHeaders(token));
    if (res.status === 401) {
      token = await getToken(true);
      if (!token) throw new Error('HTTP 401');
      res = await fetchTimed(API, makeHeaders(token));
    }
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const { jobs = [] } = await res.json();
    $('off').hidden = true;
    const active = jobs.filter(j => ACTIVE_STATUSES.has(j.status));
    const bps = active.reduce((s, j) => s + (j.currentSpeedBps || 0), 0);
    $('speed').textContent = (bps / 1048576).toFixed(2) + ' MB/s';
    $('jobs').innerHTML = '';
    for (const j of active.slice(0, 5)) {
      const pct = Math.max(0, Math.min(100, Number(j.progress || 0)));
      const d = document.createElement('div');
      d.className = 'job';
      const name = document.createElement('div');
      name.className = 'job-name';
      name.textContent = `${j.fileName || 'Tệp'} — ${pct.toFixed(1)}%`;
      const bar = document.createElement('div');
      bar.className = 'bar';
      const fill = document.createElement('i');
      fill.style.width = `${pct}%`;
      bar.appendChild(fill);
      d.append(name, bar);
      $('jobs').appendChild(d);
    }
  } catch (_) {
    $('off').hidden = false;
    $('speed').textContent = '0 MB/s';
    $('jobs').innerHTML = '';
  } finally {
    inFlight = false;
  }
}
refresh();
setInterval(refresh, 1000);
