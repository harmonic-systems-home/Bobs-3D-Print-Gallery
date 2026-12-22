# Online editing

Sign in with **Edit** (top right) and the password; give your name for the edit history. Then:

| What | Where |
|---|---|
| Add a new design with its first print, photos and a timelapse | **+ Add a print** on the main page |
| Another print of the same design (new colour, material…) | the design's page → **+ Add a print** |
| More photos, or a video/timelapse, on a print | under that print: **+ Photos**, **+ Video or timelapse** |
| Choose the photo shown on the gallery card | ★ on the photo |
| Captions, delete a photo or video | ✎ and ✕ on it |
| Upload a model file (Bob's or Rick's designs only) | **Get the model → Upload a model file** |
| Title, description, keywords, who designed it, link, license | **Edit details** |

The print's date starts as the date the earliest chosen photo was taken (or the video's file date); type over it to
change it. Each photo keeps its own taken date too, though the rest of its camera data is dropped.

Keywords are free text, comma-separated; the existing ones are offered as buttons, so they stay consistent.
For a downloaded model, the link to its page (MakerWorld, Printables, Thingiverse…) is required, and that is
what visitors get instead of a file.

Limits: photos are resized in the browser (any number; sent 12 at a time). Videos up to 50 MB (mp4, mov,
m4v, webm); a long timelapse may need trimming. Model files up to 95 MB (3mf, stl, step, stp, obj, f3d,
scad, zip). Safari and Chrome play iPhone HEVC .mov files; Firefox may only offer the download.

After an upload the site shows the change at once; the files themselves appear on the public site about a
minute later, when GitHub Pages has republished.

## How it fits together

```
site (password) ──POST /edit, /photos, /video, /upload──▶ Worker ──checks with site/rules.js──▶ one commit to main
                                                            (model files: asset on the "models" release)
site ◀──GET /gallery── Worker (reads main directly, so it's never behind Pages)
push to main ──▶ Actions: tests, privacy check, deploy site/ to Pages
```

Each edit is a single commit with the data and its files together, so the history says who changed what.
If two people save at once, the second re-applies its edit on top of the first.

## One-time setup (Rick)

1. Fine-grained token: github.com → Settings → Developer settings → Fine-grained tokens → Generate.
   Resource owner `harmonic-systems-home`; Repository access **Only** `Bobs-3D-Print-Gallery`;
   Permissions: **Contents → Read and write** (nothing else). Save it in 1Password.
2. From `worker/`:
   ```
   npx -y wrangler@4.30.0 deploy
   npx -y wrangler@4.30.0 secret put GH_TOKEN          # paste the token
   npx -y wrangler@4.30.0 secret put EDIT_PASSPHRASE   # the password Bob and Rick type to edit
   ```
   (`wrangler@4.30.0` runs on this Mac's Node 22.11. Credentials: `wrangler login`, or
   `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_API_TOKEN` from the org envrc.)
3. Check: `curl https://bobs-3d-prints-edits.popperbiz.workers.dev/gallery` returns the gallery.

Redeploy after changing `site/rules.js` or `worker/`. To change the password: `secret put EDIT_PASSPHRASE`.
Rotate the token yearly with `secret put GH_TOKEN`.
