// The gallery's write API, independent of where things are stored. worker.js runs it on Cloudflare
// against GitHub; scripts/dev-server.mjs runs it locally against the working folder; the tests run it
// against memory. A store provides:
//   read()                                   -> { doc, version }
//   commit({ doc, version, add, remove, message }) -> true, or false if version is no longer current
//        add: { "photos/x/y.jpg": base64 string or Uint8Array, ... }   remove: [ "photos/x/y.jpg", ... ]
//   uploadAsset(name, body, size)            -> { id, url, size }   (throws AssetExists if the name is taken)
//   deleteAsset(id)
//
// Routes:
//   GET  /gallery                          -> { doc }                     public
//   POST /login                            -> { ok }                      checks the password only
//   POST /edit    { op, args, by }         -> { doc, result }
//   POST /photos  { designId, printId, by, images: [{ full, thumb, w, h, caption }] }  (base64 JPEGs)
//   POST /upload?design=&name=&by=         body: the model file          -> { doc, result }
//   POST /video   multipart: video, poster (JPEG, optional), designId, printId, caption, by
// Every write needs the header X-Gallery-Auth: <password>. A rule violation is 422 with the reason.

import { applyEdit, OPS, SERVER_ONLY_OPS, RuleError, MODEL_EXTENSIONS, MAX_PHOTOS_PER_UPLOAD,
         VIDEO_EXTENSIONS, MAX_VIDEO_MB, stripJpegMetadata } from "../site/rules.js";

export class AssetExists extends Error {}
const MAX_PHOTO_BYTES = 4 * 1024 * 1024;
const MAX_MODEL_BYTES = 95 * 1024 * 1024; // Workers accept request bodies up to 100 MB on the free plan

function cors(env, request) {
  const list = (env.ALLOW_ORIGIN || "*").split(",").map((s) => s.trim()).filter(Boolean);
  const origin = request.headers.get("Origin") || "";
  return {
    "Access-Control-Allow-Origin": list.includes(origin) ? origin : (list[0] || "*"),
    "Vary": "Origin",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, X-Gallery-Auth",
    "Access-Control-Max-Age": "86400",
  };
}

function constantTimeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || !b) return false;
  let diff = a.length ^ b.length;
  for (let i = 0; i < Math.max(a.length, b.length); i++) diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return diff === 0;
}

const randomName = () => {
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
};

// Base64 of bytes[start, end). Converted in pieces of 30720 bytes: a multiple of 3, so no piece but the
// last ends in "=" padding and the pieces join into one valid string.
export function bytesToBase64(bytes, start = 0, end = bytes.length) {
  let out = "";
  const STEP = 30720;
  for (let i = start; i < end; i += STEP) out += btoa(String.fromCharCode(...bytes.subarray(i, Math.min(i + STEP, end))));
  return out;
}

function decodeBase64(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

// A JPEG made by the browser's canvas. Returns its bytes with any metadata segments removed (Safari's canvas
// adds a small EXIF block; a camera's EXIF would carry location and serial numbers), then checks none is left.
export function checkJpeg(b64, label) {
  let bytes;
  if (b64 instanceof Uint8Array) bytes = b64;
  else {
    if (typeof b64 !== "string" || !/^[A-Za-z0-9+/]+=*$/.test(b64)) throw new RuleError(`${label} is not an image`);
    if (b64.length * 0.75 > MAX_PHOTO_BYTES) throw new RuleError(`${label} is too large`);
    bytes = decodeBase64(b64);
  }
  if (bytes.length > MAX_PHOTO_BYTES) throw new RuleError(`${label} is too large`);
  if (bytes[0] !== 0xff || bytes[1] !== 0xd8) throw new RuleError(`${label} is not a JPEG`);
  bytes = stripJpegMetadata(bytes);
  let i = 2;
  while (i + 4 <= bytes.length && bytes[i] === 0xff) {
    const marker = bytes[i + 1];
    if (marker === 0xda) break; // start of scan
    if (marker === 0xe1) throw new RuleError(`${label} still has camera metadata (EXIF)`);
    i += 2 + ((bytes[i + 2] << 8) | bytes[i + 3]);
  }
  return bytes;
}

// Phones write where a video was taken into its header (QuickTime "\u00a9xyz" or Apple's
// com.apple.quicktime.location.ISO6709 key) as an ISO 6709 string like "+37.6872-121.7660+120.0/".
// Blank those strings out (same length, so nothing else moves). Only header atoms are scanned, not the
// frames in mdat. Returns how many were blanked.
export function scrubVideoLocation(bytes) {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let count = 0, pos = 0;
  while (pos + 8 <= bytes.length) {
    let size = dv.getUint32(pos);
    const type = String.fromCharCode(bytes[pos + 4], bytes[pos + 5], bytes[pos + 6], bytes[pos + 7]);
    let header = 8;
    if (size === 1 && pos + 16 <= bytes.length) { size = Number(dv.getBigUint64(pos + 8)); header = 16; }
    else if (size === 0) size = bytes.length - pos;
    if (size < header) break;
    const end = Math.min(bytes.length, pos + size);
    if (type !== "mdat" && type !== "free" && type !== "skip") count += blankIso6709(bytes, pos + header, end);
    pos = end;
  }
  return count;
}
function blankIso6709(bytes, start, end) {
  let n = 0;
  const isDigit = (b) => b >= 0x30 && b <= 0x39;
  const sign = (b) => b === 0x2b || b === 0x2d;
  // A number like +37.6872 or -121.766 starting at i; returns the index after it, or -1.
  const num = (i, intDigits) => {
    if (!sign(bytes[i])) return -1;
    let j = i + 1, d = 0;
    while (j < end && isDigit(bytes[j])) { j++; d++; }
    if (d !== intDigits) return -1;
    if (bytes[j] === 0x2e) { j++; while (j < end && isDigit(bytes[j])) j++; }
    return j;
  };
  for (let i = start; i < end - 10; i++) {
    let j = num(i, 2);
    if (j < 0) continue;
    j = num(j, 3);
    if (j < 0) continue;
    if (sign(bytes[j])) { // optional altitude
      let k = j + 1;
      while (k < end && (isDigit(bytes[k]) || bytes[k] === 0x2e)) k++;
      j = k;
    }
    if (bytes[j] !== 0x2f) continue; // ISO 6709 strings end with "/"
    bytes.fill(0x20, i, j + 1);
    n++;
    i = j;
  }
  return n;
}

export async function handle(request, env, store) {
  const url = new URL(request.url);
  const path = url.pathname.replace(/^\/api(?=\/)/, "");
  const reply = (body, status = 200, extra = {}) =>
    new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...cors(env, request), ...extra } });
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors(env, request) });

  const authed = () => constantTimeEqual(request.headers.get("X-Gallery-Auth") || "", env.EDIT_PASSPHRASE || "");

  // Apply an edit to the newest document and commit it with any files, retrying if someone saved first.
  async function commitEdit(edit, by, { add = {}, message } = {}) {
    for (let attempt = 0; attempt < 4; attempt++) {
      const { doc, version } = await store.read();
      const out = applyEdit(doc, edit, { by, now: new Date().toISOString() });
      const ok = await store.commit({
        doc: out.doc, version, add, remove: out.result.removePaths || [],
        message: message || `${edit.op}${by ? ` (by ${by})` : ""}`,
      });
      if (ok) {
        for (const id of out.result.removeAssets || []) {
          try { await store.deleteAsset(id); } catch { /* an orphaned release asset is harmless */ }
        }
        return out;
      }
    }
    throw Object.assign(new Error("busy, try again"), { status: 409 });
  }

  try {
    if (path === "/gallery" && request.method === "GET") {
      const { doc } = await store.read();
      return reply({ doc }, 200, { "Cache-Control": "no-store" });
    }
    if (request.method !== "POST") return reply({ error: "not found" }, 404);
    if (!["/login", "/edit", "/photos", "/upload", "/video"].includes(path)) return reply({ error: "not found" }, 404);
    if (!authed()) return reply({ error: "wrong password" }, 401);

    if (path === "/login") return reply({ ok: true });

    if (path === "/edit") {
      let body;
      try { body = await request.json(); } catch { return reply({ error: "bad body" }, 400); }
      if (!OPS.includes(body.op) || SERVER_ONLY_OPS.includes(body.op)) return reply({ error: `unknown edit ${body.op}` }, 400);
      const by = String(body.by || "").slice(0, 60) || null;
      const out = await commitEdit({ op: body.op, args: body.args || {} }, by);
      return reply({ doc: out.doc, result: out.result });
    }

    if (path === "/photos") {
      let body;
      try { body = await request.json(); } catch { return reply({ error: "bad body" }, 400); }
      const by = String(body.by || "").slice(0, 60) || null;
      const images = Array.isArray(body.images) ? body.images : [];
      if (!images.length) throw new RuleError("no photos");
      if (images.length > MAX_PHOTOS_PER_UPLOAD) throw new RuleError(`at most ${MAX_PHOTOS_PER_UPLOAD} photos at a time`);
      const designId = String(body.designId || "");
      if (!/^[a-z0-9-]{1,80}$/.test(designId)) throw new RuleError("that design no longer exists");
      const add = {};
      const photos = images.map((im, n) => {
        const full = checkJpeg(im.full, `photo ${n + 1}`);
        const small = checkJpeg(im.thumb, `photo ${n + 1}'s thumbnail`);
        const name = randomName();
        const file = `photos/${designId}/${name}.jpg`, thumb = `photos/${designId}/t/${name}.jpg`;
        add[file] = full;
        add[thumb] = small;
        return { file, thumb, w: im.w, h: im.h, taken: im.taken, caption: im.caption };
      });
      const n = photos.length;
      const out = await commitEdit({ op: "photos.add", args: { designId, printId: body.printId, photos } }, by,
        { add, message: `photos.add: ${n} photo${n === 1 ? "" : "s"} on ${designId}${by ? ` (by ${by})` : ""}` });
      return reply({ doc: out.doc, result: out.result });
    }

    if (path === "/video") {
      let form;
      try { form = await request.formData(); } catch { return reply({ error: "bad body" }, 400); }
      const by = String(form.get("by") || "").slice(0, 60) || null;
      const designId = String(form.get("designId") || "");
      if (!/^[a-z0-9-]{1,80}$/.test(designId)) throw new RuleError("that design no longer exists");
      const video = form.get("video");
      if (!video || typeof video === "string") throw new RuleError("no video");
      const ext = String(video.name || "").split(".").pop().toLowerCase();
      if (!VIDEO_EXTENSIONS.includes(ext)) throw new RuleError(`videos must be ${VIDEO_EXTENSIONS.join(", ")}`);
      if (video.size > MAX_VIDEO_MB * 1024 * 1024)
        throw new RuleError(`videos must be under ${MAX_VIDEO_MB} MB: trim or compress it, or export a shorter timelapse`);
      const name = randomName();
      const file = `videos/${designId}/${name}.${ext}`;
      const videoBytes = new Uint8Array(await video.arrayBuffer());
      scrubVideoLocation(videoBytes);
      const add = { [file]: videoBytes };
      let poster = null;
      const p = form.get("poster");
      if (p && typeof p !== "string" && p.size) {
        const bytes = checkJpeg(new Uint8Array(await p.arrayBuffer()), "the video's preview frame");
        poster = `photos/${designId}/t/${name}.jpg`;
        add[poster] = bytes;
      }
      const args = { designId, printId: String(form.get("printId") || ""), file, poster, size: video.size,
                     taken: String(form.get("taken") || ""),
                     w: Number(form.get("w")) || null, h: Number(form.get("h")) || null, caption: String(form.get("caption") || "") };
      const out = await commitEdit({ op: "video.add", args }, by,
        { add, message: `video.add on ${designId}${by ? ` (by ${by})` : ""}` });
      return reply({ doc: out.doc, result: out.result });
    }

    if (path === "/upload") {
      const designId = url.searchParams.get("design") || "";
      const name = (url.searchParams.get("name") || "").replace(/[^A-Za-z0-9._ ()+-]/g, "_").trim();
      const by = (url.searchParams.get("by") || "").slice(0, 60) || null;
      const size = Number(request.headers.get("Content-Length") || 0);
      const ext = name.split(".").pop().toLowerCase();
      if (!name || !MODEL_EXTENSIONS.includes(ext)) throw new RuleError(`model files must be ${MODEL_EXTENSIONS.join(", ")}`);
      if (!size) throw new RuleError("empty file");
      if (size > MAX_MODEL_BYTES) throw new RuleError("model files must be under 95 MB (zip it, or link to it instead)");
      // Check the edit would be accepted before storing anything.
      const { doc } = await store.read();
      applyEdit(doc, { op: "file.add", args: { designId, name, url: "https://example.invalid/x", size } }, {});
      let asset;
      try {
        asset = await store.uploadAsset(`${designId}--${name}`.replace(/ /g, "."), request.body, size);
      } catch (e) {
        if (e instanceof AssetExists) throw new RuleError(`${name} is already uploaded for this design`);
        throw e;
      }
      try {
        const out = await commitEdit({ op: "file.add", args: { designId, name, url: asset.url, size: asset.size, assetId: asset.id } }, by);
        return reply({ doc: out.doc, result: out.result });
      } catch (e) {
        try { await store.deleteAsset(asset.id); } catch { /* leave it */ }
        throw e;
      }
    }
    return reply({ error: "not found" }, 404);
  } catch (e) {
    if (e instanceof RuleError) return reply({ error: e.message }, 422);
    return reply({ error: String(e.message || e) }, e.status || 502);
  }
}
