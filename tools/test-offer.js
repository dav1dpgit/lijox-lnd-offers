'use strict';
// lijox-offers — A TEST TOOL: registers a HAND-MADE offer with the running helper, to show an ask and its answer on a
// box before any wallet makes offers itself (step2a-r2.md, section 7). The offer is registered under a wallet key you
// name — a wallet with a channel on this box, so the helper finds room. Its stock entries carry payment routes that
// LEAD NOWHERE: a payer gets a real, signed invoice, and its attempt to pay fails at this box's own node. No money moves.
//
//   cd <the helper's folder> && OFFERS_ADAPTER_DIR=<the adapter's folder> node tools/test-offer.js <wallet key> <a channel node's key>
//
// It prints the offer (lno1…) to pay from another wallet. A wallet's own offer, registered later, replaces it.
const fs = require('fs'); const path = require('path'); const http = require('http'); const crypto = require('crypto');
const { envOf, adapterUrlOf } = require('../helper.js');

const call = (base, method, p, secret, body) => new Promise((resolve, reject) => {
  const data = body ? JSON.stringify(body) : null;
  const req = http.request(new URL(p, base), { method, timeout: 8000, headers: Object.assign({ 'x-offers-secret': secret }, data ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) } : {}) }, (res) => {
    let b = ''; res.on('data', (c) => { b += c; }); res.on('end', () => { let j = null; try { j = JSON.parse(b); } catch (e) {} resolve({ code: res.statusCode, j }); });
  });
  req.on('timeout', () => req.destroy(new Error('no answer in time'))); req.on('error', reject); if (data) req.write(data); req.end();
});

async function run(E, wallet, via) {
  const KEY = /^0[23][0-9a-f]{64}$/;
  if (!KEY.test(String(wallet || '')) || !KEY.test(String(via || ''))) throw new Error('give two node keys (66 letters each): a wallet with a channel on this box, then one of this box\'s channel nodes');
  const core = require('../core/lijox_offers_core.js');
  const dataDir = E.OFFERS_DATA_DIR || path.join(__dirname, '..', 'data');
  const secret = fs.readFileSync(E.OFFERS_SECRET_FILE || path.join(dataDir, 'secret'), 'utf8').trim();
  const helperUrl = 'http://127.0.0.1:' + ((E.OFFERS_PORT === undefined || E.OFFERS_PORT === '') ? 8792 : Number(E.OFFERS_PORT));
  const f = await call(adapterUrlOf(E), 'GET', '/offers/facts?wallet=' + wallet + '&amount_msat=1000', secret);
  if (f.code !== 200 || !f.j || !KEY.test(String(f.j.self || ''))) throw new Error('the adapter gave no facts (it answered ' + f.code + '): is OFFERS_ON=1 set, and the adapter restarted?');
  const rnd = () => crypto.randomBytes(32).toString('hex');
  const someKey = () => { const e = crypto.createECDH('secp256k1'); e.generateKeys(); return e.getPublicKey('hex', 'compressed'); };
  const offerSecret = rnd();
  // the routes for the ask: straight to this box, and through one of its channel nodes
  const routes = [core.route_ending_at('[]', f.j.self, rnd(), rnd()), core.route_ending_at(JSON.stringify([via]), f.j.self, rnd(), rnd())];
  const offer = core.offer_make(offerSecret, JSON.stringify(routes), 'LIJOX offers helper test');
  // three entries whose payment route starts at this box and leads nowhere
  const entry = () => ({ hash: rnd(), last_block: f.j.height + 4000, routes: [{ route: core.route_ending_at(JSON.stringify([f.j.self]), someKey(), rnd(), rnd()), fee_base_msat: 0, fee_ppm: 0, cltv_expiry_delta: 144, htlc_minimum_msat: 1, htlc_maximum_msat: 10000000000 }] });
  const put = await call(helperUrl, 'POST', '/offer/put', secret, { wallet, offer, secret: offerSecret, entries: [entry(), entry(), entry()] });
  if (put.code !== 200 || !put.j || put.j.ok !== true) throw new Error('the helper did not take the offer (it answered ' + put.code + (put.j && put.j.words ? ': ' + put.j.words : '') + ')');
  return { offer, free: put.j.free, room: f.j.room, self: f.j.self, height: f.j.height };
}

if (require.main === module) {
  const dir = process.env.OFFERS_ADAPTER_DIR || process.cwd();
  const [wallet, via] = process.argv.slice(2).map((s) => String(s || '').trim().toLowerCase());
  run(Object.assign({ OFFERS_ADAPTER_DIR: dir }, envOf(path.join(dir, '.env')), process.env), wallet, via).then((r) => {
    console.log('A TEST offer is registered for wallet ' + wallet.slice(0, 16) + '… on this box (' + r.self.slice(0, 16) + '…, block ' + r.height + '), with ' + r.free + ' entries.');
    console.log('The adapter says this wallet ' + (r.room ? 'CAN' : 'CANNOT') + ' receive right now' + (r.room ? '.' : ': an ask will get a refusal in words, not an invoice.'));
    console.log('Pay this from another wallet (any small amount). The payment will fail at this box; no money moves:\n');
    console.log(r.offer);
  }).catch((e) => { console.log('STOPPED: ' + e.message); process.exit(1); });
}
module.exports = { run };
