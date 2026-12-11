'use strict';
// lijox-offers — the rules (answerer.js) and the state (store.js), with the REAL core and REAL requests: the offers
// and the signed invoice requests in fixtures.json were made by the library's own payer code (the wallet
// repository's offers-core/src/tests.rs). No LND and no network here.
//   node test/answerer.test.js
const fs = require('fs'); const os = require('os'); const path = require('path'); const crypto = require('crypto');
const core = require('../core/lijox_offers_core.js');
const rules = require('../answerer.js'); const store = require('../store.js');
const F = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures.json'), 'utf8'));
let pass = 0, fail = 0; const check = (ok, m, extra) => { (ok ? pass++ : fail++); console.log((ok ? '  ok · ' : '  FAIL · ') + m + (!ok && extra !== undefined ? ' — ' + JSON.stringify(extra).slice(0, 400) : '')); };

const WALLET = '02' + crypto.createHash('sha256').update('w').digest('hex');   // any text of a key's shape names a wallet here
const WALLET_KEY = '0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798';   // a real key
const hash = (n) => crypto.createHash('sha256').update('entry ' + n).digest('hex');
const entry = (n, last) => ({ hash: hash(n), routes: F.payment_routes, last_block: last });
const NOW = 1800000000, HEIGHT = 930000;
const facts = (o) => Object.assign({ now: NOW, height: HEIGHT, self: F.provider, room: true, seed: crypto.randomBytes(32).toString('hex') }, o || {});
const message = (request, route) => ({ peer: F.channel_node, request, answer_route: route === undefined ? F.answer_route : route });
const fresh = (n) => { const s = store.empty(); store.putOffer(s, core, WALLET_KEY, F.offer, F.offer_secret, Array.from({ length: n == null ? 3 : n }, (_, i) => entry(i, HEIGHT + 4000))); return s; };

console.log('a · a request for a registered offer');
let s = fresh();
let a = rules.look(core, s, message(F.requests.small));
check(a.kind === 'ask' && a.wallet === WALLET_KEY && a.facts.amount_msat === 250000 && a.facts.payer_note === 'thanks', 'a1 the request is found to be this wallet\'s: 250,000 msat, the note', a);
let d = rules.decide(core, s, a, facts());
check(d.action === 'send' && d.kind === 'invoice' && d.peer === F.answer_route_first_node && d.path_key.length === 66 && d.onion.length === 2732 && d.changed === true, 'a2 an invoice is sent to the first node of the route to answer by (a packet of 1,366 bytes)', { action: d.action, kind: d.kind, why: d.why, peer: d.peer, onion: (d.onion || '').length });
const w = s.wallets[WALLET_KEY];
check(w.entries[0].state === 'given' && w.entries[0].request_id === a.facts.id && w.entries[1].state === 'free' && d.payment_hash === hash(0), 'a3 the first entry is given, on its hash; the second is still free');
check(w.issued.length === 1 && w.issued[0].amount_msat === 250000 && w.issued[0].payer_note === 'thanks' && w.issued[0].hash === hash(0) && w.issued[0].at === NOW, 'a4 the issue is listed for the wallet: the amount, the note, the hash, the time', w.issued);
const firstInvoice = w.answered[a.facts.id].invoice;

console.log('b · the same request again (a payer sends one ask several times)');
d = rules.decide(core, s, rules.look(core, s, message(F.requests.small)), facts({ now: NOW + 2 }));
check(d.action === 'send' && d.kind === 'same invoice' && d.payment_hash === hash(0) && w.entries[1].state === 'free' && w.issued.length === 1 && w.answered[a.facts.id].invoice === firstInvoice, 'b1 the same invoice goes out again; no entry is taken, nothing new is listed', d);
d = rules.decide(core, s, rules.look(core, s, message(F.requests.small)), facts({ now: NOW + 3601 }));
check(d.kind === 'invoice' && d.payment_hash === hash(1), 'b2 after the invoice\'s hour the same request gets a NEW invoice on the next entry (the first is not given again: 0.4.2 gives an entry back only after 7 days)', d);

console.log('c · another payer, another amount');
s = fresh();
rules.decide(core, s, rules.look(core, s, message(F.requests.small)), facts());
d = rules.decide(core, s, rules.look(core, s, message(F.requests.small_by_another_payer)), facts());
const d2 = rules.decide(core, s, rules.look(core, s, message(F.requests.big)), facts());
check(d.kind === 'invoice' && d.payment_hash === hash(1) && d2.kind === 'invoice' && d2.payment_hash === hash(2) && d2.amount_msat === 61000000, 'c1 each new request takes the next entry: the second, then the third (61,000,000 msat)', [d.payment_hash === hash(1), d2]);
d = rules.decide(core, s, rules.look(core, s, message(F.requests.for_the_other_offer)), facts());
check(d.action === 'drop' && d.changed === false, 'c2 what is not a request for an offer registered here is dropped by decide too, without a change', d);

console.log('d · what is not answered at all');
s = fresh();
check(rules.look(core, s, message(null)).kind === 'none', 'd1 a message with no invoice request');
check(rules.look(core, s, message(F.requests.for_the_other_offer)).kind === 'not_ours', 'd2 a request for an offer that is not registered here');
const broken = F.requests.small.slice(0, -2) + (F.requests.small.slice(-2) === '00' ? '01' : '00');
check(rules.look(core, s, message(broken)).kind === 'bad', 'd3 a request whose signature does not hold');
a = rules.look(core, s, message(F.requests.small, null));
check(rules.decide(core, s, a, facts()).action === 'drop', 'd4 a request with no route to answer by');
a = rules.look(core, s, message(F.requests.small, F.answer_route_starting_here));
d = rules.decide(core, s, a, facts());
check(d.action === 'drop' && /starts at this box/.test(d.why) && s.wallets[WALLET_KEY].entries[0].state === 'free', 'd5 a route to answer by that starts at this box: dropped, no entry taken', d);

console.log('e · refusals: a message is sent, no entry is taken');
s = fresh();
d = rules.decide(core, s, rules.look(core, s, message(F.requests.small)), facts({ room: false }));
check(d.action === 'send' && d.kind === 'refusal' && d.words === rules.WORDS.room && s.wallets[WALLET_KEY].entries.every((e) => e.state === 'free') && s.wallets[WALLET_KEY].issued.length === 0, 'e1 no room for the amount', d);
s = fresh(0);
d = rules.decide(core, s, rules.look(core, s, message(F.requests.small)), facts());
check(d.kind === 'refusal' && d.words === rules.WORDS.empty, 'e2 the stock is empty', d);
s = store.empty(); store.putOffer(s, core, WALLET_KEY, F.offer, F.offer_secret, [entry(0, HEIGHT + 100), entry(1, HEIGHT + 144)]);
d = rules.decide(core, s, rules.look(core, s, message(F.requests.small)), facts());
check(d.kind === 'invoice' && d.payment_hash === hash(1), 'e3 an entry whose route ends within 144 blocks is passed over; the next is used', d);
s = fresh(3);
d = rules.decide(core, s, rules.look(core, s, message(F.requests.small)), facts({ limits: { perHour: 1 } }));
const d3 = rules.decide(core, s, rules.look(core, s, message(F.requests.big)), facts({ limits: { perHour: 1 } }));
const d4 = rules.decide(core, s, rules.look(core, s, message(F.requests.big)), facts({ now: NOW + 3601, limits: { perHour: 1 } }));
check(d.kind === 'invoice' && d3.kind === 'refusal' && d3.words === rules.WORDS.busy && d4.kind === 'invoice', 'e4 past the hourly limit a new request is refused; an hour on it is answered', [d.kind, d3.kind, d4.kind]);

console.log('f · the state file');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lijox-offers-')); const file = path.join(dir, 'offers.json');
s = fresh(); rules.decide(core, s, rules.look(core, s, message(F.requests.small)), facts());
store.save(file, s); const first = fs.readFileSync(file, 'utf8');
rules.decide(core, s, rules.look(core, s, message(F.requests.big)), facts()); store.save(file, s);
const back = store.load(file);
check(JSON.stringify(back.wallets) === JSON.stringify(s.wallets) && back.byPart[s.wallets[WALLET_KEY].part] === WALLET_KEY, 'f1 what is saved is what is read back, the index too');
check(fs.readFileSync(file + '.bak', 'utf8') === first && (fs.statSync(file).mode & 0o777) === 0o600 && (fs.statSync(file + '.bak').mode & 0o777) === 0o600 && !fs.existsSync(file + '.new'), 'f2 the file before is kept as .bak; both are mode 600; no half-written file is left');
check(!/"secret": "(?!5a5a)/.test(first) && !first.includes('preimage'), 'f3 the file holds the offer\'s key and hashes, no payment secret');
fs.writeFileSync(file, '{ not json');
let stopped = ''; try { store.load(file); } catch (e) { stopped = e.message; }
check(/left as it is/.test(stopped) && fs.readFileSync(file, 'utf8') === '{ not json', 'f4 a state file that cannot be read stops the load and is not replaced');
check(store.load(path.join(dir, 'none.json')).wallets && Object.keys(store.load(path.join(dir, 'none.json')).wallets).length === 0, 'f5 no file yet: an empty state');

console.log('g · registering');
s = store.empty();
const refused = (fn) => { try { fn(); return ''; } catch (e) { return e.message; } };
check(/wrong_key/.test(refused(() => store.putOffer(s, core, WALLET_KEY, F.offer, F.other_offer_secret, []))), 'g1 a private key that is not the offer\'s');
check(/bad_wallet/.test(refused(() => store.putOffer(s, core, 'abc', F.offer, F.offer_secret, []))) && WALLET.length === 66, 'g2 a wallet that is not named by a node key');
let r = store.putOffer(s, core, WALLET_KEY, F.offer, F.offer_secret, [entry(0, HEIGHT + 4000), entry(0, HEIGHT + 4000), entry(1, HEIGHT + 4000)]);
check(r.added === 2 && r.free === 2, 'g3 a hash handed twice is held once', r);
check(/taken/.test(refused(() => store.putOffer(s, core, '03' + WALLET_KEY.slice(2), F.offer, F.offer_secret, []))), 'g4 another wallet cannot register the same offer');
r = store.addEntries(s, WALLET_KEY, Array.from({ length: 30 }, (_, i) => entry(100 + i, HEIGHT + 4000)));
check(r.free === store.CAPS.freeEntries && r.added === 28, 'g5 the stock stops at 30 free entries', r);
check(/bad_entry/.test(refused(() => store.addEntries(s, WALLET_KEY, [{ hash: 'zz', routes: F.payment_routes, last_block: 1 }]))), 'g6 an entry that is not well made');
r = store.putOffer(s, core, WALLET_KEY, F.other_offer, F.other_offer_secret, [entry(500, HEIGHT + 4000)]);
check(r.replaced === true && rules.look(core, s, message(F.requests.small)).kind === 'not_ours' && rules.look(core, s, message(F.requests.for_the_other_offer)).kind === 'ask' && r.free === 1, 'g7 a new offer replaces the old one: asks for the old one are no longer this box\'s', r);
check(store.prune(s, HEIGHT + 4000, NOW) === 1 && store.freeCount(s, WALLET_KEY) === 0, 'g8 an entry whose route has run out is taken out');
check(store.dropOffer(s, WALLET_KEY) === true && Object.keys(s.byPart).length === 0, 'g9 an offer ended is gone');

console.log('h · an ask that came inside a wallet\'s Lightning connection (a payer at this same provider)');
s = fresh();
let st = rules.settle(core, s, rules.look(core, s, { request: F.requests.small }), facts());
check(st.result === 'invoice' && st.payment_hash === hash(0) && st.amount_msat === 250000 && /^[0-9a-f]+$/.test(st.invoice) && st.changed === true, 'h1 the invoice itself is handed back, on the first entry', { result: st.result, words: st.words });
const again = rules.settle(core, s, rules.look(core, s, { request: F.requests.small }), facts());
d = rules.decide(core, s, rules.look(core, s, message(F.requests.small)), facts());
check(again.result === 'same invoice' && again.invoice === st.invoice && d.kind === 'same invoice' && s.wallets[WALLET_KEY].entries[1].state === 'free', 'h2 the same request again, inside or as an onion message: the same invoice, one entry');
st = rules.settle(core, s, rules.look(core, s, { request: F.requests.big }), facts({ room: false }));
check(st.result === 'refusal' && st.words === rules.WORDS.room, 'h3 a refusal comes back as its words', st);
check(rules.settle(core, s, rules.look(core, s, { request: F.requests.for_the_other_offer }), facts()).result === 'none', 'h4 a request for an offer not registered here: nothing');

// ── k: 0.1.2 — an entry's number and the wallet's next number; a stock made again; issued by hash ──
s = store.empty(); store.putOffer(s, core, WALLET_KEY, F.offer, F.offer_secret, [Object.assign(entry(0, HEIGHT + 4000), { index: 7 }), Object.assign(entry(1, HEIGHT + 4000), { index: 8 })]);
check(store.nextIndex(s, WALLET_KEY) === 9 && store.offerOf(s, WALLET_KEY) === F.offer && store.nextIndex(s, 'nobody') === 0, 'k1 the next number is one more than the highest handed; the offer\'s text is given back');
r = store.addEntries(s, WALLET_KEY, [Object.assign(entry(2, HEIGHT + 4000), { index: 20 })], true);
check(r.removed === 2 && r.added === 1 && r.free === 1 && r.next_index === 21, 'k2 a stock made again: the free entries go out first, the new ones come in', r);
check(/bad_entry/.test(refused(() => store.addEntries(s, WALLET_KEY, [Object.assign(entry(3, HEIGHT + 4000), { index: -1 })], true))) && store.freeCount(s, WALLET_KEY) === 1, 'k3 a bad entry in such a call changes nothing');
s.wallets[WALLET_KEY].entries[0].state = 'given';
r = store.addEntries(s, WALLET_KEY, [Object.assign(entry(4, HEIGHT + 4000), { index: 21 })], true);
check(r.removed === 0 && r.added === 1 && s.wallets[WALLET_KEY].entries.length === 2, 'k4 an entry already given stays when the stock is made again', r);
s.wallets[WALLET_KEY].issued.push({ hash: hash(2), request_id: 'aa', amount_msat: 5000, quantity: null, payer_note: 'thanks', payer: 'x', at: NOW });
check(store.issuedFor(s, WALLET_KEY, hash(2)).length === 1 && store.issuedFor(s, WALLET_KEY, hash(9)).length === 0, 'k5 what was issued is found by its payment hash');
store.putOffer(s, core, WALLET_KEY, F.other_offer, F.other_offer_secret, []);
check(s.wallets[WALLET_KEY].issued.length === 1 && store.nextIndex(s, WALLET_KEY) === 22, 'k6 a wallet\'s new offer keeps what was issued and the next number');
store.dropOffer(s, WALLET_KEY);
check(store.nextIndex(s, WALLET_KEY) === 22 && store.offerOf(s, WALLET_KEY) === null, 'k7 an ended offer: the next number is kept');

// ── n: 0.2.0 — a code of the wallet's own making, found by its signing key and its check value; the file keeps the next numbers ──
s = fresh(3);
a = rules.look(core, s, message(F.requests.for_the_code));
check(a.kind === 'ask' && a.code === true && a.wallet === WALLET_KEY && a.facts.amount_msat === 300000, 'n1 a request for the wallet\'s code for 300 sats: found by the code\'s signing key, its check value right', { kind: a.kind, code: a.code });
d = rules.decide(core, s, a, facts());
check(d.action === 'send' && d.kind === 'invoice' && d.amount_msat === 300000 && s.wallets[WALLET_KEY].entries[0].state === 'given' && s.wallets[WALLET_KEY].issued[0].amount_msat === 300000, 'n2 it is answered with an invoice for the code\'s amount, on the wallet\'s first free entry', { action: d.action, kind: d.kind });
let n3 = rules.look(core, s, message(F.requests.for_a_forged_code));
check(n3.kind === 'not_checked' && n3.wallet === WALLET_KEY && rules.settle(core, s, n3, facts()).result === 'none' && s.wallets[WALLET_KEY].entries[1].state === 'free' && s.wallets[WALLET_KEY].asks.length === 1, 'n3 a code somebody else wrote with this wallet\'s signing key: not an ask — nothing is decided, no entry is taken, it counts for nothing', n3);
check(rules.look(core, s, message(F.requests.for_the_other_offer)).kind === 'not_ours', 'n4 a request for a code of a signing key not held here: not ours, as before');
check(rules.look(core, s, message(F.requests.small)).code === undefined && rules.look(core, s, message(F.requests.small)).kind === 'ask', 'n5 the wallet\'s first code is found by its exact bytes, as before');
let n6 = rules.look(core, s, message(F.requests.for_the_code_naming_no_amount));
check(n6.kind === 'ask' && n6.code === true && n6.facts.amount_msat === 300000, 'n6 a request for the code that names no amount: its amount is the code\'s', n6.facts);
{ // the file: what 0.2.0 writes and reads; a file written by 0.1.2
  const f2 = path.join(dir, 'n.json');
  const t = store.empty(); store.putOffer(t, core, WALLET_KEY, F.offer, F.offer_secret, [Object.assign(entry(0, HEIGHT + 4000), { index: 41 })]);
  store.addEntries(t, WALLET_KEY, [Object.assign(entry(1, HEIGHT + 4000), { index: 90 })], true);   // 41 goes out of the list; 91 is the next
  store.save(f2, t); const back = store.load(f2);
  check(store.nextIndex(back, WALLET_KEY) === 91 && rules.look(core, back, message(F.requests.for_the_code)).code === true, 'n7 written and read again: the next entry number is kept, and the wallet is found by its code\'s signing key', { next: store.nextIndex(back, WALLET_KEY) });
  const old = JSON.parse(fs.readFileSync(f2, 'utf8')); delete old.next; fs.writeFileSync(f2, JSON.stringify(old));
  const fromOld = store.load(f2);
  check(store.nextIndex(fromOld, WALLET_KEY) === 91 && rules.look(core, fromOld, message(F.requests.for_the_code)).code === true, 'n8 a file written by 0.1.2 (no next numbers in it): the number is raised to what its entries show; the signing key is found', { next: store.nextIndex(fromOld, WALLET_KEY) });
  check(/taken/.test(refused(() => store.putOffer(back, core, WALLET, F.offer, F.offer_secret, []))), 'n9 an offer of a signing key that is another wallet\'s is refused');
  store.dropOffer(back, WALLET_KEY);
  check(rules.look(core, back, message(F.requests.for_the_code)).kind === 'not_ours' && store.nextIndex(back, WALLET_KEY) === 91, 'n10 an ended offer: its codes are no longer answered; the next number is kept');
}

console.log('p · 0.3.0: an ask the wallet has no room for — an invoice whose payment opens a new channel');
{
  const VALUE = (n) => crypto.createHash('sha256').update('value ' + n).digest('hex');
  const noRoute = (n) => ({ hash: hash('j' + n), routes: [], last_block: HEIGHT + 4000, payment_secret: VALUE(n), index: 1796800000 + n });
  const both = (n) => Object.assign(entry('b' + n, HEIGHT + 4000), { payment_secret: VALUE('b' + n), index: 1796800100 + n });
  const SETTINGS = { jit_on: true, fee_limit_msat: 10000000 };
  const state = (entries, settings) => { const st = store.empty(); store.putOffer(st, core, WALLET_KEY, F.offer, F.offer_secret, entries, settings === undefined ? SETTINGS : settings); return st; };
  const noRoom = (o) => facts(Object.assign({ room: false, jit_offered: true, route_seed: crypto.randomBytes(32).toString('hex') }, o || {}));
  const promise = (st, o) => Object.assign({ ok: true, hash: st.wallets[WALLET_KEY].entries.find((e) => e.state === 'free' && e.payment_secret).hash, scid: 'b0655d4fd172a1a9', scid_dec: '12710668120720843177', fee_msat: 1000000, size_msat: 60000000, min_shard_msat: 1000, height: HEIGHT }, o || {});
  const refused = (fn) => { try { fn(); return ''; } catch (e) { return String(e.message || e); } };

  // the state: an entry with no route needs its payment address value
  check(/bad_entry/.test(refused(() => state([{ hash: hash('x'), routes: [], last_block: HEIGHT + 4000 }]))) && /bad_entry/.test(refused(() => state([Object.assign(noRoute(1), { payment_secret: 'zz' })]))), 'p1 an entry with no route and no payment address value is refused; so is a value that is not 64 hex letters');
  let st = state([noRoute(1), noRoute(2)]);
  let w2 = st.wallets[WALLET_KEY];
  check(w2.entries.length === 2 && w2.entries[0].routes.length === 0 && w2.entries[0].payment_secret === VALUE(1) && w2.jit_on === true && w2.fee_limit_msat === 10000000, 'p2 a wallet with no channel hands entries with no route, each with its payment address value; its user\'s switch and fee limit are kept', store.settingsOf(st, WALLET_KEY));
  check(store.settingsOf(state([noRoute(1)], {}), WALLET_KEY).jit_on === null && store.settingsOf(state([noRoute(1)], { jit_on: 'yes', fee_limit_msat: -1 }), WALLET_KEY).fee_limit_msat === null, 'p3 a wallet that handed no switch (an older wallet) has none here; one that is not true or false, a limit that is not a whole number from 0: not kept');
  store.addEntries(st, WALLET_KEY, [], false, { jit_on: false, fee_limit_msat: 2500000 });
  check(w2.jit_on === false && w2.fee_limit_msat === 2500000 && w2.entries.length === 2, 'p4 the switch and the limit handed alone, with no entry: kept, the stock untouched');
  store.addEntries(st, WALLET_KEY, [], false, SETTINGS);

  // what the helper must ask the adapter for
  let ask2 = rules.look(core, st, message(F.requests.big));
  let pl = rules.plan(core, st, ask2, noRoom());
  check(pl.jit && pl.jit.payment_hash === hash('j1') && pl.jit.payment_secret === VALUE(1) && pl.jit.amount_msat === 61000000 && pl.jit.fee_limit_msat === 10000000 && pl.jit.good_for_secs === 600 && Object.keys(pl.jit).length === 5, 'p5 no room: a promise is to be asked for — the first free entry\'s hash and value, the invoice\'s amount, the wallet user\'s limit, ten minutes', pl);
  check(rules.plan(core, st, ask2, noRoom({ room: true })).jit === null && rules.plan(core, st, ask2, noRoom({ jit_offered: false })).jit === null && rules.plan(core, state([noRoute(1)], { jit_on: false, fee_limit_msat: 10000000 }), ask2, noRoom()).jit === null
    && rules.plan(core, state([noRoute(1)], {}), ask2, noRoom()).jit === null && rules.plan(core, state([entry(0, HEIGHT + 4000)]), ask2, noRoom()).jit === null && rules.plan(core, st, { kind: 'not_ours' }, noRoom()).jit === null,
    'p6 nothing is asked for when the wallet has room, the provider does not offer it, the switch is Off or was never handed, no free entry carries its value, or the ask is not ours');
  const before = JSON.stringify(st);
  rules.plan(core, st, ask2, noRoom());
  check(JSON.stringify(st) === before, 'p7 the plan changes nothing');

  // the invoice
  let pr = promise(st);
  let r2 = rules.settle(core, st, ask2, noRoom({ jit: pr }));
  check(r2.result === 'invoice' && r2.payment_hash === hash('j1') && r2.amount_msat === 61000000 && r2.jit_fee_msat === 1000000 && /^[0-9a-f]{200,}$/.test(r2.invoice), 'p8 with the adapter\'s promise: an invoice for what the payer asked (61,000 sats), on the entry the promise was made for', Object.assign({}, r2, { invoice: String(r2.invoice || '').length }));
  check(w2.entries[0].state === 'given' && w2.entries[1].state === 'free' && w2.answered[ask2.facts.id].until === NOW + 600, 'p9 the entry is given; the invoice is good for ten minutes');
  const rec = w2.issued[w2.issued.length - 1];
  check(rec.hash === hash('j1') && rec.amount_msat === 61000000 && rec.jit_fee_msat === 1000000 && rec.jit_scid === 'b0655d4fd172a1a9' && rec.index === 1796800001, 'p10 the record the wallet reads before it takes the payment: the invoice\'s amount, the opening fee that comes out of it, the entry\'s number', rec);
  check(rules.plan(core, st, ask2, noRoom()).jit === null && rules.settle(core, st, ask2, noRoom()).result === 'same invoice', 'p11 the same request again: the same invoice, and no second promise is asked for');

  // refusals: the one sentence a payer was told before, no entry taken
  const tryWith = (jit, entries, settings) => { const s3 = state(entries || [noRoute(1)], settings); const a3 = rules.look(core, s3, message(F.requests.big)); const out = rules.settle(core, s3, a3, noRoom({ jit: typeof jit === 'function' ? jit(s3) : jit })); return { out, free: store.freeCount(s3, WALLET_KEY) }; };
  let t = tryWith(undefined);
  check(t.out.result === 'refusal' && t.out.words === 'This wallet cannot receive this amount right now' && t.free === 1, 'p12 no room and no promise: refused as before', t.out);
  t = tryWith({ ok: false, error: 'too_small' });
  check(t.out.result === 'refusal' && t.out.words === 'This wallet cannot receive this amount right now' && t.out.code === 'jit_too_small' && t.free === 1, 'p13 the adapter refused the promise: the same sentence to the payer; the reason is for the journal', t.out);
  t = tryWith((s3) => promise(s3, { fee_msat: 10000001, size_msat: 50999999 }));
  check(t.out.result === 'refusal' && t.out.code === 'jit_fee_above_limit' && t.free === 1, 'p14 a promise whose fee is above the wallet user\'s limit is not used (the adapter was told the limit; the rules hold it again)', t.out);
  t = tryWith((s3) => promise(s3, { size_msat: 59999999 }));
  const t2 = tryWith((s3) => promise(s3, { scid_dec: 'b0655d4fd172a1a9' }));
  check(t.out.code === 'jit_bad_promise' && t2.out.code === 'jit_bad_promise' && t.free === 1, 'p15 a promise whose size and fee are not the amount exactly, or whose channel number is no number: not used', [t.out, t2.out]);
  t = tryWith((s3) => promise(s3, { hash: hash('nobody') }));
  check(t.out.code === 'jit_no_entry' && t.free === 1, 'p16 a promise for a hash that is no free entry of this wallet: not used', t.out);
  t = tryWith((s3) => promise(s3), [noRoute(1)], { jit_on: false, fee_limit_msat: 10000000 });
  check(t.out.result === 'refusal' && t.free === 1, 'p17 the wallet user\'s switch Off: no invoice, whatever is handed in', t.out);

  // room and entries
  let s4 = state([noRoute(1), both(1)]);
  let a4 = rules.look(core, s4, message(F.requests.small));
  let r4 = rules.settle(core, s4, a4, facts({ room: true, jit_offered: true }));
  check(r4.result === 'invoice' && r4.payment_hash === hash('b1') && r4.jit_fee_msat === undefined && s4.wallets[WALLET_KEY].entries[0].state === 'free' && s4.wallets[WALLET_KEY].issued[0].index === 1796800101 && s4.wallets[WALLET_KEY].issued[0].jit_fee_msat === undefined,
    'p18 the wallet has room: the entry WITH a route is used (the one without is passed over); no fee in the record, the entry\'s number is', r4.payment_hash === hash('b1'));
  s4 = state([noRoute(1)]);
  r4 = rules.settle(core, s4, rules.look(core, s4, message(F.requests.small)), facts({ room: true, jit_offered: true, jit: promise(s4) }));
  check(r4.result === 'refusal' && r4.words === 'This code cannot be paid right now' && store.freeCount(s4, WALLET_KEY) === 1, 'p19 the wallet has room and only entries with no route are left: no new channel is opened for an amount that fits — refused until the wallet hands entries with routes', r4);
  s4 = state([both(1)]);
  a4 = rules.look(core, s4, message(F.requests.big));
  r4 = rules.settle(core, s4, a4, noRoom({ jit: promise(s4) }));
  check(r4.result === 'invoice' && r4.jit_fee_msat === 1000000 && r4.payment_hash === hash('b1'), 'p20 a wallet WITH a channel and no room for the amount: its entry (route and value) is used for the new channel', r4.result);

  // a code for an amount, a code naming no amount in the request, an ask as an onion message
  s4 = state([noRoute(1), noRoute(2), noRoute(3)]);
  a4 = rules.look(core, s4, message(F.requests.for_the_code));
  pl = rules.plan(core, s4, a4, noRoom());
  r4 = rules.settle(core, s4, a4, noRoom({ jit: promise(s4, { fee_msat: 100000, size_msat: a4.facts.amount_msat - 100000 }) }));
  check(a4.code === true && pl.jit && pl.jit.amount_msat === a4.facts.amount_msat && r4.result === 'invoice' && r4.amount_msat === a4.facts.amount_msat && r4.jit_fee_msat === 100000, 'p21 a code of the wallet\'s own making for an amount: the promise is asked for the code\'s amount, and the invoice is for it', [a4.facts.amount_msat, r4.result, r4.code]);
  a4 = rules.look(core, s4, message(F.requests.for_the_code_naming_no_amount));
  pl = rules.plan(core, s4, a4, noRoom());
  check(pl.jit && pl.jit.amount_msat === a4.facts.amount_msat && a4.facts.amount_msat > 0 && pl.jit.payment_hash === hash('j2'), 'p22 a request that names no amount for a code that has one: the code\'s amount is what the promise is asked for', a4.facts.amount_msat);
  a4 = rules.look(core, s4, message(F.requests.big));
  const d4 = rules.decide(core, s4, a4, noRoom({ jit: promise(s4) }));
  check(d4.action === 'send' && d4.kind === 'invoice' && d4.jit_fee_msat === 1000000 && d4.onion.length === 2732, 'p23 an ask that came as an onion message: the invoice goes out in a packet as any other, and the decision names the fee', { action: d4.action, kind: d4.kind, why: d4.why });

  // the asks per hour stand before a promise is asked for
  s4 = state([noRoute(1)]); s4.wallets[WALLET_KEY].asks = Array.from({ length: rules.LIMITS.perHour }, () => NOW - 10);
  check(rules.plan(core, s4, rules.look(core, s4, message(F.requests.big)), noRoom()).jit === null, 'p24 a wallet at its asks per hour: no promise is asked for (the ask is refused as busy)');

  // a file written by 0.2.0 reads as before; what 0.3.0 writes reads back
  const f3 = path.join(dir, 'p.json'); store.save(f3, st); const back3 = store.load(f3);
  check(back3.wallets[WALLET_KEY].jit_on === true && back3.wallets[WALLET_KEY].fee_limit_msat === 10000000 && back3.wallets[WALLET_KEY].entries[1].payment_secret === VALUE(2) && back3.wallets[WALLET_KEY].issued.some((i) => i.jit_fee_msat === 1000000), 'p25 written and read again: the switch, the limit, the entries\' values and the fee in the record are kept');
}

try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) {}
console.log((fail ? 'FAIL' : 'PASS') + ' · test/answerer.test.js · ' + pass + ' ok, ' + fail + ' failed');
process.exit(fail ? 1 : 0);
