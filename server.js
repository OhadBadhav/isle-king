/* ============================================================
   Isle King multiplayer server — zero dependencies.
   - Serves the game files listed in PUBLIC below, and nothing else in this folder
   - WebSocket relay (hand-rolled, no npm install needed)
   - Rooms: one host creates a room, others join from the lobby, by code or by link
   - Lobby: people browsing get the list of public rooms, kept up to date.
     Private rooms are never listed; they need the code
   - Quick match: people waiting for others to play with are put together in a room of their own
   - Seats: a player who drops out keeps the seat and can come back with the
     secret token the server gave them
   - The host's browser runs the game. When the host is gone, or their page is
     asleep, another player's browser takes over with the copy kept here
   Run:  node server.js   (then open the printed URL)
   ============================================================ */
const http   = require("http");
const crypto = require("crypto");
const fs     = require("fs");
const path   = require("path");
const zlib   = require("zlib");
const { promisify } = require("util"), brotli = promisify(zlib.brotliCompress), gzip = promisify(zlib.gzip);

const PORT = process.env.PORT || 8080;
const ROOT = __dirname;
const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const MIME = {".html":"text/html",".js":"text/javascript",".css":"text/css",
              ".json":"application/json",".webmanifest":"application/manifest+json",".ico":"image/x-icon",".png":"image/png",
              ".svg":"image/svg+xml"};

// ---------- static file server ----------
// The only files players can open. A new file the game needs has to be added here, and in sw.js for offline play.
const PUBLIC = [/^\/index\.html$/, /^\/bot\.js$/, /^\/sounds\.js$/, /^\/textures\/[\w-]+\.png$/,
                /^\/sw\.js$/, /^\/app\.webmanifest$/, /^\/icons\/[\w-]+\.png$/];      // for the Home Screen and offline play
const server = http.createServer(async (req, res) => {
  const no = (code, text) => { res.writeHead(code, { "Content-Type": "text/plain" }); res.end(text); };
  let urlPath; try { urlPath = decodeURIComponent(req.url.split("?")[0]); } catch (e) { return no(400, "Bad address"); }
  if (urlPath === "/" || urlPath === "") urlPath = "/index.html";
  if (!PUBLIC.some(p => p.test(urlPath))) return no(404, "Not found");
  let file; try { file = await ready(urlPath); } catch (e) { return no(404, "Not found"); }
  const can = (name, what) => String(req.headers[name] || "").includes(what);
  const how = file.br && can("accept-encoding", "br") ? "br" : file.gzip && can("accept-encoding", "gzip") ? "gzip" : file.webp && can("accept", "image/webp") ? "webp" : "data";
  // "no-cache": the browser keeps its copy but asks each time whether it is still the right one, so a changed file shows at once
  const mark = `W/"${file.mark}-${how}"`, head = { "Cache-Control": "no-cache", "ETag": mark, "Vary": file.br ? "Accept-Encoding" : "Accept", "X-Content-Type-Options": "nosniff" };
  if (file.policy) head["Content-Security-Policy"] = file.policy;
  if (can("if-none-match", mark)) { res.writeHead(304, head); return res.end(); }
  head["Content-Type"] = how === "webp" ? "image/webp" : file.type; head["Content-Length"] = file[how].length;
  if (how === "br" || how === "gzip") head["Content-Encoding"] = how;
  res.writeHead(200, head); res.end(file[how]);
});
// Every file is read and made small once, and again only after it changed. Texts are compressed; a picture gets its
// small copy from textures/small (made by textures/make-small.py), if that was made from exactly this picture.
const files = new Map();      // address -> { stamp, file: a promise of { type, mark, data, br, gzip, webp, policy } }
async function ready(urlPath) {
  const full = path.join(ROOT, urlPath), st = await fs.promises.stat(full), stamp = st.mtimeMs + ":" + st.size, had = files.get(urlPath);
  if (had && had.stamp === stamp) return had.file;
  const file = prepare(full); files.set(urlPath, { stamp, file }); file.catch(() => files.delete(urlPath));
  return file;
}
async function prepare(full) {
  const data = await fs.promises.readFile(full), ext = path.extname(full), mark = crypto.createHash("sha1").update(data).digest("hex").slice(0, 12);
  const file = { type: MIME[ext] || "application/octet-stream", mark, data };
  if (ext === ".png") file.webp = await fs.promises.readFile(path.join(ROOT, "textures", "small", path.basename(full, ext) + "." + mark + ".webp")).catch(() => null);
  else [file.br, file.gzip] = await Promise.all([brotli(data, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 9, [zlib.constants.BROTLI_PARAM_SIZE_HINT]: data.length } }), gzip(data)]);
  if (ext === ".html") file.policy = pagePolicy(data);
  return file;
}
for (const f of ["/index.html", "/bot.js", "/sounds.js"]) ready(f).catch(() => {});      // so the first visitor doesn't wait
// Tells the browser to run only the game's own scripts: the files above and the <script> blocks that are
// really in index.html, known by their fingerprint. Code that gets into the page any other way doesn't run.
function pagePolicy(page) {
  const own = [...page.toString("utf8").replace(/\r\n?/g, "\n").matchAll(/<script>([\s\S]*?)<\/script>/g)]
    .map(m => "'sha256-" + crypto.createHash("sha256").update(m[1]).digest("base64") + "'");
  return ["default-src 'self'", "script-src 'self' " + own.join(" "), "style-src 'self' 'unsafe-inline'", "img-src 'self' data: blob:",
    "connect-src 'self' ws: wss:", "object-src 'none'", "base-uri 'none'", "form-action 'self'"].join("; ");
}

// ---------- rooms ----------
const SEATS = [4, 6];                                              // a room has places for 4, or for 6 if the host picks that
const ROOM_GRACE = +process.env.ROOM_GRACE_MS || 10 * 60 * 1000;   // how long a started game waits when everybody is gone
const HOST_GRACE = +process.env.HOST_GRACE_MS || 10 * 1000;        // how long it waits for its host before another player takes over
const LOBBY_GRACE = +process.env.LOBBY_GRACE_MS || 5 * 60 * 1000;  // before the start: how long a lost connection keeps its place (a phone that is sending the link to friends)
const PING_MS = +process.env.PING_MS || 15 * 1000;                 // a connection that misses a ping is dropped
const rooms = {};      // code -> { code, clients:Map(id->client), hostId, started, timer, hostGone, game, decks, match, private, info }
                       // game: the game as the host last sent it to everyone; decks: the cards still to be drawn, which only the server gets
                       // client: { id, name, isHost, token, conn, phone, hidden, timer } — conn is null while they are disconnected; hidden: their page is not on screen
let nextId = 1;
const roomCode = () => { let c; do { c = Math.random().toString(36).slice(2,6).toUpperCase(); } while (rooms[c]); return c; };
const members = (room) => [...room.clients.values()].map(c => ({ id: c.id, name: c.name, isHost: c.isHost, on: !!c.conn }));
const broadcast = (room, obj, except) => { for (const c of room.clients.values()) if (c !== except) tell(c, obj); };
const tell = (client, obj) => { if (client && client.conn) send(client.conn, obj); };
const str = v => typeof v === "string" ? v : "";           // anything else in place of a text counts as empty
const cleanName = (name, fallback) => str(name).replace(/[<>&"\x00-\x1f]/g, "").trim().slice(0,16) || fallback;   // names end up in other people's pages
function openRoom(isPrivate) {
  const room = { code: roomCode(), clients: new Map(), hostId: null, started: false, timer: null, hostGone: 0, game: null, decks: null, match: false, private: isPrivate, info: { mode: "base", bots: 0, timer: 0, seats: 4 } };
  return rooms[room.code] = room;
}
function closeRoom(room) { clearTimeout(room.timer); for (const c of room.clients.values()) clearTimeout(c.timer); delete rooms[room.code]; broadcast(room, { type: "room-closed" }); listChanged(); }
function seat(room, conn, name, isHost, phone) {
  const client = { id: nextId++, name, isHost, token: crypto.randomBytes(16).toString("hex"), conn, phone: !!phone, hidden: false, timer: null };
  room.clients.set(client.id, client); conn.client = client; conn.room = room;
  watchers.delete(conn); leaveQueue(conn); listChanged();
  return client;
}
const welcome = (room, c, extra) => tell(c, { type: "welcome", room: room.code, clientId: c.id, token: c.token, isHost: c.isHost, private: room.private, members: members(room), ...extra });

const sendMembers = (room, except) => broadcast(room, { type: "members", members: members(room) }, except);
function dropOut(room, c) {   // before the start: the place is free again, and without its host the room closes
  if (rooms[room.code] !== room || room.started || !room.clients.delete(c.id)) return;
  clearTimeout(c.timer); if (c.isHost) closeRoom(room); else { sendMembers(room); listChanged(); }
}
// A started game needs a browser that runs it. Called whenever somebody comes, goes, or puts the page away
function watchHost(room) {
  if (!room.started || rooms[room.code] !== room) return;
  clearTimeout(room.timer); room.timer = null;
  const host = room.clients.get(room.hostId);
  if (host.conn && !host.hidden) { room.hostGone = 0; return; }
  room.hostGone = room.hostGone || Date.now();
  if (![...room.clients.values()].some(c => c.conn)) room.timer = setTimeout(() => closeRoom(room), ROOM_GRACE);
  else room.timer = setTimeout(() => handOver(room), Math.max(0, room.hostGone + HOST_GRACE - Date.now()));
}
// The next host: somebody who is looking at the game, on a computer rather than a phone. A page nobody looks at will do only if the old host is not connected at all
function handOver(room) {
  const old = room.clients.get(room.hostId);
  const next = [...room.clients.values()].filter(c => c !== old && c.conn && (!c.hidden || !old.conn)).sort((a, b) => a.hidden - b.hidden || a.phone - b.phone)[0];
  if (!next || !room.game) return;
  old.isHost = false; next.isHost = true; room.hostId = next.id; room.hostGone = 0;
  sendMembers(room, next); tell(next, { type: "host", members: members(room), game: room.game, decks: room.decks });
  listChanged(); watchHost(room);
}

// ---------- lobby: the public rooms, sent to everyone who is browsing ----------
const watchers = new Set();   // connections looking at the lobby
const LIST_MAX = 100;
function roomList() {
  const rank = r => r.started ? 2 : r.players >= r.seats ? 1 : 0;      // rooms you can join first, then the newest
  return Object.values(rooms).filter(r => !r.private && (r.started ? [...r.clients.values()].some(c => c.conn) : r.clients.get(r.hostId).conn))
    .map(r => ({ code: r.code, host: r.clients.get(r.hostId).name, players: r.clients.size, started: r.started, ...r.info }))
    .reverse().sort((a, b) => rank(a) - rank(b)).slice(0, LIST_MAX);
}
let listTimer = null;
function listChanged() {      // several changes at once go out as one update
  if (listTimer || !watchers.size) return;
  listTimer = setTimeout(() => { listTimer = null; const m = { type: "rooms", rooms: roomList() }; for (const c of watchers) send(c, m); }, 100);
}

// ---------- quick match ----------
// The first people in line who accept the same mode play together: at once when the table is full, or as 2 or 3
// when nobody else has come for a while. Then a bot fills up to 3 players. The host's browser runs the game, so a computer hosts before a phone.
const TABLE = 4, TABLE_MIN = 3, MATCH_WAIT = +process.env.MATCH_WAIT_MS || 30 * 1000, MATCH_TIMER = 60;      // MATCH_TIMER: seconds for a turn
const MODES = ["base", "ck"];
const queue = [];                              // { conn, name, modes, phone }, longest waiting first
const startAt = { base: 0, ck: 0 };            // when 2 or 3 people stop waiting for more; 0: fewer than 2 are waiting
let queueTimer = null;
const waitingFor = mode => queue.filter(q => q.modes.includes(mode)).slice(0, TABLE);
function leaveQueue(conn) { const i = queue.findIndex(q => q.conn === conn); if (i >= 0) { queue.splice(i, 1); matchUp(); } }
function matchUp() {
  for (;;) {
    for (const m of MODES) startAt[m] = waitingFor(m).length < 2 ? 0 : startAt[m] || Date.now() + MATCH_WAIT;
    const ready = MODES.filter(m => waitingFor(m).length === TABLE || startAt[m] && startAt[m] <= Date.now()).sort((a, b) => waitingFor(b).length - waitingFor(a).length)[0];
    if (!ready) break;
    const people = waitingFor(ready); startAt[ready] = 0;
    for (const q of people) queue.splice(queue.indexOf(q), 1);
    startMatch(ready, people);
  }
  clearTimeout(queueTimer); const next = MODES.map(m => startAt[m]).filter(Boolean);
  if (next.length) queueTimer = setTimeout(matchUp, Math.max(10, Math.min(...next) - Date.now() + 5));
  for (const q of queue) {                     // everybody hears about the fullest table they can join
    const best = [...q.modes].sort((a, b) => waitingFor(b).length - waitingFor(a).length)[0];
    send(q.conn, { type: "queue", found: Math.max(1, waitingFor(best).length), seats: TABLE, starts: startAt[best] ? Math.max(0, startAt[best] - Date.now()) : null });
  }
}
function startMatch(mode, people) {
  const room = openRoom(true), used = new Set(); room.match = true;
  for (const q of [...people].sort((a, b) => a.phone - b.phone)) {
    let name = q.name; for (let n = 2; used.has(name); n++) name = q.name.slice(0, 13) + " " + n;      // several people called "Player"
    used.add(name); const c = seat(room, q.conn, name, !room.hostId, q.phone); if (!room.hostId) room.hostId = c.id;
  }
  for (const c of room.clients.values()) welcome(room, c, { match: { mode, bots: Math.max(0, TABLE_MIN - people.length), timer: MATCH_TIMER } });
}

// ---------- websocket plumbing ----------
const MAX_MESSAGE = 256 * 1024;        // the biggest real message, a whole game with its log, is about 26 KB
const MAX_WAITING = 8 * 1024 * 1024;   // unsent data for one connection before it is given up
const conns = new Set();
setInterval(() => {      // notices phones that went to sleep or lost their network without saying goodbye
  for (const c of conns) { if (!c.alive) { c.socket.destroy(); onClose(c); } else { c.alive = false; sendRaw(c, Buffer.alloc(0), 0x9); } }
}, PING_MS);
server.on("upgrade", (req, socket) => {
  const key = req.headers["sec-websocket-key"];
  if (!key) { socket.destroy(); return; }
  const accept = crypto.createHash("sha1").update(key + GUID).digest("base64");
  socket.write(
    "HTTP/1.1 101 Switching Protocols\r\n" +
    "Upgrade: websocket\r\n" +
    "Connection: Upgrade\r\n" +
    "Sec-WebSocket-Accept: " + accept + "\r\n\r\n");
  const conn = { socket, room: null, client: null, alive: true, buf: Buffer.alloc(0) };
  conns.add(conn);
  socket.on("data",  d => { conn.alive = true; conn.buf = Buffer.concat([conn.buf, d]); drain(conn); });
  socket.on("end",   () => socket.destroy());             // the other side hung up without a goodbye
  socket.on("close", () => onClose(conn));
  socket.on("error", () => { try { socket.destroy(); } catch (e) {} onClose(conn); });
});

function encodeFrame(payload, opcode) {
  const len = payload.length;
  let header;
  if (len < 126)        { header = Buffer.from([0x80 | opcode, len]); }
  else if (len < 65536) { header = Buffer.alloc(4);  header[0] = 0x80 | opcode; header[1] = 126; header.writeUInt16BE(len, 2); }
  else                  { header = Buffer.alloc(10); header[0] = 0x80 | opcode; header[1] = 127; header.writeBigUInt64BE(BigInt(len), 2); }
  return Buffer.concat([header, payload]);
}
function sendRaw(conn, buf, opcode) {
  if (conn.socket.writableLength > MAX_WAITING) { conn.socket.destroy(); return; }      // it stopped reading
  try { conn.socket.write(encodeFrame(buf, opcode)); } catch (e) {}
}
function send(conn, obj) { sendRaw(conn, Buffer.from(JSON.stringify(obj), "utf8"), 0x1); }

function drain(conn) {
  let buf = conn.buf;
  while (true) {
    if (buf.length < 2) break;
    const opcode = buf[0] & 0x0f;
    const masked = (buf[1] & 0x80) !== 0;
    let len = buf[1] & 0x7f, off = 2;
    if (len === 126) { if (buf.length < 4) break;  len = buf.readUInt16BE(2); off = 4; }
    else if (len === 127) { if (buf.length < 10) break; len = Number(buf.readBigUInt64BE(2)); off = 10; }
    if (len > MAX_MESSAGE) { conn.buf = Buffer.alloc(0); conn.socket.destroy(); return; }
    let mask;
    if (masked) { if (buf.length < off + 4) break; mask = buf.slice(off, off + 4); off += 4; }
    if (buf.length < off + len) break;
    let payload = buf.slice(off, off + len);
    if (masked) { const o = Buffer.allocUnsafe(len); for (let i = 0; i < len; i++) o[i] = payload[i] ^ mask[i & 3]; payload = o; }
    buf = buf.slice(off + len);
    if (opcode === 0x8) { try { conn.socket.end(encodeFrame(Buffer.alloc(0), 0x8)); } catch (e) {} onClose(conn, true); return; }
    else if (opcode === 0x9) { sendRaw(conn, payload, 0xA); }            // ping -> pong
    else if (opcode === 0x1 || opcode === 0x0) {      // one bad message must never stop the server
      try { onMessage(conn, payload.toString("utf8")); } catch (e) { console.error("Ignored a bad message: " + e.message); }
    }
  }
  conn.buf = buf;
}

// ---------- message handling ----------
function onMessage(conn, text) {
  let msg; try { msg = JSON.parse(text); } catch (e) { return; }
  if (!msg || typeof msg !== "object") return;
  if (msg.type === "create" && !conn.client) {
    const room = openRoom(!!msg.private);
    const c = seat(room, conn, cleanName(msg.name, "Host"), true, msg.phone);
    room.hostId = c.id;
    welcome(room, c);
  }
  else if (msg.type === "browse" && !conn.client) {
    watchers.add(conn); send(conn, { type: "rooms", rooms: roomList() });
  }
  else if (msg.type === "queue" && !conn.client) {       // look for people to play with; closing the connection leaves the line
    const modes = MODES.filter(m => Array.isArray(msg.modes) && msg.modes.includes(m)); if (!modes.length) return;
    const now = { conn, name: cleanName(msg.name, "Player"), modes, phone: !!msg.phone }, old = queue.find(q => q.conn === conn);
    if (old) Object.assign(old, now); else queue.push(now);
    watchers.delete(conn); matchUp();
  }
  else if (msg.type === "room-info") {                   // the host's choices, shown in the lobby
    const room = conn.room; if (!room || conn.client.id !== room.hostId) return;
    const seats = msg.seats === SEATS[1] || room.clients.size > SEATS[0] ? SEATS[1] : SEATS[0];
    room.info = { mode: msg.mode === "ck" ? "ck" : "base", seats, bots: Math.max(0, Math.min(seats - 1, msg.bots | 0)), timer: Math.max(0, Math.min(999, msg.timer | 0)) };
    listChanged();
  }
  else if (msg.type === "join" && !conn.client) {
    const room = rooms[str(msg.room).toUpperCase()];
    if (!room)            { send(conn, { type: "error", error: "Room not found." }); return; }
    if (room.started)     { send(conn, { type: "error", error: "That game already started." }); return; }
    const max = room.info.seats;
    if (room.clients.size >= max) { const lost = [...room.clients.values()].find(c => !c.conn && !c.isHost); if (lost) dropOut(room, lost); }      // somebody who is here goes before somebody who may come back
    if (room.clients.size >= max) { send(conn, { type: "error", error: `Room is full (max ${max}).` }); return; }
    const c = seat(room, conn, cleanName(msg.name, "Player"), false, msg.phone);
    welcome(room, c);
    sendMembers(room);
  }
  else if (msg.type === "rejoin" && !conn.client) {      // back to one's own seat
    const room = rooms[str(msg.room).toUpperCase()];
    const c = room && [...room.clients.values()].find(x => x.token === msg.token);
    if (!c) { send(conn, { type: "rejoin-failed" }); return; }
    const old = c.conn;
    clearTimeout(c.timer); c.conn = conn; c.hidden = false; conn.client = c; conn.room = room;
    watchers.delete(conn); listChanged();
    if (old) { old.client = null; old.room = null; send(old, { type: "replaced" }); old.socket.end(encodeFrame(Buffer.alloc(0), 0x8)); }
    welcome(room, c, { rejoined: true, started: room.started, ...(c.isHost && room.started ? { game: room.game, decks: room.decks } : null) });
    sendMembers(room, c);
    if (room.started && !c.isHost) {                     // the game comes from here, the host may be away; the host adds what has changed since, like the time left
      if (room.game) tell(c, { type: "relay", from: room.hostId, payload: room.game });
      tell(room.clients.get(room.hostId), { type: "peer-back", clientId: c.id });
    }
    watchHost(room);
  }
  else if (msg.type === "ping") send(conn, { type: "pong" });
  else if (msg.type === "hidden") {                      // a phone that is locked or shows another app stops running the page, often long before the connection breaks
    if (conn.client) { conn.client.hidden = !!msg.on; watchHost(conn.room); }
  }
  else if (msg.type === "relay") {
    const room = conn.room, me = conn.client; if (!room || !me) return;
    const out = payload => ({ type: "relay", from: me.id, payload });
    if (me.id !== room.hostId) {                         // guests only send their own moves, and only to the host
      const p = msg.payload; if (p && p.type === "action") tell(room.clients.get(room.hostId), out({ type: "action", action: p.action }));
    }
    else if (msg.to === "all") { keepGame(room, msg.payload, msg.decks); broadcast(room, out(msg.payload), me); }
    else                       tell(room.clients.get(msg.to), out(msg.payload));
  }
  else if (msg.type === "started") {
    const room = conn.room; if (room && conn.client.id === room.hostId) { room.started = true; for (const c of room.clients.values()) clearTimeout(c.timer); listChanged(); watchHost(room); }
  }
  else if (msg.type === "leave") {                       // the host leaves on purpose: somebody else takes over at once. Nobody else there: the game is over
    const room = conn.room, me = conn.client; if (!room || me.id !== room.hostId) return;
    me.conn = null; conn.client = null; conn.room = null;
    if (!room.started || ![...room.clients.values()].some(c => c.conn)) return closeRoom(room);
    sendMembers(room); room.hostGone = 1; watchHost(room);
  }
}
// what a new host or a returning player needs. The host sends whole games ("start") and then only what changes ("state")
function keepGame(room, p, decks) {
  if (!p || p.type !== "start" && p.type !== "state" || p.type === "state" && !room.game) return;
  room.game = p.type === "start" ? p : { ...room.game, state: p.state };
  if (decks) room.decks = decks;
}

function onClose(conn, onPurpose) {                      // onPurpose: the page said goodbye (closed, left, refreshed), it didn't just vanish
  conns.delete(conn); watchers.delete(conn); leaveQueue(conn);
  const room = conn.room, c = conn.client;
  conn.client = null; conn.room = null;
  if (!room || !c || c.conn !== conn) return;            // already left, or the seat moved to a newer connection
  c.conn = null;
  if (rooms[room.code] !== room) return;
  if (!room.started && (onPurpose || room.match)) return dropOut(room, c);
  sendMembers(room); listChanged();                      // the seat is kept
  if (room.started) watchHost(room); else c.timer = setTimeout(() => dropOut(room, c), LOBBY_GRACE);
}

server.listen(PORT, () => {
  console.log("============================================");
  console.log("  Isle King server is running.");
  console.log("  On this PC:        http://localhost:" + PORT);
  console.log("  Same WiFi:         http://<your-LAN-IP>:" + PORT);
  console.log("  Public link:       run a Cloudflare tunnel (see START-HERE.txt)");
  console.log("  Press Ctrl+C to stop.");
  console.log("============================================");
});
