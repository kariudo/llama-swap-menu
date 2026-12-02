#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-3.0-or-later
"""Stand-in for an inference server: answers 200 to everything.

Usage: fake-upstream.py PORT [STARTUP_DELAY_SECONDS]
"""
import sys
import time
from http.server import BaseHTTPRequestHandler, HTTPServer

time.sleep(float(sys.argv[2]) if len(sys.argv) > 2 else 0)


class Handler(BaseHTTPRequestHandler):
    def _ok(self):
        body = b'{"status":"ok"}'
        self.send_response(200)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        self._ok()

    def do_POST(self):
        self.rfile.read(int(self.headers.get('Content-Length', 0)))
        self._ok()

    def log_message(self, *args):
        pass


HTTPServer(('127.0.0.1', int(sys.argv[1])), Handler).serve_forever()
