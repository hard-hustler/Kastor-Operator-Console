/*
 * Live data from the Kastor Flask server (github.com/metalchesshead/Kastor_Server-FrontEnd).
 *
 * The server keeps tiles in its own format:
 *   GET/POST /getside  -> [{ tile_id, grid_pos:[q,r], orientation, ...optional full fields }]
 *   POST     /update   -> [{ tile_id, grid_pos, orientation, tile_state, neighbors[6], risk[6],
 *                           battery, cargo, updated, network_updated, update:"ADD"|"MODIFY"|"REMOVE" }]
 * This module turns that into the payload shape normalizeTileTelemetry() already understands
 * (tile_id, q, r, docks[6], ...), so the rest of the console does not change.
 *
 * Side order: the server and this console both number sides 0..5 as N, NE, SE, S, SW, NW
 * (axial offsets below). Positions from the server are treated as the source of truth.
 */

export const DIRS = [[0, -1], [1, -1], [1, 0], [0, 1], [-1, 1], [-1, 0]];
const key = (q, r) => q + ',' + r;

/**
 * Server arrays (risk, neighbors) are assumed to be in grid order already, which is what
 * kast.py assumes when it places tiles from /rasp. If the hardware reports them in each
 * tile's own frame, change this to rotate by `orientation`.
 */
export function localToGridSide(side /* , orientation */) {
  return side;
}

function present(value) {
  return value !== undefined && value !== null && value !== '' && String(value) !== 'None';
}

function gridPos(raw) {
  const pos = Array.isArray(raw.grid_pos) ? raw.grid_pos
    : raw.position ? [raw.position.q, raw.position.r]
      : [raw.q, raw.r];
  const q = Number(pos[0]), r = Number(pos[1]);
  return Number.isFinite(q) && Number.isFinite(r) ? [q, r] : null;
}

/** Merge one server record into the store (shallow merge, so position-only updates keep telemetry). */
export function upsertTile(store, raw) {
  if (!raw || !present(raw.tile_id)) return;
  const id = String(raw.tile_id);
  const prev = store.get(id) || {};
  const next = { ...prev, ...raw, tile_id: id };
  delete next.update;
  store.set(id, next);
}

/** Apply a list from /update (ADD / MODIFY / REMOVE; entries without `update` are upserts). */
export function applyUpdates(store, list) {
  if (!Array.isArray(list)) return 0;
  let changed = 0;
  for (const item of list) {
    if (!item || !present(item.tile_id)) continue;
    const kind = String(item.update || 'MODIFY').toUpperCase();
    if (kind === 'REMOVE') { if (store.delete(String(item.tile_id))) changed++; }
    else { upsertTile(store, item); changed++; }
  }
  return changed;
}

/** Replace membership and positions with the authoritative list from /getside. */
export function applySideList(store, list) {
  if (!Array.isArray(list)) return;
  const ids = new Set(list.filter((t) => t && present(t.tile_id)).map((t) => String(t.tile_id)));
  for (const id of Array.from(store.keys())) if (!ids.has(id)) store.delete(id);
  list.forEach((t) => upsertTile(store, t));
}

function dockFor(raw, side, occupant, measuredAt) {
  const risk = Array.isArray(raw.risk) ? raw.risk : null;
  const neighbors = Array.isArray(raw.neighbors) ? raw.neighbors : null;
  let localIndex = side;
  for (let i = 0; i < 6; i++) if (localToGridSide(i, raw.orientation) === side) localIndex = i;
  const state = risk && present(risk[localIndex]) ? String(risk[localIndex]).trim().toUpperCase() : null;
  const reportedNeighbor = neighbors && present(neighbors[localIndex]) ? String(neighbors[localIndex]) : null;
  const base = { side_index: side, measured_at: measuredAt };

  // a tile sitting in the next cell is physically docked here, whatever the side reports
  const joinedTo = occupant || (state === 'OCCUPIED' ? reportedNeighbor : null);
  if (joinedTo) {
    return { ...base, occupied: true, neighbor_tile: joinedTo, sensor_valid: false, risk_state: 'UNKNOWN', blocked: true, blocked_reason: 'Joined to tile ' + joinedTo + '.' };
  }
  if (state === 'OCCUPIED') {
    return { ...base, occupied: true, sensor_valid: false, risk_state: 'UNKNOWN', blocked: true, blocked_reason: 'The server reports this side as occupied.' };
  }
  if (state === 'BLOCKED') {
    // shown as risk (red) and never deployable until the server clears it
    return { ...base, occupied: false, sensor_valid: true, risk_state: 'RISK', blocked: true, blocked_reason: 'The server reports this side as BLOCKED.' };
  }
  if (state === 'CLEAR' || state === 'CAUTION' || state === 'RISK') {
    return { ...base, occupied: false, sensor_valid: true, risk_state: state, blocked: false };
  }
  return { ...base, occupied: false, sensor_valid: false, risk_state: 'UNKNOWN' };
}

/** Server store -> payloads for normalizeTileTelemetry(), with docks derived per side. */
export function toConsoleTiles(store) {
  const byCell = new Map();
  for (const raw of store.values()) {
    const pos = gridPos(raw);
    if (pos) byCell.set(key(pos[0], pos[1]), String(raw.tile_id));
  }
  const out = [];
  for (const raw of store.values()) {
    const pos = gridPos(raw);
    if (!pos) continue;
    const [q, r] = pos;
    const measuredAt = present(raw.updated) ? Number(raw.updated) : present(raw.network_updated) ? Number(raw.network_updated) : null;
    const docks = DIRS.map((d, side) => dockFor(raw, side, byCell.get(key(q + d[0], r + d[1])) || null, measuredAt));
    out.push({
      tile_id: String(raw.tile_id),
      q, r,
      docks,
      battery_pct: present(raw.battery) ? Number(raw.battery) : null,
      tile_state: present(raw.tile_state) ? String(raw.tile_state) : null,
      orientation: present(raw.orientation) ? Number(raw.orientation) : null,
      cargo: Array.isArray(raw.cargo) ? raw.cargo : null,
      has_sensor_data: Array.isArray(raw.risk),
      network_updated: present(raw.network_updated) ? Number(raw.network_updated) : null
    });
  }
  return out;
}

/**
 * Obstacles the tiles themselves report: a side reading BLOCKED or RISK means something sits within
 * 0.6 m of that side, so the empty cell next to it is marked as a reported hazard. Cells that hold a
 * tile are skipped (that side is joined, not blocked).
 * Returns [{ q, r, reports: [{ tile_id, side, state }] }], one entry per cell.
 */
export function reportedHazards(store) {
  const byCell = new Map(), filled = new Set();
  for (const raw of store.values()) {
    const pos = gridPos(raw);
    if (pos) filled.add(key(pos[0], pos[1]));
  }
  for (const raw of store.values()) {
    const pos = gridPos(raw);
    if (!pos || !Array.isArray(raw.risk)) continue;
    for (let i = 0; i < 6; i++) {
      const state = present(raw.risk[i]) ? String(raw.risk[i]).trim().toUpperCase() : null;
      if (state !== 'BLOCKED' && state !== 'RISK') continue;
      const side = localToGridSide(i, raw.orientation);
      const q = pos[0] + DIRS[side][0], r = pos[1] + DIRS[side][1], k = key(q, r);
      if (filled.has(k)) continue;
      if (!byCell.has(k)) byCell.set(k, { q, r, reports: [] });
      byCell.get(k).reports.push({ tile_id: String(raw.tile_id), side, state });
    }
  }
  return Array.from(byCell.values());
}

/* ---------- site plan file ---------- */

function cell(value, what) {
  if (!Array.isArray(value) || value.length !== 2 || !value.every((n) => Number.isInteger(n))) {
    throw new Error(what + ' must be [q, r] with whole numbers, got ' + JSON.stringify(value));
  }
  return [value[0], value[1]];
}
function cellList(value, what) {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new Error(what + ' must be a list of [q, r] cells');
  return value.map((c, i) => cell(c, what + '[' + i + ']'));
}

/**
 * Check a site plan and return it in a fixed shape. Format (all cells are axial [q, r], the same
 * grid as the server's grid_pos):
 *   { "anchor": { "tile_id": "0", "at": [0, 0] },   optional, see planOffset()
 *     "obstacles": [[q, r], ...], "route": [[q, r], ...], "pads": { "S": [q, r], "F": [q, r], "P1": [q, r] } }
 * Throws an Error that says what is wrong, so the console can show it.
 */
export function parseSitePlan(json) {
  if (!json || typeof json !== 'object' || Array.isArray(json)) throw new Error('the plan must be a JSON object');
  const plan = {
    name: typeof json.name === 'string' ? json.name : '',
    anchor: null,
    obstacles: cellList(json.obstacles, 'obstacles'),
    route: cellList(json.route, 'route'),
    pads: {}
  };
  if (json.pads !== undefined) {
    if (!json.pads || typeof json.pads !== 'object' || Array.isArray(json.pads)) throw new Error('pads must be an object such as {"S": [q, r]}');
    for (const name of Object.keys(json.pads)) plan.pads[name] = cell(json.pads[name], 'pads.' + name);
  }
  if (json.anchor !== undefined) {
    const a = json.anchor;
    if (!a || !present(a.tile_id)) throw new Error('anchor needs a tile_id');
    plan.anchor = { tile_id: String(a.tile_id), at: cell(a.at, 'anchor.at') };
  }
  return plan;
}

export async function loadSitePlan(url) {
  const res = await fetch(url, { cache: 'no-store' });
  if (!res.ok) throw new Error(url + ' returned HTTP ' + res.status);
  let json;
  try { json = await res.json(); } catch { throw new Error(url + ' is not valid JSON'); }
  return parseSitePlan(json);
}

/**
 * kast.py re-centres its grid on the average tile position after every report, so server
 * coordinates move as tiles are added. A plan with an anchor stays put: the anchor tile is
 * placed at `anchor.at` in plan coordinates, and the whole plan moves with it.
 * Returns the [dq, dr] to add to plan cells, or null when the anchor tile has not reported yet.
 */
export function planOffset(plan, tiles) {
  if (!plan || !plan.anchor) return [0, 0];
  const t = tiles.find((x) => String(x.tile_id) === plan.anchor.tile_id);
  return t ? [t.q - plan.anchor.at[0], t.r - plan.anchor.at[1]] : null;
}

/**
 * Work area for live mode: a hexagonal area around the tiles, plus the site plan (if any) moved
 * into the server's grid, plus obstacles the tiles report.
 */
export function layoutAround(tiles, margin = 2, plan = null, hazards = []) {
  const offset = planOffset(plan, tiles);
  const move = (c) => [c[0] + offset[0], c[1] + offset[1]];
  const usePlan = plan && offset;
  const obstacles = usePlan ? plan.obstacles.map(move) : [];
  const route = usePlan ? plan.route.map(move) : [];
  const pads = {};
  if (usePlan) for (const n of Object.keys(plan.pads)) pads[n] = move(plan.pads[n]);
  const hazardCells = hazards.map((h) => [h.q, h.r]);

  const all = tiles.map((t) => [t.q, t.r]).concat(obstacles, route, Object.values(pads), hazardCells);
  // centre the area on everything drawn, since the server's grid origin moves
  let cq = 0, cr = 0;
  if (all.length) {
    cq = Math.round(all.reduce((s, c) => s + c[0], 0) / all.length);
    cr = Math.round(all.reduce((s, c) => s + c[1], 0) / all.length);
  }
  let radius = 0;
  for (const [q, r] of all) {
    const dq = q - cq, dr = r - cr;
    radius = Math.max(radius, (Math.abs(dq) + Math.abs(dr) + Math.abs(-dq - dr)) / 2);
  }
  const R = Math.max(2, radius + margin), cells = [];
  for (let q = -R; q <= R; q++) {
    for (let r = Math.max(-R, -q - R); r <= Math.min(R, -q + R); r++) cells.push([q + cq, r + cr]);
  }
  return { cells, obstacles, hazards, pads, route, start: [], planWaiting: !!(plan && !offset) };
}

export class KastorClient {
  constructor(base) {
    this.base = String(base || '/kastor').replace(/\/+$/, '');
  }
  async call(path, { method = 'GET', body } = {}) {
    const res = await fetch(this.base + '/' + path, {
      method,
      cache: 'no-store',
      headers: body ? { 'Content-Type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined
    });
    if (!res.ok) {
      const err = new Error(path + ' returned HTTP ' + res.status);
      err.status = res.status;
      throw err;
    }
    const text = await res.text();
    try { return JSON.parse(text); } catch {
      const err = new Error(path + ' did not return JSON');
      err.status = res.status;
      throw err;
    }
  }
  getSide() { return this.call('getside'); }
  getUpdates() { return this.call('update', { method: 'POST', body: { sense: 'console' } }); }
  /** Same as the server page's "RaspTest" button: makes kast.py place tiles from raspexample.json. */
  async simulateRasp() {
    const res = await fetch(this.base + '/rasp', { method: 'POST', cache: 'no-store', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sense: 'rasp' }) });
    if (!res.ok) throw new Error('rasp returned HTTP ' + res.status);
  }
}
