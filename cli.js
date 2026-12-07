#!/usr/bin/env node
// [VERIFIED-GOLDEN: part5-duytai-cli-entrypoint | 2026-12-04 | DO NOT MODIFY UNLESS TARGETED]
const os = require('os');
const path = require('path');
const { DownloadJob } = require('./engine');
const { version } = require('./package.json');

async function main() {
  const url = process.argv[2];
  if (!url || url === '--help' || url === '-h') {
    console.log(`Duytai v${version} CLI — 64/128-Thread Download Accelerator`);
    console.log('Usage: duytai-cli <http(s)://url> [maxConnections=128] [saveDir]');
    process.exit(url ? 0 : 1);
  }
  if (url === '--version' || url === '-v') {
    console.log(`v${version}`);
    process.exit(0);
  }
  if (!/^https?:\/\//i.test(url)) {
    console.error(`❌ Invalid URL (must start with http:// or https://): ${url}`);
    process.exit(1);
  }
  const maxConnections = Math.max(1, Math.min(128, parseInt(process.argv[3] || '128', 10) || 128));
  const saveDir = process.argv[4] || path.join(os.homedir(), 'Downloads', 'Duytai');

  console.log(`\n⚡ [Duytai v${version} 64-Bit] Starting download with ${maxConnections} parallel connections...`);
  console.log(`🔗 URL: ${url}`);

  const job = new DownloadJob({ url, maxConnections, saveDir });
  let settled = false;

  const onSignal = async () => {
    if (settled) return;
    settled = true;
    console.error('\n\n⏹️ Interrupted — saving resume journal...');
    await job.pause().catch(() => {});
    process.exit(130);
  };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);

  job.on('update', (state) => {
    if (settled) return;
    const mbps = (state.currentSpeedBps / (1024 * 1024)).toFixed(2);
    const peak = (state.peakSpeedBps / (1024 * 1024)).toFixed(2);
    const dlMB = (state.downloadedBytes / (1024 * 1024)).toFixed(2);
    const totMB = state.totalBytes > 0 ? (state.totalBytes / (1024 * 1024)).toFixed(2) : '?';
    process.stdout.write(
      `\r[${state.status.toUpperCase()}] ${state.progress}% (${dlMB}/${totMB} MB) | Speed: ${mbps} MB/s (Peak: ${peak} MB/s) | Steals: ${state.stealCount}\x1b[K`
    );
    if (state.status === 'error') {
      settled = true;
      console.error(`\n\n❌ DOWNLOAD FAILED: ${state.error || 'Unknown error'}`);
      process.exit(1);
    }
  });

  job.on('completed', (state) => {
    if (settled) return;
    settled = true;
    const sec = (state.elapsedMs / 1000).toFixed(2);
    const avgMBps = state.elapsedMs > 0
      ? ((state.totalBytes / (1024 * 1024)) / (state.elapsedMs / 1000)).toFixed(2)
      : '0.00';
    const peakMBps = (state.peakSpeedBps / (1024 * 1024)).toFixed(2);
    console.log(`\n\n✅ DOWNLOAD COMPLETED (0ms Zero-Rebuild In-Place Write)!`);
    console.log(`📄 Saved to   : ${state.filePath}`);
    console.log(`📦 Total Size : ${(state.totalBytes / (1024 * 1024)).toFixed(2)} MB`);
    console.log(`⏱️ Elapsed    : ${sec}s (Rebuild Stall: 0 ms)`);
    console.log(`🚀 Avg Speed  : ${avgMBps} MB/s (${(avgMBps * 8).toFixed(1)} Mbps) | Peak: ${peakMBps} MB/s`);
    console.log(`🌐 CDN IPs    : ${(state.cdnIps || []).join(', ')}`);
    console.log(`⚡ Work-Steals: ${state.stealCount}\n`);
    process.exit(0);
  });

  await job.start();
  if (!settled && job.status === 'error') {
    settled = true;
    console.error(`\n\n❌ DOWNLOAD FAILED: ${job.error || 'Unknown error'}`);
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(`\n❌ Fatal CLI error: ${(err && err.message) || err}`);
  process.exit(1);
});
// [/VERIFIED-GOLDEN]
