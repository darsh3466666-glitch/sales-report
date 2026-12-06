#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
freellm_tunnel.py — بوابة CORS محلية + نفق Cloudflare Quick Tunnel مجاني
يربط تطبيق FreeLLMAPI المحلي (127.0.0.1:31415 أو 3001) بالمتصفح والموبايل 24/7
طول ما جهاز الكمبيوتر شغال، ويرفع رابط النفق فقط (بدون أي مفاتيح سرية) إلى Firestore.
"""

import http.server
import json
import os
import re
import shutil
import socketserver
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timezone

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from source_db_indexer import (  # noqa: E402
    DB_PATH as SOURCE_DB_PATH,
    execute_readonly_sql,
    get_source_db_schema,
    search_source_db,
    sync_source_index,
)

if sys.stdout is not None:
    try:
        sys.stdout.reconfigure(encoding="utf-8")
    except Exception:
        pass

if sys.stderr is not None:
    try:
        sys.stderr.reconfigure(encoding="utf-8")
    except Exception:
        pass

CREATE_NO_WINDOW = 0x08000000
REPO_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
LOG_FILE = os.path.join(REPO_DIR, "watcher.log")
HEARTBEAT_FILE = os.path.join(REPO_DIR, ".tunnel_heartbeat")
FIREBASE_CFG_FILE = os.path.join(REPO_DIR, "firebase-applet-config.json")

PROXY_HOST = "127.0.0.1"
PROXY_PORT = 31416
UPSTREAM_TARGETS = ["http://127.0.0.1:31415", "http://127.0.0.1:3001"]
TRYCLOUDFLARE_RE = re.compile(r"https://[a-zA-Z0-9-]+\.trycloudflare\.com")
LOCALHOSTRUN_RE = re.compile(r"https://[a-zA-Z0-9.-]+\.lhr\.life\b")


def log(msg: str) -> None:
    ts = time.strftime("%Y-%m-%d %H:%M:%S")
    line = f"[{ts}] [FreeLLMTunnel] {msg}"
    if sys.stdout is not None:
        try:
            print(line, flush=True)
        except Exception:
            pass
    try:
        with open(LOG_FILE, "a", encoding="utf-8") as f:
            f.write(line + "\n")
    except Exception:
        pass


def write_heartbeat(script_mtime: float) -> None:
    try:
        with open(HEARTBEAT_FILE, "w", encoding="utf-8") as f:
            f.write(f"{time.time()}|{os.getpid()}|{script_mtime}")
    except Exception:
        pass


def find_cloudflared() -> str | None:
    which = shutil.which("cloudflared")
    if which and os.path.exists(which):
        return which
    candidates = [
        r"C:\Program Files (x86)\cloudflared\cloudflared.exe",
        r"C:\Program Files\cloudflared\cloudflared.exe",
        os.path.join(
            os.environ.get("LOCALAPPDATA", ""),
            "Microsoft",
            "WinGet",
            "Links",
            "cloudflared.exe",
        ),
    ]
    for c in candidates:
        if c and os.path.exists(c):
            return c
    return None


def find_ssh() -> str | None:
    which = shutil.which("ssh")
    if which and os.path.exists(which):
        return which
    win_ssh = os.path.join(
        os.environ.get("SystemRoot", r"C:\Windows"),
        "System32",
        "OpenSSH",
        "ssh.exe",
    )
    return win_ssh if os.path.exists(win_ssh) else None


def push_tunnel_url_to_firestore(
    tunnel_base_url: str,
    source: str = "cloudflared_quick_tunnel",
) -> bool:
    if not os.path.exists(FIREBASE_CFG_FILE):
        log("firebase-applet-config.json not found; cannot publish tunnel URL.")
        return False
    try:
        with open(FIREBASE_CFG_FILE, "r", encoding="utf-8") as f:
            cfg = json.load(f)
        project_id = cfg["projectId"]
        db_id = cfg["firestoreDatabaseId"]
        api_key = cfg["apiKey"]
        endpoint = (
            f"https://firestore.googleapis.com/v1/projects/{project_id}"
            f"/databases/{db_id}/documents/ai_settings/freellm_tunnel?key={api_key}"
        )
        now_iso = datetime.now(timezone.utc).isoformat()
        payload = {
            "fields": {
                "url": {"stringValue": f"{tunnel_base_url.rstrip('/')}/v1"},
                "updatedAt": {"stringValue": now_iso},
                "source": {"stringValue": source},
            }
        }
        data = json.dumps(payload).encode("utf-8")
        req = urllib.request.Request(
            endpoint,
            data=data,
            method="PATCH",
            headers={"Content-Type": "application/json"},
        )
        with urllib.request.urlopen(req, timeout=10) as res:
            if 200 <= res.status < 300:
                log(f"Published live tunnel URL to Firestore ({source}): {tunnel_base_url}/v1")
                return True
    except Exception as e:
        log(f"Warning pushing tunnel URL to Firestore: {e}")
    return False


class CorsProxyHandler(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, format: str, *args) -> None:  # noqa: A002
        return

    def _send_cors_headers(self) -> None:
        origin = self.headers.get("Origin")
        self.send_header("Access-Control-Allow-Origin", origin if origin else "*")
        if origin:
            self.send_header("Vary", "Origin")
        self.send_header(
            "Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, OPTIONS"
        )
        self.send_header(
            "Access-Control-Allow-Headers",
            "Authorization, Content-Type, X-Title, Accept, Origin",
        )
        self.send_header("Access-Control-Allow-Private-Network", "true")
        self.send_header("Access-Control-Max-Age", "86400")

    def do_OPTIONS(self) -> None:  # noqa: N802
        self.send_response(204)
        self._send_cors_headers()
        self.send_header("Content-Length", "0")
        self.end_headers()

    def _send_json(self, status: int, payload: object) -> None:
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self._send_cors_headers()
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _read_json_body(self) -> dict:
        content_len = int(self.headers.get("Content-Length") or "0")
        if content_len <= 0:
            return {}
        raw = self.rfile.read(content_len)
        if not raw:
            return {}
        parsed = json.loads(raw.decode("utf-8"))
        return parsed if isinstance(parsed, dict) else {}

    def _handle_source_db(self, method: str, parsed: urllib.parse.SplitResult) -> bool:
        route = parsed.path
        if route == "/source-db/schema" and method == "GET":
            try:
                self._send_json(200, get_source_db_schema())
            except Exception as exc:
                self._send_json(500, {"ok": False, "error": str(exc)})
            return True

        if route == "/source-db/search" and method in ("GET", "POST"):
            try:
                if method == "GET":
                    qs = urllib.parse.parse_qs(parsed.query)
                    args = {
                        "q": (qs.get("q") or [""])[0],
                        "customer": (qs.get("customer") or [""])[0],
                        "product": (qs.get("product") or [""])[0],
                        "date": (qs.get("date") or [""])[0],
                        "table": (qs.get("table") or [""])[0],
                        "limit": int((qs.get("limit") or ["50"])[0] or 50),
                    }
                else:
                    body = self._read_json_body()
                    args = {
                        "q": str(body.get("q") or ""),
                        "customer": str(body.get("customer") or ""),
                        "product": str(body.get("product") or ""),
                        "date": str(body.get("date") or ""),
                        "table": str(body.get("table") or ""),
                        "limit": int(body.get("limit") or 50),
                    }
                res = search_source_db(**args)
                self._send_json(200, res)
            except Exception as exc:
                self._send_json(400, {"ok": False, "error": str(exc)})
            return True

        if route == "/source-db/query" and method == "POST":
            try:
                body = self._read_json_body()
                sql = str(body.get("sql") or "")
                res = execute_readonly_sql(sql)
                self._send_json(200, res)
            except ValueError as exc:
                self._send_json(400, {"ok": False, "error": str(exc)})
            except Exception as exc:
                msg = str(exc)
                status = 408 if "interrupted" in msg.lower() else 400
                self._send_json(status, {"ok": False, "error": msg})
            return True

        return False

    def _proxy(self, method: str) -> None:
        parsed = urllib.parse.urlsplit(self.path)
        if parsed.path == "/health":
            self._send_json(
                200,
                {
                    "ok": True,
                    "targets": UPSTREAM_TARGETS,
                    "sourceDbReady": os.path.exists(SOURCE_DB_PATH),
                },
            )
            return

        if parsed.path.startswith("/source-db/"):
            if self._handle_source_db(method, parsed):
                return
            self._send_json(404, {"ok": False, "error": "Unknown source-db route"})
            return

        content_len = int(self.headers.get("Content-Length") or "0")
        req_body = self.rfile.read(content_len) if content_len > 0 else None

        forward_headers = {}
        for h in ("Authorization", "Content-Type", "Accept", "X-Title"):
            val = self.headers.get(h)
            if val:
                forward_headers[h] = val

        errors: list[str] = []
        saw_timeout = False
        for upstream in UPSTREAM_TARGETS:
            target_url = f"{upstream}{self.path}"
            req = urllib.request.Request(
                target_url,
                data=req_body,
                headers=forward_headers,
                method=method,
            )
            try:
                with urllib.request.urlopen(req, timeout=180) as resp:
                    resp_body = resp.read()
                    self.send_response(resp.status)
                    self._send_cors_headers()
                    ct = resp.headers.get("Content-Type") or "application/json; charset=utf-8"
                    self.send_header("Content-Type", ct)
                    self.send_header("Content-Length", str(len(resp_body)))
                    self.end_headers()
                    self.wfile.write(resp_body)
                    return
            except urllib.error.HTTPError as http_err:
                err_body = http_err.read()
                self.send_response(http_err.code)
                self._send_cors_headers()
                ct = (
                    http_err.headers.get("Content-Type")
                    if http_err.headers
                    else "application/json; charset=utf-8"
                )
                self.send_header("Content-Type", ct or "application/json; charset=utf-8")
                self.send_header("Content-Length", str(len(err_body)))
                self.end_headers()
                self.wfile.write(err_body)
                return
            except TimeoutError as exc:
                saw_timeout = True
                errors.append(f"{upstream}: timeout ({exc})")
                # Do not fall through to secondary port when primary timed out
                break
            except Exception as exc:
                msg = str(exc)
                if "timed out" in msg.lower():
                    saw_timeout = True
                    errors.append(f"{upstream}: timeout ({msg})")
                    break
                errors.append(f"{upstream}: {msg}")
                continue

        joined_err = "; ".join(errors) if errors else "unknown error"
        log(f"Upstream error on {self.path}: {joined_err}")
        err_payload = json.dumps(
            {
                "error": {
                    "message": f"FreeLLMAPI local upstream unreachable ({joined_err})",
                    "type": "upstream_timeout" if saw_timeout else "upstream_unavailable",
                }
            }
        ).encode("utf-8")
        self.send_response(504 if saw_timeout else 502)
        self._send_cors_headers()
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(err_payload)))
        self.end_headers()
        self.wfile.write(err_payload)

    def do_GET(self) -> None:  # noqa: N802
        self._proxy("GET")

    def do_POST(self) -> None:  # noqa: N802
        self._proxy("POST")


class ThreadingCorsServer(socketserver.ThreadingMixIn, http.server.HTTPServer):
    daemon_threads = True
    # On Windows, SO_REUSEADDR (allow_reuse_address=True) permits multiple
    # processes to bind the same port concurrently. Keep False on nt.
    allow_reuse_address = os.name != "nt"


_TUNNEL_MUTEX_HANDLE = None


def acquire_single_instance_lock() -> bool:
    global _TUNNEL_MUTEX_HANDLE
    if os.name != "nt":
        return True
    try:
        import ctypes
        kernel32 = ctypes.windll.kernel32
        mutex = kernel32.CreateMutexW(None, False, "Local\\FreeLLMTunnelMutex_Nour")
        if kernel32.GetLastError() == 183:  # ERROR_ALREADY_EXISTS
            return False
        _TUNNEL_MUTEX_HANDLE = mutex
        return True
    except Exception as e:
        log(f"Warning acquiring tunnel mutex: {e}")
        return True


def start_cors_proxy() -> ThreadingCorsServer:
    server = ThreadingCorsServer((PROXY_HOST, PROXY_PORT), CorsProxyHandler)
    t = threading.Thread(target=server.serve_forever, daemon=True)
    t.start()
    log(f"CORS proxy listening on http://{PROXY_HOST}:{PROXY_PORT} -> {UPSTREAM_TARGETS}")
    return server


def cleanup_orphan_tunnels() -> None:
    """Terminates any stale cloudflared or ssh tunnels bound to our local proxy port."""
    if os.name != "nt":
        return
    try:
        cmd = (
            "Get-CimInstance Win32_Process | "
            f"Where-Object {{ "
            f"($_.Name -like '*cloudflared*' -and $_.CommandLine -like '*:{PROXY_PORT}*') -or "
            f"($_.Name -like 'ssh*' -and $_.CommandLine -like '*127.0.0.1:{PROXY_PORT}*' -and $_.CommandLine -like '*localhost.run*') "
            "} | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }"
        )
        subprocess.run(
            ["powershell.exe", "-NoProfile", "-Command", cmd],
            capture_output=True,
            timeout=10,
            creationflags=CREATE_NO_WINDOW,
        )
    except Exception:
        pass


def run_tunnel_process(
    cmd: list[str],
    url_regex: re.Pattern[str],
    source_name: str,
    label: str,
) -> tuple[int, float, str | None, bool, str]:
    """Starts a tunnel subprocess, publishes its first HTTPS URL to Firestore, and waits for exit."""
    log(f"Starting {label} ...")
    flags = CREATE_NO_WINDOW if os.name == "nt" else 0
    started_at = time.time()
    proc = subprocess.Popen(
        cmd,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
        encoding="utf-8",
        errors="replace",
        bufsize=1,
        creationflags=flags,
    )

    published_url: str | None = None
    saw_rate_limit = False
    last_line = ""
    try:
        assert proc.stdout is not None
        while True:
            line = proc.stdout.readline()
            if not line:
                break
            stripped = line.strip()
            if stripped:
                last_line = stripped
            if "429" in line or "Too Many Requests" in line:
                saw_rate_limit = True
            m = url_regex.search(line)
            if m:
                candidate_url = m.group(0)
                if candidate_url != published_url:
                    published_url = candidate_url
                    push_tunnel_url_to_firestore(published_url, source=source_name)
    except Exception as e:
        log(f"Error reading {label} output: {e}")

    code = proc.wait()
    uptime = time.time() - started_at
    return code, uptime, published_url, saw_rate_limit, last_line


def main() -> None:
    if not acquire_single_instance_lock():
        log("Another instance of freellm_tunnel is already running. Exiting cleanly.")
        return

    script_mtime = os.path.getmtime(__file__)
    write_heartbeat(script_mtime)

    try:
        start_cors_proxy()
    except OSError as e:
        log(f"Port {PROXY_PORT} already in use ({e}); exiting duplicate instance.")
        return

    stop_flag = threading.Event()

    def heartbeat_loop() -> None:
        while not stop_flag.is_set():
            write_heartbeat(script_mtime)
            stop_flag.wait(10)

    def source_index_loop() -> None:
        while not stop_flag.is_set():
            try:
                res = sync_source_index(force=False)
                if res.get("updated"):
                    log(f"Source SQLite index updated: {res['updated']}")
                if res.get("errors"):
                    log(f"Source SQLite index warnings: {res['errors']}")
            except Exception as exc:
                log(f"Source SQLite index loop warning: {exc}")
            stop_flag.wait(20)

    threading.Thread(target=heartbeat_loop, daemon=True).start()
    threading.Thread(target=source_index_loop, daemon=True).start()

    cf_backoff = 5
    cf_cooldown_until = 0.0
    ssh_backoff = 5

    while not stop_flag.is_set():
        now = time.time()
        cf_bin = find_cloudflared()

        if cf_bin and now >= cf_cooldown_until:
            cleanup_orphan_tunnels()
            code, uptime, published_url, saw_rate_limit, last_line = run_tunnel_process(
                [
                    cf_bin,
                    "tunnel",
                    "--url",
                    f"http://{PROXY_HOST}:{PROXY_PORT}",
                    "--protocol",
                    "http2",
                    "--no-autoupdate",
                ],
                TRYCLOUDFLARE_RE,
                "cloudflared_quick_tunnel",
                f"cloudflared Quick Tunnel (http2) via {cf_bin}",
            )
            if published_url and uptime >= 30:
                cf_backoff = 5
                cf_cooldown_until = 0.0
                log(f"cloudflared exited with code {code}; restarting in 5s...")
                stop_flag.wait(5)
                continue

            if saw_rate_limit:
                cf_backoff = min(1800, max(300, cf_backoff * 2))
            else:
                cf_backoff = min(300, max(15, cf_backoff * 2))
            cf_cooldown_until = time.time() + cf_backoff
            detail = f" ({last_line})" if (not published_url and last_line) else ""
            log(
                f"cloudflared exited with code {code}{detail}; "
                f"cooling down for {cf_backoff}s and trying SSH tunnel fallback..."
            )

        ssh_bin = find_ssh()
        if ssh_bin:
            cleanup_orphan_tunnels()
            null_known_hosts = "NUL" if os.name == "nt" else "/dev/null"
            code, uptime, published_url, _, last_line = run_tunnel_process(
                [
                    ssh_bin,
                    "-o",
                    "StrictHostKeyChecking=no",
                    "-o",
                    f"UserKnownHostsFile={null_known_hosts}",
                    "-o",
                    "BatchMode=yes",
                    "-o",
                    "ConnectTimeout=15",
                    "-o",
                    "ServerAliveInterval=30",
                    "-o",
                    "ServerAliveCountMax=3",
                    "-o",
                    "ExitOnForwardFailure=yes",
                    "-R",
                    f"80:{PROXY_HOST}:{PROXY_PORT}",
                    "nokey@localhost.run",
                    "--",
                    "--output",
                    "json",
                ],
                LOCALHOSTRUN_RE,
                "localhost_run_ssh",
                f"localhost.run SSH fallback tunnel via {ssh_bin}",
            )
            if published_url and uptime >= 30:
                ssh_backoff = 5
            else:
                ssh_backoff = min(120, max(5, ssh_backoff * 2))
            detail = f" ({last_line})" if (not published_url and last_line) else ""
            wait_s = 5 if time.time() >= cf_cooldown_until else ssh_backoff
            log(f"localhost.run SSH tunnel exited with code {code}{detail}; next step in {wait_s}s...")
            stop_flag.wait(wait_s)
            continue

        wait_s = max(5, min(60, int(cf_cooldown_until - time.time()))) if cf_bin else 15
        log(f"No tunnel binary ready yet; waiting {wait_s}s...")
        stop_flag.wait(wait_s)


if __name__ == "__main__":
    main()
