#!/usr/bin/env python3
"""Serve the operator console and forward /kastor/* to the Kastor Flask server.

The Flask server (kast.py) sends no CORS headers, so a console served from another
address cannot read it. Running both behind this one address avoids that:

    python3 tools/kastor_proxy.py --kastor http://127.0.0.1:5000
    open http://localhost:8080/?source=kastor

Standard library only. For development and lab use, not a production server.
"""
import argparse
import os
import sys
import urllib.error
import urllib.request
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer

PREFIX = '/kastor/'
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def make_handler(kastor_url):
    kastor_url = kastor_url.rstrip('/')

    class Handler(SimpleHTTPRequestHandler):
        def __init__(self, *args, **kwargs):
            super().__init__(*args, directory=ROOT, **kwargs)

        def end_headers(self):
            # always load the newest console files while developing
            self.send_header('Cache-Control', 'no-store')
            super().end_headers()

        def _forward(self):
            target = kastor_url + '/' + self.path[len(PREFIX):]
            length = int(self.headers.get('Content-Length') or 0)
            body = self.rfile.read(length) if length else None
            req = urllib.request.Request(target, data=body, method=self.command)
            if self.headers.get('Content-Type'):
                req.add_header('Content-Type', self.headers['Content-Type'])
            try:
                with urllib.request.urlopen(req, timeout=5) as res:
                    status, ctype, data = res.status, res.headers.get('Content-Type', 'application/json'), res.read()
            except urllib.error.HTTPError as err:
                status, ctype, data = err.code, err.headers.get('Content-Type', 'text/plain'), err.read()
            except (urllib.error.URLError, TimeoutError, OSError) as err:
                status, ctype, data = 502, 'application/json', ('{"error": "Kastor server unreachable: %s"}' % str(err).replace('"', "'")).encode()
            self.send_response(status)
            self.send_header('Content-Type', ctype)
            self.send_header('Content-Length', str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def do_GET(self):
            if self.path.startswith(PREFIX):
                return self._forward()
            return super().do_GET()

        def do_POST(self):
            if self.path.startswith(PREFIX):
                return self._forward()
            self.send_error(405)

    return Handler


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('--kastor', default=os.environ.get('KASTOR_URL', 'http://127.0.0.1:5000'), help='Kastor Flask server address (default http://127.0.0.1:5000)')
    ap.add_argument('--port', type=int, default=8080, help='port for the console (default 8080)')
    ap.add_argument('--host', default='127.0.0.1', help='interface to listen on; use 0.0.0.0 to reach it from a tablet on the same network')
    args = ap.parse_args()
    server = ThreadingHTTPServer((args.host, args.port), make_handler(args.kastor))
    print('Console:  http://%s:%d/?source=kastor' % ('localhost' if args.host == '127.0.0.1' else args.host, args.port))
    print('Kastor:   %s  (proxied at %s)' % (args.kastor, PREFIX))
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        server.server_close()
        sys.exit(0)


if __name__ == '__main__':
    main()
