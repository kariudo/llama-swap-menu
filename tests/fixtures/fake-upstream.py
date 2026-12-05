#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-3.0-or-later
"""Stand-in for an inference server: answers 200 to everything.

Usage: fake-upstream.py PORT [STARTUP_DELAY_SECONDS] [ROOT_STATUS] [KIND]

ROOT_STATUS is what "/" answers with; servers without a web page there
answer 404 while being perfectly healthy.

KIND makes it behave like a real backend: it answers 404 to paths it does not
know, and "tts", "comfy" or "sd" add that server's identifying endpoint.

A POST whose JSON body has a "delay" field answers after that many seconds,
standing in for a slow generation.
"""
import json
import sys
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

time.sleep(float(sys.argv[2]) if len(sys.argv) > 2 else 0)
ROOT_STATUS = int(sys.argv[3]) if len(sys.argv) > 3 else 200
KIND = sys.argv[4] if len(sys.argv) > 4 else ''

KNOWN = {
    'tts': {'/v1/audio/voices': b'{"voices":["af_heart","am_adam"]}'},
    'comfy': {'/system_stats': b'{"system":{"comfyui_version":"0.3.0"},"devices":[]}'},
    'sd': {'/sdcpp/v1/capabilities': b'{"txt2img":true,"img2img":true}'},
    'strict': {},
}


class Handler(BaseHTTPRequestHandler):
    def _ok(self, body=b'{"status":"ok"}'):
        self.send_response(200)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        path = self.path.split('?')[0]
        if path == '/' and ROOT_STATUS != 200:
            self.send_error(ROOT_STATUS)
            return
        if KIND:
            if path in KNOWN[KIND]:
                self._ok(KNOWN[KIND][path])
            elif path in ('/', '/health'):
                self._ok()
            else:
                self.send_error(404)
            return
        self._ok()

    def do_POST(self):
        body = self.rfile.read(int(self.headers.get('Content-Length', 0)))
        try:
            delay = float(json.loads(body).get('delay', 0))
        except (ValueError, AttributeError):
            delay = 0
        time.sleep(delay)
        self._ok()

    def log_message(self, *args):
        pass


ThreadingHTTPServer(('127.0.0.1', int(sys.argv[1])), Handler).serve_forever()
