'use strict';
// lijox-offers — A CHECK ON A BOX, run by hand (the wallet repository's docs/design/bolt12/step2b-r1.md, D14).
// THE QUESTION: when a payment arrives on a hidden payment route that tells this box's node to forward into a channel
// number NO CHANNEL HAS, does LND hand that payment to the adapter's interceptor? Step 2b (a payment on a wallet's
// multiple use code opening a new channel) rests on the answer being yes.
//
// WHAT IT DOES: registers a TEST code with the running helper under a wallet key you name — a wallet with a channel
// on this box and room to receive, so the helper answers the ask. Its three entries carry such a route. A payer gets
// a real, signed invoice; its payment reaches this box and is FAILED BACK by the adapter. No money moves, no channel
// opens. Afterwards the adapter's journal has, or has not, this line with the number printed below:
//     [LSPS2] F4: no promise + unknown SCID <the number> ...
//
// IT PUTS A TEST CODE IN THE PLACE OF A CODE THE HELPER HOLDS FOR THAT WALLET — only a hand-made test code of an
// earlier run, and only when the word `replace` is given. A wallet's OWN code (one whose entries the wallet
// numbered) is never replaced: the check stops.
//
//   cd <the helper's folder> && OFFERS_ADAPTER_DIR=<the adapter's folder> node check/jit-entry.js <wallet key> <a channel node's key> [replace]
// In place of the wallet's key the word `last-test` names the wallet whose hand-made test code the helper holds from
// an earlier run (tools/test-offer.js, or this check) — when it holds exactly one.
//
// It uses its OWN copy of the core (check/core, 0.1.2 — the function payment_route_naming); the running helper and
// its core are not touched.
const fs = require('fs'); const path = require('path'); const http = require('http'); const crypto = require('crypto');
const { envOf, adapterUrlOf } = require('../helper.js');

const call = (base, method, p, secret, body) => new Promise((resolve, reject) => {
  const data = body ? JSON.stringify(body) : null;
  const req = http.request(new URL(p, base), { method, timeout: 8000, headers: Object.assign({ 'x-offers-secret': secret }, data ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) } : {}) }, (res) => {
    let b = ''; res.on('data', (c) => { b += c; }); res.on('end', () => { let j = null; try { j = JSON.parse(b); } catch (e) {} resolve({ code: res.statusCode, j }); });
  });
  req.on('timeout', () => req.destroy(new Error('no answer in time'))); req.on('error', reject); if (data) req.write(data); req.end();
});

function coreChecked() {
  const dir = path.join(__dirname, 'core'); const want = {};
  for (const line of fs.readFileSync(path.join(dir, 'SHA256SUMS'), 'utf8').split('\n')) { const m = /^([0-9a-f]{64})\s+(\S+)$/.exec(line.trim()); if (m) want[m[2]] = m[1]; }
  for (const f of ['lijox_offers_core.js', 'lijox_offers_core_bg.wasm']) {
    const got = crypto.createHash('sha256').update(fs.readFileSync(path.join(dir, f))).digest('hex');
    if (!want[f] || got !== want[f]) throw new Error('the check\'s core file ' + f + ' is not the built one');
  }
  const core = require('./core/lijox_offers_core.js');
  if (typeof core.payment_route_naming !== 'function') throw new Error('the check\'s core has no payment_route_naming (it is ' + core.version() + '; 0.1.2 is needed)');
  return core;
}

// A channel number no channel has: 8 random bytes as a whole number (the adapter's own way for a new-channel payment).
const aNumber = () => BigInt('0x' + crypto.randomBytes(8).toString('hex')).toString(10);

async function run(E, wallet, via, replace, io) {
  const KEY = /^0[23][0-9a-f]{64}$/;
  const dataDir0 = E.OFFERS_DATA_DIR || path.join(__dirname, '..', 'data');
  if (wallet === 'last-test') {   // the wallet of the hand-made test code the helper holds (one whose entries no wallet numbered), read from the helper's own file
    const secret0 = fs.readFileSync(E.OFFERS_SECRET_FILE || path.join(dataDir0, 'secret'), 'utf8').trim();
    const url0 = 'http://127.0.0.1:' + ((E.OFFERS_PORT === undefined || E.OFFERS_PORT === '') ? 8792 : Number(E.OFFERS_PORT));
    let keys = []; try { keys = Object.keys((JSON.parse(fs.readFileSync(path.join(dataDir0, 'offers.json'), 'utf8')).wallets) || {}); } catch (e) { throw new Error('the helper\'s file of codes cannot be read (' + path.join(dataDir0, 'offers.json') + ')'); }
    const tests = [];
    for (const k of keys) { const a = await call(url0, 'GET', '/offer/free?wallet=' + k, secret0); if (a.code === 200 && a.j && a.j.has_offer && !(Number(a.j.next_index) > 0)) tests.push(k); }
    if (tests.length !== 1) throw new Error('the helper holds ' + tests.length + ' hand-made test codes (' + (tests.map((k) => k.slice(0, 16) + '…').join(', ') || 'none') + '): name the wallet\'s key yourself');
    wallet = tests[0];
  }
  if (!KEY.test(String(wallet || '')) || !KEY.test(String(via || ''))) throw new Error('give two node keys (66 letters each): a wallet with a channel on this box, then one of this box\'s channel nodes');
  const core = (io && io.core) || coreChecked();
  const dataDir = E.OFFERS_DATA_DIR || path.join(__dirname, '..', 'data');
  const secret = fs.readFileSync(E.OFFERS_SECRET_FILE || path.join(dataDir, 'secret'), 'utf8').trim();
  const helperUrl = 'http://127.0.0.1:' + ((E.OFFERS_PORT === undefined || E.OFFERS_PORT === '') ? 8792 : Number(E.OFFERS_PORT));
  const f = await call(adapterUrlOf(E), 'GET', '/offers/facts?wallet=' + wallet + '&amount_msat=1000', secret);
  if (f.code !== 200 || !f.j || !KEY.test(String(f.j.self || ''))) throw new Error('the adapter gave no facts (it answered ' + f.code + '): is OFFERS_ON=1 set, and the adapter restarted?');
  if (f.j.room !== true) throw new Error('the adapter says this wallet cannot receive right now: an ask would get a refusal, not an invoice. Name a wallet with a channel on this box and room to receive.');
  const held = await call(helperUrl, 'GET', '/offer/free?wallet=' + wallet, secret);
  if (held.code !== 200 || !held.j) throw new Error('the helper did not answer (' + held.code + '): is it running?');
  if (held.j.has_offer && Number(held.j.next_index) > 0) throw new Error('the helper holds this wallet\'s OWN code (the wallet handed it numbered entries): this check never puts a test code in its place. Name another wallet with a channel on this box.');
  if (held.j.has_offer && !replace) throw new Error('the helper already holds a code for this wallet. If it is the wallet\'s OWN code, stop here: this check would put a test code in its place. If it is a test code of an earlier run, run again with the word replace at the end.');
  const rnd = () => crypto.randomBytes(32).toString('hex');
  const someKey = () => { const e = crypto.createECDH('secp256k1'); e.generateKeys(); return e.getPublicKey('hex', 'compressed'); };
  const number = (io && io.number) || aNumber();
  const offerSecret = rnd();
  const routes = [core.route_ending_at('[]', f.j.self, rnd(), rnd()), core.route_ending_at(JSON.stringify([via]), f.j.self, rnd(), rnd())];
  const offer = core.offer_make(offerSecret, JSON.stringify(routes), 'LIJOX offers helper check (new channel)');
  const figures = JSON.stringify({ fee_base_msat: 0, fee_ppm: 0, cltv_expiry_delta: 144, htlc_minimum_msat: 1, htlc_maximum_msat: 10000000000, last_block: f.j.height + 4000 });
  // three entries; each one's payment route: this box, told to forward into channel number `number`, then a key nobody holds
  const entry = () => ({ hash: rnd(), last_block: f.j.height + 4000, routes: [JSON.parse(core.payment_route_naming(f.j.self, number, someKey(), figures, rnd()))] });
  const put = await call(helperUrl, 'POST', '/offer/put', secret, { wallet, offer, secret: offerSecret, entries: [entry(), entry(), entry()] });
  if (put.code !== 200 || !put.j || put.j.ok !== true) throw new Error('the helper did not take the code (it answered ' + put.code + (put.j && put.j.words ? ': ' + put.j.words : '') + ')');
  return { offer, number, hex: BigInt(number).toString(16).padStart(16, '0'), free: put.j.free, self: f.j.self, height: f.j.height, replaced: !!held.j.has_offer, wallet };
}

if (require.main === module) {
  const dir = process.env.OFFERS_ADAPTER_DIR || process.cwd();
  const args = process.argv.slice(2).map((s) => String(s || '').trim().toLowerCase());
  run(Object.assign({ OFFERS_ADAPTER_DIR: dir }, envOf(path.join(dir, '.env')), process.env), args[0], args[1], args[2] === 'replace').then((r) => {
    console.log('A TEST code is registered for wallet ' + r.wallet.slice(0, 16) + '… on this box (' + r.self.slice(0, 16) + '…, block ' + r.height + '), with ' + r.free + ' entries' + (r.replaced ? ', in place of the code the helper held' : '') + '.');
    console.log('Its payment routes tell this box to forward into channel number ' + r.number + ' (hex ' + r.hex + '), which no channel has.');
    console.log('Pay this from Phoenix (any small amount). The payment fails at this box; no money moves:\n');
    console.log(r.offer);
    console.log('\nThen look in the adapter\'s journal for:  F4: no promise + unknown SCID ' + r.number);
  }).catch((e) => { console.log('STOPPED: ' + e.message); process.exit(1); });
}
module.exports = { run, aNumber };
