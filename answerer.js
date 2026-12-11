'use strict';
// lijox-offers — THE RULES for one onion message LND handed over (the wallet repository's
// docs/design/bolt12/step2a-r2.md, section 4). No clock, no network, no file: everything it needs is handed in, and
// what it decides is handed back. helper.js does the asking and the sending around it.
//
//   look(core, state, message)          → { kind: 'none' | 'bad' | 'not_ours' | 'ask', … }
//   plan(core, state, ask, facts)       → { jit: null | { payment_hash, payment_secret, amount_msat, fee_limit_msat, good_for_secs } }
//   decide(core, state, ask, facts)     → { action: 'send' | 'drop', … }   (changes `state` in place; `changed` says so)
//   settle(core, state, ask, facts)     → the decision alone (an invoice or a refusal), for an ask inside a connection
//
// 0.3.0 (Step 2b — the wallet repository's docs/design/bolt12/step2b-r2.md and -r3.md): AN ASK THE WALLET HAS NO ROOM
// FOR gets an invoice whose payment opens a new channel, where the provider offers that, the wallet user's switch is
// On and the opening fee is within their limit. The rules still ask nobody: `plan` says what helper.js must ask the
// adapter for (a promise of a new channel on one entry's hash), and the adapter's answer is handed to `settle` as a
// fact (`f.jit`). The opening fee comes OUT of the invoice's amount; the invoice is for what the payer asked.
//
// A message, as lnd.js hands it on: { peer: hex, request: hex | null (final field 64),
//   answer_route: { first_node, path_key, hops: [{ node, data }] } | null }.
// The facts handed to decide: { now (seconds), height (block number), self (this box's node key), room (true when
//   the wallet can receive the amount now), seed (64 hex letters, fresh and random), limits (optional);
//   0.3.0: jit_offered (the adapter's word: a payment on a code may open a new channel here now), route_seed (64 hex
//   letters, fresh and random), jit (the adapter's answer to what `plan` asked for, with the entry's `hash`) }.

// 0.3.0 — jitInvoiceSecs: the life of an invoice whose payment opens a new channel (the adapter keeps a promise that
// no payment came for two minutes past it); jitRelayBlocks / jitFinalBlocks: what the invoice's route states for the
// provider's hop (the figure the live check of 2026-12-09 ran with) and for the last hop (the blocks the provider's
// own payment to the wallet has left: 144 lets it hold a payment 12 hours for a closed wallet); jitBlocksAhead: how
// far ahead the route's last block is put.
const LIMITS = { invoiceSecs: 3600, perHour: 60, blocksAhead: 144, jitInvoiceSecs: 600, jitRelayBlocks: 144, jitFinalBlocks: 144, jitBlocksAhead: 2304 };
const WORDS = {
  busy: 'Too many requests for this code right now',
  room: 'This wallet cannot receive this amount right now',
  empty: 'This code cannot be paid right now',
  cannot: 'This request cannot be answered',
};

function look(core, state, message) {
  if (!message || !message.request) return { kind: 'none' };
  let facts;
  try { facts = JSON.parse(core.request_facts(message.request)); } catch (e) { return { kind: 'bad', why: String(e) }; }
  const wallet = state.byPart[facts.offer_part_sha256];
  if (wallet && state.wallets[wallet]) return { kind: 'ask', wallet, facts, request: message.request, answer_route: message.answer_route || null, from: message.peer || '' };
  // 0.2.0 (step2a-r6.md): A CODE THE HELPER DOES NOT HOLD — one a wallet made for an amount and a memo. The wallet is
  // found by the key the code is signed for by; the code is that wallet's only when it carries the wallet's check
  // value, and that is asked HERE, before anything else is done for the request: a code somebody else wrote gets
  // no answer, takes no entry and counts for nothing.
  const byKey = facts.issuer && state.byIssuer && state.byIssuer[facts.issuer];
  if (byKey && state.wallets[byKey] && typeof core.code_check === 'function') {
    let checked = false; try { checked = core.code_check(message.request, state.wallets[byKey].secret) === true; } catch (e) { checked = false; }
    if (checked) return { kind: 'ask', code: true, wallet: byKey, facts, request: message.request, answer_route: message.answer_route || null, from: message.peer || '' };
    return { kind: 'not_checked', wallet: byKey, part: facts.offer_part_sha256 };
  }
  return { kind: 'not_ours', part: facts.offer_part_sha256 };
}

// 0.3.0 — the free entries an ask can be answered on: over the wallet's own route (it has room), or by a new channel
// (it has not: the entry needs its payment address value; a route is not needed)
// 0.4.2 (D21, store.js): AN ENTRY THAT CAME BACK INTO THE STOCK carries the most any earlier invoice on its hash
// asked (`most_msat`). `least`: what WILL ARRIVE at the wallet for the invoice now asked for (its amount; for a new
// channel, its amount less the opening fee). An entry never given before is taken first; one that came back is
// taken only when `least` is no less than its `most_msat` — the wallet takes a payment on a hash only when at least
// the most any invoice on it asked has arrived. An ask with no amount of its own is never answered on such an entry.
const fits = (e, least) => !(e.most_msat > 0) || (Number.isSafeInteger(least) && least >= e.most_msat);
const pick = (list, least) => list.find((e) => !(e.most_msat > 0)) || list.find((e) => fits(e, least));
const freeWithRoute = (w, f, lim, least) => pick((w.entries || []).filter((e) => e.state === 'free' && Array.isArray(e.routes) && e.routes.length > 0 && Number(e.last_block) >= f.height + lim.blocksAhead), least);
const freeWithValue = (w, f, lim, least) => pick((w.entries || []).filter((e) => e.state === 'free' && /^[0-9a-f]{64}$/.test(String(e.payment_secret || '')) && Number(e.last_block) >= f.height + lim.blocksAhead), least);

// 0.3.0 — WHAT MUST BE ASKED OF THE ADAPTER BEFORE `settle`: nothing (`jit: null`), or a promise of a new channel for
// this ask. A promise is asked for only when `settle` would otherwise refuse for want of room and everything else
// stands: the request is new, the wallet is under its asks per hour, the provider offers new channels for codes, the
// wallet user's switch is On, the ask names an amount, and a free entry carries its payment address value. Nothing
// is changed here.
function plan(core, state, ask, f) {
  const none = { jit: null };
  if (!ask || ask.kind !== 'ask' || !state.wallets[ask.wallet]) return none;
  const lim = Object.assign({}, LIMITS, f.limits || {}); const w = state.wallets[ask.wallet];
  const before = (w.answered || {})[ask.facts.id];
  if (before && before.until > f.now) return none;
  if ((w.asks || []).filter((t) => t > f.now - 3600).length >= lim.perHour) return none;
  if (f.room || f.jit_offered !== true || w.jit_on !== true || !Number.isSafeInteger(w.fee_limit_msat)) return none;
  const amount = ask.facts.amount_msat;
  if (!Number.isSafeInteger(amount) || amount <= 0) return none;
  const entry = freeWithValue(w, f, lim, amount - w.fee_limit_msat);   // 0.4.2: an entry that came back only when the amount less the HIGHEST fee the wallet user allows is still no less than what was asked on it before
  if (!entry) return none;
  return { jit: { payment_hash: entry.hash, payment_secret: entry.payment_secret, amount_msat: amount, fee_limit_msat: w.fee_limit_msat, good_for_secs: lim.jitInvoiceSecs } };
}

// The decision itself, with no route and no packet: which invoice, or which refusal. Used by `decide` for an ask
// that came as an onion message, and directly for an ask that came INSIDE a wallet's Lightning connection (a payer
// at this same provider — step2a-r2.md, D8).
//   → { result: 'invoice' | 'same invoice', invoice, payment_hash, amount_msat, changed }
//   → { result: 'refusal', words, changed }   → { result: 'none', why, changed: false }
function settle(core, state, ask, f) {
  if (!ask || ask.kind !== 'ask' || !state.wallets[ask.wallet]) return { result: 'none', why: 'not a request for an offer registered here', changed: false };
  const lim = Object.assign({}, LIMITS, f.limits || {});
  const w = state.wallets[ask.wallet];
  // what has run out is forgotten first
  let changed = false;
  w.answered = w.answered || {}; w.asks = w.asks || []; w.issued = w.issued || [];
  for (const id of Object.keys(w.answered)) if (!(w.answered[id].until > f.now)) { delete w.answered[id]; changed = true; }
  const hourAgo = f.now - 3600;
  if (w.asks.some((t) => t <= hourAgo)) { w.asks = w.asks.filter((t) => t > hourAgo); changed = true; }
  const refusal = (which, extra) => Object.assign({ result: 'refusal', words: WORDS[which], changed }, extra || {});

  // the same request again: the same invoice, no new entry
  const before = w.answered[ask.facts.id];
  if (before) return { result: 'same invoice', invoice: before.invoice, payment_hash: before.hash, amount_msat: before.amount_msat, changed };

  if (w.asks.length >= lim.perHour) return refusal('busy');
  let entry, routes, life = lim.invoiceSecs, jit = null;
  if (f.room) {
    // over the wallet's own route. 0.3.0: an entry that came with no route (made while the wallet had no channel)
    // is not one for this — and a new channel is never opened for an amount the wallet has room for
    entry = freeWithRoute(w, f, lim, ask.facts.amount_msat);
    if (!entry) return refusal('empty');
    routes = entry.routes;
  } else {
    // 0.3.0: NO ROOM — a new channel, when the adapter promised one for this ask (helper.js asked for what `plan`
    // said). Everything a payer is told when there is none is the one sentence it was told before.
    const p = f.jit;
    if (!p || p.ok !== true) return refusal('room', (p && p.error) ? { code: 'jit_' + String(p.error).slice(0, 40) } : {});
    entry = (w.entries || []).find((e) => e.state === 'free' && e.hash === p.hash && e.payment_secret);
    if (w.jit_on !== true || !entry) return refusal('room', { code: 'jit_no_entry' });
    // the promise is held to the ask: its fee within the wallet user's limit, and its two parts the amount exactly
    if (!Number.isSafeInteger(p.fee_msat) || p.fee_msat < 0 || !Number.isSafeInteger(w.fee_limit_msat) || p.fee_msat > w.fee_limit_msat) return refusal('room', { code: 'jit_fee_above_limit' });
    if (!Number.isSafeInteger(p.size_msat) || p.size_msat <= 0 || p.size_msat + p.fee_msat !== ask.facts.amount_msat || !/^[0-9]{1,20}$/.test(String(p.scid_dec || ''))) return refusal('room', { code: 'jit_bad_promise' });
    if (!fits(entry, p.size_msat)) return refusal('room', { code: 'jit_entry_asked_more' });   // 0.4.2: what will arrive is less than an earlier invoice on this hash asked
    try {
      routes = [JSON.parse(core.payment_route_for_promise(f.self, String(p.scid_dec), JSON.stringify({ fee_base_msat: 0, fee_ppm: 0, cltv_expiry_delta: lim.jitRelayBlocks, final_blocks: lim.jitFinalBlocks,
        htlc_minimum_msat: Math.max(1, Number(p.min_shard_msat) || 1), htlc_maximum_msat: ask.facts.amount_msat, last_block: f.height + lim.jitBlocksAhead }), f.route_seed))];
    } catch (e) { return refusal('room', { code: 'jit_no_route' }); }
    life = lim.jitInvoiceSecs; jit = p;
  }

  let made;
  try {
    made = JSON.parse(ask.code === true
      ? core.answer_code(ask.request, w.secret, JSON.stringify(routes), entry.hash, f.now, life)   // 0.2.0: a code of this wallet's that the helper does not hold
      : core.answer(ask.request, w.offer, w.secret, JSON.stringify(routes), entry.hash, f.now, life));
  }
  catch (e) { return refusal('cannot', { code: String(e).split(':')[0] }); }
  if (jit && made.amount_msat !== jit.size_msat + jit.fee_msat) return refusal('room', { code: 'jit_bad_promise' });   // the invoice the core made is for the amount the promise was made for, or it is not given out
  // 0.4.2 (D21): the invoice AS MADE is held to the same rule once more before the entry is given — what will
  // arrive for it is no less than any earlier invoice on this hash asked
  if (!fits(entry, jit ? jit.size_msat : made.amount_msat)) return refusal(jit ? 'room' : 'empty', { code: 'entry_asked_more' });

  entry.state = 'given'; entry.request_id = ask.facts.id; entry.given_at = f.now;
  entry.most_msat = Math.max(Number.isSafeInteger(entry.most_msat) ? entry.most_msat : 0, made.amount_msat);   // 0.4.2: the most any invoice on this hash asked
  w.answered[ask.facts.id] = { invoice: made.invoice, hash: entry.hash, amount_msat: made.amount_msat, until: f.now + life };
  w.asks.push(f.now);
  // 0.3.0: the record the wallet reads before it takes a payment gains the entry's number (a wallet restored from
  // its words reads it here) and, for an invoice whose payment opens a new channel, the opening fee that comes out
  // of the payment and the promise's channel number
  w.issued.push(Object.assign({ hash: entry.hash, request_id: ask.facts.id, amount_msat: made.amount_msat, quantity: ask.facts.quantity == null ? null : ask.facts.quantity,
    payer_note: ask.facts.payer_note == null ? null : String(ask.facts.payer_note).slice(0, 280), payer: ask.facts.payer, at: f.now },
    Number.isSafeInteger(entry.index) ? { index: entry.index } : {}, jit ? { jit_fee_msat: jit.fee_msat, jit_scid: String(jit.scid || '') } : {}));
  return Object.assign({ result: 'invoice', invoice: made.invoice, payment_hash: entry.hash, amount_msat: made.amount_msat, changed: true }, jit ? { jit_fee_msat: jit.fee_msat } : {});
}

// An ask that came as an onion message: first whether it CAN be answered (a route to answer by that does not start
// at this box), then the decision, then the packet for that route.
function decide(core, state, ask, f) {
  if (!ask || ask.kind !== 'ask' || !state.wallets[ask.wallet]) return { action: 'drop', why: 'not a request for an offer registered here', changed: false };
  const out = (o) => Object.assign({ wallet: ask.wallet, request_id: ask.facts.id, amount_msat: ask.facts.amount_msat, changed: false }, o);
  if (!ask.answer_route || !Array.isArray(ask.answer_route.hops) || !ask.answer_route.hops.length) return out({ action: 'drop', why: 'the request came with no route to answer by' });
  if (String(ask.answer_route.first_node).toLowerCase() === String(f.self).toLowerCase()) return out({ action: 'drop', why: 'the route to answer by starts at this box' });
  let route;
  try { route = core.route_from_parts(ask.answer_route.first_node, ask.answer_route.path_key, JSON.stringify(ask.answer_route.hops)); }
  catch (e) { return out({ action: 'drop', why: 'the route to answer by cannot be read — ' + String(e) }); }
  const r = settle(core, state, ask, f);
  const refusing = r.result === 'refusal';
  let p;
  try { p = JSON.parse(core.packet_for(route, refusing ? 68 : 66, refusing ? core.refusal(r.words) : r.invoice, f.seed, '')); }
  catch (e) { return out({ action: 'drop', why: 'no packet for the route to answer by — ' + String(e), changed: r.changed }); }
  return out({ action: 'send', kind: r.result, peer: p.peer, path_key: p.path_key, onion: p.onion, words: r.words, code: r.code,
    payment_hash: r.payment_hash, amount_msat: r.amount_msat == null ? ask.facts.amount_msat : r.amount_msat, jit_fee_msat: r.jit_fee_msat, changed: r.changed });
}

module.exports = { look, plan, settle, decide, LIMITS, WORDS };
