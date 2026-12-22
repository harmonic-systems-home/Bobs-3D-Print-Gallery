# Bob's 3D Prints

Public gallery of Bob's (our neighbor's) 3D prints, on GitHub Pages, with password editing through a
Cloudflare Worker. Modelled on lunar-observer's online editing (`../lunar-observer/docs/online-editing.md`),
except that everything is public, so the data lives in this repo rather than a separate data repo.

## Rules

- This repo and site are public. Follow [docs/privacy.md](docs/privacy.md); run `scripts/privacy-check.sh`
  before committing (hook: `git config core.hooksPath .githooks`).
- Bob appears by first name only: no surname, address or neighborhood details.
- `site/rules.js` is the one implementation of the edit rules. The browser checks with it; the Worker
  (`worker/handler.js`) checks again before committing. Change rules there and add a test in `tests/`.
- Downloaded models are linked, never re-hosted (`file.add` refuses them). Only Bob's and Rick's own designs
  get model files.
- `site/data/gallery.json`, `site/photos/` and `site/videos/` are written by the Worker. Don't hand-edit them
  while someone might be editing online; pull first.
- Tests: `npm test`. UI: `node scripts/dev-server.mjs --data <scratch>` and drive it with Playwright.
- Redeploy the Worker after changing `site/rules.js` or anything in `worker/` (docs/online-editing.md).
