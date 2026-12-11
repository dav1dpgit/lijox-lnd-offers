'use strict';
// lijox-offers — A TEST TOOL for ONE CHECK (BOLT 12 Step 3, D27 — the wallet repository's
// docs/design/bolt12/step3-r3.md, section 7, and step3-r4.md): sends ONE onion message with one final field and no
// value to another node, with a route to answer by that ends at this box's node. The other node's helper (0.3.1 or
// higher) writes what its LND handed over into its journal. No money moves; no channel is opened.
//
// 0.3.2 — WHICH FIELD. LND 0.21.8 REFUSES a message whose final field has an EVEN number it does not know
// (lnwire/onion_msg_payload.go, "unknown even type"); it knows 64, 66 and 68 only. The draft rule's "a payment is
// waiting" is field 72: even, so LND drops it — the run of 2026-12-09 with 0.3.1 showed nothing in either journal.
// LND hands on a final field with an ODD number it does not know. So this tool now sends LIJOX's own odd field
// 525001 unless another number is given as the last word (`72` sends the draft rule's field, to compare).
//
//   cd <the helper's folder> && OFFERS_ADAPTER_DIR=<the adapter's folder> node tools/test-waiting.js key
//       prints this box's own node key, to hand to the tool on the other box
//   cd <the helper's folder> && OFFERS_ADAPTER_DIR=<the adapter's folder> node tools/test-waiting.js <the other node's key> [<a node to go through>] [<field number>]
//
// With one key the message goes straight to that node (this box's LND must have a channel with it: LND takes an
// onion message only from a channel peer). With two, it goes through the second node to the first.
const fs = require('fs'); const path = require('path'); const http = require('http'); const crypto = require('crypto');
const { envOf, adapterUrlOf } = require('../helper.js'); const lnd = require('../lnd.js');

const call = (base, method, p, secret, body) => new Promise((resolve, reject) => {
  const data = body ? JSON.stringify(body) : null;
  const req = http.request(new URL(p, base), { method, timeout: 8000, headers: Object.assign({ 'x-offers-secret': secret }, data ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) } : {}) }, (res) => {
    let b = ''; res.on('data', (c) => { b += c; }); res.on('end', () => { let j = null; try { j = JSON.parse(b); } catch (e) {} resolve({ code: res.statusCode, j }); });
  });
  req.on('timeout', () => req.destroy(new Error('no answer in time'))); req.on('error', reject); if (data) req.write(data); req.end();
});

const FIELD = 525001;   // LIJOX's own odd field for "a payment is waiting" (step3-r4.md)

async function run(E, target, via, io, field) {
  const fieldN = field === undefined || field === null || field === '' ? FIELD : Number(field);
  if (!Number.isSafeInteger(fieldN) || fieldN < 64) throw new Error('the field number has to be a whole number, 64 or higher');
  const KEY = /^0[23][0-9a-f]{64}$/;
  if (!KEY.test(String(target || '')) || (via && !KEY.test(String(via)))) throw new Error('give the other node\'s key (66 letters), and optionally the key of a node to go through');
  const core = (io && io.core) || require('../core/lijox_offers_core.js');
  const dataDir = E.OFFERS_DATA_DIR || path.join(__dirname, '..', 'data');
  const secret = (io && io.secret) || fs.readFileSync(E.OFFERS_SECRET_FILE || path.join(dataDir, 'secret'), 'utf8').trim();
  const adapterUrl = (io && io.adapterUrl) || adapterUrlOf(E);
  const f = await call(adapterUrl, 'GET', '/offers/facts?wallet=' + target + '&amount_msat=1000', secret);
  if (f.code !== 200 || !f.j || !KEY.test(String(f.j.self || ''))) throw new Error('the adapter gave no facts (it answered ' + f.code + '): is OFFERS_ON=1 set, and the adapter running?');
  const rnd = () => crypto.randomBytes(32).toString('hex');
  const route = core.route_ending_at(JSON.stringify(via ? [via] : []), target, rnd(), rnd());
  const answer = core.route_ending_at('[]', f.j.self, rnd(), rnd());
  const packet = JSON.parse(core.packet_for(route, fieldN, '', rnd(), answer));
  const c = (io && io.lnd) || lnd.connect(E);
  let status;
  try { status = await lnd.send(c, packet); }
  catch (e1) {
    await call(adapterUrl, 'POST', '/offers/connect', secret, { node: packet.peer, wallet: target });
    status = await lnd.send(c, packet);
  }
  try { if (!(io && io.lnd)) c.client.close(); } catch (e) {}
  return { status, self: f.j.self, sent_to: packet.peer, target, via: via || null, field: fieldN,
    route_path_key: JSON.parse(core.route_parts(route)).path_key, answer_path_key: JSON.parse(core.route_parts(answer)).path_key };
}

// This box's own node key, in full — to hand to the tool on the other box.
async function ownKey(E, io) {
  const dataDir = E.OFFERS_DATA_DIR || path.join(__dirname, '..', 'data');
  const secret = (io && io.secret) || fs.readFileSync(E.OFFERS_SECRET_FILE || path.join(dataDir, 'secret'), 'utf8').trim();
  // the facts call wants a wallet's key; any well-formed key will do, it is not looked at for this
  const f = await call((io && io.adapterUrl) || adapterUrlOf(E), 'GET', '/offers/facts?wallet=0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798&amount_msat=1000', secret);
  if (f.code !== 200 || !f.j || !/^0[23][0-9a-f]{64}$/.test(String(f.j.self || ''))) throw new Error('the adapter gave no facts (it answered ' + f.code + '): is OFFERS_ON=1 set, and the adapter running?');
  return f.j.self;
}

if (require.main === module) {
  const dir = process.env.OFFERS_ADAPTER_DIR || process.cwd();
  const E = Object.assign({ OFFERS_ADAPTER_DIR: dir }, envOf(path.join(dir, '.env')), process.env);
  const words = process.argv.slice(2).map((s) => String(s || '').trim().toLowerCase());
  // the last word is the field number when it is a number; a node's key is 66 letters
  const field = words.length && /^[0-9]{2,12}$/.test(words[words.length - 1]) ? words.pop() : undefined;
  const [target, via] = words;
  if (target === 'key') {
    ownKey(E).then((k) => { console.log('This box\'s node key:'); console.log(k); }).catch((e) => { console.log('STOPPED: ' + (e && e.message || e)); process.exit(1); });
  } else {
    run(E, target, via, undefined, field).then((r) => {
      console.log('SENT: one message with field ' + r.field + (r.field % 2 ? ' (odd)' : ' (even)') + ' for node ' + r.target.slice(0, 16) + '…' + (r.via ? ', through node ' + r.via.slice(0, 16) + '…' : ', straight to it') + '.');
      console.log('LND said: ' + r.status);
      console.log('The route\'s first path key: ' + r.route_path_key + (r.via ? '   (the other node is handed the NEXT path key, worked out from this one)' : '   (the other node\'s journal should show this path key: its first 20 and last 8 letters)'));
      console.log('The route to answer by ends at this box\'s node; its path key: ' + r.answer_path_key);
      console.log('Now read the OTHER box\'s helper journal: one new line that starts "a message that ends at this node".');
    }).catch((e) => { console.log('NOT SENT: ' + (e && e.message || e)); process.exit(1); });
  }
}

module.exports = { run, ownKey, FIELD };
