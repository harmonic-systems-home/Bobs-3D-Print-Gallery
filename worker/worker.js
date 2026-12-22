// Cloudflare Worker: the write path for Bob's 3D Prints. The routes and checks are in handler.js; this
// file is the GitHub store behind them.
//
// The fine-grained GitHub token (Contents read/write on this one repo) is a Worker secret and never
// reaches the browser. Each edit is ONE commit to main that changes site/data/gallery.json together with
// any photos or videos it adds or removes; the ref update is a fast-forward only, so two people saving at
// once can't overwrite each other (the loser re-reads and re-applies). Model files go to the repo's
// "models" release as assets, so they don't count against the Pages site's size.
//
// Secrets: GH_TOKEN, EDIT_PASSPHRASE.  Vars (wrangler.toml): OWNER, REPO, BRANCH, ALLOW_ORIGIN

import { handle, AssetExists } from "./handler.js";
import { emptyDoc } from "../site/rules.js";

const DATA_PATH = "site/data/gallery.json";
const RELEASE_TAG = "models";

function api(env, path, init = {}) {
  const base = path.startsWith("https://") ? "" : `https://api.github.com/repos/${env.OWNER}/${env.REPO}`;
  return fetch(base + path, {
    ...init,
    headers: { Authorization: `Bearer ${env.GH_TOKEN}`, Accept: "application/vnd.github+json",
               "User-Agent": "bobs-3d-prints-worker", "X-GitHub-Api-Version": "2022-11-28", ...(init.headers || {}) },
  });
}

async function json(res, what) {
  if (!res.ok) throw new Error(`github ${what}: ${res.status} ${(await res.text()).slice(0, 200)}`);
  return res.json();
}

function bytesToBase64(bytes, start = 0, end = bytes.length) {
  let out = "";
  for (let i = start; i < end; i += 0x8000) out += btoa(String.fromCharCode(...bytes.subarray(i, Math.min(i + 0x8000, end))));
  return out;
}

// A blob from bytes, streamed as base64 JSON so a 50 MB video never sits in memory as one big string.
async function createBlob(env, content) {
  if (typeof content === "string") {
    return (await json(await api(env, "/git/blobs", { method: "POST", body: JSON.stringify({ content, encoding: "base64" }) }), "blob")).sha;
  }
  const bytes = content;
  const head = new TextEncoder().encode('{"encoding":"base64","content":"');
  const tail = new TextEncoder().encode('"}');
  const b64len = Math.ceil(bytes.length / 3) * 4;
  const { readable, writable } = new FixedLengthStream(head.length + b64len + tail.length);
  const enc = new TextEncoder();
  (async () => {
    const w = writable.getWriter();
    await w.write(head);
    const CHUNK = 3 * 0x10000; // a multiple of 3, so the pieces join into one valid base64 string
    for (let i = 0; i < bytes.length; i += CHUNK) await w.write(enc.encode(bytesToBase64(bytes, i, Math.min(i + CHUNK, bytes.length))));
    await w.write(tail);
    await w.close();
  })();
  return (await json(await api(env, "/git/blobs", { method: "POST", body: readable }), "blob")).sha;
}

function githubStore(env) {
  const branch = env.BRANCH || "main";
  let releaseId = null;

  async function release() {
    if (releaseId) return releaseId;
    let res = await api(env, `/releases/tags/${RELEASE_TAG}`);
    if (res.status === 404) {
      res = await api(env, "/releases", { method: "POST", body: JSON.stringify({
        tag_name: RELEASE_TAG, target_commitish: branch, name: "Model files",
        body: "Model files offered for download on the gallery site. Uploaded from the site; don't edit by hand." }) });
    }
    releaseId = (await json(res, "release")).id;
    return releaseId;
  }

  return {
    async read() {
      const ref = await json(await api(env, `/git/ref/heads/${branch}`), "ref");
      const version = ref.object.sha;
      const res = await api(env, `/contents/${DATA_PATH}?ref=${version}`, { headers: { Accept: "application/vnd.github.raw+json" } });
      if (res.status === 404) return { doc: emptyDoc(), version };
      if (!res.ok) throw new Error(`github read: ${res.status}`);
      return { doc: JSON.parse(await res.text()), version };
    },

    async commit({ doc, version, add = {}, remove = [], message }) {
      const parent = await json(await api(env, `/git/commits/${version}`), "commit");
      const tree = [{ path: DATA_PATH, mode: "100644", type: "blob", content: JSON.stringify(doc, null, 1) + "\n" }];
      for (const [path, content] of Object.entries(add))
        tree.push({ path: `site/${path}`, mode: "100644", type: "blob", sha: await createBlob(env, content) });
      for (const path of remove) tree.push({ path: `site/${path}`, mode: "100644", type: "blob", sha: null });
      let res = await api(env, "/git/trees", { method: "POST", body: JSON.stringify({ base_tree: parent.tree.sha, tree }) });
      if (res.status === 422 && remove.length) {
        // A file listed for removal was already gone: commit without removing it.
        res = await api(env, "/git/trees", { method: "POST", body: JSON.stringify({
          base_tree: parent.tree.sha, tree: tree.filter((t) => t.sha !== null) }) });
      }
      const newTree = await json(res, "tree");
      const commit = await json(await api(env, "/git/commits", { method: "POST",
        body: JSON.stringify({ message, tree: newTree.sha, parents: [version] }) }), "commit");
      const upd = await api(env, `/git/refs/heads/${branch}`, { method: "PATCH", body: JSON.stringify({ sha: commit.sha, force: false }) });
      if (upd.status === 422 || upd.status === 409) return false; // not a fast-forward: someone saved first
      await json(upd, "ref update");
      return true;
    },

    async uploadAsset(name, body, size) {
      const id = await release();
      // GitHub needs the length up front; a FixedLengthStream sends it while streaming the upload through.
      const fixed = new FixedLengthStream(size);
      body.pipeTo(fixed.writable).catch(() => {});
      body = fixed.readable;
      const res = await api(env, `https://uploads.github.com/repos/${env.OWNER}/${env.REPO}/releases/${id}/assets?name=${encodeURIComponent(name)}`, {
        method: "POST", body, headers: { "Content-Type": "application/octet-stream", "Content-Length": String(size) } });
      if (res.status === 422) throw new AssetExists(name);
      const a = await json(res, "asset upload");
      return { id: a.id, url: a.browser_download_url, size: a.size };
    },

    async deleteAsset(id) {
      const res = await api(env, `/releases/assets/${id}`, { method: "DELETE" });
      if (!res.ok && res.status !== 404) throw new Error(`github asset delete: ${res.status}`);
    },
  };
}

export default {
  fetch(request, env) {
    return handle(request, env, githubStore(env));
  },
};
