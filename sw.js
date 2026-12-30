/* ============================================================
   Isle King offline — opens the game without a connection.
   The browser runs this file next to the page (only on https addresses and on localhost).
   - With a connection nothing changes: every file still comes from the server, so a changed file shows at once
   - After each start the page asks for a fresh copy of all the files below. A copy is used only when it is complete
   - No answer from the server, or some other page instead of the game (a closed tunnel, a server that is waking up): the copy is used
   A new file the game needs has to be added here, and to PUBLIC in server.js.
   ============================================================ */
const PAGE = "./";
const FILES = [PAGE, "bot.js", "sounds.js", "app.webmanifest", "icons/icon-180.png", "icons/icon-192.png", "icons/icon-512.png"];
const PICTURES = ["wood", "brick", "sheep", "wheat", "ore", "desert", "wheat-card"].map(n => `textures/${n}.png`);   // each may be missing: the game draws its own
const COPY = "isle-king-", DONE = "complete";      // a copy is a cache named after its contents, with a last entry that says it is complete
const WAIT = 4000;                                 // how long the server gets to answer when there is a copy

const at = file => new URL(file, self.location.href).href;
// Is this really the file? A server that is waking up can answer everything with a page of its own
const real = async (file, r) => r.ok && (file === PAGE ? (await r.clone().text()).includes("<title>Isle King") : !/text\/html/i.test(r.headers.get("content-type") || ""));
const fromCopy = new Set();                        // pages that were opened from the copy: they get the rest from it too, so versions don't mix

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", e => e.waitUntil(self.clients.claim()));

// ---------- making the copy ----------
let busy = null;
const refresh = () => busy || (busy = makeCopy().finally(() => busy = null));
async function load(file, needed) {
  const r = await fetch(at(file), { cache: "no-cache", headers: { Accept: "image/webp,*/*" } });      // webp: the small pictures
  if (r.status === 404 && !needed) return null;
  if (!await real(file, r)) throw new Error(file + ": not the game's file, " + r.status);
  const hash = await crypto.subtle.digest("SHA-256", await r.clone().arrayBuffer());
  return { file, r, mark: file + [...new Uint8Array(hash)].map(b => b.toString(16).padStart(2, "0")).join("") };
}
async function makeCopy() {
  const got = (await Promise.all([...FILES.map(f => load(f, true)), ...PICTURES.map(f => load(f, false))])).filter(Boolean);
  const all = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(got.map(g => g.mark).join()));
  const name = COPY + [...new Uint8Array(all)].slice(0, 8).map(b => b.toString(16).padStart(2, "0")).join(""), c = await caches.open(name);
  if (!await c.match(at(DONE))) {
    await Promise.all(got.map(g => c.put(at(g.file), g.r)));
    await c.put(at(DONE), new Response("ok"));
  }
  for (const k of await caches.keys()) if (k.startsWith(COPY) && k !== name) await caches.delete(k);
}
async function findCopy() {
  for (const k of (await caches.keys()).reverse()) if (k.startsWith(COPY)) { const c = await caches.open(k); if (await c.match(at(DONE))) return c; }
  return null;
}
// The page asks for a fresh copy and hears whether it can be opened offline from now on
self.addEventListener("message", e => {
  if (e.data !== "keep") return;
  e.waitUntil(refresh().catch(() => {}).then(findCopy).then(c => e.source && e.source.postMessage({ offline: !!c })));
});

// ---------- using it ----------
self.addEventListener("fetch", e => {
  const url = new URL(e.request.url), here = url.origin + url.pathname; if (e.request.method !== "GET") return;
  const page = e.request.mode === "navigate";
  const file = page ? (here === at(PAGE) || here === at("index.html") ? PAGE : null) : [...FILES, ...PICTURES].find(f => f !== PAGE && at(f) === here);      // the page also with ?room=CODE
  if (file) e.respondWith(answer(e, file, page));
});
async function answer(e, file, page) {
  const c = await findCopy().catch(() => null), kept = c && await c.match(at(file), { ignoreVary: true });
  if (!kept) return fetch(e.request);
  if (!page && fromCopy.has(e.clientId)) return kept;
  const fresh = fetch(e.request).then(async r => await real(file, r) ? r : null).catch(() => null);
  const r = await Promise.race([fresh, new Promise(done => setTimeout(done, WAIT, null))]);
  if (r) return r;
  if (page) fromCopy.add(e.resultingClientId);
  return kept;
}
