// IndexedDB storage: games, analyses and fetched archive months live in the user's browser.

const DB_NAME = "chesslens";
let dbp = null;

function open() {
  if (dbp) return dbp;
  dbp = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      const games = db.createObjectStore("games", { keyPath: "id" });
      games.createIndex("white_lc", "white_lc");
      games.createIndex("black_lc", "black_lc");
      db.createObjectStore("analyses", { keyPath: "game_id" }); // small summaries (lists, stats)
      db.createObjectStore("reviews", { keyPath: "game_id" });  // full move-by-move reviews
      db.createObjectStore("archives", { keyPath: "url" });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbp;
}

const wrap = (req) => new Promise((res, rej) => { req.onsuccess = () => res(req.result); req.onerror = () => rej(req.error); });

async function store(name, mode = "readonly") {
  return (await open()).transaction(name, mode).objectStore(name);
}

export async function putGames(games) {
  if (!games.length) return;
  const db = await open();
  const tx = db.transaction("games", "readwrite");
  const s = tx.objectStore("games");
  for (const g of games) s.put(g);
  await new Promise((res, rej) => { tx.oncomplete = res; tx.onerror = () => rej(tx.error); });
}

export const getGame = async (id) => wrap((await store("games")).get(id));
export const getAnalysis = async (id) => wrap((await store("analyses")).get(id));
export const getReview = async (id) => (await wrap((await store("reviews")).get(id)))?.data || null;

export async function putReview(gameId, review, summary) {
  const db = await open();
  const tx = db.transaction(["reviews", "analyses"], "readwrite");
  tx.objectStore("reviews").put({ game_id: gameId, data: review });
  tx.objectStore("analyses").put({ game_id: gameId, ...summary });
  await new Promise((res, rej) => { tx.oncomplete = res; tx.onerror = () => rej(tx.error); });
}
export const archiveFetched = async (url) => !!(await wrap((await store("archives")).get(url)));
export const markArchive = async (url) => wrap((await store("archives", "readwrite")).put({ url, at: Date.now() }));

/** All games of a player, newest first. */
export async function playerGames(username) {
  const u = username.toLowerCase();
  const s = await store("games");
  const [w, b] = await Promise.all([wrap(s.index("white_lc").getAll(u)), wrap(s.index("black_lc").getAll(u))]);
  const byId = new Map([...w, ...b].map((g) => [g.id, g]));
  return [...byId.values()].sort((x, y) => (y.end_time || 0) - (x.end_time || 0));
}

export async function analysesFor(ids) {
  const s = await store("analyses");
  const out = new Map();
  await Promise.all(ids.map(async (id) => { const a = await wrap(s.get(id)); if (a) out.set(id, a); }));
  return out;
}

// ------------------------------------------------------------------ saved analyses

export async function allAnalyses() {
  return wrap((await store("analyses")).getAll());
}

/** Remove a game and its analysis from this browser. */
export async function deleteGame(id) {
  const db = await open();
  const tx = db.transaction(["games", "analyses", "reviews"], "readwrite");
  for (const s of ["games", "analyses", "reviews"]) tx.objectStore(s).delete(id);
  await new Promise((res, rej) => { tx.oncomplete = res; tx.onerror = () => rej(tx.error); });
}

/** Everything analysed, for a backup file. Games without an analysis are skipped (they can be re-synced). */
export async function exportAll() {
  const db = await open();
  const tx = db.transaction(["games", "analyses", "reviews"]);
  const get = (s) => wrap(tx.objectStore(s).getAll());
  const [games, analyses, reviews] = await Promise.all([get("games"), get("analyses"), get("reviews")]);
  const ids = new Set(analyses.map((a) => a.game_id));
  return { games: games.filter((g) => ids.has(g.id)), analyses, reviews };
}

export async function importAll({ games, analyses, reviews }) {
  const db = await open();
  const tx = db.transaction(["games", "analyses", "reviews"], "readwrite");
  for (const g of games) tx.objectStore("games").put(g);
  for (const a of analyses) tx.objectStore("analyses").put(a);
  for (const r of reviews) tx.objectStore("reviews").put(r);
  await new Promise((res, rej) => { tx.oncomplete = res; tx.onerror = () => rej(tx.error); });
}

/** Ask the browser not to evict saved games when disk space runs low (best effort). */
export async function requestPersistence() {
  try {
    if (navigator.storage?.persist && !(await navigator.storage.persisted())) await navigator.storage.persist();
  } catch { /* not supported */ }
}
