// Where the site sends edits. Locally (scripts/dev-server.mjs) the same handler runs under /api.
const local = ["127.0.0.1", "localhost"].includes(location.hostname);
export const API = local ? `${location.origin}/api` : "https://bobs-3d-prints-edits.popperbiz.workers.dev";
// A photo added a moment ago is in the repo before GitHub Pages has republished: load it from here meanwhile.
export const RAW = local ? null : "https://raw.githubusercontent.com/harmonic-systems-home/Bobs-3D-Print-Gallery/main/site/";
