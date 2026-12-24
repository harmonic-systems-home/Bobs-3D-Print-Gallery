// Bob's 3D Prints: the gallery, a design's page, the photo/video viewer, and editing (password).
import { API, RAW } from "./config.js?v=dev";
import { applyEdit, RuleError, SOURCE_LABELS, MODEL_EXTENSIONS, VIDEO_EXTENSIONS, MAX_VIDEO_MB,
         MAX_PHOTOS_PER_UPLOAD, allPhotos, coverPhoto, normalizeKeywords, emptyDoc, formatDuration, stripJpegMetadata } from "./rules.js?v=dev";

const $ = (s, el = document) => el.querySelector(s);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const MATERIALS = ["PLA", "PLA Basic", "PLA Matte", "PLA Silk", "PLA-CF", "PETG", "PETG-HF", "ABS", "ASA", "TPU", "PC", "PA-CF"];

let doc = emptyDoc();
const EDIT = { pass: null, on: false, by: "" };
const F = loadFilters();

// ---------- storage ----------

function loadFilters() {
  const d = { q: "", kws: [], source: "", material: "", downloads: false, video: false, sort: "new" };
  try { return { ...d, ...JSON.parse(localStorage.getItem("b3d-filters") || "{}") }; } catch { return d; }
}
const saveFilters = () => { try { localStorage.setItem("b3d-filters", JSON.stringify(F)); } catch {} };

try {
  EDIT.pass = localStorage.getItem("b3d-pass") || sessionStorage.getItem("b3d-pass");
  EDIT.by = localStorage.getItem("b3d-by") || "";
  EDIT.on = Boolean(EDIT.pass) && localStorage.getItem("b3d-editing") === "1";
} catch {}
const editing = () => EDIT.on && Boolean(EDIT.pass);

// ---------- data ----------

async function load() {
  try {
    const r = await fetch(`data/gallery.json?t=${Date.now()}`);
    if (r.ok) doc = await r.json();
  } catch {}
  render();
  // The Worker reads the repo directly, so it has edits Pages hasn't republished yet.
  try {
    const r = await fetch(`${API}/gallery`, { cache: "no-store" });
    if (r.ok) {
      const fresh = (await r.json()).doc;
      if (fresh && fresh.updated !== doc.updated) { doc = fresh; render(); }
    }
  } catch {}
}

// Images not yet on Pages: fall back to the repo copy.
document.addEventListener("error", (ev) => {
  const img = ev.target;
  if (img.tagName !== "IMG" || !RAW || img.dataset.fellBack || !img.dataset.path) return;
  img.dataset.fellBack = "1";
  img.src = RAW + img.dataset.path;
}, true);
const img = (path, alt, cls = "") => `<img src="${esc(path)}" data-path="${esc(path)}" alt="${esc(alt)}" loading="lazy" class="${cls}">`;

// ---------- server calls ----------

function send(method, path, body, { headers = {}, onProgress } = {}) {
  return new Promise((resolve, reject) => {
    const x = new XMLHttpRequest();
    x.open(method, API + path);
    x.setRequestHeader("X-Gallery-Auth", EDIT.pass || "");
    for (const [k, v] of Object.entries(headers)) x.setRequestHeader(k, v);
    if (onProgress) x.upload.onprogress = (e) => e.lengthComputable && onProgress(e.loaded / e.total);
    x.onload = () => {
      let data = {};
      try { data = JSON.parse(x.responseText); } catch {}
      if (x.status === 401) { forgetPassword(); reject(new Error("Wrong password: sign in again.")); return; }
      if (x.status >= 200 && x.status < 300) { if (data.doc) { doc = data.doc; } resolve(data); }
      else reject(new Error(data.error || `The save failed (${x.status}).`));
    };
    x.onerror = () => reject(new Error("Couldn't reach the gallery's server. Check the connection and try again."));
    x.send(body);
  });
}

async function edit(op, args) {
  // Check locally first, for an instant, friendly error.
  try { applyEdit(doc, { op, args }, { by: EDIT.by }); }
  catch (e) { if (e instanceof RuleError) throw e; }
  return send("POST", "/edit", JSON.stringify({ op, args, by: EDIT.by }), { headers: { "Content-Type": "application/json" } });
}

// ---------- images and videos in the browser ----------

// Re-encode a photo as a JPEG: upright, at most 2000 px, with no EXIF (no location, no camera details).
async function prepPhoto(file) {
  let bmp;
  try { bmp = await createImageBitmap(file, { imageOrientation: "from-image" }); }
  catch { throw new Error(`${file.name}: this browser can't read that kind of image. Use a JPEG or PNG (on an iPhone, choose it from Photos).`); }
  const enc = async (max, q) => {
    const s = Math.min(1, max / Math.max(bmp.width, bmp.height));
    const c = document.createElement("canvas");
    c.width = Math.round(bmp.width * s); c.height = Math.round(bmp.height * s);
    c.getContext("2d").drawImage(bmp, 0, 0, c.width, c.height);
    const blob = await jpegBlob(c, q);
    return { b64: await blobToBase64(blob), w: c.width, h: c.height };
  };
  // Panoramas keep more pixels along their long side.
  const long = bmp.width / bmp.height > 2.2 || bmp.height / bmp.width > 2.2 ? 3600 : 2000;
  const full = await enc(long, 0.86), thumb = await enc(640, 0.8);
  return { full: full.b64, thumb: thumb.b64, w: full.w, h: full.h, taken: await takenDate(file) };
}
// When a photo was taken: EXIF DateTimeOriginal (read before re-encoding drops it), else the file's date.
async function takenDate(file) {
  const fromExif = await exifDate(file).catch(() => null);
  if (fromExif) return fromExif;
  return file.lastModified ? localDate(new Date(file.lastModified)) : "";
}
async function exifDate(file) {
  if (!/jpe?g$/i.test(file.type || file.name)) return null;
  const buf = new DataView(await file.slice(0, 256 * 1024).arrayBuffer());
  if (buf.getUint16(0) !== 0xffd8) return null;
  let pos = 2;
  while (pos + 4 < buf.byteLength) {
    const marker = buf.getUint16(pos), len = buf.getUint16(pos + 2);
    if (marker === 0xffe1 && buf.getUint32(pos + 4) === 0x45786966) { // "Exif"
      const t = pos + 10, le = buf.getUint16(t) === 0x4949;
      const u16 = (o) => buf.getUint16(t + o, le), u32 = (o) => buf.getUint32(t + o, le);
      const str = (o, n) => { let s = ""; for (let i = 0; i < n; i++) s += String.fromCharCode(buf.getUint8(t + o + i)); return s; };
      const tags = (ifd) => { const out = {}; const n = u16(ifd); for (let i = 0; i < n; i++) { const e = ifd + 2 + i * 12; out[u16(e)] = e; } return out; };
      const ifd0 = tags(u32(4));
      let when = null;
      if (ifd0[0x8769]) { const ex = tags(u32(ifd0[0x8769] + 8)); if (ex[0x9003]) when = str(u32(ex[0x9003] + 8), 10); }
      if (!when && ifd0[0x0132]) when = str(u32(ifd0[0x0132] + 8), 10);
      return when && /^\d{4}:\d{2}:\d{2}$/.test(when) ? when.replace(/:/g, "-") : null;
    }
    if ((marker & 0xff00) !== 0xff00 || marker === 0xffda) return null;
    pos += 2 + len;
  }
  return null;
}
const localDate = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
// In the add dialogs: the print date follows the earliest photo or video picked, until it's typed over.
function wireDateFromMedia(dl) {
  const dateInp = $("[name=date]", dl);
  if (!dateInp) return;
  dateInp.oninput = () => { dateInp.dataset.typed = "1"; };
  const upd = async () => {
    if (dateInp.dataset.typed) return;
    const files = [...($("[name=photos]", dl)?.files || []), ...($("[name=video]", dl)?.files || [])];
    const dates = (await Promise.all(files.map(takenDate))).filter(Boolean).sort();
    if (dates[0]) { dateInp.value = dates[0]; $("[data-datenote]", dl).textContent = "(from the photos)"; }
  };
  dl.querySelectorAll("[name=photos], [name=video]").forEach((i) => i.addEventListener("change", upd));
}

// The canvas as a JPEG with no metadata (Safari adds a small EXIF block to every JPEG it makes).
async function jpegBlob(canvas, q) {
  const blob = await new Promise((r) => canvas.toBlob(r, "image/jpeg", q));
  if (!blob) throw new Error("This browser couldn't make a JPEG from that photo.");
  return new Blob([stripJpegMetadata(new Uint8Array(await blob.arrayBuffer()))], { type: "image/jpeg" });
}

function blobToBase64(blob) {
  return new Promise((res, rej) => {
    const r = new FileReader();
    r.onload = () => res(String(r.result).split(",")[1]);
    r.onerror = rej;
    r.readAsDataURL(blob);
  });
}
// A preview frame from about a third of the way through, if this browser can play the video.
function videoPoster(file) {
  return new Promise((resolve) => {
    const v = document.createElement("video");
    const url = URL.createObjectURL(file);
    const done = (out) => { clearTimeout(t); URL.revokeObjectURL(url); resolve(out); };
    const t = setTimeout(() => done(null), 10000);
    v.muted = true; v.playsInline = true; v.preload = "auto"; v.src = url;
    v.onloadedmetadata = () => { v.currentTime = Math.min(v.duration * 0.35 || 0, Math.max(0, v.duration - 0.1)); };
    v.onseeked = () => {
      const s = Math.min(1, 640 / Math.max(v.videoWidth, v.videoHeight));
      const c = document.createElement("canvas");
      c.width = Math.round(v.videoWidth * s); c.height = Math.round(v.videoHeight * s);
      c.getContext("2d").drawImage(v, 0, 0, c.width, c.height);
      jpegBlob(c, 0.8).then((b) => done({ blob: b, w: v.videoWidth, h: v.videoHeight }), () => done(null));
    };
    v.onerror = () => done(null);
  });
}

// Re-encode the photos in the browser (this is where an unreadable photo fails, before anything is saved).
async function preparePhotos(files, status) {
  const images = [];
  for (const [n, f] of [...files].entries()) {
    status(`Preparing photo ${n + 1} of ${files.length}…`);
    images.push(await prepPhoto(f));
  }
  return images;
}
async function uploadPhotos(designId, printId, files, status, prepared) {
  const all = prepared || await preparePhotos(files, status);
  for (let i = 0; i < all.length; i += MAX_PHOTOS_PER_UPLOAD) {
    const images = all.slice(i, i + MAX_PHOTOS_PER_UPLOAD);
    await send("POST", "/photos", JSON.stringify({ designId, printId, by: EDIT.by, images }), {
      headers: { "Content-Type": "application/json" },
      onProgress: (p) => status(`Uploading photos ${i + 1}–${i + images.length} of ${all.length}: ${Math.round(p * 100)}%`),
    });
  }
}

async function uploadVideo(designId, printId, file, caption, status) {
  const ext = file.name.split(".").pop().toLowerCase();
  if (!VIDEO_EXTENSIONS.includes(ext)) throw new Error(`Videos must be ${VIDEO_EXTENSIONS.join(", ")}.`);
  if (file.size > MAX_VIDEO_MB * 1024 * 1024) throw new Error(`${file.name} is ${mb(file.size)}; videos must be under ${MAX_VIDEO_MB} MB. Trim or compress it first.`);
  status("Making a preview frame…");
  const poster = await videoPoster(file);
  const form = new FormData();
  form.append("video", file, file.name);
  if (poster?.blob) form.append("poster", poster.blob, "poster.jpg");
  for (const [k, v] of Object.entries({ designId, printId, caption: caption || "", by: EDIT.by, taken: await takenDate(file), w: poster?.w || "", h: poster?.h || "" })) form.append(k, v);
  await send("POST", "/video", form, { onProgress: (p) => status(`Uploading video: ${Math.round(p * 100)}%`) });
}

async function uploadModel(designId, file, status) {
  const ext = file.name.split(".").pop().toLowerCase();
  if (!MODEL_EXTENSIONS.includes(ext)) throw new Error(`Model files must be ${MODEL_EXTENSIONS.join(", ")}.`);
  const q = new URLSearchParams({ design: designId, name: file.name, by: EDIT.by });
  await send("POST", `/upload?${q}`, file, { headers: { "Content-Type": "application/octet-stream" },
    onProgress: (p) => status(`Uploading ${file.name}: ${Math.round(p * 100)}%`) });
}

const today = () => localDate(new Date());
const mb = (n) => n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`;

// ---------- filters ----------

const prints = (d) => d.prints || [];
const videosOf = (d) => prints(d).flatMap((p) => (p.videos || []).map((v) => ({ ...v, printId: p.id })));
const materialsOf = (d) => [...new Set(prints(d).map((p) => p.material).filter(Boolean))];
const canDownload = (d) => d.files.length > 0 || (d.source.kind === "downloaded" && d.source.url);

function matches(d) {
  if (F.source && d.source.kind !== F.source) return false;
  if (F.material && !materialsOf(d).some((m) => m.toLowerCase() === F.material.toLowerCase())) return false;
  if (F.downloads && !canDownload(d)) return false;
  if (F.video && !videosOf(d).length) return false;
  if (F.kws.some((k) => !d.keywords.includes(k))) return false;
  const q = F.q.trim().toLowerCase();
  if (q) {
    const hay = [d.title, d.description, d.keywords.join(" "), d.source.author, d.source.site,
      ...prints(d).flatMap((p) => [p.material, p.color, p.notes]), ...allPhotos(d).map((p) => p.caption)].join(" ").toLowerCase();
    if (!q.split(/\s+/).every((w) => hay.includes(w))) return false;
  }
  return true;
}
// When a design was last printed (its newest print's date), for sorting and the month headings.
const printedOn = (d) => prints(d).map((p) => p.date).filter(Boolean).sort().pop() || (d.created || "").slice(0, 10);
const monthLabel = (ymd) => {
  const [y, m] = ymd.split("-").map(Number);
  return y && m ? new Date(y, m - 1, 1).toLocaleDateString(undefined, { month: "long", year: "numeric" }) : "Undated";
};

function sorted(list) {
  const by = {
    new: (a, b) => printedOn(b).localeCompare(printedOn(a)) || (b.created || "").localeCompare(a.created || ""),
    old: (a, b) => printedOn(a).localeCompare(printedOn(b)) || (a.created || "").localeCompare(b.created || ""),
    az: (a, b) => a.title.localeCompare(b.title),
    prints: (a, b) => prints(b).length - prints(a).length || a.title.localeCompare(b.title),
  }[F.sort] || ((a, b) => 0);
  return [...list].sort(by);
}

// ---------- rendering ----------
// A photo gallery: filters and thumbnails on the left, the selected photo large on the right.
// ←/→ step through every photo and video, design after design. Build details sit below, folded.

const SEL = { id: null, i: 0 };
const shownDesigns = () => sorted(doc.designs.filter(matches));

// A design's photos and videos, the cover first, then newest print first.
function mediaOf(d) {
  const list = [...prints(d)].reverse().flatMap((p) => [
    ...p.photos.map((ph) => ({ type: "photo", ...ph, printId: p.id })),
    ...(p.videos || []).map((v) => ({ type: "video", ...v, thumb: v.poster, printId: p.id })),
  ]);
  const c = list.findIndex((m) => m.file === d.cover);
  if (c > 0) list.unshift(...list.splice(c, 1));
  return list;
}

function readHash() {
  const m = /^#\/d\/([a-z0-9-]+)(?:\/(\d+))?/.exec(location.hash);
  if (m) { SEL.id = m[1]; SEL.i = Number(m[2] || 0); }
}

function render() {
  updateEditBar();
  document.body.classList.toggle("about-page", location.hash === "#/about");
  document.documentElement.style.setProperty("--top", `${$(".top").offsetHeight + ($("#editbar").hidden ? 0 : $("#editbar").offsetHeight)}px`);
  if (location.hash === "#/about") return renderAbout();
  readHash();
  const shown = shownDesigns();
  if (!shown.some((d) => d.id === SEL.id) && !doc.designs.some((d) => d.id === SEL.id)) { SEL.id = shown[0]?.id || null; SEL.i = 0; }
  if (!$("#main .layout")) {
    $("#main").innerHTML = `<div class="layout"><aside class="side"></aside><section class="stage" aria-live="polite"></section></div>`;
  }
  renderSide();
  renderStage();
}
window.addEventListener("hashchange", () => {
  if (location.hash === "#/about" || !$("#main .layout")) return render();
  readHash(); renderStage(); markSelected();
});

function select(id, i, { push = false } = {}) {
  SEL.id = id; SEL.i = i;
  const h = `#/d/${id}${i ? `/${i}` : ""}`;
  if (push) history.pushState(null, "", h); else history.replaceState(null, "", h);
  renderStage(); markSelected();
  $(".layout")?.classList.add("viewing"); // on a phone, the stage covers the list
}

function step(n) {
  const shown = shownDesigns();
  if (!shown.length) return;
  let di = shown.findIndex((d) => d.id === SEL.id);
  if (di < 0) { select(shown[0].id, 0); return; }
  let i = SEL.i + n;
  const count = (d) => Math.max(1, mediaOf(d).length);
  if (i >= count(shown[di])) { di = (di + 1) % shown.length; i = 0; }
  else if (i < 0) { di = (di - 1 + shown.length) % shown.length; i = count(shown[di]) - 1; }
  select(shown[di].id, i);
}
document.addEventListener("keydown", (e) => {
  if (document.querySelector("dialog[open], .viewer") || /^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName)) return;
  if (e.key === "ArrowRight") { e.preventDefault(); step(1); }
  else if (e.key === "ArrowLeft") { e.preventDefault(); step(-1); }
  else if (e.key === "Escape") $(".layout")?.classList.remove("viewing");
});

function renderSide() {
  const side = $(".side");
  const designs = doc.designs;
  const ed = editing();
  const counts = new Map();
  for (const d of designs) for (const k of d.keywords) counts.set(k, (counts.get(k) || 0) + 1);
  const kws = [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  const materials = [...new Set(designs.flatMap(materialsOf))].sort();
  const shown = shownDesigns();
  const active = F.q || F.kws.length || F.source || F.material || F.downloads || F.video;
  const moreOpen = F.material || F.sort !== "new" || (ed && F.kws.length);
  side.innerHTML = `
    <div class="filters">
      <input id="q" type="search" placeholder="Search" value="${esc(F.q)}" aria-label="Search">
      <div class="frow">
        <select id="fsource" aria-label="Designed by">
          <option value="">Everything</option>
          ${Object.entries(SOURCE_LABELS).map(([k, v]) => `<option value="${k}" ${F.source === k ? "selected" : ""}>${v}s</option>`).join("")}
        </select>
        <label class="check"><input type="checkbox" id="fdl" ${F.downloads ? "checked" : ""}> Downloadable</label>
        <label class="check"><input type="checkbox" id="fvid" ${F.video ? "checked" : ""}> Video</label>
      </div>
      <details class="more" ${moreOpen ? "open" : ""}><summary>More</summary>
        <div class="frow">
          <select id="fmaterial" aria-label="Material">
            <option value="">Any material</option>
            ${materials.map((m) => `<option ${F.material === m ? "selected" : ""}>${esc(m)}</option>`).join("")}
          </select>
          <select id="fsort" aria-label="Sort">
            <option value="new" ${F.sort === "new" ? "selected" : ""}>Newest first</option>
            <option value="old" ${F.sort === "old" ? "selected" : ""}>Oldest first</option>
            <option value="az" ${F.sort === "az" ? "selected" : ""}>A–Z</option>
            <option value="prints" ${F.sort === "prints" ? "selected" : ""}>Most printed</option>
          </select>
        </div>
        ${ed && kws.length ? `<div class="chips" aria-label="Keywords">
          ${kws.map(([k, n]) => `<button type="button" class="chip small ${F.kws.includes(k) ? "on" : ""}" data-kw="${esc(k)}">${esc(k)} <span>${n}</span></button>`).join("")}
        </div>` : ""}
      </details>
      <p class="count">${shown.length === designs.length ? `${designs.length} print${designs.length === 1 ? "" : "s"}` : `${shown.length} of ${designs.length}`}
        ${active ? `· <button type="button" class="link" id="clear">show all</button>` : ""}</p>
      ${ed ? `<p><button type="button" class="primary" id="newdesign">+ Add a print</button></p>` : ""}
    </div>
    <div class="thumbs">
      ${thumbGroups(shown) || `<p class="empty">${designs.length ? "Nothing matches." : "No prints yet."}</p>`}
    </div>`;
  const re = () => { saveFilters(); renderSide(); };
  $("#q", side).oninput = (e) => {
    F.q = e.target.value; saveFilters();
    clearTimeout(renderSide.t);
    renderSide.t = setTimeout(() => { renderSide(); const q = $("#q"); q.focus(); q.setSelectionRange(q.value.length, q.value.length); }, 250);
  };
  $("#fsource", side).onchange = (e) => { F.source = e.target.value; re(); };
  $("#fmaterial", side).onchange = (e) => { F.material = e.target.value; re(); };
  $("#fdl", side).onchange = (e) => { F.downloads = e.target.checked; re(); };
  $("#fvid", side).onchange = (e) => { F.video = e.target.checked; re(); };
  $("#fsort", side).onchange = (e) => { F.sort = e.target.value; re(); };
  side.querySelectorAll("[data-kw]").forEach((b) => b.onclick = () => {
    const k = b.dataset.kw;
    F.kws = F.kws.includes(k) ? F.kws.filter((x) => x !== k) : [...F.kws, k];
    re();
  });
  const clear = $("#clear", side);
  if (clear) clear.onclick = () => { Object.assign(F, { q: "", kws: [], source: "", material: "", downloads: false, video: false }); re(); };
  const nd = $("#newdesign", side);
  if (nd) nd.onclick = newDesignDialog;
  side.querySelectorAll("[data-pick]").forEach((a) => a.onclick = (e) => { e.preventDefault(); select(a.dataset.pick, 0, { push: true }); });
  markSelected();
}

// Sorted by date: a heading for each month. Otherwise one plain grid.
function thumbGroups(shown) {
  if (F.sort !== "new" && F.sort !== "old") return shown.length ? `<div class="tgrid">${shown.map(thumb).join("")}</div>` : "";
  let html = "", month = null;
  for (const d of shown) {
    const m = printedOn(d).slice(0, 7);
    if (m !== month) {
      html += `${month === null ? "" : "</div>"}<h3 class="month">${esc(monthLabel(m))}</h3><div class="tgrid">`;
      month = m;
    }
    html += thumb(d);
  }
  return html ? html + "</div>" : "";
}

function thumb(d) {
  const m = mediaOf(d)[0];
  const n = mediaOf(d).length;
  const hasVideo = videosOf(d).length > 0;
  return `<a class="tile" href="#/d/${d.id}" data-pick="${d.id}" title="${esc(d.title)}">
    ${m?.thumb ? img(m.thumb, d.title) : `<span class="noimg">${esc(d.title)}</span>`}
    <span class="tname">${esc(d.title)}</span>
    ${n > 1 || hasVideo ? `<span class="badge">${hasVideo ? "▶ " : ""}${n > 1 ? n : ""}</span>` : ""}
  </a>`;
}

function markSelected() {
  document.querySelectorAll(".tile").forEach((t) => {
    const on = t.dataset.pick === SEL.id;
    t.classList.toggle("sel", on);
    if (on && !t.dataset.seen) { t.scrollIntoView({ block: "nearest" }); }
  });
}

function linkify(s) {
  return esc(s).replace(/https?:\/\/[^\s<]+[^\s<.,;:!?)]/g, (u) => `<a href="${u}" target="_blank" rel="noopener">${u}</a>`).replace(/\n/g, "<br>");
}

function sourceLine(d) {
  const s = d.source;
  if (s.kind === "downloaded") {
    return `Designed by ${esc(s.author || "someone else")}${s.site ? `, from <a href="${esc(s.url)}" target="_blank" rel="noopener">${esc(s.site)}</a>` : ""}${s.license ? ` · ${esc(s.license)}` : ""}`;
  }
  return `${s.author ? `Designed by ${esc(s.author)}` : SOURCE_LABELS[s.kind]}${s.url ? ` · also on <a href="${esc(s.url)}" target="_blank" rel="noopener">${esc(s.site || new URL(s.url).hostname)}</a>` : ""}${s.license ? ` · ${esc(s.license)}` : ""}`;
}

function renderStage() {
  const stage = $(".stage");
  if (!stage) return;
  const d = doc.designs.find((x) => x.id === SEL.id);
  if (!d) { stage.innerHTML = `<div class="frame"><p class="empty">${doc.designs.length ? "Choose a print on the left." : "No prints yet."}</p></div>`; return; }
  const media = mediaOf(d);
  const i = Math.min(SEL.i, Math.max(0, media.length - 1));
  const m = media[i];
  const ed = editing();
  const total = shownDesigns().reduce((s, x) => s + Math.max(1, mediaOf(x).length), 0);
  const s = d.source;
  const download = s.kind === "downloaded"
    ? `<a class="get" href="${esc(s.url)}" target="_blank" rel="noopener">Get this model from ${esc(s.site || "its designer")} ↗</a>`
    : d.files.length ? d.files.map((f) => `<a class="get" href="${esc(f.url)}" download>⬇ ${esc(f.name)} <span>${mb(f.size)}</span></a>`).join("") : "";
  stage.innerHTML = `
    <button type="button" class="back" aria-label="Back to all prints">← All prints</button>
    <div class="frame">
      <button type="button" class="nav prev" aria-label="Previous" ${total < 2 ? "hidden" : ""}>‹</button>
      <div class="pic">${!m ? `<p class="empty">No photos of this one yet.</p>`
        : m.type === "video"
          ? `<video controls playsinline preload="metadata" ${m.poster ? `poster="${esc(m.poster)}"` : ""} src="${esc(m.file)}"></video>`
          : `<button type="button" class="zoom" title="Full screen">${img(m.file, m.caption || d.title)}</button>`}</div>
      <button type="button" class="nav next" aria-label="Next" ${total < 2 ? "hidden" : ""}>›</button>
    </div>
    <div class="info">
      <div class="titlerow"><h2>${esc(d.title)}</h2>${media.length > 1 ? `<span class="pos">${i + 1} / ${media.length}</span>` : ""}
        ${m ? `<a class="newtab" href="photo.html?${new URLSearchParams({ f: m.file, t: [d.title, m.caption, media.length > 1 ? `${m.type === "video" ? "video" : "photo"} ${i + 1} of ${media.length}` : ""].filter(Boolean).join(" · ") })}" target="_blank" rel="noopener" title="Open this ${m.type === "video" ? "video" : "photo"} by itself in a new tab">Open in new tab ↗</a>` : ""}</div>
      ${m?.caption ? `<p class="cap">${esc(m.caption)}</p>` : ""}
      ${media.length > 1 ? `<div class="strip">${media.map((x, n) => `<button type="button" data-go="${n}" class="${n === i ? "on" : ""}" aria-label="${x.type === "video" ? "Video" : "Photo"} ${n + 1}">
          ${x.thumb ? img(x.thumb, "") : `<span class="noimg">▶</span>`}${x.type === "video" ? `<span class="play">▶</span>` : ""}</button>`).join("")}</div>` : ""}
      ${d.description ? `<p class="desc">${linkify(d.description)}</p>` : ""}
      ${download ? `<p class="downloads">${download}</p>` : ""}
      <details class="details" ${ed ? "open" : ""}>
        <summary>${ed ? "Details and editing" : "About this print"}</summary>
        ${ed ? editPanel(d) : aboutPanel(d)}
      </details>
    </div>`;
  const v = $("video", stage);
  if (v) v.onerror = () => { $(".pic", stage).insertAdjacentHTML("beforeend", `<p class="note">This browser can't play this video. <a href="${esc(m.file)}" download>Download it</a>. (A video added a moment ago appears about a minute later.)</p>`); };
  $(".prev", stage).onclick = () => step(-1);
  $(".next", stage).onclick = () => step(1);
  $(".back", stage).onclick = () => $(".layout").classList.remove("viewing");
  stage.querySelectorAll("[data-go]").forEach((b) => b.onclick = () => select(d.id, Number(b.dataset.go)));
  const z = $(".zoom", stage);
  if (z) z.onclick = () => viewer(media, i, d);
  let x0 = null;
  const pic = $(".pic", stage);
  pic.addEventListener("touchstart", (e) => { x0 = e.touches[0].clientX; }, { passive: true });
  pic.addEventListener("touchend", (e) => { if (x0 === null) return; const dx = e.changedTouches[0].clientX - x0; if (Math.abs(dx) > 50) step(dx < 0 ? 1 : -1); x0 = null; });
  wireDesign(d, media, stage);
}

function aboutPanel(d) {
  const ps = [...prints(d)].reverse();
  return `<p>${sourceLine(d)}</p>
    ${ps.map((p, n) => {
      const bits = [p.date, p.minutes != null ? `${formatDuration(p.minutes)} to print` : "", p.material, p.color].filter(Boolean).map(esc).join(" · ");
      return `<p>${ps.length > 1 ? `<strong>Print ${ps.length - n}</strong> ` : "Printed "}${bits}${p.notes ? `<br>${linkify(p.notes)}` : ""}</p>`;
    }).join("")}`;
}

function editPanel(d) {
  const s = d.source;
  const media = mediaOf(d);
  return `<p>${sourceLine(d)}</p>
    <p class="kws">${d.keywords.map((k) => `<span>${esc(k)}</span>`).join("") || `<span class="note">no keywords</span>`}</p>
    <p class="tools"><button type="button" data-act="editdesign">Edit details and keywords</button>
      <button type="button" data-act="addprint">+ Another print</button>
      <button type="button" class="danger" data-act="deletedesign">Delete</button></p>
    ${s.kind !== "downloaded" ? `<div class="block"><strong>Model files</strong>
      ${d.files.length ? `<ul class="files">${d.files.map((f) => `<li>${esc(f.name)} <span class="note">${mb(f.size)}</span>
        <button type="button" class="x" data-act="deletefile" data-file="${esc(f.id)}" title="Remove this file">✕</button></li>`).join("")}</ul>` : ""}
      <label class="button">Upload a model file<input type="file" hidden data-act="uploadmodel" accept=".${MODEL_EXTENSIONS.join(",.")}"></label>
      <span class="note">${MODEL_EXTENSIONS.join(", ")} · under 95 MB</span></div>` : ""}
    ${[...prints(d)].reverse().map((p, n, arr) => editPrint(d, p, arr.length - n, media)).join("")}`;
}

function editPrint(d, p, n, media) {
  const label = [p.date, p.minutes != null ? formatDuration(p.minutes) : "", p.material, p.color].filter(Boolean).map(esc).join(" · ");
  return `<div class="block print">
    <strong>${prints(d).length > 1 ? `Print ${n}` : "The print"}</strong> <span class="note">${label}</span>
    ${p.notes ? `<p class="note">${linkify(p.notes)}</p>` : ""}
    <div class="media">
      ${p.photos.map((ph) => `<figure>
        <button type="button" class="open" data-go="${media.findIndex((m) => m.file === ph.file)}">${img(ph.thumb, ph.caption || d.title)}</button>
        <div class="ptools">
          <button type="button" data-act="cover" data-file="${esc(ph.file)}" title="Use as the thumbnail" class="${d.cover === ph.file ? "on" : ""}">★</button>
          <button type="button" data-act="caption" data-file="${esc(ph.file)}" title="Caption">✎</button>
          <button type="button" data-act="deletephoto" data-file="${esc(ph.file)}" title="Delete photo">✕</button></div>
      </figure>`).join("")}
      ${(p.videos || []).map((v) => `<figure>
        <button type="button" class="open" data-go="${media.findIndex((m) => m.file === v.file)}">${v.poster ? img(v.poster, "Video") : `<span class="noimg">Video</span>`}<span class="play">▶</span></button>
        <div class="ptools">
          <button type="button" data-act="vcaption" data-file="${esc(v.file)}" title="Caption">✎</button>
          <button type="button" data-act="deletevideo" data-file="${esc(v.file)}" title="Delete video">✕</button></div>
      </figure>`).join("")}
    </div>
    <p class="tools">
      <label class="button">+ Photos<input type="file" hidden multiple accept="image/*" data-act="addphotos" data-print="${p.id}"></label>
      <label class="button">+ Video or timelapse<input type="file" hidden accept="video/*,.mp4,.mov,.m4v,.webm" data-act="addvideo" data-print="${p.id}"></label>
      <button type="button" data-act="editprint" data-print="${p.id}">Edit print</button>
      <button type="button" class="danger" data-act="deleteprint" data-print="${p.id}">Delete print</button></p>
  </div>`;
}

function wireDesign(d, media, root) {
  root.querySelectorAll("button[data-act]").forEach((b) => b.onclick = () => act(b.dataset.act, d, b.dataset));
  root.querySelectorAll("input[type=file][data-act]").forEach((inp) => inp.onchange = () => {
    const files = [...inp.files]; inp.value = "";
    if (files.length) act(inp.dataset.act, d, inp.dataset, files);
  });
}

async function act(what, d, data, files) {
  const run = async (label, fn) => {
    busy(label);
    try { await fn(busy); toast("Saved"); }
    catch (e) { toast(e.message, true); }
    finally { busy(null); render(); }
  };
  switch (what) {
    case "editdesign": return designDialog(d);
    case "addprint": return printDialog(d);
    case "editprint": return printDialog(d, d.prints.find((p) => p.id === data.print));
    case "deletedesign": {
      const t = prompt(`Delete "${d.title}" with all its photos, videos and files?\n\nType the title to confirm:`);
      if (t === null) return;
      return run("Deleting…", async () => { await edit("design.delete", { id: d.id, confirm: t.trim() }); SEL.id = null; history.replaceState(null, "", "#/"); });
    }
    case "deleteprint":
      if (!confirm("Delete this print with its photos and videos?")) return;
      return run("Deleting…", () => edit("print.delete", { designId: d.id, printId: data.print }));
    case "cover":
      return run("Saving…", () => edit("design.cover", { id: d.id, file: d.cover === data.file ? null : data.file }));
    case "caption": {
      const ph = allPhotos(d).find((p) => p.file === data.file);
      const c = prompt("Caption for this photo:", ph?.caption || "");
      if (c === null) return;
      return run("Saving…", () => edit("photo.update", { designId: d.id, file: data.file, caption: c }));
    }
    case "vcaption": {
      const v = videosOf(d).find((x) => x.file === data.file);
      const c = prompt("Caption for this video:", v?.caption || "");
      if (c === null) return;
      return run("Saving…", () => edit("video.update", { designId: d.id, file: data.file, caption: c }));
    }
    case "deletephoto":
      if (!confirm("Delete this photo?")) return;
      return run("Deleting…", () => edit("photo.delete", { designId: d.id, file: data.file }));
    case "deletevideo":
      if (!confirm("Delete this video?")) return;
      return run("Deleting…", () => edit("video.delete", { designId: d.id, file: data.file }));
    case "deletefile":
      if (!confirm("Remove this model file from the site?")) return;
      return run("Removing…", () => edit("file.delete", { designId: d.id, fileId: data.file }));
    case "addphotos":
      return run("Preparing photos…", (status) => uploadPhotos(d.id, data.print, files, status));
    case "addvideo":
      return run("Preparing video…", (status) => uploadVideo(d.id, data.print, files[0], "", status));
    case "uploadmodel":
      return run("Uploading…", (status) => uploadModel(d.id, files[0], status));
  }
}

function renderAbout() {
  const n = doc.designs.length, np = doc.designs.reduce((s, d) => s + prints(d).length, 0);
  $("#main").innerHTML = `<article class="about"><p class="crumbs"><a href="#/">← All prints</a></p>
      <h2>About</h2>
      <p>Bob is our neighbor, and he's been busy with his Bambu Lab P2S. This is what has come off it: ${n} design${n === 1 ? "" : "s"},
         ${np} print${np === 1 ? "" : "s"} so far.</p>
      <p>Some are Bob's own designs and some are Rick's; those files can be downloaded here. The rest are models other people
         shared, and each of those links back to the page where its designer offers it, under their license.</p>
      <p>Pick a print on the left, then use the arrow keys (or swipe on a phone) to step through all the photos.
         Search and the filters find things by name, by who designed it, ones you can download, or ones with a video.</p>
    </article>`;
}

// ---------- viewer ----------

function viewer(media, i, d) {
  if (!media.length) return;
  const box = document.createElement("div");
  box.className = "viewer";
  box.innerHTML = `<button type="button" class="vclose" aria-label="Close">✕</button>
    <button type="button" class="vnav prev" aria-label="Previous">‹</button>
    <div class="vstage"></div>
    <button type="button" class="vnav next" aria-label="Next">›</button>
    <p class="vcap"></p>`;
  document.body.append(box);
  document.body.classList.add("noscroll");
  const show = () => {
    const m = media[i];
    const stage = $(".vstage", box);
    stage.innerHTML = m.type === "video"
      ? `<video controls autoplay playsinline ${m.poster ? `poster="${esc(m.poster)}"` : ""} src="${esc(m.file)}"></video>
         <a class="vdl" href="${esc(m.file)}" download>Download video</a>`
      : img(m.file, m.caption || d.title);
    const v = $("video", stage);
    if (v) v.onerror = () => { stage.insertAdjacentHTML("beforeend", `<p class="note">This browser can't play this video here; use “Download video”. (A just-added video appears about a minute after upload.)</p>`); };
    $(".vcap", box).textContent = `${m.caption || ""}${media.length > 1 ? `  (${i + 1} of ${media.length})` : ""}`;
    box.querySelectorAll(".vnav").forEach((b) => b.hidden = media.length < 2);
  };
  const close = () => { box.remove(); document.body.classList.remove("noscroll"); document.removeEventListener("keydown", key); };
  const step = (n) => { i = (i + n + media.length) % media.length; show(); };
  const key = (e) => { if (e.key === "Escape") close(); else if (e.key === "ArrowLeft") step(-1); else if (e.key === "ArrowRight") step(1); };
  document.addEventListener("keydown", key);
  $(".vclose", box).onclick = close;
  $(".prev", box).onclick = () => step(-1);
  $(".next", box).onclick = () => step(1);
  box.onclick = (e) => { if (e.target === box || e.target.classList.contains("vstage")) close(); };
  let x0 = null;
  box.addEventListener("touchstart", (e) => { x0 = e.touches[0].clientX; }, { passive: true });
  box.addEventListener("touchend", (e) => { if (x0 === null) return; const dx = e.changedTouches[0].clientX - x0; if (Math.abs(dx) > 50) step(dx < 0 ? 1 : -1); x0 = null; });
  show();
}

// ---------- dialogs ----------

function dialog(title, inner, onSubmit, { wide = false, submit = "Save" } = {}) {
  const dl = document.createElement("dialog");
  dl.className = wide ? "wide" : "";
  dl.innerHTML = `<form method="dialog"><h2>${esc(title)}</h2>${inner}
    <p class="err" hidden></p>
    <p class="actions"><button type="button" value="cancel" class="ghost">Cancel</button> <button class="primary" value="ok">${esc(submit)}</button></p></form>`;
  document.body.append(dl);
  const form = $("form", dl);
  $("[value=cancel]", dl).onclick = () => { dl.close(); };
  dl.onclose = () => dl.remove();
  form.onsubmit = async (e) => {
    e.preventDefault();
    const err = $(".err", dl);
    err.hidden = true;
    const btn = $("[value=ok]", dl);
    btn.disabled = true;
    try {
      await onSubmit(form, (msg) => { err.hidden = false; err.className = "err progress"; err.textContent = msg; });
      dl.close();
    } catch (ex) {
      err.hidden = false; err.className = "err"; err.textContent = ex.message;
    } finally { btn.disabled = false; render(); }
  };
  dl.showModal();
  return dl;
}

function keywordField(value) {
  const all = [...new Set(doc.designs.flatMap((d) => d.keywords))].sort();
  return `<label>Keywords <span class="note">separate with commas</span>
    <input name="keywords" value="${esc(value.join(", "))}" placeholder="christmas, lamp, gift" autocomplete="off"></label>
    ${all.length ? `<p class="kwpick">${all.map((k) => `<button type="button" class="chip small" data-addkw="${esc(k)}">${esc(k)}</button>`).join("")}</p>` : ""}`;
}
function wireKeywordPicker(dl) {
  dl.querySelectorAll("[data-addkw]").forEach((b) => b.onclick = () => {
    const inp = $("[name=keywords]", dl);
    const list = normalizeKeywords(inp.value);
    if (!list.includes(b.dataset.addkw)) list.push(b.dataset.addkw);
    inp.value = list.join(", ");
  });
}

function sourceFields(s = { kind: "bob" }) {
  return `<fieldset class="who"><legend>Who designed it?</legend>
      ${Object.entries(SOURCE_LABELS).map(([k, v]) => `<label class="check"><input type="radio" name="kind" value="${k}" ${s.kind === k ? "checked" : ""}> ${k === "downloaded" ? "Someone else (downloaded)" : v.replace(" design", "")}</label>`).join("")}
    </fieldset>
    <label>Link to the model's page <span class="note" data-urlnote></span>
      <input name="url" type="url" value="${esc(s.url || "")}" placeholder="https://makerworld.com/…"></label>
    <div class="row">
      <label>Designer <input name="author" value="${esc(s.author || "")}" placeholder="their name or handle"></label>
      <label>License <input name="license" value="${esc(s.license || "")}" placeholder="e.g. CC BY-NC 4.0" list="licenses"></label>
    </div>
    <datalist id="licenses"><option>CC BY 4.0</option><option>CC BY-SA 4.0</option><option>CC BY-NC 4.0</option><option>CC BY-NC-SA 4.0</option><option>CC0 (public domain)</option><option>Standard Digital File License</option></datalist>`;
}
function wireSourceFields(dl) {
  const upd = () => {
    const dlKind = $("[name=kind]:checked", dl)?.value === "downloaded";
    $("[data-urlnote]", dl).textContent = dlKind ? "(required: visitors download it there)" : "(optional, e.g. where it's also published)";
    $("[name=url]", dl).required = dlKind;
  };
  dl.querySelectorAll("[name=kind]").forEach((r) => r.onchange = upd);
  upd();
}
const readSource = (f) => ({ kind: f.kind.value, url: f.url.value, author: f.author.value, license: f.license.value });

function printFields(p = {}) {
  return `<div class="row">
      <label>Printed on <span class="note" data-datenote></span><input name="date" type="date" value="${esc(p.date || today())}"></label>
      <label>Print time <input name="minutes" value="${esc(p.minutes != null ? formatDuration(p.minutes).replace(" min", "m").replace(" h", "h") : "")}" placeholder="3h 20m" inputmode="text"></label>
      <label>Material <input name="material" value="${esc(p.material || "")}" list="materials" placeholder="PLA Silk"></label>
      <label>Colour <input name="color" value="${esc(p.color || "")}" placeholder="white"></label>
    </div>
    <datalist id="materials">${[...new Set([...MATERIALS, ...doc.designs.flatMap(materialsOf)])].map((m) => `<option>${esc(m)}</option>`).join("")}</datalist>
    <label>Notes about this print <textarea name="notes" rows="2" placeholder="settings, changes, how it went…">${esc(p.notes || "")}</textarea></label>`;
}
const readPrint = (f) => ({ date: f.date.value, minutes: f.minutes.value, material: f.material.value, color: f.color.value, notes: f.notes.value });

const mediaFields = `<label>Photos <input name="photos" type="file" multiple accept="image/*"></label>
  <label>Timelapse or video <span class="note">optional · mp4, mov or webm under ${MAX_VIDEO_MB} MB</span>
    <input name="video" type="file" accept="video/*,.mp4,.mov,.m4v,.webm"></label>`;

function newDesignDialog() {
  const dl = dialog("Add a print", `
    <label>What is it? <input name="title" required maxlength="120" placeholder="Nativity tree lantern"></label>
    ${sourceFields()}
    <label>Description <textarea name="description" rows="3" placeholder="What it is, what it's for, anything worth knowing"></textarea></label>
    ${keywordField([])}
    <h3>This print</h3>
    ${printFields()}
    ${mediaFields}`, async (f, status) => {
    const prepared = f.photos.files.length ? await preparePhotos(f.photos.files, status) : null;
    status("Saving…");
    const r = await edit("design.create", { title: f.title.value, description: f.description.value,
      keywords: f.keywords.value, source: readSource(f) });
    const id = r.result.id;
    const p = await edit("print.add", { designId: id, ...readPrint(f) });
    if (prepared) await uploadPhotos(id, p.result.id, f.photos.files, status, prepared);
    if (f.video.files.length) await uploadVideo(id, p.result.id, f.video.files[0], "", status);
    SEL.id = id; SEL.i = 0; history.replaceState(null, "", `#/d/${id}`);
    toast("Added");
  }, { wide: true, submit: "Add" });
  wireDateFromMedia(dl);
  wireSourceFields(dl);
  wireKeywordPicker(dl);
}

function designDialog(d) {
  const dl = dialog("Edit details", `
    <label>Title <input name="title" required maxlength="120" value="${esc(d.title)}"></label>
    ${sourceFields(d.source)}
    <label>Description <textarea name="description" rows="4">${esc(d.description)}</textarea></label>
    ${keywordField(d.keywords)}`, async (f) => {
    await edit("design.update", { id: d.id, title: f.title.value, description: f.description.value,
      keywords: f.keywords.value, source: readSource(f) });
    toast("Saved");
  }, { wide: true });
  wireSourceFields(dl);
  wireKeywordPicker(dl);
}

function printDialog(d, p) {
  const dl = dialog(p ? "Edit print" : `Another print of ${d.title}`, `${printFields(p)}${p ? "" : mediaFields}`, async (f, status) => {
    if (p) { await edit("print.update", { designId: d.id, printId: p.id, ...readPrint(f) }); toast("Saved"); return; }
    const prepared = f.photos.files.length ? await preparePhotos(f.photos.files, status) : null;
    status("Saving…");
    const r = await edit("print.add", { designId: d.id, ...readPrint(f) });
    if (prepared) await uploadPhotos(d.id, r.result.id, f.photos.files, status, prepared);
    if (f.video.files.length) await uploadVideo(d.id, r.result.id, f.video.files[0], "", status);
    toast("Added");
  }, { wide: true, submit: p ? "Save" : "Add" });
  if (!p) wireDateFromMedia(dl);
}

// ---------- editing on/off ----------

function forgetPassword() {
  EDIT.pass = null; EDIT.on = false;
  try { localStorage.removeItem("b3d-pass"); sessionStorage.removeItem("b3d-pass"); localStorage.removeItem("b3d-editing"); } catch {}
  render();
}

$("#editbtn").onclick = async () => {
  if (!editing() && !EDIT.pass) {
    const p = prompt("Password to edit the gallery:");
    if (!p) return;
    EDIT.pass = p;
    try { await send("POST", "/login", "{}", { headers: { "Content-Type": "application/json" } }); }
    catch (e) { EDIT.pass = null; toast(e.message, true); return; }
    const who = prompt("Your name, for the edit history:", EDIT.by || "Bob");
    EDIT.by = (who || "").trim().slice(0, 60);
    const keep = confirm("Remember the password on this device?\n\nChoose Cancel on a shared device: it's then forgotten when this tab closes.");
    try { (keep ? localStorage : sessionStorage).setItem("b3d-pass", p); localStorage.setItem("b3d-by", EDIT.by); } catch {}
  }
  EDIT.on = !editing();
  try { localStorage.setItem("b3d-editing", EDIT.on ? "1" : "0"); } catch {}
  render();
};

function updateEditBar() {
  const b = $("#editbtn");
  b.textContent = editing() ? "Done editing" : "Edit";
  b.setAttribute("aria-pressed", editing());
  const bar = $("#editbar");
  bar.hidden = !editing();
  if (editing()) {
    bar.innerHTML = `Editing as <strong>${esc(EDIT.by || "(no name)")}</strong> · <button type="button" class="link" id="rename">change name</button> · <button type="button" class="link" id="signout">sign out</button>`;
    $("#signout").onclick = forgetPassword;
    $("#rename").onclick = () => {
      const who = prompt("Your name, for the edit history:", EDIT.by);
      if (who === null) return;
      EDIT.by = who.trim().slice(0, 60);
      try { localStorage.setItem("b3d-by", EDIT.by); } catch {}
      updateEditBar();
    };
  }
}

let busyEl = null;
function busy(msg) {
  if (!msg) { busyEl?.remove(); busyEl = null; return; }
  if (!busyEl) { busyEl = document.createElement("div"); busyEl.className = "busy"; document.body.append(busyEl); }
  busyEl.textContent = msg;
}
function toast(msg, bad) {
  const t = $("#toast");
  t.textContent = msg; t.className = bad ? "bad" : ""; t.hidden = false;
  clearTimeout(toast.t); toast.t = setTimeout(() => { t.hidden = true; }, bad ? 7000 : 2000);
}

load();
