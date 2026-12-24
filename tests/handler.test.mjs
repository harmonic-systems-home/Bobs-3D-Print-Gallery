import test from "node:test";
import assert from "node:assert/strict";
import { handle, checkJpeg, AssetExists, scrubVideoLocation, bytesToBase64 } from "../worker/handler.js";
import { emptyDoc } from "../site/rules.js";

function memoryStore() {
  const s = { doc: emptyDoc(), version: 0, files: {}, assets: {}, commits: 0,
    async read() { return { doc: structuredClone(s.doc), version: s.version }; },
    async commit({ doc, version, add, remove }) {
      if (version !== s.version) return false;
      Object.assign(s.files, add); for (const p of remove) delete s.files[p];
      s.doc = doc; s.version++; s.commits++; return true;
    },
    async uploadAsset(name, body, size) {
      if (s.assets[name]) throw new AssetExists(name);
      const buf = await new Response(body).arrayBuffer();
      s.assets[name] = buf.byteLength; return { id: name, url: `https://dl.test/${name}`, size: buf.byteLength };
    },
    async deleteAsset(id) { delete s.assets[id]; },
  };
  return s;
}
const env = { EDIT_PASSPHRASE: "pw", ALLOW_ORIGIN: "https://site.test" };
const req = (path, { body, pw = "pw", method = "POST", headers = {} } = {}) =>
  new Request(`https://w.test${path}`, { method, body, headers: { "X-Gallery-Auth": pw, ...headers } });
const call = async (store, path, opts) => { const r = await handle(req(path, opts), env, store); return { status: r.status, body: await r.json() }; };
const editBody = (op, args) => JSON.stringify({ op, args, by: "Bob" });

// A tiny JPEG with no EXIF, and one with an APP1 segment.
const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 4, 0, 0, 0xff, 0xda, 0, 2, 0xff, 0xd9]).toString("base64");
const exif = Buffer.from([0xff, 0xd8, 0xff, 0xe1, 0, 4, 0, 0, 0xff, 0xda, 0, 2, 0xff, 0xd9]).toString("base64");

test("password is checked; reads are public", async () => {
  const s = memoryStore();
  assert.equal((await call(s, "/edit", { body: editBody("design.create", { title: "A", source: { kind: "bob" } }), pw: "no" })).status, 401);
  assert.equal((await call(s, "/login")).status, 200);
  assert.equal((await call(s, "/gallery", { method: "GET", pw: "" })).status, 200);
});

test("edits commit; rule errors are 422; server-only ops are refused from the browser", async () => {
  const s = memoryStore();
  assert.equal((await call(s, "/edit", { body: editBody("design.create", { title: "", source: { kind: "bob" } }) })).status, 422);
  const r = await call(s, "/edit", { body: editBody("design.create", { title: "Walker", source: { kind: "rick" } }) });
  assert.equal(r.status, 200);
  assert.equal(r.body.result.id, "walker");
  assert.equal((await call(s, "/edit", { body: editBody("photos.add", { designId: "walker", printId: "p1", photos: [] }) })).status, 400);
});

test("photos: stored with server-chosen names in the same commit; EXIF stripped", async () => {
  const s = memoryStore();
  await call(s, "/edit", { body: editBody("design.create", { title: "Walker", source: { kind: "rick" } }) });
  await call(s, "/edit", { body: editBody("print.add", { designId: "walker" }) });
  const withExif = await call(s, "/photos", { body: JSON.stringify({ designId: "walker", printId: "p1", images: [{ full: exif, thumb: jpeg, w: 10, h: 10 }] }) });
  assert.equal(withExif.status, 200);
  const stored = s.files[withExif.body.doc.designs[0].prints[0].photos[0].file];
  assert.ok(!Buffer.from(stored).includes(Buffer.from("Exif")));
  const notJpeg = await call(s, "/photos", { body: JSON.stringify({ designId: "walker", printId: "p1", images: [{ full: "aGVsbG8=", thumb: jpeg }] }) });
  assert.equal(notJpeg.status, 422);
  const before = s.commits;
  const ok = await call(s, "/photos", { body: JSON.stringify({ designId: "walker", printId: "p1", images: [{ full: jpeg, thumb: jpeg, w: 10, h: 8 }] }) });
  assert.equal(ok.status, 200);
  assert.equal(s.commits, before + 1);
  const ph = ok.body.doc.designs[0].prints[0].photos[0];
  assert.ok(s.files[ph.file] && s.files[ph.thumb]);
  const del = await call(s, "/edit", { body: editBody("photo.delete", { designId: "walker", file: ph.file }) });
  assert.equal(del.status, 200);
  assert.equal(s.files[ph.file], undefined);
});

test("videos: multipart upload with a poster", async () => {
  const s = memoryStore();
  await call(s, "/edit", { body: editBody("design.create", { title: "Walker", source: { kind: "rick" } }) });
  await call(s, "/edit", { body: editBody("print.add", { designId: "walker" }) });
  const form = new FormData();
  form.append("video", new Blob([new Uint8Array(1000)]), "timelapse.mov");
  form.append("poster", new Blob([Buffer.from(jpeg, "base64")]), "poster.jpg");
  form.append("designId", "walker"); form.append("printId", "p1"); form.append("by", "Bob");
  const r = await call(s, "/video", { body: form });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const v = r.body.doc.designs[0].prints[0].videos[0];
  assert.match(v.file, /^videos\/walker\/[a-f0-9]{16}\.mov$/);
  assert.ok(s.files[v.file] instanceof Uint8Array && s.files[v.poster]);
  const bad = new FormData();
  bad.append("video", new Blob([new Uint8Array(10)]), "x.exe"); bad.append("designId", "walker"); bad.append("printId", "p1");
  assert.equal((await call(s, "/video", { body: bad })).status, 422);
});

test("model files go to assets; downloaded designs refuse them; deleting removes the asset", async () => {
  const s = memoryStore();
  await call(s, "/edit", { body: editBody("design.create", { title: "Walker", source: { kind: "rick" } }) });
  const body = new Uint8Array(500);
  const up = (name) => call(s, `/upload?design=walker&name=${encodeURIComponent(name)}&by=Rick`, { body, headers: { "Content-Length": "500" } });
  const r = await up("Walker v2.3mf");
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.doc.designs[0].files[0].name, "Walker v2.3mf");
  assert.equal(Object.keys(s.assets).length, 1);
  assert.equal((await up("Walker v2.3mf")).status, 422);
  assert.equal((await up("virus.exe")).status, 422);
  await call(s, "/edit", { body: editBody("file.delete", { designId: "walker", fileId: r.body.doc.designs[0].files[0].id }) });
  assert.equal(Object.keys(s.assets).length, 0);
  await call(s, "/edit", { body: editBody("design.create", { title: "Theirs", source: { kind: "downloaded", url: "https://makerworld.com/x" } }) });
  const t = await call(s, `/upload?design=theirs&name=a.stl`, { body, headers: { "Content-Length": "500" } });
  assert.equal(t.status, 422);
  assert.equal(Object.keys(s.assets).length, 0);
});

test("a concurrent save is retried on the newer document", async () => {
  const s = memoryStore();
  let first = true;
  const orig = s.commit.bind(s);
  s.commit = async (c) => { if (first) { first = false; s.version++; return false; } return orig(c); };
  const r = await call(s, "/edit", { body: editBody("design.create", { title: "A", source: { kind: "bob" } }) });
  assert.equal(r.status, 200);
});

test("checkJpeg strips EXIF and other metadata, keeping the image data", () => {
  assert.ok(checkJpeg(jpeg, "x").length);
  // As Safari's canvas makes it: SOI, APP0, APP1 "Exif", a comment, APP2 (colour profile), DQT, SOS...
  const seg = (m, body) => [0xff, m, 0, body.length + 2, ...body];
  const safari = new Uint8Array([0xff, 0xd8, ...seg(0xe0, [1, 2]), ...seg(0xe1, [0x45, 0x78, 0x69, 0x66, 0, 0]), ...seg(0xfe, [9]),
    ...seg(0xe2, [3]), ...seg(0xdb, [4, 5]), 0xff, 0xda, 0, 2, 7, 7, 0xff, 0xd9]);
  const out = checkJpeg(Buffer.from(safari).toString("base64"), "x");
  assert.deepEqual([...out], [0xff, 0xd8, ...seg(0xe0, [1, 2]), ...seg(0xe2, [3]), ...seg(0xdb, [4, 5]), 0xff, 0xda, 0, 2, 7, 7, 0xff, 0xd9]);
  assert.throws(() => checkJpeg("aGVsbG8=", "x"), /JPEG/);
});

test("video location strings are blanked in header atoms, not in mdat", () => {
  const atom = (type, body) => { const b = Buffer.alloc(8 + body.length); b.writeUInt32BE(8 + body.length); b.write(type, 4, "latin1"); body.copy(b, 8); return b; };
  const loc = Buffer.from("xx+37.6872-121.7660+120.000/yy");
  const file = Buffer.concat([atom("ftyp", Buffer.from("qt  ")), atom("moov", atom("udta", atom("\u00a9xyz", loc))), atom("mdat", Buffer.from("+37.6872-121.7660/"))]);
  const bytes = new Uint8Array(file);
  assert.equal(scrubVideoLocation(bytes), 1);
  const text = Buffer.from(bytes).toString("latin1");
  assert.ok(!text.includes("+37.6872-121.7660+120.000/"));
  assert.ok(text.includes("xx" + " ".repeat(26) + "yy"));
  assert.ok(text.endsWith("+37.6872-121.7660/"));
});

test("bytesToBase64 matches Node's encoder for large buffers, whole and in 3-byte-aligned pieces", () => {
  const bytes = new Uint8Array(200001).map((_, i) => (i * 7919) & 255);
  const want = Buffer.from(bytes).toString("base64");
  assert.equal(bytesToBase64(bytes), want);
  const CHUNK = 3 * 0x10000;
  let joined = "";
  for (let i = 0; i < bytes.length; i += CHUNK) joined += bytesToBase64(bytes, i, Math.min(i + CHUNK, bytes.length));
  assert.equal(joined, want);
});
