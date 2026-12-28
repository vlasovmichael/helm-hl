// ─────────────────────────────────────────────────
//  Ledger — годовой PIT-38 гроссбух
// ─────────────────────────────────────────────────
// Хранит налоговые записи в data/tax/<year>_ledger.json.
// Дедупликация по tx_id — повторный запуск крона безопасен.

import { readFile, writeFile, mkdir, rename } from 'fs/promises';
import { join } from 'path';
import { logger } from '../../core/logger.js';
import { emitTaxEvent } from './outbox.js';

const TAX_DIR = 'data/tax';

function ledgerPath(year) {
  return join(TAX_DIR, `${year}_ledger.json`);
}

/**
 * Загружает гроссбух за год. Файла нет — пустой массив, файл не читается — ошибка:
 * пустой список перезаписал бы год одними новыми записями.
 */
export async function loadLedger(year) {
  try {
    const raw = await readFile(ledgerPath(year), 'utf-8');
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) throw new Error('not an array');
    return parsed;
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    throw new Error(`[Ledger] ${year} unreadable, not overwriting: ${err.message}`, { cause: err });
  }
}

/**
 * Атомарная запись (через .tmp + rename).
 */
async function persistLedger(year, entries) {
  await mkdir(TAX_DIR, { recursive: true });
  const finalPath = ledgerPath(year);
  const tmpPath = `${finalPath}.${process.pid}.tmp`;
  await writeFile(tmpPath, JSON.stringify(entries, null, 2), 'utf-8');
  await rename(tmpPath, finalPath);
}

/**
 * Группирует записи по году (Europe/Warsaw — налоговый календарь).
 */
function groupByYear(entries) {
  const groups = new Map();
  for (const e of entries) {
    const year = new Intl.DateTimeFormat('sv-SE', {
      timeZone: 'Europe/Warsaw',
      year: 'numeric',
    }).format(new Date(e.date));
    if (!groups.has(year)) groups.set(year, []);
    groups.get(year).push(e);
  }
  return groups;
}

/**
 * Добавляет новые записи в гроссбух. Дубликаты по tx_id игнорируются.
 * Возвращает { added, skipped } — счётчики.
 *
 * @param {Array<Object>} newEntries — нормализованные записи (после classifier + nbp)
 */
export async function appendEntries(newEntries) {
  if (!Array.isArray(newEntries) || newEntries.length === 0) {
    return { added: 0, skipped: 0 };
  }

  // Группируем по году, чтобы открыть каждый файл только раз
  const byYear = groupByYear(newEntries);

  let totalAdded = 0;
  let totalSkipped = 0;

  for (const [year, candidates] of byYear) {
    const existing = await loadLedger(year);
    const known = new Map(existing.map((e) => [e.tx_id, e]));

    const fresh = [];
    const seen = new Set();
    for (const c of candidates) {
      seen.add(c.tx_id);
      if (known.has(c.tx_id)) {
        totalSkipped++;
      } else {
        fresh.push(c);
        known.set(c.tx_id, c);
      }
    }

    if (fresh.length > 0) {
      const merged = [...existing, ...fresh].sort(
        (a, b) => new Date(a.date) - new Date(b.date),
      );
      await persistLedger(year, merged);
      totalAdded += fresh.length;
      logger.info(`[Ledger] ${year}: +${fresh.length} new entries (${merged.length} total)`);
    } else {
      logger.debug(`[Ledger] ${year}: no new entries`);
    }

    // И для уже известных: вставка идемпотентна и догоняет событие, не попавшее в outbox.
    for (const id of seen) emitLedgerEntry(known.get(id));
  }

  return { added: totalAdded, skipped: totalSkipped };
}

function emitLedgerEntry(entry) {
  try {
    emitTaxEvent({
      event_id:     entry.tx_id,
      occurred_at:  entry.date,
      kind:         entry.type === 'COST' ? 'crypto.cost' : 'crypto.revenue',
      amount:       entry.fiat_val,
      currency:     entry.fiat_currency,
      counterparty: counterpartyOf(entry.source),
      raw:          entry,
    });
  } catch (err) {
    logger.warn(`[Ledger] tax_outbox emit failed for ${entry.tx_id}: ${err.message}`);
  }
}

/**
 * Агрегаты для года: суммы COST/REVENUE/profit в PLN.
 *
 * @param {number|string} year
 * @returns {Promise<{ year, totalCostsPLN, totalRevenuePLN, netProfitPLN, count }>}
 */
export async function getYearSummary(year) {
  const entries = await loadLedger(year);

  let totalCostsPLN   = 0;
  let totalRevenuePLN = 0;

  for (const e of entries) {
    const pln = parseFloat(e.pln_total);
    if (!isFinite(pln)) continue;
    // Старые записи fiat_orders (банковские переводы) могут быть в ledger
    // от предыдущих версий — игнорируем их в агрегате (они не налоговое событие).
    if (e.source === 'fiat_orders') continue;
    if (e.type === 'COST')         totalCostsPLN   += pln;
    else if (e.type === 'REVENUE') totalRevenuePLN += pln;
  }

  return {
    year:            String(year),
    totalCostsPLN:   round2(totalCostsPLN),
    totalRevenuePLN: round2(totalRevenuePLN),
    netProfitPLN:    round2(totalRevenuePLN - totalCostsPLN),
    count:           entries.length,
  };
}

function round2(n) {
  return Math.round(n * 100) / 100;
}

// Контрагент для tax_outbox. Был захардкожен 'Binance' — с приходом Kraken
// это стало враньём в бухгалтерской выгрузке, а поправить постфактум
// нечем: в outbox уходит только имя, без ссылки на источник.
function counterpartyOf(source) {
  if (typeof source === 'string' && source.startsWith('kraken')) return 'Kraken';
  return 'Binance';
}
