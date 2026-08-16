#!/usr/bin/env node
'use strict';
// Single handler for herdr lifecycle events. Two jobs:
//   1. Debounced autosave (<= 1 write / HERDR_RESURRECT_DEBOUNCE ms).
//   2. Optional one-shot auto-restore on the first event after a server (re)start.
//
// Ordering matters on boot: the good pre-crash snapshot must be READ before any
// autosave overwrites last.json with the post-crash bare-shell state. The boot
// "claimer" reads it first, stands other handlers down until restore is `done`.
const fs = require('fs');
const settings = require('../lib/settings').load();
const boot = require('../lib/boot');
const { save } = require('../lib/snapshot');
const { loadModel, restore } = require('../lib/restore');
const { LAST, SNAP_DIR } = require('../lib/paths');

const DEBOUNCE_MS = Number(process.env.HERDR_RESURRECT_DEBOUNCE || 20000);

// Destructive events fire in bursts while the server tears down panes on stop/crash;
// snapshotting then captures the dying state and clobbers the good pre-crash
// snapshot that auto-restore needs. herdr passes the event kind in
// HERDR_PLUGIN_EVENT, so autosave only runs on constructive events. The snapshot
// may lag a deliberate pane close until the next constructive event — harmless,
// since restore is idempotent and only fills idle panes.
const DESTRUCTIVE_EVENTS = new Set(['pane.exited', 'pane.closed', 'workspace.closed']);

function autosaveDebounced() {
  if (DESTRUCTIVE_EVENTS.has(process.env.HERDR_PLUGIN_EVENT)) return;
  try { if (Date.now() - fs.statSync(LAST).mtimeMs < DEBOUNCE_MS) return; } catch { /* no last.json yet */ }
  try { save(); } catch (e) { console.error('herdr-resurrect autosave failed:', e.message); }
}

// last.json reflects the CURRENT session, so a deliberate teardown before a
// restart (closing workspaces one by one) degrades it snapshot by snapshot until
// it holds nothing worth restoring. The versioned snapshots keep the history, so
// at boot pick the richest recent one when last.json has collapsed.
// ponytail: 24h window + max score; a deliberate "start fresh" still resurrects
// if you tore down <24h ago — use the restore action with --file, or disable
// autoRestore, when that's not what you want.
function scoreOf(model) {
  if (!model || !Array.isArray(model.workspaces)) return -1;
  let agents = 0;
  for (const ws of model.workspaces) for (const t of ws.tabs || []) for (const p of t.panes || []) if (p.agent) agents++;
  return model.workspaces.length + agents;
}
function loadBestModel(fallback) {
  let best = fallback, bestScore = scoreOf(fallback);
  let files = [];
  try { files = require('fs').readdirSync(SNAP_DIR).filter((f) => f.endsWith('.json')); } catch { return fallback; }
  const dayMs = 24 * 60 * 60 * 1000;
  let bestAt = 0; // mtime tiebreak: equal score -> newer snapshot wins
  for (const f of files) {
    const p = require('path').join(SNAP_DIR, f);
    try {
      const at = require('fs').statSync(p).mtimeMs;
      if (Date.now() - at > dayMs) continue;
      const m = loadModel(p);
      const s = scoreOf(m);
      if (s > bestScore || (s === bestScore && at > bestAt)) { best = m; bestScore = s; bestAt = at; }
    } catch { /* unreadable snapshot */ }
  }
  return best;
}

async function main() {
  // Timer ticks (install-boot-trigger.sh) fire with the server down too;
  // everything below needs a live server, so no-op cheaply.
  const sp = boot.socketPath();
  if (sp && !fs.existsSync(sp)) return;

  if (!settings.autoRestore) return autosaveDebounced();

  const token = boot.token();
  if (!token) return autosaveDebounced();          // can't detect boots -> just autosave

  const st = boot.status(token);
  if (st === 'done') return autosaveDebounced();     // normal mid-session event
  if (st === 'restoring') return;                    // boot restore underway: skip autosave (would clobber snapshot)

  if (boot.claim(token) !== 'claimed') return;       // another handler just claimed the boot

  // We own this boot's restore. Capture the pre-crash snapshot before autosave can touch it.
  let model = null;
  try { model = loadBestModel(loadModel()); } catch { /* nothing saved yet */ }

  if (model) {
    await new Promise((r) => setTimeout(r, settings.autoRestoreSettleMs)); // let herdr finish recreating panes
    try {
      const res = restore(model, { mode: 'rehydrate', log: (l) => console.log('[auto-restore] ' + l) });
      console.log(`herdr-resurrect: auto-restore ran ${res.actions.length} action(s) on boot`);
    } catch (e) {
      // Release the claim instead of marking done: marking done would stand down
      // every later event while the restore never happened.
      boot.release(token);
      console.error('herdr-resurrect auto-restore failed (will retry on next event):', e.message);
      return;
    }
  }
  boot.markDone(token);
  // No save here: herdr detects relaunched agents only after a few seconds, so an
  // immediate save captures bare shells (0 agents) and its fresh mtime makes the
  // debounce swallow the follow-up agent_detected saves — last.json stays degraded.
  // The pre-crash last.json is already the correct content; the next constructive
  // event (agent_detected et al.) snapshots the rehydrated state with agents.
}

main();
