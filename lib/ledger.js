'use strict';
// Pane->session bindings the plugin established itself (restore) or observed
// (argv / herdr's native ref). Persisted under STATE_DIR/ledger.json, keyed by
// workspace-label/tab-index/pane-index — the same order restore replays, so a
// binding survives restarts even though pane ids change.
//
// Why: pi rewrites its process title, so a running `pi --session <id>` is
// invisible to argv inspection, and herdr reports no session ref for pi.
// Without the ledger, every save re-guesses identities from the agent store's
// mtime order — swapping conversations between panes, or duplicating one onto
// two panes via the --continue fallback.
//
// Truth precedence stays: argv / herdr ref override a ledger entry whenever
// they are visible, so a wrong early guess self-corrects for agents that do
// expose their session.
const fs = require('fs');
const path = require('path');
const { STATE_DIR } = require('./paths');

const FILE = path.join(STATE_DIR, 'ledger.json');

function load() {
  try { return JSON.parse(fs.readFileSync(FILE, 'utf8')) || {}; } catch { return {}; }
}
function save(data) {
  try {
    fs.mkdirSync(STATE_DIR, { recursive: true });
    fs.writeFileSync(FILE, JSON.stringify(data, null, 1) + '\n');
  } catch { /* ledger is best-effort */ }
}
const key = (wsLabel, tabIdx, paneIdx) => `${wsLabel}::${tabIdx}::${paneIdx}`;

module.exports = { load, save, key };
