// A pool of single-threaded Stockfish WASM workers. Positions of a game are independent,
// so N single-threaded engines beat one N-threaded engine, and single-threaded builds need
// no cross-origin isolation headers.

const ENGINE_URL = new URL("../vendor/stockfish/stockfish-19-lite-single.js", import.meta.url);
export const ENGINE_NAME = "Stockfish 19 (lite, WASM)";

class Engine {
  constructor() {
    this.worker = new Worker(ENGINE_URL);
    this.listeners = new Set();
    this.worker.onmessage = (e) => {
      const line = typeof e.data === "string" ? e.data : String(e.data);
      for (const l of [...this.listeners]) l(line);
    };
    this.worker.onerror = (e) => { this.failed = e.message || "engine failed to load"; };
  }

  send(cmd) { this.worker.postMessage(cmd); }

  waitFor(prefix, onLine) {
    return new Promise((resolve) => {
      const l = (line) => {
        if (onLine) onLine(line);
        if (line.startsWith(prefix)) { this.listeners.delete(l); resolve(line); }
      };
      this.listeners.add(l);
    });
  }

  async init() {
    const ok = this.waitFor("uciok");
    this.send("uci");
    await ok;
    this.send("setoption name Hash value 16");
    const ready = this.waitFor("readyok");
    this.send("isready");
    await ready;
  }

  /** Returns { score: {cp}|{mate} from the side to move, pv: [uci...], depth } */
  async analyse(fen, depth, searchmoves) {
    let last = null;
    const done = this.waitFor("bestmove", (line) => {
      if (!line.startsWith("info ") || !line.includes(" pv ")) return;
      if (line.includes(" lowerbound") || line.includes(" upperbound")) return;
      const mpv = / multipv (\d+)/.exec(line);
      if (mpv && mpv[1] !== "1") return;
      last = line;
    });
    this.send("ucinewgame");
    this.send(`position fen ${fen}`);
    this.send(`go depth ${depth}${searchmoves?.length ? " searchmoves " + searchmoves.join(" ") : ""}`);
    await done;
    if (!last) return { score: { cp: 0 }, pv: [], depth: 0 };
    const d = /\bdepth (\d+)/.exec(last);
    const cp = /\bscore cp (-?\d+)/.exec(last);
    const mate = /\bscore mate (-?\d+)/.exec(last);
    const pv = / pv (.+)$/.exec(last);
    return {
      score: mate ? { mate: +mate[1] } : { cp: cp ? +cp[1] : 0 },
      pv: pv ? pv[1].trim().split(/\s+/) : [],
      depth: d ? +d[1] : 0,
    };
  }

  terminate() { this.worker.terminate(); }
}

export class EnginePool {
  constructor(size) {
    const cores = navigator.hardwareConcurrency || 4;
    this.size = size || Math.max(1, Math.min(12, cores - 1));
    this.name = ENGINE_NAME;
    this.loaded = 0; // engines that finished downloading/compiling, for the loading UI
    this.idle = [];
    this.waiters = [];
    this.ready = this._start();
  }

  async _start() {
    const engines = Array.from({ length: this.size }, () => new Engine());
    await Promise.all(engines.map((e) => e.init().then(() => { this.loaded++; })));
    this.idle.push(...engines);
  }

  async _acquire() {
    await this.ready;
    if (this.idle.length) return this.idle.pop();
    return new Promise((res) => this.waiters.push(res));
  }

  _release(e) {
    const w = this.waiters.shift();
    if (w) w(e); else this.idle.push(e);
  }

  async analyse(fen, depth, searchmoves) {
    const e = await this._acquire();
    try { return await e.analyse(fen, depth, searchmoves); }
    finally { this._release(e); }
  }
}
