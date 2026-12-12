import { execFileSync } from 'node:child_process';

const [repo, tag, rawRun, ...flags] = process.argv.slice(2);
const runId = Number(rawRun);
if (!/^[\w.-]+\/[\w.-]+$/.test(repo || '') || !/^v\d+\.\d+\.\d+$/.test(tag || '') ||
    !Number.isSafeInteger(runId) || runId < 1 || flags.some(flag => flag !== '--apply')) {
  throw new Error('Usage: node scripts/prune-windows-artifacts.mjs owner/repo vX.Y.Z run-id [--apply]');
}

const root = 'repos/' + repo;
function api(route, extra = []) {
  const response = execFileSync('gh', ['api', root + route, ...extra], { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
  return response.trim() ? JSON.parse(response) : null;
}

const release = api('/releases/latest');
const required = ['Duytai-Setup.exe', 'Duytai.exe', 'Duytai-Browser-Extension.zip', 'SHA256SUMS.txt'];
if (release.tag_name !== tag || release.draft || release.prerelease ||
    !required.every(name => release.assets.some(asset =>
      asset.name === name && asset.state === 'uploaded' && asset.size > 0 && /^sha256:[a-f0-9]{64}$/.test(asset.digest || '')))) {
  throw new Error('The latest stable release must have all verified Windows assets before cleaning old builds');
}

const current = api('/actions/runs/' + runId);
const tagCommit = api('/commits/' + encodeURIComponent(tag));
if (current.head_sha !== tagCommit.sha || current.path !== '.github/workflows/release-all.yml' ||
    current.status === 'completed' && current.conclusion !== 'success') {
  throw new Error('The verified release must point to the commit built by the reference workflow');
}

const runs = api('/actions/workflows/' + current.workflow_id + '/runs?branch=main&status=completed&per_page=100', ['--paginate', '--slurp']);
const oldRuns = new Set(runs.flatMap(page => page.workflow_runs)
  .filter(run => run.id !== runId && run.run_number < current.run_number).map(run => run.id));
const artifacts = api('/actions/artifacts?name=Duytai-Windows&per_page=100', ['--paginate', '--slurp']);
const obsolete = artifacts.flatMap(page => page.artifacts).filter(artifact =>
  artifact.name === 'Duytai-Windows' && !artifact.expired && oldRuns.has(artifact.workflow_run?.id));

const apply = flags.includes('--apply');
console.log(JSON.stringify({ tag, currentRun: runId, oldWindowsArtifacts: obsolete.map(({ id, size_in_bytes, workflow_run }) =>
  ({ id, bytes: size_in_bytes, runId: workflow_run.id })), mode: apply ? 'apply' : 'dry-run' }, null, 2));
if (apply) {
  for (const artifact of obsolete) api('/actions/artifacts/' + artifact.id, ['--method', 'DELETE']);
  console.log('Removed ' + obsolete.length + ' obsolete Windows Actions artifacts.');
}
