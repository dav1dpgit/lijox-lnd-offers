'use strict';
// lijox-offers 0.4.2 — D21: THE STOCK THAT ASKS CAN EMPTY (store.js `noteAsked`, `giveBack`; answerer.js `fits`).
// An entry given out for an invoice that was never paid comes back into the stock after 7 days, when its wallet never
// asked the helper about its hash. What is given on it again asks no less than any earlier invoice on that hash.
//
// Part 1: the rules and the file, with the REAL core and REAL requests (fixtures.json). No LND and no network.
// Part 2: the whole helper against a stand-in LND and a stand-in adapter, with a clock the test moves.
//   OFFERS_ADAPTER_DIR=<the adapter's folder, for its two gRPC libraries> node test/back.test.js   (needs openssl)
const fs = require('fs'); const os = require('os'); const path = require('path'); const crypto = require('crypto'); const http = require('http'); const { execFileSync } = require('child_process');
process.env.GRPC_SSL_CIPHER_SUITES = 'HIGH+ECDSA';
const core = require('../core/lijox_offers_core.js');
const rules = require('../answerer.js'); const store = require('../store.js');
const F = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures.json'), 'utf8'));
let pass = 0, fail = 0; const check = (ok, m, extra) => { (ok ? pass++ : fail++); console.log((ok ? '  ok · ' : '  FAIL · ') + m + (!ok && extra !== undefined ? ' — ' + JSON.stringify(extra).slice(0, 400) : '')); };

const WALLET_KEY = '0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798';
const hash = (n) => crypto.createHash('sha256').update('entry ' + n).digest('hex');
const entry = (n, last) => ({ hash: hash(n), routes: F.payment_routes, last_block: last });
const NOW = 1800000000, HEIGHT = 930000, DAY = 86400, WEEK = 7 * DAY;
const facts = (o) => Object.assign({ now: NOW, height: HEIGHT, self: F.provider, room: true, seed: crypto.randomBytes(32).toString('hex') }, o || {});
const message = (request) => ({ peer: F.channel_node, request, answer_route: F.answer_route });
const fresh = (n) => { const s = store.empty(); store.putOffer(s, core, WALLET_KEY, F.offer, F.offer_secret, Array.from({ length: n }, (_, i) => entry(i, HEIGHT + 4000))); return s; };
const give = (s, request, at, extra) => rules.settle(core, s, rules.look(core, s, message(request)), facts(Object.assign({ now: at }, extra || {})));
const W = (s) => s.wallets[WALLET_KEY];
const SMALL = 250000, BIG = 61000000;

console.log('a · an entry given out and never asked about comes back after 7 days — not before');
let s = fresh(3);
let r = give(s, F.requests.small, NOW);
check(r.result === 'invoice' && r.payment_hash === hash(0) && W(s).entries[0].state === 'given' && W(s).entries[0].most_msat === SMALL && W(s).entries[0].gen === 0, 'a1 an invoice on the first entry: the entry is given, the most asked on it is kept (250,000 msat), it carries its stock\'s number', W(s).entries[0]);
check(Object.keys(store.giveBack(s, HEIGHT, NOW + WEEK - 1)).length === 0 && W(s).entries[0].state === 'given' && store.freeCount(s, WALLET_KEY) === 2, 'a2 one second short of 7 days: nothing comes back');
let back = store.giveBack(s, HEIGHT, NOW + WEEK);
check(back[WALLET_KEY] === 1 && W(s).entries[0].state === 'free' && W(s).entries[0].back_at === NOW + WEEK && W(s).entries[0].request_id === undefined && W(s).entries[0].most_msat === SMALL && store.freeCount(s, WALLET_KEY) === 3, 'a3 at 7 days: it is back in the stock, and what was asked on it before stays written', [back, W(s).entries[0]]);
check(W(s).issued.length === 1 && W(s).issued[0].hash === hash(0), 'a4 the earlier invoice\'s record stays in the list the wallet reads');
check(Object.keys(store.giveBack(s, HEIGHT, NOW + WEEK + 5)).length === 0, 'a5 looked at again: nothing more comes back');

console.log('b · an entry never given before is used first; one that came back is the reserve');
r = give(s, F.requests.big, NOW + WEEK + 10);
check(r.result === 'invoice' && r.payment_hash === hash(1) && W(s).entries[0].state === 'free', 'b1 the next ask takes the second entry (never given), not the one that came back', r.payment_hash === hash(0));
r = give(s, F.requests.small_by_another_payer, NOW + WEEK + 11);
check(r.payment_hash === hash(2), 'b2 and the next the third');
r = give(s, F.requests.for_the_code, NOW + WEEK + 12);
check(r.result === 'invoice' && r.payment_hash === hash(0) && r.amount_msat === 300000 && W(s).entries[0].most_msat === 300000 && W(s).issued.filter((i) => i.hash === hash(0)).map((i) => i.amount_msat).join() === '250000,300000', 'b3 with no other entry free, an ask for 300,000 msat is answered on the one that came back (250,000 was asked on it before); both records are on the wallet\'s list', [r.result, r.words, r.amount_msat]);

console.log('c · what is given again on a hash asks NO LESS than any earlier invoice on it');
s = fresh(1);
give(s, F.requests.big, NOW);
store.giveBack(s, HEIGHT, NOW + WEEK);
r = give(s, F.requests.small, NOW + WEEK + 1);
check(r.result === 'refusal' && r.words === rules.WORDS.empty && W(s).entries[0].state === 'free' && W(s).issued.length === 1, 'c1 61,000,000 msat was asked on it and never paid; an ask for 250,000 is NOT answered on it (the wallet would send that payment back) — "This code cannot be paid right now", nothing given, nothing listed', r);
r = give(s, F.requests.big, NOW + WEEK + 2);
check(r.result === 'invoice' && r.payment_hash === hash(0) && r.amount_msat === BIG && W(s).entries[0].state === 'given' && W(s).entries[0].given_at === NOW + WEEK + 2 && W(s).issued.length === 2, 'c2 an ask for the same 61,000,000 is answered on it: a new invoice on the same hash, a second record', [r.result, r.words]);
check(Object.keys(store.giveBack(s, HEIGHT, NOW + WEEK + 2 + WEEK - 1)).length === 0 && store.giveBack(s, HEIGHT, NOW + 2 * WEEK + 2)[WALLET_KEY] === 1, 'c3 the 7 days count from the last time it was given');
s = fresh(1);
give(s, F.requests.small, NOW); store.giveBack(s, HEIGHT, NOW + WEEK);
r = give(s, F.requests.big, NOW + WEEK + 1);
check(r.result === 'invoice' && r.payment_hash === hash(0) && W(s).entries[0].most_msat === BIG, 'c4 the other way round — 250,000 asked before, 61,000,000 now: answered, and the most asked on the hash is now 61,000,000');

console.log('d · a hash its wallet asked about is never given out again');
s = fresh(2);
give(s, F.requests.small, NOW);
check(store.noteAsked(s, WALLET_KEY, hash(0), NOW + 30) === true && W(s).entries[0].asked_at === NOW + 30 && store.noteAsked(s, WALLET_KEY, hash(0), NOW + 40) === false && W(s).entries[0].asked_at === NOW + 30, 'd1 the wallet asked about the hash (a payment arrived): written into the entry, once');
check(Object.keys(store.giveBack(s, HEIGHT, NOW + 30 * DAY)).length === 0 && W(s).entries[0].state === 'given', 'd2 30 days on it has not come back');
{
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'lijox-offers-back-')), 'offers.json');
  store.save(file, s); const again = store.load(file);
  check(again.wallets[WALLET_KEY].entries[0].asked_at === NOW + 30 && again.wallets[WALLET_KEY].entries[0].most_msat === SMALL && again.wallets[WALLET_KEY].entries[1].gen === 0 && Object.keys(store.giveBack(again, HEIGHT, NOW + 30 * DAY)).length === 0, 'd3 the asking, the most asked and the stock\'s number are in the file: read again, the hash still does not come back');
}
check(store.noteAsked(s, WALLET_KEY, 'ab'.repeat(32), NOW) === false && store.noteAsked(s, '02' + 'cd'.repeat(32), hash(0), NOW) === false, 'd4 a hash that is no entry of this wallet, a wallet with no offer here: nothing is written');

console.log('e · the wallet asks about a hash that is FREE in the stock: it is taken out');
s = fresh(1);
give(s, F.requests.small, NOW); store.giveBack(s, HEIGHT, NOW + WEEK);
check(W(s).entries[0].state === 'free' && store.noteAsked(s, WALLET_KEY, hash(0), NOW + WEEK + 5) === true && W(s).entries[0].state === 'given' && store.freeCount(s, WALLET_KEY) === 0, 'e1 an entry that came back, and then a payment on its old invoice reached the wallet: out of the stock');
r = give(s, F.requests.big, NOW + WEEK + 6);
check(r.result === 'refusal' && r.words === rules.WORDS.empty && Object.keys(store.giveBack(s, HEIGHT, NOW + 60 * DAY)).length === 0, 'e2 no invoice is made on it, and it never comes back', r);
s = fresh(2);
check(store.noteAsked(s, WALLET_KEY, hash(0), NOW) === true && W(s).entries[0].state === 'given' && give(s, F.requests.small, NOW + 1).payment_hash === hash(1), 'e3 an entry that was never given and that its wallet asked about: out of the stock too; the next ask takes the other one');

console.log('f · an entry of an EARLIER stock does not come back (the wallet made its stock again: its routes no longer hold)');
s = fresh(2);
give(s, F.requests.small, NOW);
let a = store.addEntries(s, WALLET_KEY, [entry(5, HEIGHT + 4000), entry(6, HEIGHT + 4000)], true);
check(a.removed === 1 && a.added === 2 && W(s).gen === 1 && W(s).entries.map((e) => e.gen).join() === '0,1,1', 'f1 the stock made again: the free entry of the old stock is out, the two new ones carry the new stock\'s number', [a, W(s).entries.map((e) => e.gen)]);
check(Object.keys(store.giveBack(s, HEIGHT, NOW + WEEK)).length === 0 && W(s).entries[0].state === 'given', 'f2 the entry given from the old stock does not come back');
give(s, F.requests.big, NOW + 100);
check(store.giveBack(s, HEIGHT, NOW + 100 + WEEK)[WALLET_KEY] === 1 && W(s).entries[1].state === 'free' && W(s).entries[0].state === 'given', 'f3 an entry given from the new stock does');
a = store.addEntries(s, WALLET_KEY, [entry(7, HEIGHT + 4000)], false);
check(W(s).gen === 1 && W(s).entries[W(s).entries.length - 1].gen === 1, 'f4 more entries without a new stock: the same number');

console.log('g · a file written before 0.4.2');
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lijox-offers-back-')); const file = path.join(dir, 'offers.json');
  const old = fresh(2); give(old, F.requests.small, NOW);
  for (const e of old.wallets[WALLET_KEY].entries) { delete e.gen; delete e.most_msat; }   // as 0.4.1 wrote it
  fs.writeFileSync(file, JSON.stringify({ version: 1, wallets: old.wallets, next: old.next, holds: {} }));
  const got = store.load(file); const e0 = got.wallets[WALLET_KEY].entries[0], e1 = got.wallets[WALLET_KEY].entries[1];
  check(e0.state === 'given' && e0.gen === undefined && e1.state === 'free' && e1.gen === 0, 'g1 read by 0.4.2: the free entry is of the stock as it stands; the entry given before 0.4.2 has no stock\'s number', [e0.gen, e1.gen]);
  check(Object.keys(store.giveBack(got, HEIGHT, NOW + 30 * DAY)).length === 0 && e0.state === 'given', 'g2 the entry given before 0.4.2 never comes back');
  r = give(got, F.requests.big, NOW + 10);
  check(r.payment_hash === hash(1) && store.giveBack(got, HEIGHT, NOW + 10 + WEEK)[WALLET_KEY] === 1, 'g3 the free one, given by 0.4.2 and never asked about, comes back after 7 days');
}

console.log('h · never more free entries than the stock\'s cap; never an entry whose routes are about to run out');
s = fresh(3);
give(s, F.requests.small, NOW); give(s, F.requests.big, NOW + 1);
store.addEntries(s, WALLET_KEY, Array.from({ length: 29 }, (_, i) => entry(100 + i, HEIGHT + 4000)), false);
check(store.freeCount(s, WALLET_KEY) === 30 && Object.keys(store.giveBack(s, HEIGHT, NOW + WEEK + 1)).length === 0, 'h1 the stock is full (30 free): the two given entries stay where they are');
give(s, F.requests.small_by_another_payer, NOW + WEEK + 2);
back = store.giveBack(s, HEIGHT, NOW + WEEK + 3);
check(back[WALLET_KEY] === 1 && store.freeCount(s, WALLET_KEY) === 30 && W(s).entries.filter((e) => e.state === 'given').length === 2, 'h2 one place free: one comes back, no more', back);
s = store.empty(); store.putOffer(s, core, WALLET_KEY, F.offer, F.offer_secret, [entry(0, HEIGHT + 200)]);
give(s, F.requests.small, NOW);
check(Object.keys(store.giveBack(s, HEIGHT + 100, NOW + WEEK)).length === 0 && store.giveBack(s, HEIGHT, NOW + WEEK)[WALLET_KEY] === 1, 'h3 an entry whose routes have 100 blocks left does not come back; with 200 left it does');
check(Object.keys(store.giveBack(fresh(1), 0, NOW + WEEK)).length === 0, 'h4 with no block number nothing is looked at');

console.log('i · an invoice whose payment opens a new channel');
{
  const VALUE = (n) => crypto.createHash('sha256').update('value ' + n).digest('hex');
  const noRoute = (n) => ({ hash: hash('j' + n), routes: [], last_block: HEIGHT + 4000, payment_secret: VALUE(n), index: 1796800000 + n });
  const SETTINGS = { jit_on: true, fee_limit_msat: 10000000 };
  const state = (entries) => { const st = store.empty(); store.putOffer(st, core, WALLET_KEY, F.offer, F.offer_secret, entries, SETTINGS); return st; };
  const noRoom = (o) => facts(Object.assign({ room: false, jit_offered: true, route_seed: crypto.randomBytes(32).toString('hex') }, o || {}));
  const promise = (h, amount, fee) => ({ ok: true, hash: h, scid: 'b0655d4fd172a1a9', scid_dec: '12710668120720843177', fee_msat: fee, size_msat: amount - fee, min_shard_msat: 1000, height: HEIGHT });
  // 61,000,000 asked on the first entry by a new-channel invoice, never paid; it comes back
  let st = state([noRoute(1), noRoute(2)]);
  let ask = rules.look(core, st, message(F.requests.big));
  let pl = rules.plan(core, st, ask, noRoom());
  let out = rules.settle(core, st, ask, noRoom({ jit: promise(pl.jit.payment_hash, BIG, 1000000) }));
  check(out.result === 'invoice' && out.payment_hash === hash('j1') && st.wallets[WALLET_KEY].entries[0].most_msat === BIG, 'i1 a new-channel invoice for 61,000,000 on the first entry: the most asked on it is the invoice\'s whole amount');
  store.giveBack(st, HEIGHT, NOW + WEEK);
  ask = rules.look(core, st, message(F.requests.small));
  pl = rules.plan(core, st, ask, noRoom({ now: NOW + WEEK + 1 }));
  check(st.wallets[WALLET_KEY].entries[0].state === 'free' && pl.jit && pl.jit.payment_hash === hash('j2'), 'i2 it came back; the next promise is asked for the entry never given before', pl);
  // only the entry that came back is left
  st = state([noRoute(1)]);
  ask = rules.look(core, st, message(F.requests.big));
  rules.settle(core, st, ask, noRoom({ jit: promise(hash('j1'), BIG, 1000000) }));
  store.giveBack(st, HEIGHT, NOW + WEEK);
  check(rules.plan(core, st, rules.look(core, st, message(F.requests.small)), noRoom({ now: NOW + WEEK + 1 })).jit === null, 'i3 an ask for 250,000: no promise is asked for on a hash that 61,000,000 was asked on');
  check(rules.plan(core, st, rules.look(core, st, message(F.requests.big)), noRoom({ now: NOW + WEEK + 1 })).jit === null, 'i4 an ask for the same 61,000,000: none either — less its opening fee (up to the wallet user\'s limit of 10,000 sats) less than 61,000,000 would arrive');
  out = rules.settle(core, st, rules.look(core, st, message(F.requests.big)), noRoom({ now: NOW + WEEK + 1, jit: promise(hash('j1'), BIG, 1000000) }));
  check(out.result === 'refusal' && out.code === 'jit_entry_asked_more' && st.wallets[WALLET_KEY].entries[0].state === 'free', 'i5 and a promise handed for it all the same is not used', out);
  // 250,000 asked before (over the wallet's own route), 61,000,000 by a new channel now: 60,000,000 arrives — no less
  st = store.empty(); store.putOffer(st, core, WALLET_KEY, F.offer, F.offer_secret, [Object.assign(entry(0, HEIGHT + 4000), { payment_secret: VALUE(9) })], SETTINGS);
  give(st, F.requests.small, NOW); store.giveBack(st, HEIGHT, NOW + WEEK);
  ask = rules.look(core, st, message(F.requests.big));
  pl = rules.plan(core, st, ask, noRoom({ now: NOW + WEEK + 1 }));
  out = pl.jit ? rules.settle(core, st, ask, noRoom({ now: NOW + WEEK + 1, jit: promise(pl.jit.payment_hash, BIG, 1000000) })) : { result: 'no plan' };
  check(pl.jit && pl.jit.payment_hash === hash(0) && out.result === 'invoice' && out.jit_fee_msat === 1000000 && st.wallets[WALLET_KEY].entries[0].most_msat === BIG, 'i6 250,000 was asked on it before; a new-channel invoice for 61,000,000 (60,000,000 arrives) is made on it', [pl, out.result, out.code]);
}

// ── Part 2: the whole helper ──
const ADAPTER_DIR = process.env.OFFERS_ADAPTER_DIR || ['lijox-adapter', 'lijox-lnd-adapter'].map((n) => path.join(__dirname, '..', '..', n)).find((d) => fs.existsSync(d)) || path.join(__dirname, '..', '..', 'lijox-lnd-adapter');
const grpc = require(require.resolve('@grpc/grpc-js', { paths: [ADAPTER_DIR] })); const protoLoader = require(require.resolve('@grpc/proto-loader', { paths: [ADAPTER_DIR] }));
const helper = require('../helper.js'); const lnd = require('../lnd.js');
const sleep = (ms) => new Promise((res) => setTimeout(res, ms));
const until = async (fn, ms) => { const t0 = Date.now(); while (Date.now() - t0 < (ms || 4000)) { if (fn()) return true; await sleep(25); } return false; };
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lijox-offers-b-'));
const keyFile = path.join(dir, 'key.pem'), certFile = path.join(dir, 'cert.pem'), macFile = path.join(dir, 'offers.macaroon.hex'), dataDir = path.join(dir, 'data');
execFileSync('openssl', ['ecparam', '-genkey', '-name', 'prime256v1', '-noout', '-out', keyFile]);
execFileSync('openssl', ['req', '-new', '-x509', '-key', keyFile, '-out', certFile, '-days', '1', '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost'], { stdio: 'ignore' });
fs.writeFileSync(macFile, 'cd'.repeat(152) + '\n');
const protoFile = path.join(dir, 'l.proto'); fs.writeFileSync(protoFile, lnd.PROTO);
const service = grpc.loadPackageDefinition(protoLoader.loadSync(protoFile, { keepCase: true, longs: String, enums: String, defaults: true, oneofs: true })).lnrpc.Lightning.service;
const L = { sends: 0, listeners: [] };
const server = new grpc.Server();
server.addService(service, { SubscribeOnionMessages(call) { L.listeners.push(call); }, SendOnionMessage(call, cb) { L.sends++; cb(null, { status: 'onion message sent successfully' }); } });
const askByMessage = (requestHex) => {
  const q = F.answer_route;
  const u = { peer: Buffer.from(F.channel_node, 'hex'), path_key: Buffer.alloc(33, 2), onion: Buffer.alloc(8), encrypted_recipient_data: Buffer.alloc(50), custom_records: { 64: Buffer.from(requestHex, 'hex') },
    reply_path: { introduction_node: Buffer.from(q.first_node, 'hex'), blinding_point: Buffer.from(q.path_key, 'hex'), blinded_hops: q.hops.map((h) => ({ blinded_node: Buffer.from(h.node, 'hex'), encrypted_data: Buffer.from(h.data, 'hex') })) } };
  for (const l of L.listeners) l.write(u);
};
const adapterServer = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://127.0.0.1'); req.on('data', () => {}); req.on('end', () => {
    if (u.pathname === '/offers/facts') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ self: F.provider, height: 930000, room: true })); }
    res.writeHead(404); res.end('{}');
  });
});

(async () => {
  const lndPort = await new Promise((res, rej) => server.bindAsync('localhost:0', grpc.ServerCredentials.createSsl(null, [{ private_key: fs.readFileSync(keyFile), cert_chain: fs.readFileSync(certFile) }]), (e, p) => e ? rej(e) : res(p)));
  await new Promise((res) => adapterServer.listen(0, '127.0.0.1', res));
  const E = { OFFERS_ADAPTER_DIR: ADAPTER_DIR, LND_GRPC_ENDPOINT: 'localhost:' + lndPort, LND_TLS_CERT_PATH: certFile, OFFERS_MACAROON_FILE: macFile, OFFERS_DATA_DIR: dataDir, OFFERS_PORT: '0', OFFERS_ADAPTER_URL: 'http://127.0.0.1:' + adapterServer.address().port };
  let clock = NOW; const lines = [];
  let h = await helper.start(E, { say: (l) => lines.push(l), now: () => clock });
  const secret = fs.readFileSync(path.join(dataDir, 'secret'), 'utf8').trim();
  const call = (method, p, body) => new Promise((resolve) => {
    const data = body ? JSON.stringify(body) : null;
    const req = http.request({ host: '127.0.0.1', port: h.port, path: p, method, headers: Object.assign({ 'x-offers-secret': secret }, data ? { 'content-type': 'application/json' } : {}) }, (res) => { let b = ''; res.on('data', (c) => { b += c; }); res.on('end', () => resolve({ code: res.statusCode, j: JSON.parse(b || '{}') })); });
    if (data) req.write(data); req.end();
  });
  const onDisk = () => JSON.parse(fs.readFileSync(path.join(dataDir, 'offers.json'), 'utf8')).wallets[WALLET_KEY].entries;
  await until(() => L.listeners.length === 1);
  const E3 = [0, 1, 2].map((n) => ({ hash: hash(n), routes: F.payment_routes, last_block: 934000 }));

  console.log('j · the whole helper: the wallet asks about a hash; 7 days pass');
  let q = await call('GET', '/health');
  check(q.j.version === '0.4.2', 'j1 the helper says 0.4.2', q.j.version);
  await call('POST', '/offer/put', { wallet: WALLET_KEY, offer: F.offer, secret: F.offer_secret, entries: E3 });
  askByMessage(F.requests.small); await until(() => L.sends === 1);
  clock += 5; askByMessage(F.requests.big); await until(() => L.sends === 2);
  check((await call('GET', '/offer/free?wallet=' + WALLET_KEY)).j.free === 1 && onDisk().filter((e) => e.state === 'given').length === 2, 'j2 two asks answered: two entries given, one free');
  // a payment arrived at the wallet on the FIRST hash: the wallet asks the helper about it before it takes it
  clock += 60;
  q = await call('GET', '/offer/issued?wallet=' + WALLET_KEY + '&hash=' + hash(0));
  check(q.code === 200 && q.j.issued.length === 1 && q.j.issued[0].amount_msat === SMALL && onDisk()[0].asked_at === clock && onDisk()[1].asked_at === undefined, 'j3 the wallet is answered with the invoice\'s record, and the asking is IN THE FILE when the answer is there', [q.j.issued.length, onDisk()[0].asked_at]);
  q = await call('GET', '/offer/issued?wallet=' + WALLET_KEY + '&since=0');
  check(q.j.issued.length === 2 && onDisk()[1].asked_at === undefined, 'j4 the wallet\'s list of all issued invoices is no asking about a hash: nothing is written for the second entry');
  // 7 days and the 10 minutes between two looks pass; the next ask is the moment the helper looks
  clock += WEEK + 601;
  askByMessage(F.requests.small_by_another_payer); await until(() => L.sends === 3); await h.idle();
  const line = lines.find((l) => /back in its stock/.test(l)) || '';
  check(/ · 1 of its payment hashes, given out 7 days ago or more and never asked about by the wallet, is back in its stock · /.test(line), 'j5 the journal says that ONE hash is back in the stock (the second: its wallet never asked about it)', line);
  const d = onDisk();
  check(d[0].state === 'given' && d[0].asked_at > 0 && d[1].state === 'free' && d[1].most_msat === BIG && d[2].state === 'given', 'j6 in the file: the first stays given (asked about), the second is free again with 61,000,000 written on it, the third (never given before) took the new ask', d.map((e) => [e.state, e.most_msat, !!e.asked_at]));
  check(!lines.join('\n').includes(WALLET_KEY) && !/[0-9a-f]{80,}/.test(lines.join('\n')), 'j7 no key in full and no invoice is printed');
  // after a restart the file says the same
  await h.stop(); h = await helper.start(E, { say: (l) => lines.push(l), now: () => clock }); await until(() => L.listeners.length === 2);
  q = await call('GET', '/offer/free?wallet=' + WALLET_KEY);
  clock += 30 * DAY;
  check(q.j.free === 1 && onDisk()[0].asked_at > 0, 'j8 after a restart of the helper: one free entry, the asking still in the file');

  await h.stop(); server.forceShutdown(); adapterServer.close(); try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) {}
  console.log((fail ? 'FAIL' : 'PASS') + ' · test/back.test.js · ' + pass + ' ok, ' + fail + ' failed');
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.log('FAIL · the test stopped: ' + (e && e.stack || e)); process.exit(1); });
