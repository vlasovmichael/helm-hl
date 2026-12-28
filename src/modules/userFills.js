// ─────────────────────────────────────────────────
//  userFills — Hyperliquid fills source of truth
// ─────────────────────────────────────────────────
// Обёртка над POST /info { type: userFillsByTime } с in-memory кешем.
// Используется:
//   1. Cause detection при external close (production.js, integrity.js) — matched
//      oid против hunter_sl_oid/hunter_tp_oid даёт точный ответ TP/SL/прочее.
//   2. Реконструкция ручных трейдов для дашборда (server.js: pnl-summary, activity,
//      trade-markers) — fills, которые НЕ покрыты bot DB positions, складываются
//      в "manual trades".
//
// Контракт fill (HL):
//   { coin, px, sz, side: 'A'|'B', time, dir, closedPnl, hash, oid, crossed,
//     fee, tid, liquidation?, feeToken, startPosition }
//   side 'A' = ask (sell), 'B' = bid (buy)
//   dir: "Open Long" | "Open Short" | "Close Long" | "Close Short" | "Long > Short" | ...
//   closedPnl: realized PnL для этого fill (строка с float)

import { getBotOidKind } from '../core/database.js';
import { logger } from '../core/logger.js';
import { config } from '../core/config.js';
import { hlInfo, HL_PRIORITY } from '../core/hlClient.js';

const CACHE_TTL_MS = 30_000;  // 30с: fills меняются редко, без смысла спамить API
const MAX_LOOKBACK_MS = 60 * 24 * 3_600_000;  // 60d — покрывает 30d period с запасом

// HL отдаёт не больше 2000 fills за запрос (старые первыми) — дальше нужна
// пагинация по времени. 20 страниц = 40k fills, потолок с большим запасом.
const PAGE_LIMIT = 2000;
const MAX_PAGES = 20;

// Fail-fast: userFills делит общий HL-пул с торговым путём. Держать слот 10с на
// сломанном эндпоинте — дорого; 5с достаточно на здоровый ответ, а на 500/зависании
// освобождает слот вдвое быстрее. Резерв HIGH в hlClient дополнительно страхует.
const FETCH_TIMEOUT_MS = parseInt(process.env.HL_USERFILLS_TIMEOUT_MS || '5000', 10);

// Circuit breaker: HL-эндпоинт fills периодически отваливается (500 через ~10с)
// независимо от нашего кода. После порога подряд ошибок перестаём бить HL на
// кулдаун и отдаём stale-кэш — чтобы не жечь слоты и ретраи вхолостую во время
// его аутэйджа. Открывается тихо (кэш и так возвращался при ошибке).
const BREAKER_THRESHOLD    = parseInt(process.env.HL_USERFILLS_BREAKER_FAILS || '3', 10);
const BREAKER_COOLDOWN_MS  = parseInt(process.env.HL_USERFILLS_BREAKER_COOLDOWN_MS || '60000', 10);

const INDEXER_LAG_MS = 60_000;

let cache = { ts: 0, startTime: 0, fills: [] };
let consecutiveFails = 0;
let breakerOpenUntil = 0;

/**
 * @param {number} startTime — unix ms. Если 0/undefined — последние 60d.
 * @param {{force?: boolean}} [opts] — force:true обходит 30с-кэш (нужно когда
 *   ждём только что появившийся close-fill: индексатор HL лагает на 10-30с, и
 *   stale-кэш заставлял integrity писать мусорный equity-diff PnL вместо реального).
 * @returns {Promise<Array>} массив fills (newest last по time)
 */
export async function fetchUserFills(startTime = 0, { force = false } = {}) {
  if (!config.isProduction) return [];

  const now = Date.now();
  const effectiveStart = startTime > 0 ? startTime : now - MAX_LOOKBACK_MS;

  // Кеш валиден если: TTL не истёк И запрашиваемое окно не шире кешированного.
  if (
    !force &&
    now - cache.ts < CACHE_TTL_MS &&
    cache.fills.length >= 0 &&
    cache.startTime <= effectiveStart
  ) {
    return cache.fills.filter((f) => f.time >= effectiveStart);
  }

  // Предохранитель открыт → HL-fills сейчас в аутэйдже: не бьём API (не жжём
  // слоты/ретраи), отдаём stale-кэш. force не обходит — при 500 свежих данных
  // всё равно нет, а слот нужен торговому пути.
  if (now < breakerOpenUntil) {
    return cache.fills.filter((f) => f.time >= effectiveStart);
  }

  try {
    // 🚨 userFillsByTime отдаёт максимум PAGE_LIMIT fills, СТАРЫЕ первыми: на
    // широком окне ответ обрывается на середине истории и свежие месяцы просто
    // не доезжают. Дочитываем страницами от времени последнего fill'а.
    const page = [];
    let cursor = effectiveStart;
    for (let i = 0; i < MAX_PAGES; i++) {
      const data = await hlInfo(
        {
          type: 'userFillsByTime',
          user: config.wallet.address,
          startTime: cursor,
        },
        // HIGH: fills — источник правды по PnL и матчингу adopt-ног, а не
        // косметика. На NORMAL его отшивал весовой дедлайн, причём
        // отвал ещё и капал в предохранитель — прямой путь к слепоте.
        { label: 'userFills', timeoutMs: FETCH_TIMEOUT_MS, priority: HL_PRIORITY.HIGH },
      );

      if (!Array.isArray(data)) {
        logger.debug(`[userFills] unexpected response shape: ${typeof data}`);
        return cache.fills.filter((f) => f.time >= effectiveStart);
      }

      page.push(...data);
      if (data.length < PAGE_LIMIT) break;

      const nextCursor = Number(data[data.length - 1]?.time);
      if (!Number.isFinite(nextCursor) || nextCursor < cursor) break;
      cursor = nextCursor;  // не +1: fills с одинаковым ts отсеет дедуп по tid
      if (i === MAX_PAGES - 1) {
        logger.warn(`[userFills] достигнут потолок ${MAX_PAGES} страниц — история обрезана`);
      }
    }

    consecutiveFails = 0;
    const seen = new Set();
    const normalized = page.map(normalizeFill).filter((f) => {
      if (!f) return false;
      const key = f.tid ?? `${f.hash}:${f.oid}:${f.time}:${f.sz}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    // Узкий запрос дополняет широкий кэш, если окна перекрываются с запасом на лаг индексатора.
    const extendsCache = cache.startTime > 0 && cache.startTime < effectiveStart
      && effectiveStart <= cache.ts - INDEXER_LAG_MS;
    cache = extendsCache
      ? { ts: now, startTime: cache.startTime, fills: [...cache.fills.filter((f) => f.time < effectiveStart), ...normalized] }
      : { ts: now, startTime: effectiveStart, fills: normalized };
    return normalized;
  } catch (err) {
    // Отвал по весовому бюджету — не аутэйдж HL, а наше собственное решение
    // отшить запрос. В счётчик предохранителя он капать не должен.
    if (err.isWeightTimeout) {
      logger.debug(`[userFills] отшит по весовому бюджету: ${err.message} — отдаю кэш`);
      return cache.fills.filter((f) => f.time >= effectiveStart);
    }
    consecutiveFails++;
    if (consecutiveFails >= BREAKER_THRESHOLD && breakerOpenUntil <= now) {
      breakerOpenUntil = now + BREAKER_COOLDOWN_MS;
      logger.warn(
        `[userFills] circuit breaker OPEN: ${consecutiveFails} подряд ошибок ` +
        `(${err.message}) — пауза ${Math.round(BREAKER_COOLDOWN_MS / 1000)}с, отдаём stale-кэш`,
      );
    } else {
      logger.debug(`[userFills] fetch failed (${consecutiveFails}): ${err.message}`);
    }
    return cache.fills.filter((f) => f.time >= effectiveStart);
  }
}

function normalizeFill(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const time = Number(raw.time);
  if (!Number.isFinite(time)) return null;
  return {
    coin:          String(raw.coin || '').replace(/^@/, ''),
    px:            parseFloat(raw.px),
    sz:            parseFloat(raw.sz),
    side:          raw.side,  // 'A' sell / 'B' buy
    time,
    dir:           String(raw.dir || ''),
    closedPnl:     parseFloat(raw.closedPnl ?? '0'),
    fee:           parseFloat(raw.fee ?? '0'),
    feeToken:      raw.feeToken,
    oid:           raw.oid != null ? Number(raw.oid) : null,
    tid:           raw.tid != null ? Number(raw.tid) : null,
    hash:          raw.hash,
    startPosition: parseFloat(raw.startPosition ?? '0'),
    liquidation:   raw.liquidation || null,
    crossed:       Boolean(raw.crossed),
  };
}

/**
 * Определяет причину закрытия позиции по fills.
 * @param {Object} position — row из positions table
 * @param {Array}  fills    — отфильтрованные fills (по coin), отсортированные по time asc
 * @returns {{ reason: string, pnl: number|null, fee: number, closePx: number|null, closedAt: number|null }}
 *   reason ∈ 'tp_trigger' | 'sl_trigger' | 'liquidation' | 'manual_close' | 'external_unknown'
 *   pnl = price PnL ДО комиссий (Σ closedPnl); fee = Σ комиссий close-fills; net = pnl − fee.
 */
/** Ликвидировали нас, а не контрагента, чью маркет-заливку поймала наша лимитка. */
function isOwnLiquidation(liq) {
  const victim = String(liq?.liquidatedUser || '').toLowerCase();
  const me = String(config.wallet?.address || '').toLowerCase();
  // Без адреса (тесты, paper) — старое поведение: считаем ликвидацию своей.
  if (!victim || !me) return true;
  return victim === me;
}

export function classifyClose(position, fills) {
  const result = { reason: 'external_unknown', pnl: null, fee: 0, closePx: null, closedAt: null };
  if (!Array.isArray(fills) || fills.length === 0) return result;

  // Берём fills ПОСЛЕ entry_time и проверяем их dir на "Close".
  const candidates = fills.filter(
    (f) => f.time >= position.entry_time && f.dir.startsWith('Close '),
  );
  if (candidates.length === 0) return result;

  // Closing fills могут быть split на несколько partial — берём все подряд до
  // нулевой накопленной позиции. Для cause detection достаточно первого.
  const first = candidates[0];

  // 1. Liquidation: объект liquidation на филле описывает ЛИКВИДИРУЕМОГО, и он
  // приезжает и когда ликвидировали контрагента — нашу лимитку залил его
  // маркет-ордер. 🚨 Сверять liquidatedUser с нашим адресом: без этого взятая
  // цель читается как ликвидация.
  if (first.liquidation && isOwnLiquidation(first.liquidation)) {
    result.reason = 'liquidation';
  }
  // 2. SL/TP trigger: oid совпадает с сохранённым в DB.
  else if (position.hunter_sl_oid && first.oid === position.hunter_sl_oid) {
    result.reason = 'sl_trigger';
  } else if (position.hunter_tp_oid && first.oid === position.hunter_tp_oid) {
    result.reason = 'tp_trigger';
  } else {
    // 3. Ступени TP-сетки: целей может быть несколько, а в positions хранится
    // ровно один hunter_tp_oid. Роль такого oid'а знает bot_oid_log — без этой
    // проверки выход по ступени читался бы как «закрыл руками» и портил бы и
    // леджер, и разбор выходов.
    const kind = getBotOidKind(first.oid);
    if (kind === 'tp_trigger' || kind === 'sl_trigger') {
      result.reason = kind;
    } else {
      // 4. Иначе — manual или внешний market close через UI.
      result.reason = 'manual_close';
    }
  }

  // Aggregate PnL/fee/price/closedAt по всем closing fills вплоть до нулевой
  // позиции. closedPnl = price PnL ДО комиссий; fee аккумулируем отдельно, чтобы
  // вызывающий мог посчитать net = pnl − fee (контракт DB realized_pnl = net).
  let totalSz = 0, weightedPx = 0, totalPnl = 0, totalFee = 0, lastTime = 0;
  for (const f of candidates) {
    const absSz = Math.abs(f.sz);
    totalSz   += absSz;
    weightedPx += absSz * f.px;
    totalPnl  += f.closedPnl;
    totalFee  += f.fee;
    if (f.time > lastTime) lastTime = f.time;
    // Эвристика остановки: после первого close-fill startPosition должен дойти
    // до 0. Не идеально для re-opens, но для одиночного close работает.
    // Без startPosition tracking просто агрегируем все Close-* после entry_time.
  }
  result.pnl      = totalPnl;
  result.fee      = totalFee;
  result.closePx  = totalSz > 0 ? weightedPx / totalSz : null;
  result.closedAt = lastTime || null;
  return result;
}

/**
 * Реконструирует ВСЕ round-trip сделки из fills, помечая каждую source'ом:
 *   - 'bot'     — открывающий fill принадлежит боту (oid в bot_oid_log / time-window).
 *   - 'adopted' — вход мой (ручной), но выход закрыл бот (adopt-нянька) ЛИБО
 *                 entry точно матчит bot-history (усыновление).
 *   - 'manual'  — и вход, и выход мои.
 *
 * 🚨 ЕДИНЫЙ источник правды для дашборда (Activity/Insights) и Ledger. Вторая
 * копия этой логики неизбежно отстаёт и начинает терять деньги.
 *
 * Группировка: позиция на бирже = знаковая сумма ВСЕХ fills (бот + ручные),
 * заякоренная startPosition первого fill (ловит позы, открытые до 60d-окна HL).
 * Когда net возвращается в ~0 — нога завершена. pnl = Σ closedPnl (price PnL ДО
 * комиссий, как DB realized_pnl), fee — отдельно; net money = pnl − fee.
 *
 * @param {Array} fills    — все fills (любой порядок; сортируется внутри).
 * @param {Array} botTrades — bot trades (history rows) + open bot позиция.
 *                           Каждый: { coin, entry_time, closed_at|null, status? }.
 * @param {Set}   [botOidSet] — oid'ы бот-ордеров (bot_oid_log).
 * @returns {Array<{ coin, side:'long'|'short', source:'bot'|'adopted'|'manual',
 *                   entryTime, closeTime|null, entryPrice, closePrice|null,
 *                   sizeUsd, pnl, fee, status:'open'|'closed' }>}
 */
export function reconstructRoundTrips(fills, botTrades, botOidSet = null) {
  if (!Array.isArray(fills) || fills.length === 0) return [];
  const botByCoin = new Map();
  for (const bt of botTrades || []) {
    if (!bt?.coin) continue;
    const c = bt.coin.toUpperCase();
    if (!botByCoin.has(c)) botByCoin.set(c, []);
    botByCoin.get(c).push({
      entry: bt.entry_time,
      close: bt.closed_at || (bt.status === 'OPEN' ? Number.POSITIVE_INFINITY : bt.entry_time),
      // Реальное время закрытия ноги (или null для открытых/без даты) —
      // надёжный ключ матча adopted (см. isBotRecordedClose).
      closedAt: Number.isFinite(bt.closed_at) ? bt.closed_at : null,
    });
  }

  // OID-based фильтр: новые bot fills имеют oid в bot_oid_log →
  // фильтруются точно. Без legacy time-based window'а: bot.entry_time лагает
  // относительно фактического fill.time (PURR incident — 518ms skew).
  const useOidFilter = botOidSet instanceof Set && botOidSet.size > 0;

  const GRACE_MS = 60_000;
  // Fallback для старых записей (до OID-логирования): time-based с extended
  // leading grace, чтобы compensate skew. Применяется ТОЛЬКО когда нет oid в
  // bot_oid_log (старые fills/trades до фикса).
  const LEADING_GRACE_MS = 10_000;

  function inBotWindow(coin, ts) {
    const ranges = botByCoin.get(coin.toUpperCase()) || [];
    return ranges.some((r) => ts >= (r.entry - LEADING_GRACE_MS) && ts <= r.close + GRACE_MS);
  }

  // Дедуп adopt-позиций: усыновлённая поза открыта вручную, но бот хранит её в
  // history с entry_time = временем того же ручного open-fill. Точный матч по
  // entry (±ENTRY_MATCH_MS, а НЕ 60с-grace) → 'adopted': быстрый ручной re-open
  // сразу после bot-close той же монеты иначе глотался бы грейсом (XPL 35с,

  const ENTRY_MATCH_MS = 3000;
  function isBotOwnedEntry(coin, entryTime) {
    const ranges = botByCoin.get(coin.toUpperCase()) || [];
    return ranges.some((r) => Math.abs(r.entry - entryTime) <= ENTRY_MATCH_MS);
  }

  // Матч adopted по ВРЕМЕНИ ЗАКРЫТИЯ. 🚨 Матчить по входу нельзя: entry_time
  // усыновлённой позы бэкфилится с лагом, и выход adopted-позы уезжает в
  // 'manual', задваиваясь в лентах. closed_at для adopt/external — реальное
  // время ноги из тех же fills, значит совпадает с lastCloseTime round-trip'а.
  const CLOSE_MATCH_MS = 5000;
  function isBotRecordedClose(coin, closeTime) {
    if (!Number.isFinite(closeTime)) return false;
    const ranges = botByCoin.get(coin.toUpperCase()) || [];
    return ranges.some(
      (r) => r.closedAt != null && Math.abs(r.closedAt - closeTime) <= CLOSE_MATCH_MS,
    );
  }

  function isBotFill(f) {
    // OID присутствует и фильтр активен → oid решает ОДНОЗНАЧНО (и для bot,
    // и для НЕ-bot fills). Time-fallback ТОЛЬКО для fills без oid (legacy):
    // иначе ручной re-open в течение GRACE_MS после бот-закрытия той же монеты
    // ошибочно глотался как «ботовский» → adopt не видел вход → поза без стопа.
    if (useOidFilter && f.oid != null) {
      return botOidSet.has(Number(f.oid));
    }
    return inBotWindow(f.coin, f.time);
  }

  // Группируем ВСЕ fills по coin (бот + ручные). Позиция на бирже = знаковая
  // сумма всех fills, поэтому бот-закрытие усыновлённой позы обнуляет net и
  // схлопывает ногу — фантомных «висящих» ног не остаётся.
  const byCoin = new Map();
  for (const f of fills) {
    if (!f.coin) continue;
    if (!byCoin.has(f.coin)) byCoin.set(f.coin, []);
    byCoin.get(f.coin).push(f);
  }

  function classify(cur) {
    if (cur.openIsBot) return 'bot';
    if (
      cur.closeIsBot ||
      isBotOwnedEntry(cur.coin, cur.entryTime) ||
      isBotRecordedClose(cur.coin, cur.lastCloseTime)
    )
      return 'adopted';
    return 'manual';
  }
  function emit(out, cur, closed) {
    const entryPrice = cur.entryPxDen > 0 ? cur.entryPxNum / cur.entryPxDen : 0;
    out.push({
      coin: cur.coin, side: cur.side, source: classify(cur),
      entryTime: cur.entryTime, closeTime: closed ? (cur.lastCloseTime ?? null) : null,
      entryPrice, closePrice: closed ? (cur.lastClosePx ?? null) : null,
      sizeUsd: entryPrice * cur.entryPxDen,
      pnl: cur.pnl, fee: cur.fee,
      status: closed ? 'closed' : 'open',
    });
  }

  const trades = [];
  const EPS = 1e-9;
  for (const [coin, list] of byCoin) {
    list.sort((a, b) => a.time - b.time);
    let cur = null;
    // Якорь: позиция на бирже ДО первого fill в окне (ловит позы, открытые до
    // 60d-окна HL — иначе их закрывающие fills теряли бы closedPnl).
    const sp0 = Number(list[0]?.startPosition);
    let net = Number.isFinite(sp0) ? sp0 : 0;

    for (const f of list) {
      const sz     = Math.abs(Number(f.sz) || 0);
      const isOpen = f.dir.startsWith('Open ');
      const isClose = f.dir.startsWith('Close ');
      if (!isOpen && !isClose) continue;     // флип-диры ("Long > Short") — пропуск
      const isLong = f.dir.includes('Long');
      const bot    = isBotFill(f);
      net += isOpen === isLong ? sz : -sz;   // long-open/short-close → +; иначе −

      if (isOpen) {
        if (!cur) {
          cur = { coin, side: isLong ? 'long' : 'short', entryTime: f.time,
                  entryPxNum: f.px * sz, entryPxDen: sz, pnl: 0, fee: f.fee,
                  openIsBot: bot, closeIsBot: false, status: 'open' };
        } else {
          cur.entryPxNum += f.px * sz; cur.entryPxDen += sz; cur.fee += f.fee;
          if (bot) cur.openIsBot = true;
        }
      } else {
        // Закрытие. Поза могла быть открыта до окна (cur=null) — заводим ногу с
        // неизвестным входом, чтобы не потерять closedPnl.
        if (!cur) {
          cur = { coin, side: isLong ? 'long' : 'short', entryTime: f.time,
                  entryPxNum: 0, entryPxDen: 0, pnl: 0, fee: 0,
                  openIsBot: false, closeIsBot: false, status: 'closed' };
        }
        cur.pnl += f.closedPnl; cur.fee += f.fee;
        cur.lastClosePx = f.px; cur.lastCloseTime = f.time;
        if (bot) cur.closeIsBot = true;
      }

      if (Math.abs(net) < EPS && cur) {
        emit(trades, cur, true);
        cur = null;
      }
    }

    if (cur) emit(trades, cur, false);
  }

  trades.sort((a, b) => (a.closeTime || a.entryTime) - (b.closeTime || b.entryTime));
  return trades;
}

/**
 * Находит ОДНУ закрытую round-trip-ногу из fills, соответствующую DB-позиции
 * (та же монета + сторона + ближайшее время входа). Нужно при external-close,
 * чтобы записать РЕАЛЬНУЮ ногу, а не сумму всех fills с момента входа: при флипе
 * (short→long той же монеты) classifyClose складывал обе ноги в одну цифру, и
 * минусовая нога пропадала из history.
 * @param {Object} position — row из positions (coin, side, entry_time)
 * @param {Array}  fills    — fills (любой порядок; группировка внутри)
 * @returns {{ pnl:number, fee:number, closePx:number|null, closedAt:number|null,
 *             entryPrice:number, side:string }|null}
 */
export function findRoundTripForPosition(position, fills) {
  if (!position?.coin || !Array.isArray(fills) || fills.length === 0) return null;
  const wantCoin = String(position.coin).toUpperCase();
  const wantSide = (position.side || 'short').toLowerCase();
  const legs = reconstructRoundTrips(fills, [], null).filter(
    (t) =>
      t.status === 'closed' &&
      String(t.coin).toUpperCase() === wantCoin &&
      t.side === wantSide,
  );
  if (legs.length === 0) return null;

  // Дизамбигуация ноги. 🚨 entry_time усыновлённой позы НЕнадёжен: бэкфилится
  // с лагом, а при флипе или повторном заходе якорится к времени закрытия
  // ПРЕДЫДУЩЕЙ ноги — две позы получают один entry_time, и одна из них
  // теряется. entry_price из DB точный → матчим по ЦЕНЕ входа; entry_time лишь
  // тай-брейк и единственный ключ для поз, открытых до 60d-окна HL.
  const wantPx = Number(position.entry_price);
  const PX_TOL = 0.005; // 0.5% — покрывает slippage DB entry_price vs avg fill-px
  let best = null;
  if (wantPx > 0) {
    let bestPxDelta = Infinity;
    for (const leg of legs) {
      if (!(leg.entryPrice > 0)) continue;
      const d = Math.abs(leg.entryPrice - wantPx) / wantPx;
      if (d <= PX_TOL && d < bestPxDelta) { bestPxDelta = d; best = leg; }
    }
  }
  // Фолбэк по времени — ТОЛЬКО когда цену матчить нечем (поза/ноги до окна HL).
  // Если цена известна, а совпадений по цене нет → реальная нога ещё не
  // проиндексирована (лаг fills) → возвращаем null, чтобы integrity сделал defer,
  // а не записал чужую ногу.
  if (!best) {
    const anyPriced = legs.some((l) => l.entryPrice > 0);
    if (!(wantPx > 0) || !anyPriced) {
      let bestDelta = Infinity;
      for (const leg of legs) {
        const delta = Math.abs((leg.entryTime ?? 0) - (position.entry_time ?? 0));
        if (delta < bestDelta) { bestDelta = delta; best = leg; }
      }
    }
  }
  if (!best) return null;
  return {
    pnl:       best.pnl,
    fee:       best.fee,
    closePx:   best.closePrice ?? null,
    closedAt:  best.closeTime ?? null,
    entryPrice: best.entryPrice,
    side:      best.side,
  };
}

/**
 * Ручные трейды (source='manual') — тонкая обёртка над reconstructRoundTrips.
 * Adopt-позы и бот-сделки отфильтрованы (они уже в bot history). Сохраняет
 * прежний контракт для /api/activity, /api/pnl-summary, /api/trade-markers.
 */
export function reconstructManualTrades(fills, botTrades, botOidSet = null) {
  return reconstructRoundTrips(fills, botTrades, botOidSet)
    .filter((t) => t.source === 'manual');
}
