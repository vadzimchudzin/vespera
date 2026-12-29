"use strict";

// The lab's memory on disk. The registry (every rule tried and what happened to it) is written atomically with a
// backup; a damaged file is moved aside, never overwritten. Price history is appended as one JSON line per market, so
// a crash can cost at most the last line.

const fs = require("fs");
const path = require("path");
const readline = require("readline");

function writeAtomic(file, text) {
  const tmp = `${file}.${process.pid}.tmp`;
  const fd = fs.openSync(tmp, "w", 0o600);
  try { fs.writeFileSync(fd, text); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  fs.renameSync(tmp, file);
}

class LabStore {
  constructor(root, { now = () => Date.now() } = {}) {
    this.root = root;
    this.now = now;
    this.registryFile = path.join(root, "registry.json");
    this.historyFile = path.join(root, "history.jsonl");
    this.tradesFile = path.join(root, "trades.jsonl");
    this.lockFile = path.join(root, "lock");
  }

  ensure() { fs.mkdirSync(this.root, { recursive: true, mode: 0o700 }); }

  // One lab per folder: a second process (the app next to `npm run lab`) must not interleave writes.
  lock() {
    this.ensure();
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        fs.writeFileSync(this.lockFile, String(process.pid), { flag: "wx" });
        return true;
      } catch (error) {
        if (error.code !== "EEXIST") throw error;
        const pid = Number(fs.readFileSync(this.lockFile, "utf8"));
        if (pid === process.pid) return true;
        try { if (pid > 0) { process.kill(pid, 0); return false; } } catch (e) { if (e.code === "EPERM") return false; }
        fs.rmSync(this.lockFile, { force: true });   // left by a process that is gone
      }
    }
    return false;
  }

  unlock() {
    try { if (Number(fs.readFileSync(this.lockFile, "utf8")) === process.pid) fs.rmSync(this.lockFile); } catch { /* nothing to release */ }
  }

  // { data, recovered }: data is null for a new lab.
  load(valid) {
    let recovered = null;
    for (const file of [this.registryFile, `${this.registryFile}.bak`]) {
      let text;
      try { text = fs.readFileSync(file, "utf8"); } catch (error) { if (error.code === "ENOENT") continue; throw error; }
      try {
        const data = JSON.parse(text);
        if (valid(data)) return { data, recovered };
      } catch { /* damaged: set aside below */ }
      fs.renameSync(file, `${file}.corrupt-${this.now()}`);
      recovered = "registry_damaged";
    }
    return { data: null, recovered };
  }

  save(data) {
    this.ensure();
    try { fs.copyFileSync(this.registryFile, `${this.registryFile}.bak`); } catch (error) { if (error.code !== "ENOENT") throw error; }
    writeAtomic(this.registryFile, JSON.stringify(data));
  }

  async readHistory() {
    const rows = new Map();
    let stream;
    try { fs.accessSync(this.historyFile); stream = fs.createReadStream(this.historyFile, "utf8"); } catch { return rows; }
    for await (const line of readline.createInterface({ input: stream, crlfDelay: Infinity })) {
      try {
        const row = JSON.parse(line);
        if (row && row.id && Array.isArray(row.points)) rows.set(row.id, row);
      } catch { /* a line cut off by a crash */ }
    }
    return rows;
  }

  appendHistory(rows) {
    if (!rows.length) return;
    this.ensure();
    fs.appendFileSync(this.historyFile, `\n${rows.map((r) => JSON.stringify(r)).join("\n")}\n`, { mode: 0o600 });
  }

  rewriteHistory(rows) {
    writeAtomic(this.historyFile, `${rows.map((r) => JSON.stringify(r)).join("\n")}\n`);
  }

  trade(row) {
    this.ensure();
    try {
      if (fs.statSync(this.tradesFile).size > 8 * 1024 * 1024) fs.renameSync(this.tradesFile, `${this.tradesFile}.1`);
    } catch (error) { if (error.code !== "ENOENT") throw error; }
    fs.appendFileSync(this.tradesFile, `${JSON.stringify(row)}\n`, { mode: 0o600 });
  }
}

module.exports = { LabStore };
