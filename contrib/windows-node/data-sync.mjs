/* Take the profiles' data along, and bring it back on another computer.
 *
 * The API keeps everything a profile owns in <DATA_DIR>/state-<uid>.json: the plan, the
 * workouts, the weigh-ins, the settings. The rest of that folder belongs to the instance and
 * never leaves the machine — db.json (accounts and password hashes), `secret`, vapid.json,
 * coach.json (the Coach's credentials). This copies the state files into a backup folder that
 * lives in a git repository of its own (a private one: see below), where git carries them, and
 * on another machine files them back under the account of the instance there, whatever id it
 * was given.
 *
 * The backup folder is `BACKUP_DIR` in .env (relative to the checkout's root, as DATA_DIR is;
 * a folder such as <clone of the data repository>/opengym), else --backup-dir, else userdata/
 * next to this script.
 *
 *   node data-sync.mjs                 say what the data folder and the backup folder each hold
 *   node data-sync.mjs backup          data folder -> backup folder, commit, push
 *                       --no-commit    only copy (no git at all)
 *                       --no-push      commit, leave the push to you
 *   node data-sync.mjs restore         backup folder -> data folder, under this instance's account
 *                       --pull         git pull --ff-only in the data repository first
 *                       --uid ID       which account, when the instance has more than one
 *                       --from FILE    which snapshot, when the backup folder has more than one
 *                       --force        even while the server is running
 *   Options of both: --data-dir DIR, --backup-dir DIR, --env-file FILE
 *
 * backup will not commit while the repository holding the backup folder is a public one (it
 * asks through gh): the snapshot is personal data. Not what the account was given on the other
 * machine, the photos and videos under uploads/, nor the Coach's own files travel with it.
 *
 * Usage: node data-sync.mjs <command> [options] [repo-dir] [env-file]
 *   Without them the checkout is found by walking up from this file, as serve.mjs does.
 */
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

// ── arguments ───────────────────────────────────────────────────────────────
const args = process.argv.slice(2);
const COMMANDS = ['status', 'backup', 'restore'];
const flags = new Set(['--no-commit', '--no-push', '--pull', '--force']);
const valued = new Set(['--uid', '--from', '--data-dir', '--backup-dir', '--env-file']);
const opt = { _: [] };
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (flags.has(a)) opt[a.slice(2)] = true;
  else if (valued.has(a)) opt[a.slice(2)] = args[++i];
  else opt._.push(a);
}
const command = COMMANDS.includes(opt._[0]) ? opt._.shift() : 'status';
if (opt._[0] && opt._[0].startsWith('-')) { console.error(`data-sync.mjs: unknown option ${opt._[0]}`); process.exit(2); }

// ── where things are ────────────────────────────────────────────────────────
const HERE = path.dirname(fileURLToPath(import.meta.url));
const isRepo = dir => !!dir && fs.existsSync(path.join(dir, 'api', 'server.js')) && fs.existsSync(path.join(dir, 'frontend', 'package.json'));
function findRepo() {
  if (opt._[0]) return path.resolve(opt._[0]);
  for (let dir = HERE, up = 0; dir && up < 4; dir = path.dirname(dir), up++) if (isRepo(dir)) return dir;
  return null;
}
const ROOT = findRepo();
if (!ROOT) {
  console.error('data-sync.mjs: could not find the openGym checkout. Pass its directory: node data-sync.mjs <command> <repo-dir>');
  process.exit(2);
}
const ENV_FILE = opt['env-file'] ? path.resolve(opt['env-file']) : path.join(ROOT, '.env');

// KEY=value per line, # comments, optional quotes around the value: the same reading as
// serve.mjs, so both agree on where the data folder is.
function loadEnv(file) {
  const env = {};
  try {
    for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
      const m = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
      if (m) env[m[1]] = m[2].replace(/^(['"])(.*)\1$/, '$2');
    }
  } catch { /* no file: the API's own defaults apply */ }
  return env;
}
const env = loadEnv(ENV_FILE);
// A relative DATA_DIR or BACKUP_DIR is taken from the checkout's root (compose mounts ./data
// at /data).
const under = v => (path.isAbsolute(v) ? v : path.join(ROOT, v));
const DATA_DIR = opt['data-dir'] ? path.resolve(opt['data-dir']) : under(env.DATA_DIR || 'data');
const BACKUP_DIR = opt['backup-dir'] ? path.resolve(opt['backup-dir'])
  : env.BACKUP_DIR ? under(env.BACKUP_DIR) : path.join(HERE, 'userdata');
const API_PORT = parseInt(env.PORT || '3000', 10);
const WEB_PORT = parseInt(env.WEB_PORT || '8080', 10);

const die = message => { console.error(`data-sync.mjs: ${message}`); process.exit(1); };
const readJson = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const exists = file => { try { return fs.statSync(file).isFile(); } catch { return false; } };
const stampOf = t => new Date(t).toLocaleString('sv-SE').slice(0, 16);   // 2026-12-17 14:35, local time
const describe = (name, S) => `${name}  revision ${S?._rev ?? '-'}  ${Array.isArray(S?.workouts) ? S.workouts.length : '-'} workouts  ${Array.isArray(S?.routines) ? S.routines.length : '-'} routines  written ${S?._ts ? stampOf(S._ts) : '-'}`;

// Every state file of a folder, by uid: state-<uid>.json
function statesIn(dir) {
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const name of fs.readdirSync(dir).sort()) {
    const m = /^state-(.+)\.json$/.exec(name);
    if (m) out.push({ uid: m[1], file: path.join(dir, name) });
  }
  return out;
}

// ── git, and the one thing it must never do ─────────────────────────────────
const run = (cmd, cmdArgs, cwd) => execFileSync(cmd, cmdArgs, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const firstLine = e => String(e.stderr || e.message || e).trim().split('\n')[0] || 'failed';
const git = (gitArgs, cwd) => run('git', gitArgs, cwd);

// The repository a folder belongs to (its root), or null when it is in none.
const repoOf = dir => { try { return git(['rev-parse', '--show-toplevel'], dir) || null; } catch { return null; } };

// Whether a repository pushes to a private one. Asked of gh, which knows the host of that
// repository's remote; anything it cannot answer counts as public.
function remoteIsPrivate(cwd) {
  let url;
  try { url = git(['remote', 'get-url', '--push', 'origin'], cwd); } catch { return { ok: false, why: 'the repository has no origin to push to' }; }
  // https://github.com/owner/repo.git, git@github.com:owner/repo.git, ssh://git@host/owner/repo
  const m = /^(?:https?:\/\/|ssh:\/\/)?(?:git@)?([^:/]+)[:/]([^/]+\/[^/]+?)(?:\.git)?\/?$/.exec(url);
  if (!m) return { ok: false, why: `could not read the origin address (${url})` };
  const [host, slug] = [m[1], m[2]];
  try {
    const j = JSON.parse(run('gh', ['repo', 'view', slug, '--json', 'isPrivate,visibility'], cwd));
    return j.isPrivate === true ? { ok: true } : { ok: false, why: `${slug} is ${j.visibility}` };
  } catch (e) {
    return { ok: false, why: `gh could not say whether ${slug} is private (${host}): ${firstLine(e)}` };
  }
}

// The server reads the file on every request, so a restore under it is picked up at once —
// but a device pushing while it is replaced would have its write lost.
const listening = port => new Promise(resolve => {
  const s = net.connect({ host: '127.0.0.1', port });
  const done = ok => { s.destroy(); resolve(ok); };
  s.setTimeout(500);
  s.on('connect', () => done(true));
  s.on('error', () => done(false));
  s.on('timeout', () => done(false));
});

async function main() {
  if (!opt['data-dir'] && !fs.existsSync(ENV_FILE)) {
    console.log(`data-sync.mjs: no ${ENV_FILE}: using <repo>/data for the data folder (copy .env.example to .env first).`);
  }

  if (command === 'status') {
    const data = statesIn(DATA_DIR), kept = statesIn(BACKUP_DIR);
    console.log(`data folder:   ${DATA_DIR}`);
    if (!data.length) console.log('  (no profile has synced yet)');
    for (const { uid, file } of data) {
      if (!exists(file)) continue;
      let S; try { S = readJson(file); } catch { console.log(`  ${path.basename(file)}  (unreadable)`); continue; }
      const snap = kept.find(k => k.uid === uid);
      const snapS = snap && exists(snap.file) ? readJson(snap.file) : null;
      const relation = !snapS ? '  -> no snapshot yet, run backup' : (snapS._ts || 0) < (S._ts || 0) ? '  -> newer than the snapshot, run backup' : (snapS._ts || 0) > (S._ts || 0) ? '  -> older than the snapshot, run restore' : '  -> same as the snapshot';
      console.log('  ' + describe(path.basename(file), S) + relation);
    }
    const repo = repoOf(BACKUP_DIR);
    console.log(`backup folder: ${BACKUP_DIR}`);
    console.log(repo ? `  in the repository ${repo}` : '  (not inside a git repository)');
    if (!kept.length) console.log('  (empty)');
    for (const { uid, file } of kept) {
      if (!exists(file)) continue;
      let S; try { S = readJson(file); } catch { console.log(`  ${path.basename(file)}  (unreadable)`); continue; }
      if (!data.some(d => d.uid === uid)) console.log('  ' + describe(path.basename(file), S) + "  -> no such profile here; restore files it under this instance's own");
    }
    return;
  }

  // The repository that carries the snapshots: backup commits there, restore pulls there.
  const repo = repoOf(BACKUP_DIR);

  if (command === 'backup') {
    if (!opt['no-commit']) {
      if (!repo) die(`${BACKUP_DIR} is not inside a git repository. Clone your data repository and point BACKUP_DIR in .env at a folder in it (or pass --backup-dir), or pass --no-commit to only copy.`);
      const r = remoteIsPrivate(repo);
      if (!r.ok) die(`refusing to commit: ${r.why}. The snapshot is personal data: the repository that carries it has to be private. (--no-commit only copies.)`);
    }
    const data = statesIn(DATA_DIR).filter(({ file }) => exists(file));
    if (!data.length) die(`no state-<uid>.json in ${DATA_DIR} yet: a profile has to sign in and sync before there is anything to take along.`);
    fs.mkdirSync(BACKUP_DIR, { recursive: true });
    const written = [];
    for (const { file } of data) {
      const S = readJson(file);
      // The server's own notes of what it put back into a document; it keeps fresh ones.
      delete S._prior;
      delete S._unstamped;
      // Spelled out line by line, so a diff reads as the sets and settings that changed.
      const text = JSON.stringify(S, null, 2) + '\n';
      const to = path.join(BACKUP_DIR, path.basename(file));
      if (!exists(to) || fs.readFileSync(to, 'utf8') !== text) { fs.writeFileSync(to, text); written.push(to); }
      console.log('  ' + describe(path.basename(to), S));
    }
    if (opt['no-commit']) { console.log(`Copied ${written.length ? written.length + ' file(s)' : 'nothing new'} to ${BACKUP_DIR} (not committed).`); return; }
    // Only the state files: whatever else the folder holds is committed by whoever put it there.
    const files = data.map(({ file }) => path.relative(repo, path.join(BACKUP_DIR, path.basename(file))).split(path.sep).join('/'));
    git(['add', '--', ...files], repo);
    if (!git(['status', '--porcelain', '--', ...files], repo)) { console.log('The snapshot is already up to date.'); return; }
    git(['commit', '-q', '-m', `${path.basename(BACKUP_DIR)}: snapshot ${stampOf(Date.now())}`, '--', ...files], repo);
    console.log(`Committed ${written.length} state file(s).`);
    if (opt['no-push']) { console.log('Not pushed (--no-push).'); return; }
    try { git(['push'], repo); console.log('Pushed.'); }
    catch (e) { die(`committed, but the push failed: ${firstLine(e)}. If another computer pushed a snapshot meanwhile: git pull --rebase there, then git push.`); }
    return;
  }

  // restore
  if (opt.pull) {
    if (!repo) die(`--pull: ${BACKUP_DIR} is not inside a git repository.`);
    try { git(['pull', '--ff-only'], repo); console.log('Pulled.'); }
    catch (e) { die(`git pull failed: ${firstLine(e)}`); }
  }
  const running = (await listening(API_PORT)) || (await listening(WEB_PORT));
  if (running && !opt.force) {
    die(`the server is running (port ${API_PORT} or ${WEB_PORT}): stop it first, so that no device pushes while its file is replaced. --force goes ahead anyway.`);
  }
  if (!fs.existsSync(DATA_DIR)) die(`no data folder at ${DATA_DIR}: start the server once and create the profile, then restore.`);
  let users = [];
  try { users = (readJson(path.join(DATA_DIR, 'db.json'))?.users || []).map(u => u?.id).filter(id => typeof id === 'string' && id); } catch { /* no db.json yet */ }
  let uid = opt.uid;
  if (!uid) {
    if (!users.length) die(`no profile on this instance yet (${DATA_DIR}\\db.json has none). Start the server, create the profile, then restore.`);
    if (users.length > 1) die(`this instance has several profiles: pass --uid with one of ${users.join(', ')}.`);
    [uid] = users;
  }
  const kept = statesIn(BACKUP_DIR);
  let from = opt.from ? path.resolve(opt.from) : path.join(BACKUP_DIR, `state-${uid}.json`);
  if (!exists(from)) {
    if (kept.length === 1) from = kept[0].file;
    else if (!kept.length) die(`nothing to restore: ${BACKUP_DIR} holds no state-<uid>.json (was backup run on the other computer, and pulled here?).`);
    else die(`the backup folder holds several snapshots and none for this profile: pass --from with one of ${kept.map(k => path.basename(k.file)).join(', ')}.`);
  }
  const snap = readJson(from);
  if (!snap || typeof snap !== 'object' || !Array.isArray(snap.workouts)) die(`${from} is not a state document.`);
  const target = path.join(DATA_DIR, `state-${uid}.json`);
  const cur = exists(target) ? readJson(target) : null;
  if (cur) {
    const bak = `${target}.bak-${new Date().toISOString().replace(/[-:]/g, '').slice(0, 15)}`;
    fs.copyFileSync(target, bak);
    console.log(`The file already here is kept as ${path.basename(bak)}.`);
  }
  const next = JSON.parse(JSON.stringify(snap));
  // Filed the way the server files a write of its own (api/server.js writeStateAs): one
  // revision further than anything a device has seen, so each of them takes this copy over
  // what it holds.
  const stamps = await import(pathToFileURL(path.join(ROOT, 'api', 'sync-stamps.js')).href);
  const t = Math.max(Date.now(), stamps.highestStamp(cur) + 1, stamps.highestStamp(next) + 1);
  if (cur) stamps.stampPut(cur, next, { stamped: true, now: t });
  next._rev = Math.max(cur?._rev || 0, snap._rev || 0) + 1;
  next._ts = t;
  // The write ids come along as the server keeps them: the ancestors, then the one current
  // before this write (the instance's own when it had a file, else the snapshot's).
  const before = cur || snap;
  next._wids = [...(Array.isArray(before._wids) ? before._wids : []), ...(before._wid ? [before._wid] : [])].filter(x => typeof x === 'string').slice(-50);
  next._wid = crypto.randomBytes(8).toString('hex');
  delete next.active;
  const tmp = `${target}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(next));
  fs.renameSync(tmp, target);
  console.log(`Restored ${path.basename(from)} as ${path.basename(target)}.\n  ` + describe(path.basename(target), next));
  console.log(cur ? '  Start the server; every device picks it up on its next sync.' : '  Start the server and sign in; the profile finds its plan and history there.');
}

main().catch(e => die(e && e.stack ? e.stack.split('\n').slice(0, 3).join('\n') : String(e)));
