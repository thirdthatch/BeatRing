#!/usr/bin/env python3
"""Start BeatRing on a loopback-only origin so the browser can restore its assets."""
import argparse
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
import threading
from urllib.request import urlopen
import webbrowser


class LocalFiles(SimpleHTTPRequestHandler):
    def end_headers(self):
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-BeatRing", "1")
        super().end_headers()

    def log_message(self, *_args):
        pass


def main():
    parser = argparse.ArgumentParser(description="BeatRing ローカルサーバー")
    parser.add_argument("--port", default=8714, type=int)
    parser.add_argument("--no-browser", action="store_true")
    args = parser.parse_args()
    folder = Path(__file__).resolve().parent
    url = f"http://127.0.0.1:{args.port}/"
    try:
        server = ThreadingHTTPServer(("127.0.0.1", args.port), partial(LocalFiles, directory=folder))
    except OSError as error:
        try:
            with urlopen(url, timeout=1) as response:
                running = response.headers.get("X-BeatRing") == "1"
        except OSError:
            running = False
        if not running:
            raise SystemExit(f"ポート {args.port} を使用できません。--port で別のポートを指定してください。") from error
        print(f"BeatRing は起動済みです。 {url}")
        if not args.no_browser:
            webbrowser.open(url)
        return
    url = f"http://127.0.0.1:{server.server_port}/"
    print(f"BeatRing  {url}\n終了するには Ctrl+C", flush=True)
    if not args.no_browser:
        threading.Timer(.25, webbrowser.open, args=(url,)).start()
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
