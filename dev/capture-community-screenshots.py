#!/usr/bin/env python3
"""Capture crisp PNG screenshots of the community edition via headless Chrome CDP.

Usage:
  py -B dev/capture-community-screenshots.py
Outputs:
  dev/screenshots/preview-default.png
  dev/screenshots/preview-expanded.png
"""
from __future__ import annotations

import json
import shutil
import subprocess
import sys
import tempfile
import threading
import time
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

BASE = Path(__file__).resolve().parent.parent
OUT_DIR = BASE / "dev" / "screenshots"
CHROME = Path("C:/Program Files/Google/Chrome/Application/chrome.exe")

SHOTS = [
    ("preview-default.png", "/dev/preview-community.html?mode=default&width=356", 440, 175),
    ("preview-expanded.png", "/dev/preview-community.html?mode=expanded&width=480", 560, 400),
]

CDP_DRIVER = r"""
const [wsBase, shotsJson, outDir] = process.argv.slice(1);
const shots = JSON.parse(shotsJson);

async function main() {
    const fs = await import('node:fs');
    const path = await import('node:path');

    for (const shot of shots) {
        const res = await fetch(`${wsBase}/json/new?${encodeURIComponent(shot.url)}`, { method: 'PUT' });
        const target = await res.json();
        const ws = new WebSocket(target.webSocketDebuggerUrl);
        await new Promise((resolve, reject) => {
            ws.addEventListener('open', resolve, { once: true });
            ws.addEventListener('error', reject, { once: true });
        });

        let seq = 0;
        const pending = new Map();
        const errors = [];
        ws.addEventListener('message', (ev) => {
            const msg = JSON.parse(ev.data);
            if (msg.id && pending.has(msg.id)) {
                const { resolve, reject } = pending.get(msg.id);
                pending.delete(msg.id);
                if (msg.error) reject(new Error(msg.error.message));
                else resolve(msg.result);
            } else if (msg.method === 'Runtime.exceptionThrown') {
                errors.push(msg.params?.exceptionDetails?.text || 'Runtime exception');
            } else if (msg.method === 'Runtime.consoleAPICalled' && msg.params?.type === 'error') {
                errors.push(msg.params.args.map((a) => a.value ?? a.description ?? '').join(' '));
            }
        });

        const send = (method, params = {}) => new Promise((resolve, reject) => {
            const id = ++seq;
            pending.set(id, { resolve, reject });
            ws.send(JSON.stringify({ id, method, params }));
        });

        await send('Page.enable');
        await send('Runtime.enable');
        await send('Emulation.setDeviceMetricsOverride', {
            width: shot.width,
            height: shot.height,
            deviceScaleFactor: 2,
            mobile: false,
        });
        await send('Page.navigate', { url: shot.url });

        const deadline = Date.now() + 15000;
        let ready = false;
        while (Date.now() < deadline) {
            const evalRes = await send('Runtime.evaluate', {
                expression: 'Boolean(window.__previewReady)',
                returnByValue: true,
            });
            if (evalRes?.result?.value === true) {
                ready = true;
                break;
            }
            await new Promise((r) => setTimeout(r, 100));
        }
        if (!ready) throw new Error(`Timed out waiting for preview ready: ${shot.name}`);

        const info = await send('Runtime.evaluate', {
            expression: `(() => {
                const el = document.getElementById('session');
                const fonts = [...document.fonts].filter(f => f.status === 'loaded').map(f => f.family + ':' + f.weight);
                return {
                    main: document.getElementById('ss-main')?.textContent,
                    stats: document.getElementById('ss-stats')?.textContent,
                    best: document.getElementById('ss-best')?.textContent,
                    rect: el.getBoundingClientRect().toJSON(),
                    fonts: [...new Set(fonts)],
                };
            })()`,
            returnByValue: true,
        });

        const { data } = await send('Page.captureScreenshot', { format: 'png' });
        fs.writeFileSync(path.join(outDir, shot.name), Buffer.from(data, 'base64'));
        ws.close();
        await fetch(`${wsBase}/json/close/${target.id}`);

        console.log(JSON.stringify({ name: shot.name, errors, ...info.result.value }));
        if (errors.length > 0) {
            throw new Error(`Console/runtime errors in ${shot.name}: ${errors.join('; ')}`);
        }
    }
}

main().catch((err) => {
    console.error(err);
    process.exit(1);
});
"""


def main() -> int:
    if not CHROME.exists():
        print(f"Chrome not found at {CHROME}", file=sys.stderr)
        return 1

    OUT_DIR.mkdir(parents=True, exist_ok=True)
    temp = Path(tempfile.mkdtemp(prefix="ss-shot-"))
    profile = temp / "profile"
    profile.mkdir()

    class QuietHandler(SimpleHTTPRequestHandler):
        def __init__(self, *args, **kwargs):
            super().__init__(*args, directory=str(BASE), **kwargs)

        def log_message(self, *args):
            pass

    class QuietServer(ThreadingHTTPServer):
        def handle_error(self, request, client_address):
            exc = sys.exc_info()[1]
            if isinstance(exc, (ConnectionResetError, ConnectionAbortedError, BrokenPipeError)):
                return
            super().handle_error(request, client_address)

    server = QuietServer(("127.0.0.1", 0), QuietHandler)
    port = server.server_port
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()

    browser = None
    try:
        browser = subprocess.Popen(
            [
                str(CHROME),
                "--headless=new",
                "--no-first-run",
                "--no-default-browser-check",
                "--disable-background-networking",
                "--remote-debugging-address=127.0.0.1",
                "--remote-debugging-port=0",
                f"--user-data-dir={profile}",
                "about:blank",
            ],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        port_file = profile / "DevToolsActivePort"
        deadline = time.monotonic() + 20
        while time.monotonic() < deadline:
            if port_file.exists() and len(port_file.read_text().splitlines()) >= 2:
                break
            if browser.poll() is not None:
                raise RuntimeError("Chrome exited before readiness")
            time.sleep(0.05)
        cdp_port = int(port_file.read_text().splitlines()[0])

        payload = [
            {"name": name, "url": f"http://127.0.0.1:{port}{rel_url}", "width": w, "height": h}
            for name, rel_url, w, h in SHOTS
        ]
        result = subprocess.run(
            ["node", "-e", CDP_DRIVER, f"http://127.0.0.1:{cdp_port}", json.dumps(payload), str(OUT_DIR)],
            capture_output=True,
            text=True,
            encoding="utf-8",
            timeout=60,
        )
        if result.stdout:
            print(result.stdout.strip())
        if result.stderr:
            print(result.stderr.strip(), file=sys.stderr)
        return result.returncode
    finally:
        if browser:
            browser.terminate()
            try:
                browser.wait(timeout=10)
            except subprocess.TimeoutExpired:
                browser.kill()
                browser.wait(timeout=5)
        server.shutdown()
        server.server_close()
        thread.join(timeout=2)
        shutil.rmtree(temp, ignore_errors=True)


if __name__ == "__main__":
    sys.exit(main())
