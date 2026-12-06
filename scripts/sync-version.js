#!/usr/bin/env node
// [VERIFIED-GOLDEN: single-source-version-sync | 2026-12-04 | DO NOT MODIFY UNLESS TARGETED]
'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const version = String(pkg.version || '').trim();
const match = version.match(/^(\d+)\.(\d+)\.(\d+)$/);
if (!match) {
  console.error(`Invalid semver in package.json: ${version}`);
  process.exit(1);
}

const major = Number(match[1]);
const minor = Number(match[2]);
const patch = Number(match[3]);
const version4 = `${version}.0`;
const versionCode = String(major * 10000 + minor * 100 + patch);
const checkOnly = process.argv.includes('--check');

function replaceChecked(content, regex, replacement, label) {
  const probe = new RegExp(regex.source, regex.flags.replace('g', ''));
  if (!probe.test(content)) {
    throw new Error(`Pattern did not match (${label}): ${regex}`);
  }
  return content.replace(regex, replacement);
}

const targets = [
  {
    rel: 'HyperIDM.cs',
    apply: (s) => {
      let out = replaceChecked(s, /\[assembly:\s*AssemblyVersion\("[^"]+"\)\]/, `[assembly: AssemblyVersion("${version4}")]`, 'HyperIDM AssemblyVersion');
      out = replaceChecked(out, /\[assembly:\s*AssemblyFileVersion\("[^"]+"\)\]/, `[assembly: AssemblyFileVersion("${version4}")]`, 'HyperIDM AssemblyFileVersion');
      return replaceChecked(out, /\[assembly:\s*AssemblyInformationalVersion\("[^"]+"\)\]/, `[assembly: AssemblyInformationalVersion("${version}")]`, 'HyperIDM AssemblyInformationalVersion');
    },
  },
  {
    rel: 'SetupBootstrap.cs',
    apply: (s) => {
      let out = replaceChecked(s, /\[assembly:\s*AssemblyVersion\("[^"]+"\)\]/, `[assembly: AssemblyVersion("${version4}")]`, 'Setup AssemblyVersion');
      out = replaceChecked(out, /\[assembly:\s*AssemblyFileVersion\("[^"]+"\)\]/, `[assembly: AssemblyFileVersion("${version4}")]`, 'Setup AssemblyFileVersion');
      return replaceChecked(out, /\[assembly:\s*AssemblyInformationalVersion\("[^"]+"\)\]/, `[assembly: AssemblyInformationalVersion("${version}")]`, 'Setup AssemblyInformationalVersion');
    },
  },
  {
    rel: 'app.manifest',
    apply: (s) => replaceChecked(s, /(<assemblyIdentity\s+version=")[^"]+(")/, `$1${version4}$2`, 'app.manifest version'),
  },
  {
    rel: 'Install-HyperIDM.ps1',
    apply: (s) => replaceChecked(s, /(-Name\s+"DisplayVersion"\s+-Value\s+")[^"]+(")/, `$1${version}$2`, 'Install-HyperIDM DisplayVersion'),
  },
  {
    rel: 'public/index.html',
    apply: (s) => {
      let out = replaceChecked(s, /(<title>Duytai Downloader v)[0-9.]+( —)/, `$1${version}$2`, 'index.html title');
      out = replaceChecked(out, /(<span id="brandVersionLabel">Duytai v)[0-9.]+(<\/span>)/, `$1${version}$2`, 'index.html navbar brand');
      out = replaceChecked(out, /(Duytai 64-Bit v)[0-9.]+/g, `$1${version}`, 'index.html Duytai 64-Bit v');
      return replaceChecked(out, /(Động cơ Duytai v)[0-9.]+/g, `$1${version}`, 'index.html Engine v');
    },
  },
  {
    rel: 'macos/build-macos-app.sh',
    apply: (s) => {
      let out = replaceChecked(s, /(<key>CFBundleShortVersionString<\/key><string>)[^<]+(<\/string>)/, `$1${version}$2`, 'macOS CFBundleShortVersionString');
      return replaceChecked(out, /(<key>CFBundleVersion<\/key><string>)[^<]+(<\/string>)/, `$1${versionCode}$2`, 'macOS CFBundleVersion');
    },
  },
  {
    rel: 'macos/Install-Duytai-macOS.sh',
    apply: (s) => replaceChecked(s, /(Duytai Downloader v)[0-9.]+( - macOS Setup)/, `$1${version}$2`, 'macOS installer banner'),
  },
  {
    rel: 'macos/DuytaiMac.swift',
    apply: (s) => replaceChecked(s, /(Duytai Downloader v)[0-9.]+( — Cần Node\.js Runtime)/, `$1${version}$2`, 'DuytaiMac.swift diag version'),
  },
  {
    rel: 'extension/manifest.json',
    apply: (s) => replaceChecked(s, /("version"\s*:\s*")[^"]+(")/, `$1${version}$2`, 'extension manifest version'),
  },
  {
    rel: 'android/app/build.gradle.kts',
    apply: (s) => {
      let out = replaceChecked(s, /(versionCode\s*=\s*)\d+/, `$1${versionCode}`, 'Android versionCode');
      return replaceChecked(out, /(versionName\s*=\s*")[^"]+(")/, `$1${version}$2`, 'Android versionName');
    },
  },
  {
    rel: 'android/app/src/main/java/com/doanduy/duytai/service/DownloadForegroundService.kt',
    apply: (s) => replaceChecked(s, /(Duytai Engine v)[0-9.]+( sẵn sàng)/, `$1${version}$2`, 'Android ForegroundService version'),
  },
  {
    rel: 'README.md',
    apply: (s) => {
      let out = replaceChecked(s, /(Duytai Downloader \(v)[0-9.]+(\))/, `$1${version}$2`, 'README header version');
      out = replaceChecked(out, /(Duytai Engine v)[0-9.]+/g, `$1${version}`, 'README Engine version');
      return replaceChecked(out, /(Duytai Core v)[0-9.]+/g, `$1${version}`, 'README Core version');
    },
  },
  {
    rel: 'native/duytai-turbo/main.go',
    apply: (s) => replaceChecked(s, /(turboAppVersion\s*=\s*")[^"]+(")/, `$1${version}$2`, 'native/duytai-turbo turboAppVersion'),
  },
];

let drifted = [];
for (const t of targets) {
  const full = path.join(ROOT, t.rel);
  const before = fs.readFileSync(full, 'utf8');
  const after = t.apply(before);
  if (before !== after) {
    if (checkOnly) {
      drifted.push(t.rel);
    } else {
      fs.writeFileSync(full, after, 'utf8');
      console.log(`[SYNCED] ${t.rel} -> ${version} (${versionCode})`);
    }
  }
}

if (checkOnly) {
  if (drifted.length > 0) {
    console.error(`Version drift detected against package.json (${version}): ${drifted.join(', ')}`);
    process.exit(1);
  }
  console.log(`[OK] All ${targets.length} platform manifests match v${version} (code ${versionCode})`);
}
// [/VERIFIED-GOLDEN]
