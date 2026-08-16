'use strict';
// Best-effort recovery of an agent's native conversation/session id from the agent
// CLI's OWN on-disk session store, keyed by the pane's cwd. Used when herdr didn't
// report an agent_session ref at snapshot time (detection lag, or the integration
// doesn't surface one on this platform). The newest store entry for the pane's cwd
// is almost always the conversation that was live in that pane.
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');

const HOME = os.homedir();
const UUID_RE = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

function mtimeMs(p) { try { return fs.statSync(p).mtimeMs; } catch { return 0; } }
function listDir(p) { try { return fs.readdirSync(p); } catch { return []; } }
function isDir(p) { try { return fs.statSync(p).isDirectory(); } catch { return false; } }

// First line of a file. Codex session_meta lines embed the agent's full base
// instructions and can run to hundreds of KB, so grow the read until we hit \n.
function readFirstLine(file, cap = 4 * 1024 * 1024) {
  const fd = fs.openSync(file, 'r');
  try {
    const chunk = Buffer.alloc(65536);
    let text = '';
    let pos = 0;
    while (pos < cap) {
      const n = fs.readSync(fd, chunk, 0, chunk.length, pos);
      if (n <= 0) break;
      text += chunk.slice(0, n).toString('utf8');
      pos += n;
      const nl = text.indexOf('\n');
      if (nl !== -1) return text.slice(0, nl);
    }
    return text;
  } finally {
    fs.closeSync(fd);
  }
}

const normCwd = (c) => String(c || '').replace(/[\\/]+$/, '');
// Windows and (default) macOS filesystems are case-insensitive; Linux is not.
const FOLD = process.platform === 'win32' || process.platform === 'darwin';
const foldCase = (s) => (FOLD ? s.toLowerCase() : s);
const sameCwd = (a, b) => foldCase(normCwd(a)) === foldCase(normCwd(b));

// ---- per-agent store readers: (cwd) -> [{ value, at }] -----------------------

// claude: ~/.claude/projects/<munged cwd>/<session-uuid>.jsonl
// munge = every non-alphanumeric character becomes '-'.
function claude(cwd) {
  const munged = normCwd(cwd).replace(/[^A-Za-z0-9]/g, '-');
  const dir = path.join(HOME, '.claude', 'projects', munged);
  return listDir(dir)
    .filter((f) => f.endsWith('.jsonl') && UUID_RE.test(f.slice(0, -6)))
    .map((f) => ({ value: f.slice(0, -6), at: mtimeMs(path.join(dir, f)) }));
}

// codex: ~/.codex/sessions/YYYY/MM/DD/rollout-<ts>-<id>.jsonl; the first line is a
// session_meta record carrying payload.{id,cwd}. Skip subagent threads — resuming
// one would rejoin a worker, not the conversation the pane showed.
function codex(cwd) {
  const root = path.join(HOME, '.codex', 'sessions');
  const files = [];
  for (const y of listDir(root))
    for (const m of listDir(path.join(root, y)))
      for (const d of listDir(path.join(root, y, m)))
        for (const f of listDir(path.join(root, y, m, d)))
          if (f.startsWith('rollout-') && f.endsWith('.jsonl'))
            files.push(path.join(root, y, m, d, f));
  files.sort((a, b) => mtimeMs(b) - mtimeMs(a));
  const out = [];
  for (const f of files.slice(0, 50)) { // only crack open the recent ones
    try {
      const meta = JSON.parse(readFirstLine(f));
      const p = meta && meta.payload;
      if (!p || !p.id || !sameCwd(p.cwd, cwd)) continue;
      if (p.thread_source === 'subagent' || (p.source && p.source.subagent)) continue;
      out.push({ value: p.id, at: mtimeMs(f) });
    } catch { /* not a session file we understand */ }
  }
  return out;
}

// copilot: ~/.copilot/session-state/<session-id>/workspace.yaml with cwd: and id:.
function copilot(cwd) {
  const root = path.join(HOME, '.copilot', 'session-state');
  const out = [];
  for (const d of listDir(root)) {
    const y = path.join(root, d, 'workspace.yaml');
    try {
      const text = fs.readFileSync(y, 'utf8');
      const cm = text.match(/^cwd:\s*(.+?)\s*$/m);
      if (!cm || !sameCwd(cm[1], cwd)) continue;
      const im = text.match(/^id:\s*(\S+)/m);
      out.push({ value: im ? im[1] : d, at: mtimeMs(y) });
    } catch { /* no workspace.yaml — not a session dir */ }
  }
  return out;
}

// pi: $PI_CODING_AGENT_SESSION_DIR or ~/.pi/agent/sessions/<munged cwd>/<ts>_<uuid>.jsonl
// (and <ts>_<uuid>/ dirs). The session uuid follows the leading ISO timestamp,
// separated by '_'.
function pi(cwd) {
  const root = process.env.PI_CODING_AGENT_SESSION_DIR
    || path.join(HOME, '.pi', 'agent', 'sessions');
  // pi's own munge (session-manager.js): strip one leading sep, replace / \ : with -, wrap in --.
  const munged = '--' + normCwd(cwd).replace(/^[/\\]/, '').replace(/[/\\:]/g, '-') + '--';
  const dir = path.join(root, munged);
  const out = [];
  for (const name of listDir(dir)) {
    const after = name.split('_').slice(1).join('_'); // drop leading timestamp
    const id = after.replace(/\.jsonl$/, '');
    if (!UUID_RE.test(id)) continue;
    out.push({ value: id, at: mtimeMs(path.join(dir, name)) });
  }
  return out;
}

// cursor: ~/.cursor/chats/<md5 of exact cwd string>/<chat-uuid>/
function cursor(cwd) {
  const exact = crypto.createHash('md5').update(normCwd(cwd)).digest('hex');
  const dir = path.join(HOME, '.cursor', 'chats', exact);
  return listDir(dir)
    .filter((d) => UUID_RE.test(d) && isDir(path.join(dir, d)))
    .map((d) => ({ value: d, at: mtimeMs(path.join(dir, d)) }));
}

const RESOLVERS = { claude, codex, copilot, cursor, pi };

// One resolver per snapshot run. Session ids already bound to a pane — from herdr's
// native report or parsed out of the running CLI's argv — are CLAIMED and never
// handed out again, so several panes sharing one cwd each get a distinct session,
// and a store guess can never steal a session another pane is verifiably running.
function makeResolver() {
  const claimed = new Set(); // "<agent>\n<session-id>"
  const key = (a, id) => `${String(a).toLowerCase()}\n${id}`;
  function resolve(agentName, cwd) {
    const name = String(agentName || '').toLowerCase();
    const reader = RESOLVERS[name];
    if (!reader || !cwd) return null;
    let sessions;
    try { sessions = reader(cwd); } catch { return null; }
    const free = (sessions || []).filter((s) => !claimed.has(key(name, s.value)));
    if (free.length === 0) return null;
    free.sort((a, b) => b.at - a.at);
    claimed.add(key(name, free[0].value));
    return { agent: name, kind: 'id', value: free[0].value, source: `store:${name}` };
  }
  // Register an externally-derived session (herdr ref / argv) so the store lookup
  // won't hand the same conversation to a second pane in the same cwd.
  function claim(agentName, value) {
    if (agentName != null && value != null) claimed.add(key(agentName, value));
  }
  return { resolve, claim };
}

module.exports = { makeResolver, RESOLVERS };
