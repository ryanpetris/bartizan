#!/usr/bin/env python3
"""A browser application fixture with a remote notice and an ephemeral listener."""
import argparse
import http.server
import os
from pathlib import Path

parser = argparse.ArgumentParser()
parser.add_argument('command')
parser.add_argument('--host')
parser.add_argument('--port', type=int)
parser.add_argument('--cli-data-dir')
parser.add_argument('--server-data-dir')
parser.add_argument('--commit-id')
parser.add_argument('--log', choices=['off'], required=True)
args = parser.parse_args()
assert args.host == '127.0.0.1' and args.port == 0
Path(args.server_data_dir).mkdir(parents=True, exist_ok=True)
Path(args.server_data_dir, 'fixture.pid').write_text(str(os.getpid()))
class Handler(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        if self.path == '/version?tkn=fixture':
            if self.server.requests < 9:
                self.server.requests += 1
                self.send_response(202)
                self.end_headers()
                return
            self.send_response(200)
            self.send_header('Content-Type', 'text/plain')
            self.end_headers()
            self.wfile.write(args.commit_id.encode())
            return
        self.send_response(200)
        self.send_header('Content-Type', 'text/html')
        self.end_headers()
        self.wfile.write(b'<html><title>Editor fixture</title><body><input aria-label="Editor"><a href="http://127.0.0.1:1/" target="_blank">Preview</a></body></html>')
    def log_message(self, *args):
        pass
server = http.server.HTTPServer((args.host, args.port), Handler)
server.requests = 0
print('Fixture application terms https://example.com/terms', flush=True)
print('Editor: http://127.0.0.1:{}?tkn=fixture'.format(server.server_port), flush=True)
server.serve_forever()
