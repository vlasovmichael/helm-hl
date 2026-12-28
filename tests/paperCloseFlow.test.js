// Путь закрытия целиком на бумажной бирже: исполнитель, база и счёт настоящие, сеть подменена.
// Настройка до импорта: конфиг читается один раз.

import { after, before, beforeEach, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import axios from 'axios';

const cwd = process.cwd();
const dir = mkdtempSync(join(tmpdir(), 'paper-close-'));
process.chdir(dir);
mkdirSync('data/paper', { recursive: true });
delete process.env.NODE_ENV;
Object.assign(process.env, {
  PAPER_TRADING: 'true',
  PAPER_START_BALANCE: '1000',
  ADOPT_ENABLED: 'true',
  CLOSE_LIMIT_ENABLED: 'false',
  NTFY_BELL_ONLY: 'true',
  NTFY_TOPIC: 'test',
});

const { config } = await import('../src/core/config.js');
const database = await import('../src/core/database.js');
const exchange = await import('../src/modules/exchange.js');
const paper = await import('../src/core/paperExchange.js');
const universe = await import('../src/core/universe.js');
const optOut = await import('../src/modules/adoptOptOut.js');
const { invalidateAccountState } = await import('../src/core/accountState.js');
const { execute } = await import('../src/modules/executor/index.js');
const { fetchExchangePositions } = await import('../src/modules/sync.js');
const { orphanCheck } = await import('../src/app/integrity.js');
const { coverScaleIns } = await import('../src/app/adoptSupervise.js');
const { fireAdoptNtfy } = await import('../src/app/adoptReconcile.js');
const { getNotifications } = await import('../src/core/notifyLog.js');

let mid = 100;
let failing = new Set();
const meta = { universe: [{ name: 'ETH', szDecimals: 3, maxLeverage: 20 }] };

mock.method(axios, 'post', async (_url, body) => {
  if (failing.has(body.type)) throw new Error(`down: ${body.type}`);
  if (body.type === 'allMids') return { data: { ETH: String(mid) }, headers: {} };
  if (body.type === 'l2Book') {
    const level = [{ px: String(mid), sz: '1000', n: 1 }];
    return { data: { levels: [level, level] }, headers: {} };
  }
  if (body.type === 'metaAndAssetCtxs') return { data: [meta, [{ funding: '0' }]], headers: {} };
  if (body.type === 'meta') return { data: meta, headers: {} };
  throw new Error(`unexpected network read: ${body.type}`);
});

const accountFile = () => JSON.parse(readFileSync(join(config.accountDir, 'paper_account.json'), 'utf-8'));
const lastTrade = () => database.getRawDb().prepare('SELECT * FROM history ORDER BY rowid DESC LIMIT 1').get();
const openRow = () => database.getRawDb().prepare("SELECT * FROM positions WHERE status = 'OPEN'").get();

function setMid(value) {
  mid = value;
  invalidateAccountState();
}

async function openTracked(sz, extra = {}) {
  await exchange.openMarket('ETH', true, sz, 0.03);
  database.savePosition({
    coin: 'ETH', side: 'long', size_usd: sz * mid, entry_price: mid, entry_apy: 0,
    entry_time: Date.now(), mode: 'PRODUCTION', strategy_id: 'adopt', ...extra,
  });
  return openRow();
}

before(async () => {
  database.initDB();
  universe.setUniverse(meta.universe);
});
after(() => {
  paper.stopPaperExchange();
  process.chdir(cwd);
  rmSync(dir, { recursive: true, force: true });
});
beforeEach(() => {
  paper.stopPaperExchange();
  rmSync(join(config.accountDir, 'paper_account.json'), { force: true });
  paper.startPaperExchange();
  database.getRawDb().exec('DELETE FROM positions; DELETE FROM history;');
  failing = new Set();
  setMid(100);
});

test('PnL в history равен изменению счёта, даже если часть закрыта раньше', async () => {
  const start = accountFile().cash;
  const row = await openTracked(0.5);
  const { paperClient } = paper;
  await paperClient.custom.marketClose('ETH', 0.4);
  setMid(110);
  const result = await execute({ action: 'CLOSE', reason: 'test', price: 110 }, row);
  assert.equal(result.ok, true);
  const trade = lastTrade();
  assert.ok(Math.abs(trade.realized_pnl - (accountFile().cash - start)) < 1e-9, `${trade.realized_pnl}`);
  assert.ok(trade.realized_pnl < 1);
});

test('два одновременных закрытия дают одно, повтор по старой строке ничего не шлёт', async () => {
  const row = await openTracked(0.5);
  const signal = { action: 'CLOSE', reason: 'test', price: 100 };
  const results = await Promise.all([execute(signal, row), execute(signal, row)]);
  assert.deepEqual(results.map((result) => result.ok).sort(), [false, true]);
  await openTracked(0.3);
  assert.equal((await execute(signal, row)).ok, false);
  assert.equal(accountFile().positions.ETH.szi, 0.3);
});

test('reduce-only ордер не переживает позу и не закрывает следующую', async () => {
  await exchange.openMarket('ETH', true, 0.5, 0.03);
  await exchange.placeLimit({ coin: 'ETH', isBuy: false, sz: 0.5, px: 105, tif: 'Gtc', reduceOnly: true });
  await exchange.placeLimit({ coin: 'ETH', isBuy: true, sz: 0.2, px: 90, reduceOnly: false });
  await paper.paperClient.custom.marketClose('ETH');
  assert.deepEqual(accountFile().orders.map((order) => order.px), [90]);
  await exchange.openMarket('ETH', true, 0.3, 0.03);
  setMid(106);
  assert.deepEqual(await paper.runEngineOnce(), []);
  assert.equal(accountFile().positions.ETH.szi, 0.3);
});

test('сбой запроса поз — ошибка, отметка «без няньки» остаётся', async () => {
  await exchange.openMarket('ETH', true, 0.5, 0.03);
  optOut.markAdoptOff('ETH', Date.now() - 10 * optOut.OPT_OUT_GRACE_MS);
  setMid(100);
  failing.add('allMids');
  await assert.rejects(fetchExchangePositions());
  await orphanCheck();
  assert.equal(optOut.isAdoptOff('ETH'), true);
});

test('алерт няньки доходит до колокольчика без адреса ntfy', async () => {
  const count = getNotifications().length;
  await fireAdoptNtfy('стоп не встал', 'проверка', ['warning'], { urgent: true });
  assert.equal(getNotifications().length, count + 1);
});

test('филл сохранён и разослан, даже если следом упал фандинг', async () => {
  await exchange.openMarket('ETH', true, 0.5, 0.03);
  await exchange.placeTrigger({ coin: 'ETH', isBuy: false, sz: 0.2, px: 95, tpsl: 'sl' });
  // Час фандинга отматывается в файле: перевод часов усыпил бы лимитер запросов.
  paper.stopPaperExchange();
  const saved = accountFile();
  writeFileSync(join(config.accountDir, 'paper_account.json'), JSON.stringify({ ...saved, lastFundingHour: saved.lastFundingHour - 1 }));
  paper.startPaperExchange();
  const received = [];
  const unsubscribe = paper.onPaperFills((fills) => received.push(...fills));
  setMid(94);
  failing.add('metaAndAssetCtxs');
  await assert.rejects(paper.runEngineOnce());
  unsubscribe();
  assert.equal(received.length, 1);
  assert.ok(Math.abs(accountFile().positions.ETH.szi - 0.3) < 1e-9);
});

test('докупка расширяет стоп на весь размер один раз', async () => {
  await exchange.openMarket('ETH', true, 0.5, 0.03);
  const placed = await exchange.placeTrigger({ coin: 'ETH', isBuy: false, sz: 0.5, px: 95, tpsl: 'sl' });
  const oid = placed.response.data.statuses[0].resting.oid;
  database.savePosition({
    coin: 'ETH', side: 'long', size_usd: 50, entry_price: 100, entry_apy: 0, entry_time: Date.now(),
    mode: 'PRODUCTION', strategy_id: 'adopt', sl_price: 95, hunter_sl_oid: oid,
  });
  await coverScaleIns();
  assert.equal(accountFile().orders[0].oid, oid);
  await exchange.openMarket('ETH', true, 0.3, 0.03);
  await coverScaleIns();
  const [stop, ...rest] = accountFile().orders;
  assert.equal(rest.length, 0);
  assert.ok(Math.abs(stop.sz - 0.8) < 1e-9);
  assert.equal(openRow().hunter_sl_oid, stop.oid);
  await coverScaleIns();
  assert.equal(accountFile().orders[0].oid, stop.oid);
});
