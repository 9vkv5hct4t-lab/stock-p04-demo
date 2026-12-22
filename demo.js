'use strict';
// Exact arithmetic for candidate cost replay. Decimal projection never feeds back.
function gcd(a, b) {
  a = a < 0n ? -a : a;
  while (b !== 0n) [a, b] = [b, a % b];
  return a;
}

class Amount {
  constructor(numerator, denominator = 1n) {
    const factor = gcd(numerator, denominator);
    this.n = numerator / factor;
    this.d = denominator / factor;
  }

  static parse(value) {
    if (typeof value !== 'string' || !/^-?\d{1,32}(?:\.\d{1,32})?$/.test(value)) {
      throw new TypeError('Expected a signed decimal string (up to 32 places per part)');
    }
    const [whole, fraction = ''] = value.replace(/^-/, '').split('.');
    const sign = value.startsWith('-') ? -1n : 1n;
    return new Amount(sign * BigInt(whole + fraction), 10n ** BigInt(fraction.length));
  }

  plus(other) { return new Amount(this.n * other.d + other.n * this.d, this.d * other.d); }
  minus(other) { return new Amount(this.n * other.d - other.n * this.d, this.d * other.d); }
  times(other) { return new Amount(this.n * other.n, this.d * other.d); }
  scale(numerator, denominator = 1n) { return new Amount(this.n * numerator, this.d * denominator); }
  compare(other) {
    const difference = this.n * other.d - other.n * this.d;
    return difference < 0n ? -1 : difference > 0n ? 1 : 0;
  }

  quantize(places, mode) {
    const scale = 10n ** BigInt(places);
    const absolute = (this.n < 0n ? -this.n : this.n) * scale;
    let units = absolute / this.d;
    const remainder = absolute % this.d;
    if ((mode === 'HALF_UP' && remainder * 2n >= this.d) ||
        (mode === 'CEILING' && this.n >= 0n && remainder > 0n) ||
        (mode === 'FLOOR' && this.n < 0n && remainder > 0n)) units++;
    return new Amount(this.n < 0n ? -units : units, scale);
  }

  wire() {
    const places = 36;
    const scale = 10n ** BigInt(places);
    // Terminating decimals within the output scale are exact; retain the ratio in all cases.
    const rounded = this.quantize(places, 'HALF_UP');
    const units = rounded.n * (scale / rounded.d);
    const absolute = units < 0n ? -units : units;
    const integer = absolute / scale;
    const fraction = String(absolute % scale).padStart(places, '0').replace(/0+$/, '');
    const decimal = (units < 0n ? '-' : '') + String(integer) + (fraction ? '.' + fraction : '');
    return { decimal, exact: { numerator: String(this.n), denominator: String(this.d) },
      decimalExact: this.compare(rounded) === 0 };
  }
}

const ZERO = new Amount(0n);
const replayCandidate = (() => {

const VERSION = 'PORT-001-P04-T1T2-local-v1';
const timezone = 'Asia/Taipei';
const taipeiDay = new Intl.DateTimeFormat('sv-SE', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit' });
const present = v => typeof v === 'string' && v.trim().length > 0;
const sequence = v => Number.isSafeInteger(v) && v >= 0;
const evidence = v => v?.state === 'CONFIRMED' && present(v.evidenceId);

class Review extends Error {
  constructor(reason, eventId = null, details = null, rejected = false) {
    super(reason);
    this.eventId = eventId;
    this.details = details;
    this.rejected = rejected;
  }
}
function requireThat(ok, reason, eventId, details) {
  if (!ok) throw new Review(reason, eventId, details);
}
function dayOK(day) {
  if (typeof day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(day)) return false;
  const t = new Date(day + 'T00:00:00Z');
  return Number.isFinite(t.valueOf()) && t.toISOString().slice(0, 10) === day;
}
function money(value, reason, id, signed = false) {
  let amount;
  try { amount = Amount.parse(value); } catch { throw new Review(reason, id); }
  requireThat(signed || amount.n >= 0n, reason, id);
  return amount;
}

function prepare(events, accountId, currency) {
  requireThat(Array.isArray(events), 'EVENTS_UNVERIFIED');
  const ids = new Set(), products = new Map(), days = new Map();
  for (const item of events) {
    const id = item?.eventId;
    requireThat(present(id) && !ids.has(id), 'EVENT_ID_UNVERIFIED_OR_DUPLICATE', id);
    ids.add(id);
    requireThat(item.accountId === accountId && item.currency === currency, 'SCOPE_MISMATCH', id);
    requireThat(dayOK(item.businessDate), 'BUSINESS_DATE_UNVERIFIED', id);
    requireThat(['BUY', 'SELL', 'CASH_IN', 'CASH_OUT'].includes(item.kind), 'EVENT_KIND_UNSUPPORTED', id);
    let instant = null;
    if (item.effectiveAt != null) {
      const raw = item.effectiveAt;
      requireThat(typeof raw === 'string' && /^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(raw) &&
        dayOK(raw.slice(0, 10)), 'TRADE_TIME_UNVERIFIED', id);
      instant = Date.parse(raw);
      requireThat(Number.isFinite(instant) && taipeiDay.format(instant) === item.businessDate, 'TRADE_TIME_UNVERIFIED', id);
    }
    if (item.kind === 'BUY' || item.kind === 'SELL') {
      requireThat(present(item.instrumentId) && present(item.market) && present(item.tradeType), 'INSTRUMENT_UNVERIFIED', id);
      requireThat(!products.has(item.instrumentId) || products.get(item.instrumentId) === item.market, 'INSTRUMENT_MARKET_CONFLICT', id);
      products.set(item.instrumentId, item.market);
    }
    const group = days.get(item.businessDate) ?? [];
    group.push({ item, instant });
    days.set(item.businessDate, group);
  }
  return [...days].sort(([a], [b]) => a.localeCompare(b)).flatMap(([, group]) => {
    if (group.length > 1) {
      const seen = new Set();
      for (const { item } of group) {
        requireThat(evidence(item.sequenceEvidence) && sequence(item.sequence) && !seen.has(item.sequence),
          'EVENT_ORDER_UNVERIFIED', item.eventId);
        seen.add(item.sequence);
      }
      group.sort((a, b) => a.item.sequence - b.item.sequence);
      let previous = -Infinity;
      for (const { item, instant } of group) {
        if (instant === null) continue;
        requireThat(instant >= previous, 'EVENT_TIME_SEQUENCE_CONFLICT', item.eventId);
        previous = instant;
      }
    }
    return group.map(({ item }) => item);
  });
}

function openingScope(opening, events, accountId, currency) {
  if (!opening) return null;
  requireThat(present(opening.openingSnapshotId) && opening.accountId === accountId && opening.currency === currency &&
    dayOK(opening.businessDate) && evidence(opening.cutoffEvidence), 'OPENING_CUTOFF_UNVERIFIED');
  const mode = opening.coverageMode;
  requireThat(['DAY_START', 'DAY_END', 'THROUGH_EVENT'].includes(mode), 'OPENING_CUTOFF_UNVERIFIED');
  let cutoffEventId = null, cutoffSequence = null;
  if (mode === 'THROUGH_EVENT') {
    const anchor = events.find(item => item.eventId === opening.cutoffEventId && item.businessDate === opening.businessDate);
    requireThat(anchor && sequence(opening.cutoffSequence) && anchor.sequence === opening.cutoffSequence &&
      evidence(anchor.sequenceEvidence), 'OPENING_CUTOFF_UNVERIFIED', opening.cutoffEventId);
    cutoffEventId = anchor.eventId;
    cutoffSequence = anchor.sequence;
  } else {
    requireThat(opening.cutoffSequence == null && opening.cutoffEventId == null, 'OPENING_CUTOFF_UNVERIFIED');
  }
  return {
    amount: money(opening.amount, 'OPENING_AMOUNT_UNVERIFIED', null, true),
    metadata: { openingSnapshotId: opening.openingSnapshotId, businessDate: opening.businessDate,
      coverageMode: mode, cutoffEventId, cutoffSequence, cutoffEvidenceState: 'CONFIRMED',
      cutoffEvidenceId: opening.cutoffEvidence.evidenceId },
    covers(item) {
      if (item.businessDate !== opening.businessDate) return item.businessDate < opening.businessDate;
      return mode === 'DAY_END' || (mode === 'THROUGH_EVENT' && item.sequence <= cutoffSequence);
    }
  };
}

function feeComponent(component, item, gross, rules) {
  const id = item.eventId;
  const actual = item[component === 'FEE' ? 'actualFee' : 'actualTax'] ?? null;
  const recorded = actual?.amount == null || (typeof actual.amount === 'string' && actual.amount.trim() === '') ? null :
    money(actual.amount, 'ACTUAL_AMOUNT_INVALID', id).wire().decimal;
  const actualState = recorded === null ? 'MISSING' : evidence(actual) ? 'CONFIRMED' : 'UNCONFIRMED';
  const applicable = rules.filter(r => r.component === component && r.accountId === item.accountId &&
    r.currency === item.currency && r.market === item.market && r.tradeType === item.tradeType && r.side === item.kind);
  const invalidDate = applicable.some(r => !dayOK(r.from) || !dayOK(r.to) || r.from >= r.to);
  const matches = invalidDate ? [] : applicable.filter(r => r.from <= item.businessDate && item.businessDate < r.to);
  let estimate = null, estimateReason = invalidDate ? 'INVALID_RULE_PERIOD' :
    matches.length > 1 ? 'RULE_OVERLAP' : 'RULE_UNVERIFIED_OR_MISSING';
  let ruleVersion = null, ruleFrom = null, ruleTo = null, ruleEvidenceId = null;
  const rule = matches[0];
  if (matches.length === 1 && evidence(rule) && present(rule.version)) {
    try {
      const regime = rule.rounding;
      requireThat(rule.unit === 'PER_TRADE' && Number.isInteger(regime?.scale) && regime.scale >= 0 && regime.scale <= 12 &&
        ['HALF_UP', 'CEILING', 'FLOOR'].includes(regime.mode), 'RULE_CALCULATION_UNVERIFIED', id);
      const rate = money(rule.rate, 'RULE_CALCULATION_UNVERIFIED', id);
      requireThat(rate.compare(Amount.parse('1')) <= 0, 'RULE_CALCULATION_UNVERIFIED', id);
      let raw = gross.times(rate);
      if (component === 'FEE') {
        const discount = money(rule.discount, 'RULE_CALCULATION_UNVERIFIED', id);
        const minimum = money(rule.minimum, 'RULE_CALCULATION_UNVERIFIED', id);
        requireThat(discount.compare(Amount.parse('1')) <= 0 && rule.method === 'DISCOUNT_THEN_MINIMUM', 'RULE_CALCULATION_UNVERIFIED', id);
        raw = raw.times(discount);
        if (raw.compare(minimum) < 0) raw = minimum;
      } else {
        requireThat(rule.method === 'TAX_RATE_ONLY', 'RULE_CALCULATION_UNVERIFIED', id);
      }
      estimate = raw.quantize(regime.scale, regime.mode);
      // Retain the evidenced formula so a computed zero remains traceable.
      ruleVersion = rule.version;
      ruleFrom = rule.from;
      ruleTo = rule.to;
      ruleEvidenceId = rule.evidenceId;
      estimateReason = null;
    } catch (error) {
      if (!(error instanceof Review)) throw error;
      estimateReason = error.message;
    }
  }
  const effective = actualState === 'CONFIRMED' ? Amount.parse(recorded) : estimate;
  return {
    effective,
    fields: { estimated: estimate?.wire().decimal ?? null, actual: recorded,
      effective: effective?.wire().decimal ?? null, actualState,
      source: actualState === 'CONFIRMED' ? 'CONFIRMED_ACTUAL' : estimate ? 'CONFIRMED_RULE_ESTIMATE' : 'UNKNOWN',
      actualEvidenceId: actualState === 'CONFIRMED' ? actual.evidenceId : null,
      ruleVersion, ruleFrom, ruleTo, ruleEvidenceId, estimateReason }
  };
}

function tradeAmounts(item, feeRules) {
  const id = item.eventId;
  requireThat(typeof item.quantity === 'string' && /^[1-9]\d{0,15}$/.test(item.quantity), 'QUANTITY_UNSUPPORTED', id);
  const quantity = BigInt(item.quantity);
  const price = money(item.price, 'PRICE_UNVERIFIED', id);
  requireThat(price.n > 0n, 'PRICE_UNVERIFIED', id);
  const gross = price.scale(quantity);
  const fee = feeComponent('FEE', item, gross, feeRules);
  const tax = feeComponent('TAX', item, gross, feeRules);
  const fields = { estimatedFee: fee.fields.estimated, actualFee: fee.fields.actual,
    effectiveFee: fee.fields.effective, transactionTax: tax.fields.effective,
    fee: fee.fields, tax: tax.fields };
  requireThat(fee.effective && tax.effective, 'FEE_OR_TAX_UNVERIFIED', id, fields);
  const net = item.kind === 'BUY' ? ZERO.minus(gross.plus(fee.effective).plus(tax.effective))
    : gross.minus(fee.effective).minus(tax.effective);
  if (item.reportedNetCashDelta != null) {
    requireThat(evidence(item.netEvidence), 'NET_SOURCE_UNVERIFIED', id, fields);
    const supplied = money(item.reportedNetCashDelta, 'NET_SOURCE_UNVERIFIED', id, true);
    requireThat(net.compare(supplied) === 0, 'NET_COMPONENT_MISMATCH', id,
      { ...fields, componentNet: net.wire().decimal, reportedNetCashDelta: supplied.wire().decimal });
  }
  return { quantity, gross, net, fields };
}

/**
 * One explicitly scoped synthetic portfolio; call per account/currency.
 * All relevant historical BUY/SELL events must be supplied. Opening covers cash only.
 */
function replayCandidate(input = {}) {
  const { accountId, currency, events, opening, feeRules = [] } = input;
  const common = { version: VERSION, accountId: accountId ?? null, currency: currency ?? null, timezone,
    ledgerVersion: null, committedVersion: null, publishedVersion: null, asOf: null };
  try {
    requireThat(present(accountId) && currency === 'TWD', 'SCOPE_UNVERIFIED_OR_UNSUPPORTED');
    requireThat(input.historyComplete === true, 'TRADE_HISTORY_UNVERIFIED');
    requireThat(Array.isArray(feeRules) && feeRules.every(r => r && typeof r === 'object'), 'RULES_UNVERIFIED');
    const sorted = prepare(events, accountId, currency);
    const baseline = openingScope(opening, sorted, accountId, currency);
    const buckets = new Map(), rows = [];
    let cash = baseline?.amount ?? null;
    let realized = ZERO;
    for (const item of sorted) {
      const included = baseline?.covers(item) ?? null;
      const row = { accountId, currency, eventId: item.eventId, kind: item.kind,
        businessDate: item.businessDate, effectiveAt: item.effectiveAt ?? null,
        sequence: evidence(item.sequenceEvidence) ? item.sequence ?? null : null,
        includedInOpening: included };
      let net;
      if (item.kind === 'CASH_IN' || item.kind === 'CASH_OUT') {
        requireThat(evidence(item.amountEvidence), 'CASH_EVENT_UNVERIFIED', item.eventId);
        const amount = money(item.amount, 'CASH_EVENT_UNVERIFIED', item.eventId);
        net = item.kind === 'CASH_IN' ? amount : ZERO.minus(amount);
      } else {
        const trade = tradeAmounts(item, feeRules);
        const { quantity } = trade;
        net = trade.net;
        const holding = buckets.get(item.instrumentId) ?? { instrumentId: item.instrumentId, market: item.market,
          symbol: item.symbol ?? null, quantity: 0n, cost: ZERO };
        let released = null, profit = null;
        if (item.kind === 'BUY') {
          holding.quantity += quantity;
          holding.cost = holding.cost.minus(net);
        } else {
          if (holding.quantity < quantity) throw new Review('OVERSELL', item.eventId, null, true);
          // Preserve the full ratio instead of the v0.1 cent-rounded allocation.
          released = quantity === holding.quantity ? holding.cost : holding.cost.scale(quantity, holding.quantity);
          holding.quantity -= quantity;
          holding.cost = holding.cost.minus(released);
          profit = net.minus(released);
          realized = realized.plus(profit);
        }
        buckets.set(item.instrumentId, holding);
        Object.assign(row, trade.fields, { instrumentId: item.instrumentId, market: item.market,
          symbol: item.symbol ?? null, quantity: item.quantity, price: item.price,
          gross: trade.gross.wire(), costReleased: released?.wire() ?? null,
          cost: holding.cost.wire(), realizedPnl: profit?.wire() ?? null });
      }
      if (cash !== null && !included) cash = cash.plus(net);
      row.netCashDelta = net.wire();
      row.appliedCashDelta = included === null ? null : included ? ZERO.wire() : net.wire();
      rows.push(row);
    }
    return { ...common, state: 'LOCAL_CANDIDATE', reason: null, opening: baseline?.metadata ?? null,
      cash: cash?.wire() ?? null, cashReason: cash === null ? 'OPENING_REQUIRED' : null,
      realizedPnl: realized.wire(), holdings: [...buckets.values()].map(h => ({ ...h,
        quantity: String(h.quantity), cost: h.cost.wire() })), rows };
  } catch (error) {
    if (!(error instanceof Review)) throw error;
    return { ...common, state: error.rejected ? 'REJECTED' : 'REVIEW_REQUIRED', reason: error.message,
      eventId: error.eventId ?? null, details: error.details, cash: null, realizedPnl: null,
      rows: [], holdings: [] };
  }
}
return replayCandidate; })();
const quotes = Object.freeze({'SYN-X':'130','SYN-Y':'80'});
const labels = Object.freeze({'SYN-X':'合成標的 X','SYN-Y':'合成標的 Y'});
const openingDay = '2026-12-01';
const defaultDay = '2026-12-02';
const cashByAccount = Object.freeze({A:'10000',B:'5000'});
const byId = id => document.getElementById(id);
const form = byId('trade');
const confirmed = (evidenceId, amount) => ({state:'CONFIRMED',evidenceId,amount});

function tradeEvent(account, sequence, input) {
  const eventId = `SYN-${account}-TRADE-${sequence}`;
  return {
    accountId: `SYN-${account}`, currency:'TWD', eventId,
    kind:input.side, instrumentId:input.symbol, symbol:input.symbol,
    market:'SYN-LISTED', tradeType:'REGULAR', quantity:input.qty, price:input.price,
    businessDate:input.date, sequence, sequenceEvidence:confirmed(eventId),
    actualFee:confirmed(eventId,input.fee), actualTax:confirmed(eventId,input.tax)
  };
}

function newBooks() {
  const seed = tradeEvent('A',1,{side:'BUY',symbol:'SYN-X',qty:'10',price:'100',
    date:openingDay,fee:'10',tax:'0'});
  return {A:{events:[seed],next:2},B:{events:[],next:1}};
}

function decodeMoney(wire) {
  return new Amount(BigInt(wire.exact.numerator),BigInt(wire.exact.denominator));
}

function money(value) {
  const shown = value.quantize(2,'HALF_UP').wire().decimal;
  const [whole, fraction=''] = shown.split('.');
  return 'NT$ ' + whole.replace(/\B(?=(\d{3})+(?!\d))/g,',') + '.' + fraction.padEnd(2,'0');
}

function calculate(account, events) {
  const accountId = `SYN-${account}`;
  return replayCandidate({accountId,currency:'TWD',historyComplete:true,events,
    opening:{openingSnapshotId:`SYN-OPEN-${account}`,accountId,currency:'TWD',
      businessDate:openingDay,coverageMode:'DAY_START',amount:cashByAccount[account],
      cutoffEvidence:confirmed(`SYN-OPEN-${account}`)}});
}

let books = newBooks();
let account = byId('account').value;
let editing = null;
let current = calculate(account,books[account].events);

function setMoney(element, value) {
  element.textContent = money(value);
  element.dataset.exact = value.wire().decimal;
}

function cells(row, entries) {
  for (const entry of entries) row.insertCell().textContent = entry;
}

function emptyRow(body, width, text) {
  const cell = body.insertRow().insertCell();
  cell.colSpan = width;
  cell.textContent = text;
}

function feedback(text, error=false) {
  byId('feedback').textContent = text;
  byId('feedback').dataset.error = String(error);
}

function clearForm() {
  editing = null;
  form.reset();
  form.elements.date.value = defaultDay;
  byId('submit').textContent = '記錄模擬交易';
  byId('cancel').hidden = true;
}

function edit(event) {
  editing = event.eventId;
  const values = {date:event.businessDate,symbol:event.instrumentId,side:event.kind,
    qty:event.quantity,price:event.price,fee:event.actualFee.amount,tax:event.actualTax.amount};
  for (const [key,value] of Object.entries(values)) form.elements[key].value = value;
  byId('submit').textContent = '更新模擬交易';
  byId('cancel').hidden = false;
  feedback('正在編輯本機模擬交易。');
  form.elements.date.focus();
}

function render() {
  byId('baseline').textContent = `期初現金 ${money(Amount.parse(cashByAccount[account]))}・${openingDay} 日初`;
  const holdings = byId('holdings');
  holdings.replaceChildren();
  let totalCost = ZERO;
  let totalValue = ZERO;
  for (const holding of current.holdings.filter(row => row.quantity !== '0')) {
    const price = Amount.parse(quotes[holding.instrumentId]);
    const value = price.scale(BigInt(holding.quantity));
    const cost = decodeMoney(holding.cost);
    totalCost = totalCost.plus(cost);
    totalValue = totalValue.plus(value);
    const row = holdings.insertRow();
    row.dataset.instrument = holding.instrumentId;
    cells(row,[labels[holding.instrumentId],holding.quantity,money(cost),money(price),
      money(value),money(value.minus(cost))]);
  }
  if (!holdings.rows.length) emptyRow(holdings,6,'本帳戶目前沒有持股。');
  setMoney(byId('cash'),decodeMoney(current.cash));
  setMoney(byId('cost'),totalCost);
  setMoney(byId('value'),totalValue);
  setMoney(byId('realized'),decodeMoney(current.realizedPnl));
  setMoney(byId('unrealized'),totalValue.minus(totalCost));
  const history = byId('history');
  history.replaceChildren();
  const storedEvents = new Map(books[account].events.map(event => [event.eventId,event]));
  for (const calculated of [...current.rows].reverse()) {
    const event = storedEvents.get(calculated.eventId);
    const row = history.insertRow();
    cells(row,[event.businessDate,labels[event.instrumentId],event.kind==='BUY'?'買進':'賣出',
      event.quantity,money(Amount.parse(event.price)),
      `${calculated.effectiveFee}／${calculated.transactionTax}`]);
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = '編輯';
    button.addEventListener('click',()=>edit(event));
    row.insertCell().append(button);
  }
  if (!history.rows.length) emptyRow(history,7,'本帳戶目前沒有交易。');
}

form.addEventListener('submit', event => {
  event.preventDefault();
  const input = Object.fromEntries(new FormData(form));
  const book = books[account];
  const previous = book.events.find(item => item.eventId === editing);
  const candidate = tradeEvent(account,previous?.sequence ?? book.next,input);
  const events = previous
    ? book.events.map(item => item.eventId === editing ? candidate : item)
    : [...book.events,candidate];
  const next = calculate(account,events);
  if (next.state !== 'LOCAL_CANDIDATE') {
    const reason = next.reason === 'OVERSELL' ? '持股不足，賣出未記錄。' :
      `交易未更新（${next.reason}）。`;
    feedback(reason,true);
    return;
  }
  book.events = events;
  if (!previous) book.next++;
  current = next;
  clearForm();
  render();
  feedback('本機已更新，未同步。');
});

function reloadAccount() {
  current = calculate(account,books[account].events);
  clearForm();
  render();
}

byId('account').addEventListener('change',event => {
  account = event.target.value;
  reloadAccount();
  feedback('');
});
byId('cancel').addEventListener('click',() => {
  clearForm();
  feedback('已取消編輯。');
});
byId('reset').addEventListener('click',() => {
  if (!window.confirm('重設兩個示範帳戶的本機假資料？')) return;
  books = newBooks();
  reloadAccount();
  feedback('已還原本機假資料。');
});
reloadAccount();
