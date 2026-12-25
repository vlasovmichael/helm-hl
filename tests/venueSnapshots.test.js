// Выборка снимков площадок: только нужные рынки и те же события, что по всей таблице.
//
// Запуск: npm test

import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const HOUR = 3_600_000;
const SAT = Date.parse("2026-10-03T00:00:00Z");
const cwd = process.cwd();
const dir = mkdtempSync(join(tmpdir(), "venue-"));
let db, fade;

before(async () => {
  mkdirSync(join(dir, "data", "paper"), { recursive: true });
  process.chdir(dir);
  db = await import("../src/core/database.js");
  fade = await import("../tools/weekendFade.mjs");
  db.initDB();
  const start = SAT - 48 * HOUR;
  for (let h = 0; h < 24 * 7; h++) {
    const ts = start + h * HOUR;
    // Монета с площадкой в имени, без неё и рынок вне вселенной.
    for (const [dex, coin] of [["xyz", "xyz:NVDA"], ["xyz", "TSLA"], ["hl", "OTHER"]]) {
      const mid = 100 * (1 + 0.0004 * h);
      db.recordVenueSnapshot({ ts, dex, coin, mid, spread_bp: 2, funding: 0, oi_usd: 1 });
    }
  }
});

after(() => {
  process.chdir(cwd);
  rmSync(dir, { recursive: true, force: true });
});

test("в выборке только рынки вселенной, в обеих записях имени", () => {
  const rows = [...db.iterateVenueSnapshots(0, Object.keys(fade.UNIVERSE))];
  assert.deepEqual([...new Set(rows.map((r) => r.coin))].sort(), ["TSLA", "xyz:NVDA"]);
  assert.equal(rows.length, 2 * 24 * 7);
});

test("события те же, что по полной таблице", () => {
  const now = SAT + 5 * 24 * HOUR;
  const key = (e) => ({ coin: e.coin, weekend: e.weekend, t: e.t, moveBp: e.moveBp, net: fade.eventNet(e, 9) });
  const full = fade.buildEvents(db.getVenueSnapshots(0), now).map(key);
  const picked = fade.buildEvents(db.iterateVenueSnapshots(0, Object.keys(fade.UNIVERSE)), now).map(key);
  assert.equal(full.length, 2);
  assert.deepEqual(picked, full);
});

test("последний снимок — максимум по таблице", () => {
  assert.equal(db.latestVenueSnapshotTs(), SAT + (24 * 5 - 1) * HOUR);
});
