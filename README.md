# KASTOR Field Maps

Tablet console for monitoring and deploying KASTOR tiles on a work site. Plain HTML, CSS and JavaScript; no build step.

## Run the simulator

```bash
python3 -m http.server 8080
```

Open `http://localhost:8080`. The built-in mock server drives the map, so everything works without hardware.

## Run with live data from the Kastor server

```bash
python3 tools/kastor_proxy.py --kastor http://127.0.0.1:5000
```

Open `http://localhost:8080/?source=kastor`. Obstacles come from the tiles' own sensors and, optionally, a site plan file: add `&plan=site-plan.example.json` to try the example. Details, field mapping and known server issues: [docs/kastor-server-integration.md](docs/kastor-server-integration.md).

## Code map

- `static/js/app.js`: console state, map rendering, panels and the mock server
- `static/js/telemetry.js`: converts any tile payload into the one tile model the UI reads ([docs/telemetry-contract.md](docs/telemetry-contract.md))
- `static/js/kastor-source.js`: reads the Kastor Flask server and converts its tiles
- `tools/kastor_proxy.py`: serves the console and forwards `/kastor/*` to the Flask server
