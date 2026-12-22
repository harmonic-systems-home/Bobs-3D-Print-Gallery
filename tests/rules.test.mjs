import test from "node:test";
import assert from "node:assert/strict";
import { applyEdit, emptyDoc, RuleError, normalizeKeywords, coverPhoto, parseDuration, formatDuration } from "../site/rules.js";

const ctx = { by: "Bob", now: "2026-12-21T12:00:00.000Z" };
const run = (doc, op, args) => applyEdit(doc, { op, args }, ctx);

function seeded() {
  let { doc } = run(emptyDoc(), "design.create", { title: "Tree Lantern", keywords: "Christmas, lamp, christmas", source: { kind: "bob" } });
  ({ doc } = run(doc, "print.add", { designId: "tree-lantern", date: "2026-12-07", material: "PLA Silk" }));
  return doc;
}
const photo = (n, d = "tree-lantern") => ({ file: `photos/${d}/abcdef${n}0.jpg`, thumb: `photos/${d}/t/abcdef${n}0.jpg`, w: 2000, h: 1500 });

test("create a design: id from the title, keywords normalised", () => {
  const doc = seeded();
  const d = doc.designs[0];
  assert.equal(d.id, "tree-lantern");
  assert.deepEqual(d.keywords, ["christmas", "lamp"]);
  assert.equal(d.by, "Bob");
  assert.equal(d.prints[0].id, "p1");
  const again = run(doc, "design.create", { title: "Tree lantern!", source: { kind: "rick" } });
  assert.equal(again.result.id, "tree-lantern-2");
});

test("input document is not mutated", () => {
  const doc = seeded();
  const before = JSON.stringify(doc);
  run(doc, "design.update", { id: "tree-lantern", title: "Changed" });
  assert.equal(JSON.stringify(doc), before);
});

test("a downloaded model needs its link and can't host files", () => {
  assert.throws(() => run(emptyDoc(), "design.create", { title: "X", source: { kind: "downloaded" } }), RuleError);
  const { doc } = run(emptyDoc(), "design.create", { title: "Walker", source: { kind: "downloaded", url: "https://www.printables.com/model/1" } });
  assert.equal(doc.designs[0].source.site, "printables.com");
  assert.throws(() => run(doc, "file.add", { designId: "walker", name: "walker.3mf", url: "https://x.test/a", size: 5 }), /linked/);
});

test("model files: allowed types, no duplicates; switching to downloaded needs them removed", () => {
  let doc = seeded();
  assert.throws(() => run(doc, "file.add", { designId: "tree-lantern", name: "a.exe", url: "https://x.test/a" }), /model files/);
  ({ doc } = run(doc, "file.add", { designId: "tree-lantern", name: "Tree.3mf", url: "https://x.test/a", size: 10, assetId: 7 }));
  assert.throws(() => run(doc, "file.add", { designId: "tree-lantern", name: "tree.3MF", url: "https://x.test/b" }), /already/);
  assert.throws(() => run(doc, "design.update", { id: "tree-lantern", source: { kind: "downloaded", url: "https://a.test/" } }), /remove the uploaded/);
  const out = run(doc, "file.delete", { designId: "tree-lantern", fileId: "tree-3mf" });
  assert.deepEqual(out.result.removeAssets, [7]);
});

test("photos: paths must be the server's, under the design; cover and deletion", () => {
  let doc = seeded();
  assert.throws(() => run(doc, "photos.add", { designId: "tree-lantern", printId: "p1", photos: [{ ...photo(1), file: "../x.jpg" }] }), /path/);
  assert.throws(() => run(doc, "photos.add", { designId: "tree-lantern", printId: "p1", photos: [photo(1, "other")] }), /path/);
  ({ doc } = run(doc, "photos.add", { designId: "tree-lantern", printId: "p1", photos: [photo(1), photo(2)] }));
  assert.equal(coverPhoto(doc.designs[0]).file, photo(1).file);
  ({ doc } = run(doc, "design.cover", { id: "tree-lantern", file: photo(2).file }));
  assert.equal(coverPhoto(doc.designs[0]).file, photo(2).file);
  const out = run(doc, "photo.delete", { designId: "tree-lantern", file: photo(2).file });
  assert.deepEqual(out.result.removePaths, [photo(2).file, photo(2).thumb]);
  assert.equal(out.doc.designs[0].cover, null);
});

test("videos on a print; deleting the print removes its photos and videos", () => {
  let doc = seeded();
  ({ doc } = run(doc, "photos.add", { designId: "tree-lantern", printId: "p1", photos: [photo(1)] }));
  assert.throws(() => run(doc, "video.add", { designId: "tree-lantern", printId: "p1", file: "videos/tree-lantern/abcdef12.exe" }), /video path/);
  ({ doc } = run(doc, "video.add", { designId: "tree-lantern", printId: "p1", file: "videos/tree-lantern/abcdef12.mov",
    poster: "photos/tree-lantern/t/abcdef12.jpg", size: 4618611 }));
  ({ doc } = run(doc, "video.update", { designId: "tree-lantern", file: "videos/tree-lantern/abcdef12.mov", caption: "Timelapse" }));
  assert.equal(doc.designs[0].prints[0].videos[0].caption, "Timelapse");
  const out = run(doc, "print.delete", { designId: "tree-lantern", printId: "p1" });
  assert.deepEqual(out.result.removePaths.sort(), [photo(1).file, photo(1).thumb, "videos/tree-lantern/abcdef12.mov", "photos/tree-lantern/t/abcdef12.jpg"].sort());
});

test("several prints of one design; deleting a design needs its title", () => {
  let doc = seeded();
  ({ doc } = run(doc, "print.add", { designId: "tree-lantern", material: "PETG", date: "2026-12-10" }));
  assert.equal(doc.designs[0].prints[1].id, "p2");
  assert.throws(() => run(doc, "print.add", { designId: "tree-lantern", date: "12/10/2026" }), /date/);
  assert.throws(() => run(doc, "design.delete", { id: "tree-lantern", confirm: "nope" }), /confirm/);
  assert.equal(run(doc, "design.delete", { id: "tree-lantern", confirm: "Tree Lantern" }).doc.designs.length, 0);
});

test("keywords", () => {
  assert.deepEqual(normalizeKeywords(" #Halloween ;  desk  toy,\nGift"), ["halloween", "desk toy", "gift"]);
  assert.throws(() => normalizeKeywords("<script>"), RuleError);
});

test("print time", () => {
  for (const [v, want] of [["3h 20m", 200], ["3:20", 200], ["2.5h", 150], ["45m", 45], ["45 min", 45], ["200", 200], ["1 hour 5 minutes", 65], ["", null], [90, 90]])
    assert.equal(parseDuration(v), want, String(v));
  assert.throws(() => parseDuration("soon"), RuleError);
  assert.equal(formatDuration(200), "3 h 20 min");
  assert.equal(formatDuration(45), "45 min");
  assert.equal(formatDuration(120), "2 h");
  let doc = seeded();
  ({ doc } = run(doc, "print.update", { designId: "tree-lantern", printId: "p1", minutes: "1h 30m" }));
  assert.equal(doc.designs[0].prints[0].minutes, 90);
  ({ doc } = run(doc, "print.update", { designId: "tree-lantern", printId: "p1", notes: "x" }));
  assert.equal(doc.designs[0].prints[0].minutes, 90);
});
