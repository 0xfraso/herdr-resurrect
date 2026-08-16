'use strict';
const fs = require('fs');
const path = require('path');
const herdr = require('./herdr');
const allowlist = require('./allowlist');
const pstree = require('./pstree');
const agentSessions = require('./agent-sessions');
const ledger = require('./ledger');
const { SNAP_DIR, LAST, ensureDirs } = require('./paths');

const SNAPSHOT_VERSION = 1;
const KEEP = Number(process.env.HERDR_RESURRECT_KEEP || 20); // snapshots to retain

// Pick the meaningful foreground program in a pane, ignoring the shell itself.
// process_info = { shell_pid, foreground_process_group_id, foreground_processes: [...] }
function foreground(pinfo) {
  if (!pinfo || !Array.isArray(pinfo.foreground_processes)) return null;
  const shellPid = pinfo.shell_pid;
  const real = pinfo.foreground_processes.filter((p) => p && p.pid !== shellPid);
  if (real.length === 0) return null; // idle shell — nothing running
  // Prefer the process group leader if we can find it, else the deepest child.
  const leader = real.find((p) => p.pid === pinfo.foreground_process_group_id);
  return leader || real[real.length - 1];
}

// An agent relaunched with an explicit resume id carries it in its own command line
// (`claude --resume <id>`, `codex resume <id>`, `cursor-agent --resume=<id>`,
// `pi --session <id>`) — ground truth, unlike a store lookup which guesses when
// panes share a cwd.
function sessionFromArgv(agentName, cmdline) {
  if (!cmdline) return null;
  const m = /(?:--resume[= ]+|\bresume\s+|--session[= ]+)"?([0-9a-f][0-9a-f-]{7,})"?/i.exec(cmdline);
  if (!m) return null;
  return { agent: String(agentName).toLowerCase(), kind: 'id', value: m[1], source: 'argv' };
}

// Does this foreground process look like the named agent CLI? Compares the
// process name and every argv token's basename (pi runs as `node .../pi`, so
// the agent hides in argv, and it rewrites its title so argv may be bare `pi`).
function fgLooksLikeAgent(fg, agentName) {
  const want = String(agentName || '').toLowerCase();
  if (!want) return false;
  const names = [fg.name, ...(fg.argv || [])].map((t) =>
    String(t).split(/[\\/]/).pop().replace(/\.exe$/i, '').toLowerCase());
  return names.includes(want);
}

// A stable, human pane order for a tab: top-to-bottom, then left-to-right, using the
// layout rects when present (falls back to snapshot pane order).
function orderedPanes(snap, tabId, layout) {
  const panes = (snap.panes || []).filter((p) => p.tab_id === tabId);
  if (!layout || !Array.isArray(layout.panes)) return panes.map((p) => p.pane_id);
  const rectOf = {};
  for (const lp of layout.panes) rectOf[lp.pane_id] = lp.rect;
  return panes
    .map((p) => p.pane_id)
    .sort((a, b) => {
      const ra = rectOf[a] || { x: 0, y: 0 };
      const rb = rectOf[b] || { x: 0, y: 0 };
      return ra.y - rb.y || ra.x - rb.x;
    });
}

const normKey = (c) => {
  const fold = process.platform === 'win32' || process.platform === 'darwin';
  const s = String(c || '').replace(/[\\/]+$/, '');
  return fold ? s.toLowerCase() : s;
};

function buildPane(snap, paneId, index, layout, ctx, posKey) {
  const p = (snap.panes || []).find((x) => x.pane_id === paneId) || { pane_id: paneId };
  const rect = layout && (layout.panes || []).find((lp) => lp.pane_id === paneId)?.rect;
  const pinfo = herdr.processInfo(paneId);
  let fg = foreground(pinfo);
  let via = fg ? 'process-info' : null;

  // Windows: process-info misses anything that isn't the console's foreground
  // process-group leader; recover the pane's program from its shell's process tree.
  if (!fg && ctx.pstable && pinfo && pinfo.shell_pid) {
    fg = pstree.paneCommand(ctx.pstable, pinfo.shell_pid);
    if (fg) via = 'pstree';
  }

  const out = {
    pane_id: paneId,
    index,
    label: p.label || null,
    cwd: p.cwd || (fg && fg.cwd) || null,
    rect: rect || null,
  };

  // Detection-lag recovery: herdr re-detects an agent only seconds after it
  // starts (a restored pane right after boot, a just-launched CLI). The ledger
  // knows this position ran that agent; if the foreground process still looks
  // like that agent, re-attach the binding so the snapshot is complete. An idle
  // shell instead means the agent was closed on purpose — drop the binding.
  if (!p.agent && fg && !allowlist.isShell(fg)) {
    const bound = (ctx.ledger.bindings || {})[posKey];
    if (bound && fgLooksLikeAgent(fg, bound.agent)) {
      p.agent = bound.agent;
      p.agent_lag = true; // suppress herdr-ref/argv paths below; ledger is truth here
    }
  }

  if (p.agent) {
    // Agent pane — herdr will re-detect the agent once its CLI is running again.
    // Session ref, most-authoritative first: herdr's native report; the resume id
    // visible in the running CLI's own argv; the agent's on-disk session store
    // (keyed by the pane's cwd — a guess when several panes share one cwd).
    // Ids from the first two sources are claimed so the store lookup below can't
    // hand the same conversation to a sibling pane sharing the cwd.
    // Ledger before store: a binding this plugin previously established is
    // better than a fresh mtime guess (pi's title rewrite makes argv invisible,
    // so the ledger is the only thing keeping pane identity stable).
    const bound = (ctx.ledger.bindings || {})[posKey];
    const ledgerHit = bound
      && String(bound.agent).toLowerCase() === String(p.agent).toLowerCase()
      && bound.cwd === ((fg && fg.cwd) || p.cwd || null)
      ? { agent: String(p.agent).toLowerCase(), kind: 'id', value: bound.value, source: 'ledger' }
      : null;
    const external = p.agent_lag
      ? ledgerHit
      : (p.agent_session || sessionFromArgv(p.agent, fg && fg.cmdline) || ledgerHit || null);
    const session = external
      ? (ctx.claimSession(p.agent, external.value), external)
      : ctx.resolveSession(p.agent, p.cwd || (fg && fg.cwd));
    out.agent = {
      name: p.agent,
      argv: fg ? fg.argv : null,
      cmdline: fg ? fg.cmdline : null,
      cwd: (fg && fg.cwd) || p.cwd || null,
      session: session || null,
    };
    // Record the assignment so it sticks: whatever this run decided a pane owns
    // becomes its binding for the next run, instead of re-guessing by mtime.
    if (session && posKey) {
      ctx.ledgerOut[posKey] = {
        agent: String(p.agent).toLowerCase(),
        value: session.value,
        cwd: out.agent.cwd,
      };
    }
  } else if (fg && !allowlist.isShell(fg)) {
    // Ordinary program. Record it either way, but flag whether we'll relaunch it.
    out.command = {
      name: fg.name || null,
      argv: fg.argv || null,
      cmdline: fg.cmdline || null,
      cwd: fg.cwd || p.cwd || null,
      restorable: allowlist.restorable(fg),
      captured_via: via,
    };
  }
  return out;
}

function build() {
  const snap = herdr.snapshot();
  const resolver = agentSessions.makeResolver();
  const ledgerData = ledger.load();
  const ctx = {
    pstable: pstree.query(), // null off-Windows
    resolveSession: (a, c) => resolver.resolve(a, c),
    claimSession: (a, v) => resolver.claim(a, v),
    ledger: ledgerData,
    ledgerOut: {},
  };
  const layoutByTab = {};
  for (const l of snap.layouts || []) layoutByTab[l.tab_id] = l;

  const workspaces = (snap.workspaces || [])
    .slice()
    .sort((a, b) => (a.number || 0) - (b.number || 0))
    .map((ws) => {
      const tabs = (snap.tabs || [])
        .filter((t) => t.workspace_id === ws.workspace_id)
        .sort((a, b) => (a.number || 0) - (b.number || 0))
        .map((t, ti) => {
          const layout = layoutByTab[t.tab_id];
          const order = orderedPanes(snap, t.tab_id, layout);
          const panes = order.map((pid, i) => {
            const pk = ledger.key(ws.label, ti, i);
            (ctx.structureKeys = ctx.structureKeys || new Set()).add(pk);
            const pane = buildPane(snap, pid, i, layout, ctx, pk);
            // An idle shell in a position with a ledger binding means the agent
            // was closed on purpose — drop the binding so restore won't resurrect it.
            if (!pane.agent && ((ctx.ledger.bindings || {})[pk])) (ctx.dropped = ctx.dropped || new Set()).add(pk);
            return pane;
          });
          return {
            tab_id: t.tab_id,
            number: t.number,
            label: t.label,
            zoomed: layout ? !!layout.zoomed : false,
            panes,
          };
        });
      // Workspace cwd: prefer the first pane's cwd so a recreated workspace opens there.
      const firstCwd = tabs[0] && tabs[0].panes[0] && tabs[0].panes[0].cwd;
      return {
        workspace_id: ws.workspace_id,
        number: ws.number,
        label: ws.label,
        active_tab_id: ws.active_tab_id,
        cwd: firstCwd || null,
        tabs,
      };
    });

  // A pane whose session couldn't be resolved (e.g. a freshly started agent that
  // hasn't written its store file yet) must NOT restore with a bare --continue
  // when sibling panes share its cwd: --continue resumes the cwd's newest
  // session, which another pane may have been assigned explicitly — two panes
  // on one conversation. In shared cwds, relaunch it fresh instead.
  const groups = {};
  for (const ws of workspaces)
    for (const t of ws.tabs || [])
      for (const pane of t.panes || []) {
        if (!pane.agent) continue;
        const g = `${pane.agent.name}\n${normKey(pane.agent.cwd || pane.cwd || '')}`;
        (groups[g] = groups[g] || []).push(pane.agent);
      }
  for (const agents of Object.values(groups))
    if (agents.length > 1)
      for (const a of agents) if (!a.session) a.noResume = true;

  // Persist merged bindings: fresh assignments win; positions that still exist
  // but produced no new binding (agent detection lags a few seconds after a
  // restore) keep their previous identity instead of losing it. Positions gone
  // from the structure are dropped. Wrong guesses self-correct on a later save
  // whenever argv/herdr expose the truth; pi exposes nothing, so for pi the
  // first assignment is stable by design.
  const merged = {};
  for (const pk of ctx.structureKeys || [])
    if (!ctx.dropped || !ctx.dropped.has(pk))
      merged[pk] = ctx.ledgerOut[pk] || (ctx.ledger.bindings || {})[pk];
  ledger.save({ bindings: merged });

  return {
    version: SNAPSHOT_VERSION,
    tool: 'herdr-resurrect',
    saved_at: new Date().toISOString(),
    protocol: snap.protocol || null,
    focused: {
      workspace_id: snap.focused_workspace_id || null,
      tab_id: snap.focused_tab_id || null,
      pane_id: snap.focused_pane_id || null,
    },
    workspaces,
  };
}

function fileStamp(iso) {
  // 2026-07-06T18:04:11.123Z -> 20260706-180411
  return iso.replace(/[-:]/g, '').replace('T', '-').replace(/\..*$/, '');
}

function prune() {
  let files;
  try {
    files = fs.readdirSync(SNAP_DIR).filter((f) => /^snapshot-.*\.json$/.test(f)).sort();
  } catch { return; }
  const excess = files.length - KEEP;
  for (let i = 0; i < excess; i++) {
    try { fs.unlinkSync(path.join(SNAP_DIR, files[i])); } catch { /* ignore */ }
  }
}

function writeAtomic(file, text) {
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, file);
}

// Build and persist a snapshot. Returns { file, model, panes, commands, agents }.
function save() {
  ensureDirs();
  const model = build();
  const text = JSON.stringify(model, null, 2);
  const file = path.join(SNAP_DIR, `snapshot-${fileStamp(model.saved_at)}.json`);
  writeAtomic(file, text);
  writeAtomic(LAST, text);
  prune();

  let panes = 0, commands = 0, agents = 0;
  for (const w of model.workspaces)
    for (const t of w.tabs)
      for (const p of t.panes) {
        panes++;
        if (p.agent) agents++;
        else if (p.command && p.command.restorable) commands++;
      }
  return { file, model, panes, commands, agents };
}

module.exports = { build, save, SNAPSHOT_VERSION };
