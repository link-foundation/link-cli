"""Compare the deployment probes on a partial 403 from a loopback server."""

import os
import socketserver
import subprocess
import threading
import time
from pathlib import Path

script = "examples/object-storage/deploy/smoke-deploy.sh"


class Handler(socketserver.BaseRequestHandler):
    def handle(self):
        self.request.settimeout(5)
        self.request.recv(4096)
        self.server.count += 1
        self.request.sendall(b"HTTP/1.1 403 Forbidden\r\nContent-Length: 1\r\n\r\n")
        if self.server.count == 1:
            time.sleep(4)
        else:
            self.request.sendall(b"x")


for label, source in [
    (
        "before",
        subprocess.check_output(["git", "show", "785d4917:" + script], text=True),
    ),
    ("after", Path(script).read_text()),
]:
    with socketserver.ThreadingTCPServer(("127.0.0.1", 0), Handler) as server:
        server.count = 0
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            port = server.server_address[1]
            start = time.monotonic()
            subprocess.run(
                [
                    "bash",
                    "-euc",
                    source.split('case "$target" in')[0]
                    + f"wait_http http://127.0.0.1:{port}",
                    "probe",
                    "swarm",
                ],
                env={**os.environ, "CI_VERBOSE": "true", "NO_PROXY": "127.0.0.1"},
                check=True,
            )
            print(
                label,
                server.count,
                "request(s)",
                round(time.monotonic() - start, 2),
                "seconds",
                flush=True,
            )
            assert server.count == (1 if label == "before" else 2)
        finally:
            server.shutdown()
            thread.join()
