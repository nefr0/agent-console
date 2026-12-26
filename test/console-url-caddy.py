"""Exercise the actual alias snippet through Caddy with isolated gateway and Coder fixtures."""

import base64
import hashlib
import http.client
import json
import os
import socket
import subprocess
import threading
import time
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from tempfile import TemporaryDirectory

ROOT = Path(__file__).resolve().parent.parent
SHORT = "console.nefro-dev-coder.duckdns.org"
WORKSPACE_HOST_SUFFIX = "main--ws--owner.example.test"
LONG = "7070--" + WORKSPACE_HOST_SUFFIX


class CoderFixture(BaseHTTPRequestHandler):
    def do_GET(self):
        body = json.dumps({"coder": self.headers["Host"]}).encode()
        self.send_response(200)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    do_POST = do_GET

    def log_message(self, *_args):
        pass


class GatewayFixture(BaseHTTPRequestHandler):
    def do_GET(self):
        if self.headers.get("Upgrade", "").lower() == "websocket":
            if self.headers["Host"] != SHORT or self.headers.get("Origin") != "https://" + SHORT:
                self.send_error(403)
                return
            key = self.headers["Sec-WebSocket-Key"]
            accept = base64.b64encode(
                hashlib.sha1((key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").encode()).digest()
            ).decode()
            self.send_response(101)
            self.send_header("Upgrade", "websocket")
            self.send_header("Connection", "Upgrade")
            self.send_header("Sec-WebSocket-Accept", accept)
            self.end_headers()
            return
        body = json.dumps(
            {
                "gateway": self.path,
                "host": self.headers["Host"],
                "origin": self.headers.get("Origin"),
                "proof": self.headers.get("X-Agent-Console-Proxy"),
                "method": self.command,
                "cookie": self.headers.get("Cookie"),
                "body": self.rfile.read(int(self.headers.get("Content-Length", "0"))).decode(),
            }
        ).encode()
        self.send_response(200)
        self.send_header("Set-Cookie", "fixture=opaque; Secure; HttpOnly; Path=/")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    do_POST = do_GET

    def log_message(self, *_args):
        pass


class ConsoleRouting(unittest.TestCase):
    def request(self, host=SHORT, path="/api/threads", headers=None, method="GET", body=None):
        connection = http.client.HTTPConnection("127.0.0.1", self.port, timeout=3)
        connection.request(method, path, body=body, headers={"Host": host, **(headers or {})})
        response = connection.getresponse()
        result = (
            response.status,
            {key.lower(): value for key, value in response.getheaders()},
            response.read(),
        )
        connection.close()
        return result

    def test_old_deep_link_and_callback_redirect_to_short_origin(self):
        for path in [
            "/dashboard?view=costs",
            "/?coder_application_connect_api_key_35e783=opaque&next=%2Fdashboard",
            "//foreign.example/path",
        ]:
            status, headers, _ = self.request(
                host=LONG, path=path, method="POST", body="preserve-me"
            )
            self.assertEqual(status, 307)
            self.assertEqual(headers["location"], "https://" + SHORT + path)

    def test_every_console_request_skips_coder_unchanged(self):
        origin = "https://" + SHORT
        for path, cookie, sent_origin in [
            ("/", None, origin),
            ("/login?share_text=hi", None, origin),
            ("/coder-login", None, origin),
            ("/api/doctor?check=a%2Fb", "__Host-ac_session=1790000000000~key.mac", origin),
            ("/api/doctor", "coder_session_token=opaque", origin),
            ("/api/doctor", None, "https://foreign.example"),
            ("/api/doctor", None, "null"),
        ]:
            headers = {"Origin": sent_origin, "X-Agent-Console-Proxy": "guess"}
            if cookie:
                headers["Cookie"] = cookie
            status, reply, body = self.request(
                path=path, method="POST", body='{"fixture":true}', headers=headers
            )
            self.assertEqual(status, 200)
            self.assertEqual(
                json.loads(body),
                {
                    "gateway": path,
                    "host": SHORT,
                    "origin": sent_origin,
                    "proof": None,
                    "method": "POST",
                    "cookie": cookie,
                    "body": '{"fixture":true}',
                },
            )
            self.assertIn("fixture=opaque", reply["set-cookie"])

    def test_other_coder_hosts_use_existing_fallback(self):
        for host in ["other.nefro-dev-coder.duckdns.org", "nefro-dev-coder.duckdns.org"]:
            _, _, body = self.request(host=host)
            self.assertEqual(json.loads(body), {"coder": host})

    def test_websocket_upgrade_passes_through(self):
        status, headers, _ = self.request(
            path="/",
            headers={
                "Origin": "https://" + SHORT,
                "Connection": "Upgrade",
                "Upgrade": "websocket",
                "Sec-WebSocket-Version": "13",
                "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==",
            },
        )
        self.assertEqual(status, 101)
        self.assertEqual(headers["sec-websocket-accept"], "s3pPLMBiTxaQ9kYGzzhZRbK+xOo=")


if __name__ == "__main__":
    caddy = os.environ.get("CADDY_BIN", "caddy")
    with TemporaryDirectory(prefix="console-caddy-") as scratch:
        scratch = Path(scratch)
        fixture = ThreadingHTTPServer(("127.0.0.1", 0), CoderFixture)
        thread = threading.Thread(target=fixture.serve_forever, daemon=True)
        thread.start()
        gateway = ThreadingHTTPServer(("127.0.0.1", 0), GatewayFixture)
        threading.Thread(target=gateway.serve_forever, daemon=True).start()
        with socket.socket() as reserved:
            reserved.bind(("127.0.0.1", 0))
            ConsoleRouting.port = reserved.getsockname()[1]
        config = scratch / "Caddyfile"
        config.write_text(
            "{\n admin off\n auto_https off\n}\nhttp://:"
            + str(ConsoleRouting.port)
            + " {\n bind 127.0.0.1\n import "
            + str(ROOT / "docs/console-url.caddy")
            + "\n reverse_proxy 127.0.0.1:7080\n}\n"
        )
        adapted = subprocess.run(
            [caddy, "adapt", "--config", str(config)],
            capture_output=True,
            text=True,
            check=True,
            env={
                **os.environ,
                "CODER_WORKSPACE_HOST_SUFFIX": WORKSPACE_HOST_SUFFIX,
                "CONSOLE_GATEWAY": "127.0.0.1:" + str(gateway.server_port),
            },
        )
        compiled = adapted.stdout.replace("127.0.0.1:7080", "127.0.0.1:" + str(fixture.server_port))
        runtime = scratch / "caddy.json"
        runtime.write_text(compiled)
        with (scratch / "caddy.log").open("w") as log:
            process = subprocess.Popen(
                [caddy, "run", "--config", str(runtime)], stdout=log, stderr=log
            )
            try:
                deadline = time.monotonic() + 5
                while True:
                    try:
                        with socket.create_connection(
                            ("127.0.0.1", ConsoleRouting.port), timeout=0.1
                        ):
                            break
                    except OSError as err:
                        if process.poll() is not None or time.monotonic() >= deadline:
                            raise RuntimeError(
                                "Fixture Caddy failed to start: "
                                + (scratch / "caddy.log").read_text()
                            ) from err
                        time.sleep(0.02)
                result = unittest.TextTestRunner(verbosity=2).run(
                    unittest.defaultTestLoader.loadTestsFromTestCase(ConsoleRouting)
                )
            finally:
                process.terminate()
                process.wait(timeout=5)
                fixture.shutdown()
                fixture.server_close()
                gateway.shutdown()
                gateway.server_close()
        raise SystemExit(0 if result.wasSuccessful() else 1)
