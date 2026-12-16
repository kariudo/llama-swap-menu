#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-3.0-or-later
"""Stand-in for an inference server: answers 200 to everything.

Usage: fake-upstream.py PORT [STARTUP_DELAY_SECONDS] [ROOT_STATUS] [KIND]

ROOT_STATUS is what "/" answers with; servers without a web page there
answer 404 while being perfectly healthy.

KIND makes it behave like a real backend: it answers 404 to paths it does not
know, and "tts", "comfy" or "sd" add that server's identifying endpoint.

A POST whose JSON body has a "delay" field answers after that many seconds,
standing in for a slow generation: for the first PROMPT_SHARE of it, it
reads the prompt in batches, then generates at GEN_RATE tokens/s. Without a
KIND, "/slots" and the log report this the way llama-server does, and the
answer carries llama-server's timings. As there, "n_prompt_tokens" in a slot is
what has been queued of the prompt; only the log tells how much there is.
"""
import json
import sys
import threading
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

PROMPT_TOKENS = 1000
PROMPT_CACHED = 200
PROMPT_BATCH = 200
PROMPT_SHARE = 0.4
GEN_RATE = 20.0
PROMPT_RATE = 400.0

# Requests being answered: (started, delay, task id)
busy = []
busy_lock = threading.Lock()
next_task = [0]


def slot(started, delay, now):
    elapsed = now - started
    reading = delay * PROMPT_SHARE
    if elapsed < reading:
        batches = int(elapsed / reading * (PROMPT_TOKENS - PROMPT_CACHED) / PROMPT_BATCH)
        return {'is_processing': True,
                'n_prompt_tokens': PROMPT_CACHED + (batches + 1) * PROMPT_BATCH,
                'n_prompt_tokens_cache': PROMPT_CACHED,
                'n_prompt_tokens_processed': batches * PROMPT_BATCH,
                'next_token': [{'n_decoded': 0}]}
    return {'is_processing': True, 'n_prompt_tokens': PROMPT_TOKENS,
            'n_prompt_tokens_cache': PROMPT_CACHED,
            'n_prompt_tokens_processed': PROMPT_TOKENS - PROMPT_CACHED,
            'next_token': [{'n_decoded': int((elapsed - reading) * GEN_RATE)}]}


def answer(delay, task):
    """Take `delay` seconds, logging each batch of the prompt once it is read."""
    started = time.time()
    if KIND:
        time.sleep(delay)
        return
    print(f'0.00 I slot launch_slot_: id  0 | task {task} | processing task, is_child = 0',
          flush=True)
    count = (PROMPT_TOKENS - PROMPT_CACHED) // PROMPT_BATCH
    for batch in range(1, count):
        time.sleep(delay * PROMPT_SHARE / count)
        done = batch * PROMPT_BATCH
        print(f'0.00 I slot print_timing: id  0 | task {task} | prompt processing, '
              f'n_tokens = {done:6d}, progress = {(PROMPT_CACHED + done) / PROMPT_TOKENS:.2f}, '
              f't = {time.time() - started:6.2f} s / 1.00 tokens per second', flush=True)
    time.sleep(max(0, started + delay - time.time()))


def slots():
    now = time.time()
    with busy_lock:
        entries = [dict(slot(started, delay, now), id_task=task)
                   for started, delay, task in busy]
    entries.append({'is_processing': False, 'id_task': -1,
                    'next_token': [{'n_decoded': 0}]})
    return [dict(entry, id=index) for index, entry in enumerate(entries)]


COMPLETION = json.dumps({
    'id': 'chatcmpl-1', 'object': 'chat.completion', 'model': 'fake',
    'choices': [{'index': 0, 'finish_reason': 'stop',
                 'message': {'role': 'assistant', 'content': 'hi'}}],
    'usage': {'prompt_tokens': PROMPT_TOKENS, 'completion_tokens': 40,
              'total_tokens': PROMPT_TOKENS + 40},
    'timings': {'cache_n': PROMPT_CACHED,
                'prompt_n': PROMPT_TOKENS - PROMPT_CACHED, 'prompt_ms': 2000.0,
                'prompt_per_second': PROMPT_RATE,
                'predicted_n': 40, 'predicted_ms': 2000.0,
                'predicted_per_second': GEN_RATE},
}).encode()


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
        if path == '/slots' and not KIND:
            self._ok(json.dumps(slots()).encode())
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
        with busy_lock:
            next_task[0] += 1
            entry = (time.time(), delay, next_task[0])
            busy.append(entry)
        try:
            answer(delay, entry[2])
        finally:
            with busy_lock:
                busy.remove(entry)
        self._ok(COMPLETION if not KIND else b'{"status":"ok"}')

    def log_message(self, *args):
        pass


ThreadingHTTPServer(('127.0.0.1', int(sys.argv[1])), Handler).serve_forever()
