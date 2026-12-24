// The gallery's edit rules: the one implementation, used by the browser (to check an edit before
// sending it) and by the Worker (to check it again before committing). Pure functions, no I/O.
//
// Document shape (site/data/gallery.json):
// { version: 1, updated, designs: [ {
//     id, title, description, keywords: [], created, updated, by,
//     source: { kind: "bob" | "rick" | "downloaded", site, url, author, license },
//     cover: "photos/<design>/<name>.jpg" | null,
//     files: [ { id, name, url, size, assetId, added, by } ],          // hosted model files (not for "downloaded")
//     prints: [ { id, date, minutes, material, color, notes, created, by,   // minutes: print time
//                 photos: [ { file, thumb, w, h, taken, caption, added, by } ],          // taken: YYYY-MM-DD
//                 videos: [ { file, poster, size, w, h, taken, caption, added, by } ] } ] }   // e.g. Bambu timelapses ] }

export const VERSION = 1;
export const SOURCE_KINDS = ["bob", "rick", "downloaded"];
export const SOURCE_LABELS = { bob: "Bob's design", rick: "Rick's design", downloaded: "Downloaded model" };
export const MODEL_EXTENSIONS = ["3mf", "stl", "step", "stp", "obj", "f3d", "scad", "zip"];
export const MAX_PHOTOS_PER_UPLOAD = 12;
export const VIDEO_EXTENSIONS = ["mp4", "mov", "m4v", "webm"];
export const MAX_VIDEO_MB = 25; // the Worker holds the video about three times over (128 MB limit)

export const OPS = [
  "design.create", "design.update", "design.delete", "design.cover",
  "print.add", "print.update", "print.delete",
  "photos.add", "photo.update", "photo.delete",
  "video.add", "video.update", "video.delete",
  "file.add", "file.delete",
];

export class RuleError extends Error {}

// Remove metadata segments from a JPEG: EXIF/XMP (APP1), Photoshop/IPTC (APP13), other APPn and comments.
// Keeps JFIF (APP0), the colour profile (APP2) and Adobe (APP14), which affect how it looks. Safari's
// canvas writes a small EXIF block into every JPEG it makes, so the browser and the Worker both run this.
// Returns the bytes unchanged if they don't look like a JPEG.
export function stripJpegMetadata(bytes) {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return bytes;
  const keep = [bytes.subarray(0, 2)];
  let i = 2, dropped = false;
  while (i + 4 <= bytes.length && bytes[i] === 0xff) {
    const marker = bytes[i + 1];
    if (marker === 0xda) break; // start of scan: the rest is image data
    const end = i + 2 + ((bytes[i + 2] << 8) | bytes[i + 3]);
    const meta = (marker >= 0xe1 && marker <= 0xef && marker !== 0xe2 && marker !== 0xee) || marker === 0xfe;
    if (meta) dropped = true; else keep.push(bytes.subarray(i, end));
    i = end;
  }
  if (!dropped) return bytes;
  keep.push(bytes.subarray(i));
  const out = new Uint8Array(keep.reduce((n, k) => n + k.length, 0));
  let o = 0;
  for (const k of keep) { out.set(k, o); o += k.length; }
  return out;
}
const fail = (msg) => { throw new RuleError(msg); };

export function emptyDoc() {
  return { version: VERSION, updated: null, designs: [] };
}

// ---------- value checks ----------

function text(v, name, max, { required = false } = {}) {
  if (v === undefined || v === null) v = "";
  if (typeof v !== "string") fail(`${name} must be text`);
  v = v.trim();
  if (required && !v) fail(`${name} is required`);
  if (v.length > max) fail(`${name} is longer than ${max} characters`);
  return v;
}

function url(v, name) {
  v = text(v, name, 500);
  if (!v) return "";
  let u;
  try { u = new URL(v); } catch { fail(`${name} is not a web address`); }
  if (u.protocol !== "https:" && u.protocol !== "http:") fail(`${name} must start with https://`);
  return u.href;
}

function date(v, name) {
  v = text(v, name, 10);
  if (!v) return "";
  if (!/^\d{4}-\d{2}-\d{2}$/.test(v) || isNaN(Date.parse(v))) fail(`${name} must be a date (YYYY-MM-DD)`);
  return v;
}

// Keywords: lower case, letters/digits/space/hyphen, de-duplicated. Accepts an array or "a, b, c".
export function normalizeKeywords(v) {
  if (v === undefined || v === null) return [];
  const list = Array.isArray(v) ? v : String(v).split(/[,;\n]/);
  const out = [];
  for (let k of list) {
    if (typeof k !== "string") fail("keywords must be text");
    k = k.trim().toLowerCase().replace(/^#/, "").replace(/\s+/g, " ");
    if (!k) continue;
    if (k.length > 30) fail(`keyword "${k}" is longer than 30 characters`);
    if (!/^[\p{L}\p{N}][\p{L}\p{N} '&+.-]*$/u.test(k)) fail(`keyword "${k}" has characters that aren't allowed`);
    if (!out.includes(k)) out.push(k);
  }
  if (out.length > 25) fail("at most 25 keywords");
  return out;
}

function source(v) {
  v = v || {};
  if (!SOURCE_KINDS.includes(v.kind)) fail("choose who designed it (Bob, Rick or downloaded)");
  const s = { kind: v.kind, site: text(v.site, "site name", 60), url: url(v.url, "model link"),
              author: text(v.author, "designer", 80), license: text(v.license, "license", 80) };
  if (s.kind === "downloaded" && !s.url) fail("a downloaded model needs the link where it can be downloaded");
  if (s.kind === "downloaded" && !s.site) {
    try { s.site = new URL(s.url).hostname.replace(/^www\./, ""); } catch { /* checked above */ }
  }
  return s;
}

export const PHOTO_PATH = /^photos\/[a-z0-9-]{1,80}\/(t\/)?[a-z0-9]{6,40}\.jpg$/;
export const VIDEO_PATH = /^videos\/[a-z0-9-]{1,80}\/[a-z0-9]{6,40}\.(mp4|mov|m4v|webm)$/;

// ---------- ids ----------

export function slugify(s) {
  return String(s).toLowerCase().normalize("NFKD").replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 50) || "design";
}

function uniqueId(base, taken) {
  if (!taken.has(base)) return base;
  for (let n = 2; ; n++) if (!taken.has(`${base}-${n}`)) return `${base}-${n}`;
}

// ---------- lookups ----------

const findDesign = (doc, id) => doc.designs.find((d) => d.id === id) || fail("that design no longer exists");
const findPrint = (d, id) => d.prints.find((p) => p.id === id) || fail("that print no longer exists");
const findVideo = (d, file) => {
  for (const p of d.prints) {
    const v = (p.videos || []).find((x) => x.file === file);
    if (v) return { print: p, video: v };
  }
  fail("that video no longer exists");
};
const findPhoto = (d, file) => {
  for (const p of d.prints) {
    const ph = p.photos.find((x) => x.file === file);
    if (ph) return { print: p, photo: ph };
  }
  fail("that photo no longer exists");
};

const videoPaths = (videos) => (videos || []).flatMap((v) => (v.poster ? [v.file, v.poster] : [v.file]));

export function allPhotos(d) {
  return d.prints.flatMap((p) => p.photos.map((ph) => ({ ...ph, printId: p.id })));
}

// The photo shown on the design's card: the chosen cover, else the newest print's first photo.
export function coverPhoto(d) {
  const photos = allPhotos(d);
  return photos.find((p) => p.file === d.cover) || [...d.prints].reverse().flatMap((p) => p.photos)[0] || null;
}

// Print time as minutes, from "3h 20m", "3:20", "2.5h", "45m", "200" (minutes) or a number of minutes.
export function parseDuration(v) {
  if (v === undefined || v === null || v === "") return null;
  if (typeof v === "number") { if (v >= 0 && v < 100000) return Math.round(v); fail("print time is out of range"); }
  const s = String(v).trim().toLowerCase().replace(/\s+/g, " ");
  if (!s) return null;
  let m;
  if ((m = /^(\d+):([0-5]\d)$/.exec(s))) return Number(m[1]) * 60 + Number(m[2]);
  if ((m = /^(?:(\d+(?:\.\d+)?) ?(?:h|hr|hrs|hours?))? ?(?:(\d+) ?(?:m|min|mins|minutes?))?$/.exec(s)) && (m[1] || m[2]))
    return Math.round(Number(m[1] || 0) * 60) + Number(m[2] || 0);
  if (/^\d+$/.test(s)) return Number(s);
  fail(`print time "${v}" isn't understood: try 3h 20m or 3:20`);
}
export function formatDuration(min) {
  if (!min && min !== 0) return "";
  const h = Math.floor(min / 60), m = min % 60;
  return h ? `${h} h${m ? ` ${m} min` : ""}` : `${m} min`;
}

function printFields(a, now) {
  return { date: date(a.date, "print date") || now.slice(0, 10), minutes: parseDuration(a.minutes), material: text(a.material, "material", 40),
           color: text(a.color, "colour", 40), notes: text(a.notes, "notes", 2000) };
}

// ---------- the edits ----------

// applyEdit(doc, {op, args}, {by, now}) -> {doc, result}. Never mutates the input document.
// result.removePaths / result.removeAssets: files the server should delete in the same commit.
export function applyEdit(input, edit, ctx = {}) {
  const doc = structuredClone(input && input.designs ? input : emptyDoc());
  const a = edit.args || {};
  const by = ctx.by ? String(ctx.by).slice(0, 60) : null;
  const now = ctx.now || new Date().toISOString();
  let result = {};
  const touch = (d) => { d.updated = now; };

  switch (edit.op) {
    case "design.create": {
      const title = text(a.title, "title", 120, { required: true });
      const id = uniqueId(slugify(title), new Set(doc.designs.map((d) => d.id)));
      const d = { id, title, description: text(a.description, "description", 5000),
                  keywords: normalizeKeywords(a.keywords), source: source(a.source),
                  cover: null, files: [], prints: [], created: now, updated: now, by };
      doc.designs.push(d);
      result = { id };
      break;
    }
    case "design.update": {
      const d = findDesign(doc, a.id);
      if ("title" in a) d.title = text(a.title, "title", 120, { required: true });
      if ("description" in a) d.description = text(a.description, "description", 5000);
      if ("keywords" in a) d.keywords = normalizeKeywords(a.keywords);
      if ("source" in a) {
        const s = source(a.source);
        if (s.kind === "downloaded" && d.files.length)
          fail("remove the uploaded model files first: downloaded models are linked, not hosted here");
        d.source = s;
      }
      touch(d);
      break;
    }
    case "design.delete": {
      const d = findDesign(doc, a.id);
      if (a.confirm !== d.title) fail("type the design's title to confirm deleting it");
      doc.designs = doc.designs.filter((x) => x !== d);
      result = { removePaths: [...allPhotos(d).flatMap((p) => [p.file, p.thumb]), ...d.prints.flatMap((p) => videoPaths(p.videos))],
                 removeAssets: d.files.map((f) => f.assetId).filter(Boolean) };
      break;
    }
    case "design.cover": {
      const d = findDesign(doc, a.id);
      if (a.file) findPhoto(d, a.file);
      d.cover = a.file || null;
      touch(d);
      break;
    }
    case "print.add": {
      const d = findDesign(doc, a.designId);
      const id = uniqueId(`p${d.prints.length + 1}`, new Set(d.prints.map((p) => p.id)));
      d.prints.push({ id, ...printFields(a, now), photos: [], videos: [], created: now, by });
      touch(d);
      result = { id };
      break;
    }
    case "print.update": {
      const d = findDesign(doc, a.designId);
      const p = findPrint(d, a.printId);
      Object.assign(p, printFields({ ...p, ...a }, now));
      touch(d);
      break;
    }
    case "print.delete": {
      const d = findDesign(doc, a.designId);
      const p = findPrint(d, a.printId);
      d.prints = d.prints.filter((x) => x !== p);
      if (p.photos.some((ph) => ph.file === d.cover)) d.cover = null;
      touch(d);
      result = { removePaths: [...p.photos.flatMap((ph) => [ph.file, ph.thumb]), ...videoPaths(p.videos)] };
      break;
    }
    case "photos.add": {
      // The server stores the images and passes their paths here; the browser never names paths.
      const d = findDesign(doc, a.designId);
      const p = findPrint(d, a.printId);
      const list = a.photos;
      if (!Array.isArray(list) || !list.length) fail("no photos");
      if (list.length > MAX_PHOTOS_PER_UPLOAD) fail(`at most ${MAX_PHOTOS_PER_UPLOAD} photos at a time`);
      const prefix = `photos/${d.id}/`;
      for (const ph of list) {
        if (!PHOTO_PATH.test(ph.file || "") || !PHOTO_PATH.test(ph.thumb || "") ||
            !ph.file.startsWith(prefix) || !ph.thumb.startsWith(prefix + "t/")) fail("bad photo path");
        if (allPhotos(d).some((x) => x.file === ph.file)) fail("photo already added");
        const w = Number(ph.w), h = Number(ph.h);
        if (!(w > 0 && h > 0 && w <= 10000 && h <= 10000)) fail("bad photo size");
        p.photos.push({ file: ph.file, thumb: ph.thumb, w, h, taken: date(ph.taken, "photo date") || null,
                        caption: text(ph.caption, "caption", 300), added: now, by });
      }
      touch(d);
      break;
    }
    case "photo.update": {
      const d = findDesign(doc, a.designId);
      const { photo, print } = findPhoto(d, a.file);
      if ("caption" in a) photo.caption = text(a.caption, "caption", 300);
      if ("printId" in a && a.printId !== print.id) {
        const to = findPrint(d, a.printId);
        print.photos = print.photos.filter((x) => x !== photo);
        to.photos.push(photo);
      }
      touch(d);
      break;
    }
    case "photo.delete": {
      const d = findDesign(doc, a.designId);
      const { photo, print } = findPhoto(d, a.file);
      print.photos = print.photos.filter((x) => x !== photo);
      if (d.cover === photo.file) d.cover = null;
      touch(d);
      result = { removePaths: [photo.file, photo.thumb] };
      break;
    }
    case "video.add": {
      // Recorded by the server after it has stored the video (and its poster frame, if the browser made one).
      const d = findDesign(doc, a.designId);
      const p = findPrint(d, a.printId);
      const prefix = `videos/${d.id}/`;
      if (!VIDEO_PATH.test(a.file || "") || !a.file.startsWith(prefix)) fail("bad video path");
      if (a.poster && (!PHOTO_PATH.test(a.poster) || !a.poster.startsWith(`photos/${d.id}/t/`))) fail("bad poster path");
      const size = Number(a.size) || 0;
      if (size > MAX_VIDEO_MB * 1024 * 1024) fail(`videos must be under ${MAX_VIDEO_MB} MB`);
      const w = Number(a.w) || null, h = Number(a.h) || null;
      p.videos = p.videos || [];
      p.videos.push({ file: a.file, poster: a.poster || null, size, w, h, taken: date(a.taken, "video date") || null,
                      caption: text(a.caption, "caption", 300), added: now, by });
      touch(d);
      break;
    }
    case "video.update": {
      const d = findDesign(doc, a.designId);
      const { video } = findVideo(d, a.file);
      if ("caption" in a) video.caption = text(a.caption, "caption", 300);
      touch(d);
      break;
    }
    case "video.delete": {
      const d = findDesign(doc, a.designId);
      const { video, print } = findVideo(d, a.file);
      print.videos = print.videos.filter((x) => x !== video);
      touch(d);
      result = { removePaths: videoPaths([video]) };
      break;
    }
    case "file.add": {
      // Recorded by the server after it has stored the file.
      const d = findDesign(doc, a.designId);
      if (d.source.kind === "downloaded")
        fail("downloaded models are linked to where they came from, not re-hosted here");
      const name = text(a.name, "file name", 120, { required: true });
      const ext = name.split(".").pop().toLowerCase();
      if (!MODEL_EXTENSIONS.includes(ext)) fail(`model files must be ${MODEL_EXTENSIONS.join(", ")}`);
      if (d.files.some((f) => f.name.toLowerCase() === name.toLowerCase())) fail(`${name} is already on this design`);
      const id = uniqueId(slugify(name), new Set(d.files.map((f) => f.id)));
      d.files.push({ id, name, url: url(a.url, "file address"), size: Number(a.size) || 0,
                     assetId: a.assetId ?? null, added: now, by });
      touch(d);
      result = { id };
      break;
    }
    case "file.delete": {
      const d = findDesign(doc, a.designId);
      const f = d.files.find((x) => x.id === a.fileId) || fail("that file no longer exists");
      d.files = d.files.filter((x) => x !== f);
      touch(d);
      result = { removeAssets: f.assetId ? [f.assetId] : [] };
      break;
    }
    default:
      fail(`unknown edit ${edit.op}`);
  }
  doc.updated = now;
  return { doc, result };
}

// Edits only the server may send: the browser uploads the bytes and the server records them.
export const SERVER_ONLY_OPS = ["photos.add", "video.add", "file.add"];
