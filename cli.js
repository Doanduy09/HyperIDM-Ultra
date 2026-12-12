#!/usr/bin/env node
// [VERIFIED-GOLDEN: part5-duytai-cli-entrypoint | 2026-12-04 | DO NOT MODIFY UNLESS TARGETED]
const os = require('os');
const path = require('path');
const { DownloadJob } = require('./engine');
const { version } = require('./package.json');

async function main() {
  const url = process.argv[2];
  if (!url || url === '--help' || url === '-h') {
    console.log(`Duytai v${version} CLI — Auto Max Download Accelerator`);
    console.log('Usage: duytai-cli <http(s)://url> [auto|1..128] [saveDir]');
    console.log('       duytai-cli repair <tệp-gốc> <bản-kê.json> <tệp-đầu-ra>');
    console.log('       duytai-cli repair-manifest <tệp-đúng> <bản-kê.json> <mirror> [mirror...]');
    process.exit(url ? 0 : 1);
  }
  if (url === '--version' || url === '-v') {
    console.log(`v${version}`);
    process.exit(0);
  }
  if (url === 'repair-manifest') {
    const [input, manifest, ...mirrors] = process.argv.slice(3);
    if (!input || !manifest || !mirrors.length) throw new Error('Cần tệp đã xác minh, đường dẫn bản kê mới và ít nhất một mirror');
    const { makeRepairManifest } = require('./verified-repair');
    console.log(JSON.stringify(await makeRepairManifest(input, manifest, mirrors), null, 2));
    return;
  }
  if (url === 'repair') {
    const [input, manifest, output] = process.argv.slice(3);
    if (!input || !manifest || !output) throw new Error('Cần tệp gốc, bản kê JSON và đường dẫn đầu ra');
    const { readRepairManifest, repairWithManifest } = require('./verified-repair');
    const result = await repairWithManifest(input, output, await readRepairManifest(manifest));
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  if (!/^https?:\/\//i.test(url)) {
    console.error(`❌ Invalid URL (must start with http:// or https://): ${url}`);
    process.exit(1);
  }
  const mode = (process.argv[3] || 'auto').toLowerCase();
  const maxConnections = Math.max(1, Math.min(128, parseInt(mode, 10) || 128));
  const saveDir = process.argv[4] || path.join(os.homedir(), 'Downloads', 'Duytai');

  const profile = mode === 'auto' ? 'Auto Max' : `${maxConnections} fixed connections`;
  console.log(`\n⚡ [Duytai v${version} 64-Bit] Starting download with ${profile}...`);
  console.log(`🔗 URL: ${url}`);

  const job = new DownloadJob({ url, maxConnections, connectionMode: mode === 'auto' ? 'auto' : 'manual', saveDir });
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
    if (process.env.DUYTAI_BENCH_METRICS === '1') {
      const { engineUsed, peakActiveWorkers, totalBytes, filePath } = state;
      console.log('DUYTAI_METRICS ' + JSON.stringify({ engineUsed, peakActiveWorkers, totalBytes, filePath }));
    }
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
