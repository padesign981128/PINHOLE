from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
import json

class Handler(SimpleHTTPRequestHandler):
    def do_GET(self):
        if self.path.startswith("/mock/redirect"):
            self.send_response(302)
            self.send_header("Location", "/mock/index.html")
            self.end_headers()
            return

        if self.path.startswith("/mock/set-cookie"):
            body = "cookie has been set; now POST /demo to inspect Cookie header".encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "text/plain; charset=utf-8")
            self.send_header("Set-Cookie", "tunnel_session=hello-from-inner; Path=/")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return

        super().do_GET()

    def do_POST(self):
        length = int(self.headers.get("Content-Length", 0))
        body = self.rfile.read(length).decode("utf-8", "replace")
        resp = json.dumps({
            "method": "POST",
            "path": self.path,
            "cookie": self.headers.get("Cookie", ""),
            "x_test": self.headers.get("x-test", ""),
            "content_type": self.headers.get("Content-Type", ""),
            "body": body,
        }, ensure_ascii=False, indent=2).encode("utf-8")

        self.send_response(200)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(resp)))
        self.end_headers()
        self.wfile.write(resp)

ThreadingHTTPServer(("0.0.0.0", 8080), Handler).serve_forever()