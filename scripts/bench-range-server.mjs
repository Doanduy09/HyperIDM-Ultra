#!/usr/bin/env node
/**
 * Local HTTP/1.1 Range fixture with per-connection throttle for fair multi-thread benches.
 * Usage: node scripts/bench-range-server.mjs [port=17991] [sizeMB=256] [perConnMBps=25]
 */
import http from 'http';

const port = parseInt(process.argv[2] || '17991', 10);
const sizeMB = parseInt(process.argv[3] || '256', 10);
const perConnMBps = parseFloat(process.argv[4] || '25');
const TOTAL = sizeMB * 1024 * 1024;
const BYTES_PER_SEC = Math.max(1, Math.floor(perConnMBps * 1024 * 1024));

// Deterministic repeating pattern (cheap to generate, stable SHA across runs)
function fillSlice(buf, absoluteOffset) {
  for (let i = 0; i < buf.length; i++) {
    const abs = absoluteOffset + i;
    buf[i] = (abs * 131 + ((abs >>> 8) & 0xff) + 17) & 0xff;
  }
}

const server = http.createServer((req, res) => {
  if (req.method === 'HEAD' || req.url === '/probe') {
    res.writeHead(200, {
      'Accept-Ranges': 'bytes',
      'Content-Length': String(TOTAL),
      'Content-Type': 'application/octet-stream',
      Server: 'BenchRangeCDN',
    });
    res.end();
    return;
  }

  const range = req.headers.range;
  let start = 0;
  let end = TOTAL - 1;
  let status = 200;

  if (range) {
    const m = /^bytes=(\d*)-(\d*)$/.exec(String(range).trim());
    if (!m) {
      res.writeHead(416, { 'Content-Range': `bytes */${TOTAL}` });
      res.end();
      return;
    }
    start = m[1] ? parseInt(m[1], 10) : 0;
    end = m[2] ? parseInt(m[2], 10) : TOTAL - 1;
    if (Number.isNaN(start) || Number.isNaN(end) || start > end || end >= TOTAL) {
      res.writeHead(416, { 'Content-Range': `bytes */${TOTAL}` });
      res.end();
      return;
    }
    status = 206;
  }

  const len = end - start + 1;
  const headers = {
    'Accept-Ranges': 'bytes',
    'Content-Type': 'application/octet-stream',
    'Content-Length': String(len),
    Server: 'BenchRangeCDN',
  };
  if (status === 206) headers['Content-Range'] = `bytes ${start}-${end}/${TOTAL}`;
  res.writeHead(status, headers);
  if (req.method === 'HEAD') {
    res.end();
    return;
  }

  let offset = start;
  const chunkSize = 64 * 1024;
  let closed = false;
  req.on('close', () => {
    closed = true;
  });

  const pump = () => {
    if (closed || offset > end) {
      if (!closed) res.end();
      return;
    }
    const n = Math.min(chunkSize, end - offset + 1);
    const buf = Buffer.allocUnsafe(n);
    fillSlice(buf, offset);
    offset += n;
    const ok = res.write(buf);
    // Throttle ~BYTES_PER_SEC per connection
    const delayMs = Math.max(1, Math.ceil((n / BYTES_PER_SEC) * 1000));
    if (!ok) {
      res.once('drain', () => setTimeout(pump, delayMs));
    } else {
      setTimeout(pump, delayMs);
    }
  };
  pump();
});

server.listen(port, '127.0.0.1', () => {
  console.log(
    JSON.stringify({
      ok: true,
      url: `http://127.0.0.1:${port}/bench.bin`,
      sizeMB,
      perConnMBps,
      totalBytes: TOTAL,
    })
  );
});
