// Local stand-in for Vercel: serves web/ with the headers from vercel.json and runs
// api/game.js, so the deployed setup (incl. CSP) can be tested before deploying.
//   npm run dev   ->  http://localhost:3000
import { createServer } from "node:http";
import { readFile, stat } from "node:fs/promises";
import { extname, join, normalize, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import gameHandler from "../api/game.js";

const ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const WEB = join(ROOT, "web");
const PORT = Number(process.env.PORT || 3000);
const config = JSON.parse(await readFile(join(ROOT, "vercel.json"), "utf8"));
const rules = config.headers.map((h) => ({ re: new RegExp(`^${h.source.replace(/\(\.\*\)/g, "(.*)")}$`), headers: h.headers }));


const MIME = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml", ".wasm": "application/wasm", ".json": "application/json", ".txt": "text/plain; charset=utf-8",
};

function applyHeaders(res, path) {
  for (const r of rules) if (r.re.test(path)) for (const { key, value } of r.headers) res.setHeader(key, value);
  res.removeHeader("Strict-Transport-Security"); // http on localhost
  const csp = res.getHeader("Content-Security-Policy");
  if (csp) res.setHeader("Content-Security-Policy", String(csp).replace("; upgrade-insecure-requests", ""));
}

createServer(async (req, res) => {
  const url = new URL(req.url, "http://localhost");
  applyHeaders(res, url.pathname);
  if (url.pathname === "/api/game") return gameHandler(req, res);

  let path = normalize(decodeURIComponent(url.pathname)).replace(/^(\.\.[/\\])+/, "");
  if (path.endsWith("/")) path += "index.html";
  const file = join(WEB, path);
  if (!file.startsWith(WEB)) { res.statusCode = 403; return res.end("forbidden"); }
  try {
    if (!(await stat(file)).isFile()) throw new Error();
    res.setHeader("Content-Type", MIME[extname(file)] || "application/octet-stream");
    res.end(await readFile(file));
  } catch {
    res.statusCode = 404;
    res.end("not found");
  }
}).listen(PORT, () => console.log(`ChessLens (browser version) on http://localhost:${PORT}`));
