// Local preview with working edits: serves site/ and runs the Worker's handler under /api against the
// working folder (photos, videos and gallery.json are written into site/; model files into .dev-assets/).
//   node scripts/dev-server.mjs [--data <scratch-folder>]      then open http://127.0.0.1:8792/
// The password is "dev" unless EDIT_PASSPHRASE is set. --data copies site/ into a scratch folder first and
// edits that copy, so trying things out doesn't change the repo.

import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import { handle, AssetExists } from "../worker/handler.js";
import { emptyDoc } from "../site/rules.js";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PORT = Number(process.env.PORT || 8792);
let site = path.join(repo, "site");
const di = process.argv.indexOf("--data");
if (di > 0) {
  const scratch = path.resolve(process.argv[di + 1]);
  fs.rmSync(scratch, { recursive: true, force: true });
  fs.cpSync(site, scratch, { recursive: true });
  site = scratch;
}
const assets = path.join(site === path.join(repo, "site") ? repo : site, ".dev-assets");
const dataFile = path.join(site, "data", "gallery.json");

const store = {
  async read() {
    if (!fs.existsSync(dataFile)) return { doc: emptyDoc(), version: "0" };
    const text = fs.readFileSync(dataFile, "utf8");
    return { doc: JSON.parse(text), version: String(fs.statSync(dataFile).mtimeMs) };
  },
  async commit({ doc, version, add = {}, remove = [] }) {
    if ((await this.read()).version !== version) return false;
    for (const [p, content] of Object.entries(add)) {
      const out = path.join(site, p);
      fs.mkdirSync(path.dirname(out), { recursive: true });
      fs.writeFileSync(out, typeof content === "string" ? Buffer.from(content, "base64") : content);
    }
    for (const p of remove) fs.rmSync(path.join(site, p), { force: true });
    fs.mkdirSync(path.dirname(dataFile), { recursive: true });
    fs.writeFileSync(dataFile, JSON.stringify(doc, null, 1) + "\n");
    return true;
  },
  async uploadAsset(name, body, size) {
    fs.mkdirSync(assets, { recursive: true });
    const out = path.join(assets, name);
    if (fs.existsSync(out)) throw new AssetExists(name);
    const buf = Buffer.from(await new Response(body).arrayBuffer());
    fs.writeFileSync(out, buf);
    return { id: name, url: `http://127.0.0.1:${PORT}/dev-assets/${encodeURIComponent(name)}`, size: buf.length };
  },
  async deleteAsset(id) { fs.rmSync(path.join(assets, id), { force: true }); },
};

const env = { EDIT_PASSPHRASE: process.env.EDIT_PASSPHRASE || "dev", ALLOW_ORIGIN: `http://127.0.0.1:${PORT}` };
const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".mjs": "text/javascript", ".css": "text/css",
  ".json": "application/json", ".jpg": "image/jpeg", ".png": "image/png", ".svg": "image/svg+xml",
  ".mp4": "video/mp4", ".m4v": "video/mp4", ".mov": "video/quicktime", ".webm": "video/webm", ".ico": "image/x-icon" };

function sendFile(req, res, file) {
  const stat = fs.statSync(file);
  const type = TYPES[path.extname(file).toLowerCase()] || "application/octet-stream";
  const range = /bytes=(\d*)-(\d*)/.exec(req.headers.range || "");
  if (range) { // videos need byte ranges to seek
    const start = range[1] ? Number(range[1]) : 0, end = range[2] ? Number(range[2]) : stat.size - 1;
    res.writeHead(206, { "Content-Type": type, "Content-Range": `bytes ${start}-${end}/${stat.size}`,
                         "Accept-Ranges": "bytes", "Content-Length": end - start + 1 });
    fs.createReadStream(file, { start, end }).pipe(res);
  } else {
    res.writeHead(200, { "Content-Type": type, "Content-Length": stat.size, "Accept-Ranges": "bytes", "Cache-Control": "no-store" });
    fs.createReadStream(file).pipe(res);
  }
}

http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://127.0.0.1:${PORT}`);
  try {
    if (url.pathname.startsWith("/api/")) {
      const hasBody = !["GET", "HEAD", "OPTIONS"].includes(req.method);
      const request = new Request(url, { method: req.method, headers: req.headers,
        body: hasBody ? Readable.toWeb(req) : undefined, duplex: "half" });
      const out = await handle(request, env, store);
      res.writeHead(out.status, Object.fromEntries(out.headers));
      res.end(Buffer.from(await out.arrayBuffer()));
      return;
    }
    let p = decodeURIComponent(url.pathname);
    const root = p.startsWith("/dev-assets/") ? assets : site;
    if (p.startsWith("/dev-assets/")) p = p.slice("/dev-assets".length);
    if (p.endsWith("/")) p += "index.html";
    const file = path.join(root, p);
    if (!file.startsWith(root) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) { res.writeHead(404).end("not found"); return; }
    sendFile(req, res, file);
  } catch (e) {
    res.writeHead(500).end(String(e.stack || e));
  }
}).listen(PORT, "127.0.0.1", () => console.log(`Bob's 3D Prints: http://127.0.0.1:${PORT}/  (edit password: ${env.EDIT_PASSPHRASE === "dev" ? "dev" : "from EDIT_PASSPHRASE"})`));
