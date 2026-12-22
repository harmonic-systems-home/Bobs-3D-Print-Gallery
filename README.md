# Bob's 3D Prints

A public gallery of what our neighbor Bob prints on his Bambu Lab P2S: photos, timelapse videos, and model
files to download for designs Bob or Rick made. Models downloaded from elsewhere link back to their pages.

**Site:** https://harmonic-systems-home.github.io/Bobs-3D-Print-Gallery/

- Browse by keyword, who designed it, material, downloadable, or has video; search everything.
- A design can have several prints (another colour, another material), and each print several photos and videos.
- **Edit** (top right) with the password to add prints, photos, timelapses and model files from a phone or computer.
  See [docs/online-editing.md](docs/online-editing.md).

## Layout

| Path | What |
|---|---|
| `site/` | The static site GitHub Pages serves. `site/data/gallery.json` is the whole gallery; `site/photos/` and `site/videos/` hold uploaded media. |
| `site/rules.js` | The edit rules, shared by the browser and the Worker. |
| `worker/` | Cloudflare Worker that checks the password and commits edits to this repo (`handler.js`: routes and checks; `worker.js`: GitHub). |
| `scripts/dev-server.mjs` | Local preview with working edits (password `dev`). |
| `tests/` | `npm test` |

## Local preview

```
node scripts/dev-server.mjs --data /tmp/b3d-scratch   # edits a scratch copy of site/
open http://127.0.0.1:8792/
```

Without `--data` the dev server edits `site/` in the working tree.
