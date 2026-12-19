// Publish the site to GitHub: commit everything, push to main, enable GitHub Pages (/docs), verify.
//
// Usage:
//   GITHUB_TOKEN=github_pat_xxx node scripts/publish.mjs
//
// The token needs permission to push to Precido2/311ratcompliant and to
// administer GitHub Pages for it (fine-grained: Contents + Pages + Workflows;
// classic: repo + workflow).

import fs from 'node:fs';
import path from 'node:path';
import git from 'isomorphic-git';
import http from 'isomorphic-git/http/node';

const ROOT = path.resolve(import.meta.dirname, '..');
const OWNER = 'Precido2', REPO = '311ratcompliant';
const TOKEN = process.env.GITHUB_TOKEN;
const BRANCH = 'main';
if (!TOKEN) { console.error('GITHUB_TOKEN env var is required'); process.exit(1); }

const SKIP_DIRS = new Set(['.git', 'node_modules', '.claude', 'raw']);
const SKIP_FILES = new Set(['.deploy_token', 'data/state.json', '.DS_Store']);
const SKIP_PREFIX = ['scripts/probe-', 'scripts/migrate_'];

function walk(dir, rel = '') {
  const out = [];
  for (const name of fs.readdirSync(dir)) {
    const r = rel ? rel + '/' + name : name;
    const full = path.join(dir, name);
    const st = fs.statSync(full);
    if (st.isDirectory()) { if (!SKIP_DIRS.has(name)) out.push(...walk(full, r)); }
    else if (!SKIP_FILES.has(r) && !SKIP_PREFIX.some(p => r.startsWith(p)) && !r.endsWith('.log')) out.push(r);
  }
  return out;
}

const api = (method, url, body) => fetch(`https://api.github.com${url}`, {
  method,
  headers: { Authorization: `Bearer ${TOKEN}`, Accept: 'application/vnd.github+json', 'Content-Type': 'application/json', 'User-Agent': 'ratline-publish' },
  body: body ? JSON.stringify(body) : undefined,
});

// 1. init + commit
if (!fs.existsSync(path.join(ROOT, '.git'))) await git.init({ fs, dir: ROOT, defaultBranch: BRANCH });
const files = walk(ROOT);
console.log(`staging ${files.length} files…`);
let bytes = 0;
for (const f of files) {
  bytes += fs.statSync(path.join(ROOT, f)).size;
  await git.add({ fs, dir: ROOT, filepath: f });
}
console.log(`staged ${(bytes / 1048576).toFixed(1)} MB`);
const status = await git.statusMatrix({ fs, dir: ROOT });
const changed = status.filter(([, h, w]) => h !== w || w === 2);
if (changed.length) {
  const sha = await git.commit({
    fs, dir: ROOT, message: `Ratline: national 311 rat complaint map\n\nConsolidated rodent complaints from ${files.filter(f => f.startsWith('docs/data/')).length} data files across U.S. city 311 systems, plus the open-source fetch/build pipeline and static web app.`,
    author: { name: 'Precido2', email: 'Precido2@users.noreply.github.com' },
  });
  console.log('committed', sha.slice(0, 10), `(${changed.length} files changed)`);
} else {
  console.log('working tree clean — nothing new to commit');
}

// 2. push to main
const WORKFLOW = '.github/workflows/update-data.yml';
const doPush = () => git.push({
  fs, http, dir: ROOT,
  url: `https://github.com/${OWNER}/${REPO}.git`,
  ref: BRANCH, remoteRef: BRANCH,
  onAuth: () => ({ username: 'x-access-token', password: TOKEN }),
  onAuthFailure: () => { throw new Error('GitHub authentication failed'); },
});
console.log('pushing to GitHub…');
let pushRes;
try {
  pushRes = await doPush();
} catch (e) {
  const msg = JSON.stringify(e);
  if (!/workflow/i.test(msg)) throw e;
  console.log('Token lacks the "workflow" scope — pushing without the Actions workflow file, then adding it via the API.');
  await git.remove({ fs, dir: ROOT, filepath: WORKFLOW });
  await git.commit({
    fs, dir: ROOT, message: 'Initial commit without workflow file (added via API)',
    author: { name: 'Precido2', email: 'Precido2@users.noreply.github.com' },
  });
  pushRes = await doPush();
}
const refOk = pushRes?.refs?.[`refs/heads/${BRANCH}`]?.ok;
console.log('push:', refOk ? 'OK' : JSON.stringify(pushRes).slice(0, 400));
if (!refOk) throw new Error('push did not succeed');

// 2b. add the workflow file via the Contents API (may also be gated on the workflow permission)
{
  const wf = fs.readFileSync(path.join(ROOT, WORKFLOW));
  const r = await api('PUT', `/repos/${OWNER}/${REPO}/contents/${WORKFLOW}`, {
    message: 'Add scheduled data-refresh workflow',
    content: wf.toString('base64'),
  });
  console.log('workflow file via API:', r.status === 201 || r.status === 200 ? 'added' : `${r.status} ${(await r.text()).slice(0, 160)}`);
}

// 3. enable Pages from /docs on main
let pages = await api('GET', `/repos/${OWNER}/${REPO}/pages`);
if (pages.status === 404) {
  const r = await api('POST', `/repos/${OWNER}/${REPO}/pages`, { source: { branch: BRANCH, path: '/docs' } });
  console.log('enable Pages:', r.status, (await r.text()).slice(0, 200));
} else {
  console.log('Pages already configured:', pages.status);
}

// 4. wait for the deployment and verify
const url = `https://${OWNER.toLowerCase()}.github.io/${REPO.toLowerCase()}/`;
for (let i = 0; i < 40; i++) {
  await new Promise(r => setTimeout(r, 6000));
  try {
    const r = await fetch(url + 'data/manifest.json', { cache: 'no-store' });
    if (r.ok) {
      const m = await r.json();
      console.log(`LIVE: ${url} — manifest generated_at ${m.generated_at}, ${m.cities.length} cities, ${m.totals.complaints} records`);
      process.exit(0);
    }
    console.log(`  waiting for Pages… (${r.status})`);
  } catch (e) { console.log('  waiting for Pages…', e.message); }
}
console.log('Pages not confirmed live yet — check the Actions tab of the repo.');
process.exit(2);
