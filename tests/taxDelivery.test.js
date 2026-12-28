// Доставка налоговых событий: что считается принятым, отклонённым и повторяемым,
// и что битые файлы не перезаписываются. Настоящий HTTP и SQLite во временном каталоге.

import { after, before, beforeEach, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import axios from 'axios';

const cwd = process.cwd();
const dir = mkdtempSync(join(tmpdir(), 'tax-delivery-'));
process.chdir(dir);
mkdirSync('data/tax', { recursive: true });
process.env.NTFY_BELL_ONLY = 'true';
process.env.NTFY_TOPIC = 'test';
process.env.TAX_PROJECT = 'demo';
process.env.TAX_HMAC_SECRET = 'secret';
process.env.BINANCE_API_KEY = 'key';
process.env.BINANCE_API_SECRET = 'secret';

const database = await import('../src/core/database.js');
const { drainOutbox } = await import('../src/modules/taxCollector/pusher.js');
const { emitTaxEvent } = await import('../src/modules/taxCollector/outbox.js');
const { appendEntries } = await import('../src/modules/taxCollector/ledger.js');
const binance = await import('../src/modules/taxCollector/binanceClient.js');

let answer;
const seen = [];
const server = createServer((req, res) => {
  seen.push(`${req.method} ${req.url}`);
  req.resume();
  if (req.url === '/login') return res.end('<html>login</html>');
  const { status, body, headers = {} } = answer;
  res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
  return res.end(JSON.stringify(body));
});

before(async () => {
  database.initDB();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  process.env.TAX_MANAGER_URL = `http://127.0.0.1:${server.address().port}`;
});
after(() => {
  server.close();
  process.chdir(cwd);
  rmSync(dir, { recursive: true, force: true });
});
beforeEach(() => {
  database.getRawDb().prepare('DELETE FROM tax_outbox').run();
  seen.length = 0;
});

const outbox = () => database.getRawDb().prepare('SELECT * FROM tax_outbox ORDER BY event_id').all();
const emit = (id = 'E1') => emitTaxEvent({ event_id: id, occurred_at: '2026-05-01T10:00:00Z', kind: 'crypto.cost', amount: 10, currency: 'PLN' });
const entry = (id) => ({ tx_id: id, date: '2026-05-01T10:00:00Z', type: 'COST', fiat_val: 10, fiat_currency: 'PLN', source: 'c2c' });

for (const status of ['ok', 'duplicate']) {
  test(`200 со статусом ${status} — доставлено`, async () => {
    emit();
    answer = { status: 200, body: { status } };
    assert.equal((await drainOutbox()).pushed, 1);
    assert.ok(outbox()[0].pushed_at);
  });
}

test('редирект на логин и чужой 200 не считаются доставкой', async () => {
  emit();
  answer = { status: 302, body: {}, headers: { Location: '/login' } };
  assert.equal((await drainOutbox()).retry, 1);
  assert.deepEqual(seen, ['POST /events']);
  answer = { status: 200, body: { hello: 'proxy' } };
  assert.equal((await drainOutbox()).retry, 1);
  assert.equal(outbox()[0].pushed_at, null);
});

for (const status of [401, 404, 408, 429, 500]) {
  test(`${status} повторяется и доходит со второго раза`, async () => {
    emit();
    answer = { status, body: { error: 'x' } };
    assert.equal((await drainOutbox()).retry, 1);
    answer = { status: 200, body: { status: 'ok' } };
    assert.equal((await drainOutbox()).pushed, 1);
  });
}

test('422 отклоняется: не повторяется, не числится доставленным, приходит алерт', async () => {
  emit();
  const { getNotifications } = await import('../src/core/notifyLog.js');
  const before = getNotifications ? getNotifications().length : null;
  answer = { status: 422, body: { error: 'unknown_kind' } };
  assert.equal((await drainOutbox()).poison, 1);
  assert.equal((await drainOutbox()).total, 0);
  const [row] = outbox();
  assert.equal(row.pushed_at, null);
  assert.ok(row.rejected_at);
  if (before !== null) assert.equal(getNotifications().length, before + 1);
});

test('событие, не попавшее в outbox, выпускается следующим сбором', async () => {
  assert.deepEqual(await appendEntries([entry('L1')]), { added: 1, skipped: 0 });
  database.getRawDb().prepare('DELETE FROM tax_outbox').run();
  assert.deepEqual(await appendEntries([entry('L1')]), { added: 0, skipped: 1 });
  assert.deepEqual(outbox().map((row) => row.event_id), ['L1']);
});

test('битый гроссбух не перезаписывается', async () => {
  const file = 'data/tax/2026_ledger.json';
  writeFileSync(file, '[{"tx_id":"L1"');
  await assert.rejects(appendEntries([entry('L2')]), /unreadable/);
  assert.equal(readFileSync(file, 'utf-8'), '[{"tx_id":"L1"');
});

test('битый архив сделок: history остаётся, файл не тронут', () => {
  const db = database.getRawDb();
  const id = database.savePosition({ coin: 'BTC', side: 'long', size_usd: 10, entry_price: 1, entry_apy: 0, entry_time: 1, mode: 'PRODUCTION', strategy_id: 'adopt' });
  database.closePosition(id, { close_price: 1, realized_pnl: 0, fee_paid: 0, reason: 'test' });
  const file = join('data', 'history_archive.json');
  writeFileSync(file, '[{"id":1');
  assert.throws(() => database.archiveAndClearHistory(), /unreadable/);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM history').get().n, 1);
  assert.equal(readFileSync(file, 'utf-8'), '[{"id":1');
  rmSync(file);
  assert.equal(database.archiveAndClearHistory(), 1);
});

test('Binance: читаются все страницы P2P, а неполное окно Convert делится', async (t) => {
  const trades = Array.from({ length: 5 }, (_, index) => ({ orderId: index, createTime: 1000 + index * 100 }));
  const get = mock.method(axios, 'get', async (address) => {
    const url = new URL(address);
    const query = Object.fromEntries(url.searchParams);
    if (url.pathname.endsWith('listUserOrderHistory')) {
      const size = { 1: 100, 2: 100, 3: 7 }[query.page] ?? 0;
      return { data: { total: 207, data: Array.from({ length: size }, (_, index) => ({ orderNumber: `${query.page}-${index}` })) } };
    }
    const inside = trades.filter((trade) => trade.createTime >= query.startTime && trade.createTime <= query.endTime);
    return { data: { list: inside.slice(0, 2), moreData: inside.length > 2 } };
  });
  t.after(() => get.mock.restore());
  assert.equal((await binance.getC2cHistory(1000, 2000, 'BUY')).length, 207);
  const converted = await binance.getConvertHistory(1000, 2000);
  assert.deepEqual(converted.map((trade) => trade.orderId).sort(), [0, 1, 2, 3, 4]);
});
