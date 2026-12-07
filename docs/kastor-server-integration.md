# Live data from the Kastor server

The console can show live tiles from the Kastor Flask server
([metalchesshead/Kastor_Server-FrontEnd](https://github.com/metalchesshead/Kastor_Server-FrontEnd), `kast.py`)
instead of its built-in simulator. Live mode is read-only for now, because the server has no command endpoint.

## Run it

1. Start the Kastor server (from its repo):

   ```bash
   flask --app kast run --port 5000
   ```

2. Start the console with the proxy (from this repo). It serves the console and forwards `/kastor/*` to Flask, so the browser never makes a cross-origin request:

   ```bash
   python3 tools/kastor_proxy.py --kastor http://127.0.0.1:5000
   ```

3. Open `http://localhost:8080/?source=kastor`. To reach it from a tablet on the same network, add `--host 0.0.0.0` and open `http://<laptop-ip>:8080/?source=kastor`.

Until tiles report in, the server has no positions. Tiles normally do that with `POST /rasp`; to simulate it, use **Settings → Test bench → Simulate tiles reporting**, or the server page's RaspTest button.

The choice is remembered on the device. Switch back in **Settings → Data source → Simulator → Apply**, or open `?source=sim`.

A console served from GitHub Pages (https) cannot read a server on the lab network (http): browsers block that as mixed content. Use the proxy, or serve the console from the Kastor server itself.

## How the console reads the server

Every second the console calls:

| Endpoint | Used for |
| --- | --- |
| `GET /getside` | which tiles exist and where they are (`tile_id`, `grid_pos`, `orientation`) |
| `POST /update` | side status and tile health, as a list of `ADD` / `MODIFY` / `REMOVE` records |

If `/update` fails, the console keeps showing positions (sides show as unknown), shows a warning, and retries `/update` every 15 seconds. If the server is unreachable, it keeps the last state on screen, shows "Kastor server unreachable" and retries with back-off up to 10 seconds.

The conversion lives in `static/js/kastor-source.js`. Field mapping:

| Server field | Console |
| --- | --- |
| `grid_pos: [q, r]` | tile position (axial). Positions from the server are the source of truth |
| side index 0–5 | N, NE, SE, S, SW, NW (the same order as the console) |
| `risk[i] = CLEAR / CAUTION / RISK` | side status |
| `risk[i] = BLOCKED` | shown as risk (red) and not deployable, reason "The server reports this side as BLOCKED" |
| `risk[i] = OCCUPIED`, or a tile in the next cell | side joined to that tile (from `neighbors[i]` or the position) |
| missing `risk` | side unknown |
| `battery` | battery percentage |
| `tile_state`, `orientation`, `cargo` | shown in the tile details panel |
| `updated` (ms since epoch) | reading time; older than 3.5 s shows as stale |

## Obstacles in live mode

The server sends no site plan, so live mode gets obstacles from two other places.

**Obstacles reported by the tiles.** When a tile reports a side as `BLOCKED` or `RISK` (something within 0.6 m), the empty cell on that side is marked as a reported obstacle: a dashed outline and a lighter traffic drum, so crews can tell it apart from a planned one. It disappears when the side reads clear again. The progress strip counts them, and tapping the count moves the map to the first one. This needs a working `/update`; with positions only, no side readings arrive, so nothing is reported.

**A site plan file.** For obstacles known in advance, the route and the start, finish and pallet stops, load a JSON file with `?plan=` or in **Settings → Site plan**, for example `http://localhost:8080/?source=kastor&plan=site-plan.example.json`. The path is relative to the console, so put the file in this repo's folder (the proxy serves it). The choice is remembered on the device; open `?plan=` with nothing after it to clear it.

```json
{
  "name": "Example work zone",
  "anchor": { "tile_id": "0", "at": [0, 0] },
  "obstacles": [[2, -2], [4, -1], [1, 2]],
  "route": [[0, 0], [1, 0], [2, 0], [3, -1], [4, -2], [5, -2]],
  "pads": { "S": [-1, 0], "F": [6, -3] }
}
```

- Cells are axial `[q, r]`, the same grid and side order as the server's `grid_pos`.
- `anchor` ties the plan to a tile. `kast.py` re-centres its grid on the average tile position after every report, so server coordinates shift as tiles join. With an anchor, the plan is placed so the anchor tile sits at `at`, and it moves with that tile. Until the anchor tile reports, the plan is not drawn and the console says so. Without an anchor, plan cells are used as server coordinates as they are.
- `pads`: `S` is start, `F` is finish, any other name is a pallet stop.
- With a route, the progress strip shows placed and remaining cells and marks tiles off the route, as in the simulator.
- If the file is missing or invalid, the console shows why and carries on with the obstacles the tiles report.

Live mode draws a hexagonal work area around the tiles, the plan and the reported obstacles. The next-step card shows a monitoring message, since there are no commands to guide yet.

## What the server needs next

Found while integrating against `kast.py` at commit `53fc96a`:

1. **`/update` crashes.** It returns HTTP 500 (`NameError: name 'testthing' is not defined`), so side status and battery never reach a client. It should return the current tile records, or the changes since the last call.
2. **`/rasp` only places the centre tile's direct neighbours.** The README describes a breadth-first search over all tiles, but the code stops after one ring, so larger layouts get wrong positions.
3. **No CORS headers.** Fine with the proxy; if the console should call the server directly, add `flask-cors` or serve the console from Flask.
4. **No commands.** Deploy and Stop need endpoints (for example `POST /command` with an id the console can track) before live mode can stop being read-only.
5. **No site plan.** The console reads one from a file for now (see above). Serving the same JSON from an endpoint such as `GET /siteplan` would let the site team change it in one place; the console would only need the URL.
6. **The grid origin moves.** Positions are re-centred after every report, so anything placed in server coordinates drifts as tiles join. A fixed origin (for example the first tile at `[0, 0]`) would make the plan anchor unnecessary.

## Assumptions to confirm with the server team

- `risk` and `neighbors` are listed in grid order, as `kast.py` assumes when it places tiles. If tiles report them in their own rotated frame, change `localToGridSide()` in `kastor-source.js` to rotate by `orientation`.
- `BLOCKED` means "do not deploy on this side"; it is shown as risk.
- `battery` is a percentage.
- `updated` comes from a clock close to the tablet's. Large clock differences make readings look stale.
