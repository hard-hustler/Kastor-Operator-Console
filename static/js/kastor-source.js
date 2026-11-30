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

/** The server sends no site plan: draw a hexagonal work area around the tiles, with no route or obstacles. */
export function layoutAround(tiles, margin = 2) {
  let radius = 0;
  for (const t of tiles) radius = Math.max(radius, (Math.abs(t.q) + Math.abs(t.r) + Math.abs(-t.q - t.r)) / 2);
  const R = Math.max(2, radius + margin), cells = [];
  for (let q = -R; q <= R; q++) {
    for (let r = Math.max(-R, -q - R); r <= Math.min(R, -q + R); r++) cells.push([q, r]);
  }
  return { cells, obstacles: [], pads: {}, route: [], start: [] };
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
