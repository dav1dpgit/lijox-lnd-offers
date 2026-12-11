'use strict';
// lijox-offers — THE HELPER'S ONE FILE OF STATE (step2a-r2.md, section 3).
//
// Per wallet (by its node key): the offer's text and its private signing key, the hash a request for it shows, the
// stock of entries, the invoices issued. It never holds what TAKES a payment — an entry's secret stays on the wallet;
// here is only its hash. It DOES hold each offer's private key, so the file is written with mode 600.
// 0.3.0 (Step 2b): an entry may also carry its PAYMENT ADDRESS VALUE (`payment_secret`, the name the protocol gives
// it): what a sender puts in a payment so that the wallet's library accepts it. It does not take a payment. The
// provider's own payment for a new channel carries it. And each wallet's record holds its user's switch (`jit_on`)
// and limit for a new channel's opening fee (`fee_limit_msat`).
//
// Writing: the whole state to a new file beside the old one, the old one kept as `.bak`, the new one moved into
// place. A file that cannot be read is NOT replaced by an empty one: load() stops.
const fs = require('fs'); const crypto = require('crypto');

const CAPS = { freeEntries: 30, entriesPerCall: 30, routesPerEntry: 3, issuedKept: 500,
  // 0.4.0 (BOLT 12 Step 3): path keys handed with one static invoice; path keys kept for a wallet in all (those of
  // its earlier static invoices stay known until those invoices have run out — a payer may still hold one); "a
  // payment is waiting" messages kept for a wallet, and for how long
  pathKeysPerCall: 6, pathKeysKept: 24, waitingKept: 20, waitingSecs: 7 * 86400, staticLeastLeftSecs: 3600,
  // 0.4.0, the paying side: routes kept for "send it now" to come back by, for payments held at this provider — in
  // all, and for how long (a hold lasts 3 days at most; the adapter says when one has ended)
  holdsKept: 600, holdSecs: 5 * 86400,
  // 0.4.2 (D21): an entry given out for an invoice that was never paid comes back into the stock after this long,
  // and only while its routes have more than this many blocks left
  backAfterSecs: 7 * 86400, backBlocksLeft: 144 };
const HEX64 = /^[0-9a-f]{64}$/; const KEY = /^0[23][0-9a-f]{64}$/;

function empty() { return { version: 1, wallets: {}, byPart: {}, byIssuer: {}, next: {} }; }

function load(file) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (e) { if (e.code === 'ENOENT') return empty(); throw new Error('cannot read the state file ' + file + ' — ' + e.message); }
  let s; try { s = JSON.parse(text); } catch (e) { throw new Error('the state file ' + file + ' is not readable JSON; it is left as it is'); }
  if (!s || typeof s !== 'object' || typeof s.wallets !== 'object') throw new Error('the state file ' + file + ' has no wallets record; it is left as it is');
  s.byPart = {}; for (const k of Object.keys(s.wallets)) if (s.wallets[k] && s.wallets[k].part) s.byPart[s.wallets[k].part] = k;
  // 0.2.0: each wallet by the key its codes are signed for by (the public key of the private key the helper holds) —
  // the way a request for a code the helper does NOT hold finds its wallet (step2a-r6.md)
  s.byIssuer = {}; for (const k of Object.keys(s.wallets)) { const w = s.wallets[k]; if (w && HEX64.test(String(w.secret || ''))) { try { const i = publicKeyOf(w.secret); if (!s.byIssuer[i]) s.byIssuer[i] = k; } catch (e) {} } }
  // 0.2.0: THE NEXT ENTRY NUMBERS ARE KEPT IN THE FILE. 0.1.2 kept them in memory only (save() wrote the wallets
  // alone), so every restart of the helper forgot them. They are read here, and raised to what the entries still
  // in the file show, so a file written by 0.1.2 gives what it can.
  s.next = (s.next && typeof s.next === 'object' && !Array.isArray(s.next)) ? s.next : {};
  s.holds = (s.holds && typeof s.holds === 'object' && !Array.isArray(s.holds)) ? s.holds : {};   // 0.4.0, the paying side (a file written before it has none)
  for (const k of Object.keys(s.wallets)) for (const e of ((s.wallets[k] && s.wallets[k].entries) || [])) if (Number.isSafeInteger(e.index) && !(s.next[k] > e.index)) s.next[k] = e.index + 1;
  // 0.4.2 (D21): each entry carries the number of the stock it was handed with (`gen`, see addEntries). In a file
  // written before 0.4.2 no entry has one. A FREE entry there is of the wallet's stock as it stands (free entries
  // are taken out whenever the wallet makes its stock again), so it gets that number here. An entry that was
  // GIVEN before 0.4.2 gets none: which stock it was of is not known, and it never comes back.
  for (const k of Object.keys(s.wallets)) { const w = s.wallets[k]; if (!w) continue; for (const e of (w.entries || [])) if (e.state === 'free' && !Number.isSafeInteger(e.gen)) e.gen = w.gen || 0; }
  return s;
}

function save(file, state) {
  const body = JSON.stringify({ version: 1, wallets: state.wallets, next: state.next || {}, holds: state.holds || {} }, null, 1);   // 0.2.0: with each wallet's next entry number · 0.4.0: and the routes kept for "send it now" (the paying side)
  const tmp = file + '.new';
  fs.writeFileSync(tmp, body, { mode: 0o600 });
  try { if (fs.existsSync(file)) fs.copyFileSync(file, file + '.bak'); } catch (e) {}
  try { fs.chmodSync(file + '.bak', 0o600); } catch (e) {}
  fs.renameSync(tmp, file);
  try { fs.chmodSync(file, 0o600); } catch (e) {}
}

function publicKeyOf(secretHex) {
  const e = crypto.createECDH('secp256k1'); e.setPrivateKey(Buffer.from(secretHex, 'hex')); return e.getPublicKey('hex', 'compressed');
}

// One entry as the wallet hands it over: a payment hash, its ready-made hidden payment routes, the routes' last block.
function entryOf(e) {
  if (!e || !HEX64.test(String(e.hash || ''))) throw new Error('bad_entry: a payment hash is 64 hex letters');
  // 0.3.0: an entry with its payment address value may come with NO route (a wallet with no channel: its code is paid
  // by a new channel); without the value an entry still needs one to three routes
  const value = e.payment_secret;
  if (value !== undefined && !HEX64.test(String(value))) throw new Error('bad_entry: a payment address value is 64 hex letters');
  if (!Array.isArray(e.routes) || e.routes.length > CAPS.routesPerEntry || (!e.routes.length && value === undefined)) throw new Error('bad_entry: one to ' + CAPS.routesPerEntry + ' routes');
  const n = (r, k) => { const v = r[k]; if (!Number.isSafeInteger(v) || v < 0) throw new Error('bad_entry: a route has no ' + k); return v; };
  const routes = e.routes.map((r) => {
    if (!r || !/^[0-9a-f]{140,}$/.test(String(r.route || ''))) throw new Error('bad_entry: a route is hex');
    return { route: r.route, fee_base_msat: n(r, 'fee_base_msat'), fee_ppm: n(r, 'fee_ppm'), cltv_expiry_delta: n(r, 'cltv_expiry_delta'), htlc_minimum_msat: n(r, 'htlc_minimum_msat'), htlc_maximum_msat: n(r, 'htlc_maximum_msat') };
  });
  if (!Number.isSafeInteger(e.last_block) || e.last_block <= 0) throw new Error('bad_entry: the routes\' last block');
  // 0.1.2: the wallet's own number of this entry (it derives the entry's payment secret from it). Kept so that the
  // helper can tell a restored wallet the next number never handed here — a hash is never handed twice.
  if (e.index !== undefined && (!Number.isSafeInteger(e.index) || e.index < 0)) throw new Error('bad_entry: the entry\'s number');
  const out = { hash: e.hash, routes, last_block: e.last_block, state: 'free' };
  if (e.index !== undefined) out.index = e.index;
  if (value !== undefined) out.payment_secret = value;
  return out;
}

// 0.3.0: the wallet user's switch and fee limit, as the wallet hands them with its offer or its entries. Each is
// kept only when it is what it should be; what is not handed stays as it was.
const FEE_LIMIT_MOST_MSAT = 1000000 * 1000;   // a million sats: no opening fee is near it
function noteSettings(w, settings) {
  if (!w || !settings) return false; let changed = false;
  if (typeof settings.jit_on === 'boolean' && w.jit_on !== settings.jit_on) { w.jit_on = settings.jit_on; changed = true; }
  if (Number.isSafeInteger(settings.fee_limit_msat) && settings.fee_limit_msat >= 0 && settings.fee_limit_msat <= FEE_LIMIT_MOST_MSAT && w.fee_limit_msat !== settings.fee_limit_msat) { w.fee_limit_msat = settings.fee_limit_msat; changed = true; }
  return changed;
}
function settingsOf(state, wallet) { const w = state.wallets[wallet]; return { jit_on: (w && typeof w.jit_on === 'boolean') ? w.jit_on : null, fee_limit_msat: (w && Number.isSafeInteger(w.fee_limit_msat)) ? w.fee_limit_msat : null }; }

function freeCount(state, wallet) { const w = state.wallets[wallet]; return w ? w.entries.filter((e) => e.state === 'free').length : 0; }

// A wallet's offer, new or replacing its old one (asks for the old one then get no answer). Entries may come with it.
function putOffer(state, core, wallet, offerText, secretHex, entries, settings) {
  if (!KEY.test(String(wallet || ''))) throw new Error('bad_wallet: a node key');
  if (!HEX64.test(String(secretHex || ''))) throw new Error('bad_key: the offer\'s private key is 64 hex letters');
  const facts = JSON.parse(core.offer_facts(String(offerText || '')));
  if (!facts.issuer) throw new Error('bad_offer: the offer names no signing key');
  if (publicKeyOf(secretHex) !== facts.issuer) throw new Error('wrong_key: the private key is not this offer\'s');
  if (!(facts.routes >= 1)) throw new Error('bad_offer: the offer has no route for the ask');
  const owner = state.byPart[facts.offer_part_sha256];
  if (owner && owner !== wallet) throw new Error('taken: this offer is another wallet\'s');
  state.byIssuer = state.byIssuer || {};
  const keyOwner = state.byIssuer[facts.issuer];
  if (keyOwner && keyOwner !== wallet) throw new Error('taken: this offer\'s signing key is another wallet\'s');   // 0.2.0: one signing key, one wallet
  const old = state.wallets[wallet];
  if (old && old.part !== facts.offer_part_sha256) delete state.byPart[old.part];
  const same = old && old.part === facts.offer_part_sha256;
  state.wallets[wallet] = same ? old : { offer: String(offerText).trim(), secret: secretHex, part: facts.offer_part_sha256, made_at: null, entries: [], issued: old ? old.issued : [], asks: [], answered: {} };   // 0.1.2: a wallet's new offer keeps the list of what was issued for its old one (the payer's notes of payments still to arrive)
  if (old && !same) { if (typeof old.jit_on === 'boolean') state.wallets[wallet].jit_on = old.jit_on; if (Number.isSafeInteger(old.fee_limit_msat)) state.wallets[wallet].fee_limit_msat = old.fee_limit_msat; }   // 0.3.0: and its user's switch and fee limit
  if (old && !same) { if (Array.isArray(old.path_keys)) state.wallets[wallet].path_keys = old.path_keys; if (Array.isArray(old.waiting)) state.wallets[wallet].waiting = old.waiting; }   // 0.4.0: its path keys and kept "a payment is waiting" messages stay (its static invoice does not: it was for the old code)
  noteSettings(state.wallets[wallet], settings);
  state.byPart[facts.offer_part_sha256] = wallet;
  if (old && HEX64.test(String(old.secret || ''))) { try { const was = publicKeyOf(old.secret); if (was !== facts.issuer && state.byIssuer[was] === wallet) delete state.byIssuer[was]; } catch (e) {} }
  state.byIssuer[facts.issuer] = wallet;
  return { part: facts.offer_part_sha256, replaced: !!old && !same, added: entries ? addEntries(state, wallet, entries).added : 0, free: freeCount(state, wallet) };
}

// More entries for a wallet's offer. A hash the helper already holds is left out (never twice); past the cap, the
// rest are left out and the answer says how many were taken.
// 0.1.2 — `replace`: the wallet's FREE entries are taken out first (the wallet made its stock again: its channel or its
// provider's fee figures changed). Entries already given stay until their invoices have run out. Every entry is
// read before anything is changed, so a bad one changes nothing.
function addEntries(state, wallet, entries, replace, settings) {
  const w = state.wallets[wallet]; if (!w) throw new Error('no_offer: this wallet has no offer here');
  if (!Array.isArray(entries) || entries.length > CAPS.entriesPerCall) throw new Error('bad_entries: at most ' + CAPS.entriesPerCall + ' at a time');
  const made = entries.map(entryOf); let removed = 0;
  noteSettings(w, settings);   // 0.3.0: after every entry was read (a bad one changes nothing), before anything else
  // 0.4.2 (D21): `gen` — the number of the wallet's stock. It goes up each time the wallet makes its stock again
  // (`replace`: its channel or its provider's fee figures changed, so the routes of what was handed before no
  // longer hold). Every entry carries the number it was handed with; an entry of an earlier stock never comes
  // back into the stock (giveBack).
  if (replace === true) { const n0 = w.entries.length; w.entries = w.entries.filter((e) => e.state !== 'free'); removed = n0 - w.entries.length; w.gen = (w.gen || 0) + 1; }
  const held = new Set(w.entries.map((e) => e.hash)); let added = 0;
  for (const e of made) {
    if (e.index !== undefined) noteIndex(state, wallet, e.index);   // noted even when the entry is not taken: its number was handed
    if (held.has(e.hash)) continue;
    if (freeCount(state, wallet) >= CAPS.freeEntries) break;
    e.gen = w.gen || 0;
    w.entries.push(e); held.add(e.hash); added++;
  }
  return { added, removed, free: freeCount(state, wallet), next_index: nextIndex(state, wallet) };
}
// 0.1.2: each wallet's next entry number — one more than the highest number it ever handed here. Kept beside the
// wallets' records, so it outlives a new offer and an ended offer.
function noteIndex(state, wallet, index) { state.next = state.next || {}; if (!(state.next[wallet] > index)) state.next[wallet] = index + 1; }
function nextIndex(state, wallet) { return (state.next && Number.isSafeInteger(state.next[wallet])) ? state.next[wallet] : 0; }
function offerOf(state, wallet) { const w = state.wallets[wallet]; return w ? w.offer : null; }
function issuedFor(state, wallet, hash) { const w = state.wallets[wallet]; return w ? w.issued.filter((i) => i.hash === hash) : []; }

// ── 0.4.2 (D21 — the wallet repository's docs/design/bolt12/step2b-r3.md section 7; the operator's word of
// 2026-12-09: "build the repair as its own small helper release") ── THE STOCK THAT ASKS CAN EMPTY.
// Every ask takes one of a wallet's entries, paid or not, and a closed wallet cannot hand more: a printed code that
// 30 people scan and do not pay stopped working until its wallet was opened. The repair, in three rules:
//
//   1. THE WALLET ASKED ABOUT A HASH (noteAsked). A wallet asks the helper for the invoice issued on a hash before
//      it takes any payment on it (lijox.offer_issued with the hash). So a hash its wallet never asked about was
//      never paid, and its secret never left the phone. The asking is written into the entry and SAVED before the
//      wallet is answered. A hash its wallet asked about is never given out, or given out again: an entry that is
//      free at that moment is taken out of the stock.
//   2. AN ENTRY COMES BACK (giveBack) when it was given 7 days ago or more, its wallet never asked about its hash,
//      it is of the wallet's stock as it stands (`gen`), and its routes have more than 144 blocks left. Never more
//      than the stock's cap of free entries.
//   3. WHAT IS GIVEN ON IT AGAIN (answerer.js) is an invoice for no less than any earlier invoice on that hash
//      asked (`most_msat`): the wallet takes a payment on a hash only when at least the MOST any invoice on it
//      asked has arrived, so an invoice for less could not be paid — and a payer could otherwise ask for a large
//      invoice, never pay it, and a week on pay a small one on the same hash and hold the secret as a proof for
//      the large one. The earlier invoice's record stays in the list the wallet reads.
// What remains: a payer who pays an invoice that ran out a week ago in the one hour a new invoice on its hash is
// good for. And: THE FILE MUST NEVER BE PUT BACK FROM AN EARLIER COPY — the askings written since would be gone.
function noteAsked(state, wallet, hash, now) {
  const w = state.wallets[wallet]; if (!w) return false;
  const e = (w.entries || []).find((x) => x.hash === String(hash || '').toLowerCase()); if (!e) return false;
  let changed = false;
  if (!e.asked_at) { e.asked_at = now; changed = true; }
  if (e.state === 'free') { e.state = 'given'; if (!Number.isSafeInteger(e.given_at)) e.given_at = now; changed = true; }   // out of the stock: it is not handed (again)
  return changed;
}
// → { <wallet>: how many of its entries came back }. `height`: the block number now.
function giveBack(state, height, now) {
  const out = {};
  if (!Number.isSafeInteger(height) || height <= 0) return out;
  for (const k of Object.keys(state.wallets)) {
    const w = state.wallets[k]; if (!w) continue; const gen = w.gen || 0; let free = freeCount(state, k); let n = 0;
    for (const e of (w.entries || [])) {
      if (free >= CAPS.freeEntries) break;
      if (e.state !== 'given' || e.asked_at) continue;
      if (!Number.isSafeInteger(e.gen) || e.gen !== gen) continue;
      if (!Number.isSafeInteger(e.given_at) || now - e.given_at < CAPS.backAfterSecs) continue;
      if (!(Number(e.last_block) > height + CAPS.backBlocksLeft)) continue;
      e.state = 'free'; e.back_at = now; delete e.request_id; n++; free++;
    }
    if (n) out[k] = n;
  }
  return out;
}

// Entries whose route has run out, or that were given long ago, are taken out of the file (their hashes are never
// used again either way: the wallet makes new ones).
function prune(state, height, now) {
  let gone = 0;
  for (const k of Object.keys(state.wallets)) {
    const w = state.wallets[k]; const n0 = w.entries.length;
    w.entries = w.entries.filter((e) => e.state === 'free' ? e.last_block > height : (now - (e.given_at || 0)) < 35 * 86400);
    gone += n0 - w.entries.length;
    if (w.issued.length > CAPS.issuedKept) w.issued = w.issued.slice(-CAPS.issuedKept);
  }
  return gone;
}

// ── 0.4.0 (BOLT 12 Step 3 — the wallet repository's docs/design/bolt12/step3-r3.md section 2, step3-r5.md) ──
// A WALLET'S STATIC INVOICE. The wallet made and signed it ahead of time, with its code's own key; the helper keeps
// it and hands it to a payer while the wallet is closed. It is taken only when the core says it is this wallet's
// code's (signed by the code's key, the same code, at most 5 KiB), it is in date, and it has routes. With it come
// the PATH KEYS its routes for "a payment is waiting" arrive with at this node: by them the helper knows whose
// message that is. A path key is one wallet's only.
function putStatic(state, core, wallet, staticHex, pathKeys, now) {
  const w = state.wallets[wallet]; if (!w) throw new Error('no_offer: this wallet has no offer here');
  const hex = String(staticHex || '').toLowerCase();
  const facts = JSON.parse(core.static_invoice_facts(hex, w.offer));
  if (!(facts.until > now + CAPS.staticLeastLeftSecs)) throw new Error('out_of_date: the static invoice has run out');
  if (facts.created_at > now + 7200) throw new Error('out_of_date: the static invoice is dated ahead of this box\'s clock');
  if (!(facts.payment_routes >= 1) || !(facts.message_routes >= 1)) throw new Error('bad_static_invoice: it has no route');
  const keys = (Array.isArray(pathKeys) ? pathKeys : []).map((k) => String(k || '').toLowerCase());
  if (!keys.length || keys.length > CAPS.pathKeysPerCall || keys.some((k) => !KEY.test(k)) || new Set(keys).size !== keys.length) throw new Error('bad_path_keys: one to ' + CAPS.pathKeysPerCall + ' public keys, each once');
  state.byPathKey = state.byPathKey || {};
  for (const k of keys) { const o = state.byPathKey[k]; if (o && o !== wallet) throw new Error('taken: a path key is another wallet\'s'); }
  // everything is read; now the change
  let kept = (w.path_keys || []).filter((p) => p.until > now && keys.indexOf(p.key) < 0);
  for (const k of keys) kept.push({ key: k, until: facts.until });
  while (kept.length > CAPS.pathKeysKept) kept.shift();
  for (const p of (w.path_keys || [])) if (!kept.some((q) => q.key === p.key) && state.byPathKey[p.key] === wallet) delete state.byPathKey[p.key];
  w.path_keys = kept;
  for (const p of kept) state.byPathKey[p.key] = wallet;
  w.static = { invoice: hex, id: facts.id, created_at: facts.created_at, until: facts.until, at: now };
  return { id: facts.id, until: facts.until, path_keys: keys.length };
}
// The static invoice to hand a payer now: the wallet's, while it has an hour of life left at least.
function staticOf(state, wallet, now) { const w = state.wallets[wallet]; return (w && w.static && w.static.until > now + CAPS.staticLeastLeftSecs) ? w.static : null; }
// Whose route a path key is — while the static invoice it came with has not run out.
function walletOfPathKey(state, key, now) {
  const wallet = (state.byPathKey || {})[String(key || '').toLowerCase()]; const w = wallet && state.wallets[wallet];
  return (w && (w.path_keys || []).some((p) => p.key === String(key).toLowerCase() && p.until > now)) ? wallet : null;
}
// "A payment is waiting" for a wallet: the route to answer "send it now" by is kept — at most 20 for a wallet, each
// for 7 days; the same route again is the same message again.
function addWaiting(state, wallet, route, now) {
  const w = state.wallets[wallet]; if (!w) return { kept: false, count: 0 };
  w.waiting = (w.waiting || []).filter((x) => now - x.at < CAPS.waitingSecs);
  if (w.waiting.some((x) => x.route && x.route.path_key === route.path_key && x.route.first_node === route.first_node)) return { kept: false, again: true, count: w.waiting.length };
  w.waiting.push({ route: { first_node: String(route.first_node).toLowerCase(), path_key: String(route.path_key).toLowerCase(), hops: route.hops.map((h) => ({ node: String(h.node).toLowerCase(), data: String(h.data).toLowerCase() })) }, at: now });
  while (w.waiting.length > CAPS.waitingKept) w.waiting.shift();
  return { kept: true, count: w.waiting.length };
}
// 0.4.0, the paying side — THE PAYEE IS A WALLET OF THIS SAME PROVIDER: no message is sent to anyone. The payment
// held here (by its hash) is noted in the payee's own waiting list; when the payee's channel is active the adapter
// is told to let it go.
function addWaitingLocal(state, wallet, hash, now) {
  const w = state.wallets[wallet]; if (!w) return { kept: false, count: 0 };
  w.waiting = (w.waiting || []).filter((x) => now - x.at < CAPS.waitingSecs);
  if (w.waiting.some((x) => x.local === hash)) return { kept: false, again: true, count: w.waiting.length };
  w.waiting.push({ local: String(hash).toLowerCase(), at: now });
  while (w.waiting.length > CAPS.waitingKept) w.waiting.shift();
  return { kept: true, count: w.waiting.length };
}
// 0.4.0, the paying side — A PAYMENT IS HELD AT THIS PROVIDER and "a payment is waiting" went out with a route to
// answer by that ends at this node. The path key "send it now" will arrive with → the held payment's hash.
function addHold(state, pathKey, hash, wallet, now) {
  state.holds = state.holds || {};
  for (const k of Object.keys(state.holds)) if (now - state.holds[k].at >= CAPS.holdSecs) delete state.holds[k];
  const keys = Object.keys(state.holds);
  if (keys.length >= CAPS.holdsKept) delete state.holds[keys.sort((a, b) => state.holds[a].at - state.holds[b].at)[0]];
  state.holds[String(pathKey).toLowerCase()] = { hash: String(hash).toLowerCase(), wallet: String(wallet).toLowerCase(), at: now };
}
function holdOfPathKey(state, key, now) { const h = (state.holds || {})[String(key || '').toLowerCase()]; return (h && now - h.at < CAPS.holdSecs) ? h : null; }
// a hold has ended (let go, cancelled, run out): its routes are forgotten, and a note in a payee's list here too
function dropHoldsOf(state, hash) {
  hash = String(hash || '').toLowerCase(); let n = 0;
  for (const k of Object.keys(state.holds || {})) if (state.holds[k].hash === hash) { delete state.holds[k]; n++; }
  for (const w of Object.values(state.wallets)) { const had = (w.waiting || []).length; if (had) { w.waiting = w.waiting.filter((x) => x.local !== hash); n += had - w.waiting.length; } }
  return n;
}
function holdsToGo(state, now) { return Object.keys(state.holds || {}).filter((k) => state.holds[k].go && now - state.holds[k].at < CAPS.holdSecs).map((k) => state.holds[k]); }
function asyncNumbers(state, now) {
  let statics = 0, waiting = 0;
  for (const k of Object.keys(state.wallets)) { if (staticOf(state, k, now)) statics++; waiting += waitingOf(state, k, now).length; }
  return { statics, waiting, holds: Object.keys(state.holds || {}).filter((k) => now - state.holds[k].at < CAPS.holdSecs).length };
}
function waitingOf(state, wallet, now) { const w = state.wallets[wallet]; return w ? (w.waiting || []).filter((x) => now - x.at < CAPS.waitingSecs) : []; }
function dropWaiting(state, wallet, entry) { const w = state.wallets[wallet]; if (!w || !w.waiting) return; w.waiting = w.waiting.filter((x) => x !== entry); }
function walletsWaiting(state, now) { return Object.keys(state.wallets).filter((k) => waitingOf(state, k, now).length > 0); }

function issuedSince(state, wallet, since) { const w = state.wallets[wallet]; return w ? w.issued.filter((i) => i.at >= (Number(since) || 0)) : []; }

function dropOffer(state, wallet) {
  const w = state.wallets[wallet]; if (!w) return false;
  delete state.byPart[w.part];
  if (state.byIssuer) for (const i of Object.keys(state.byIssuer)) if (state.byIssuer[i] === wallet) delete state.byIssuer[i];
  if (state.byPathKey) for (const k of Object.keys(state.byPathKey)) if (state.byPathKey[k] === wallet) delete state.byPathKey[k];   // 0.4.0
  delete state.wallets[wallet]; return true;
}

module.exports = { empty, load, save, putOffer, addEntries, freeCount, prune, issuedSince, issuedFor, dropOffer, nextIndex, offerOf, settingsOf, CAPS,
  noteAsked, giveBack,
  putStatic, staticOf, walletOfPathKey, addWaiting, waitingOf, dropWaiting, walletsWaiting,
  addWaitingLocal, addHold, holdOfPathKey, dropHoldsOf, holdsToGo, asyncNumbers };
