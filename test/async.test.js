'use strict';
// lijox-offers 0.4.0 — THE RECEIVING SIDE OF ASYNC PAYMENTS (BOLT 12 Step 3; the wallet repository's
// docs/design/bolt12/step3-r3.md section 2 and step3-r5.md), against a STAND-IN LND and a STAND-IN ADAPTER, with the
// real core and real, signed static invoices (fixtures.json — made by the library's own builder with the code's key).
//   o  off unless OFFERS_ASYNC=1: nothing is kept, nothing is handed out
//   s  a wallet's static invoice: taken only when it is that wallet's code's, in date, with its path keys
//   a  an ask while the wallet is closed and has room: the static invoice first, today's invoice after it; in every
//      other case today's invoice alone
//   w  "a payment is waiting" (field 72): the wallet by its path key, the route to answer by kept, the push asked
//      for; "send it now" (field 74) when the wallet's channel is active; what is dropped
//   p  THE PAYING SIDE: the adapter holds a payment for a wallet here — "a payment is waiting" goes out on the
//      payee's routes with a route to answer by that ends at this node; "send it now" on that route has the adapter
//      let the payment go; a payee at this same provider gets no message — its channel being active lets it go
//   OFFERS_ADAPTER_DIR=<the adapter's folder, for its two gRPC libraries> node test/async.test.js   (needs openssl)
const fs = require('fs'); const os = require('os'); const path = require('path'); const http = require('http'); const { execFileSync } = require('child_process');
process.env.GRPC_SSL_CIPHER_SUITES = 'HIGH+ECDSA';
const ADAPTER_DIR = process.env.OFFERS_ADAPTER_DIR || ['lijox-adapter', 'lijox-lnd-adapter'].map((n) => require('path').join(__dirname, '..', '..', n)).find((d) => require('fs').existsSync(d)) || require('path').join(__dirname, '..', '..', 'lijox-lnd-adapter');   // the adapter's checkout beside this one (its two gRPC libraries), or OFFERS_ADAPTER_DIR
const grpc = require(require.resolve('@grpc/grpc-js', { paths: [ADAPTER_DIR] })); const protoLoader = require(require.resolve('@grpc/proto-loader', { paths: [ADAPTER_DIR] }));
const helper = require('../helper.js'); const lnd = require('../lnd.js');
const F = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures.json'), 'utf8'));
let pass = 0, fail = 0; const check = (ok, m, extra) => { (ok ? pass++ : fail++); console.log((ok ? '  ok · ' : '  FAIL · ') + m + (!ok && extra !== undefined ? ' — ' + JSON.stringify(extra).slice(0, 500) : '')); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms) => { const t0 = Date.now(); while (Date.now() - t0 < (ms || 4000)) { if (fn()) return true; await sleep(25); } return false; };

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lijox-offers-a-'));
const keyFile = path.join(dir, 'key.pem'), certFile = path.join(dir, 'cert.pem'), macFile = path.join(dir, 'offers.macaroon.hex');
execFileSync('openssl', ['ecparam', '-genkey', '-name', 'prime256v1', '-noout', '-out', keyFile]);
execFileSync('openssl', ['req', '-new', '-x509', '-key', keyFile, '-out', certFile, '-days', '1', '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost'], { stdio: 'ignore' });
const MAC = 'cd'.repeat(152); fs.writeFileSync(macFile, MAC + '\n');
const protoFile = path.join(dir, 'l.proto'); fs.writeFileSync(protoFile, lnd.PROTO);
const service = grpc.loadPackageDefinition(protoLoader.loadSync(protoFile, { keepCase: true, longs: String, enums: String, defaults: true, oneofs: true })).lnrpc.Lightning.service;

// the stand-in LND
const L = { sends: [], listeners: [] };
const server = new grpc.Server();
server.addService(service, {
  SubscribeOnionMessages(call) { L.listeners.push(call); },
  SendOnionMessage(call, cb) { L.sends.push({ peer: Buffer.from(call.request.peer).toString('hex'), onion: Buffer.from(call.request.onion).length }); cb(null, { status: 'onion message sent successfully' }); },
});
const replyOf = (r) => ({ introduction_node: Buffer.from(r.first_node, 'hex'), blinding_point: Buffer.from(r.path_key, 'hex'), blinded_hops: r.hops.map((h) => ({ blinded_node: Buffer.from(h.node, 'hex'), encrypted_data: Buffer.from(h.data, 'hex') })) });
const push = (u) => { for (const l of L.listeners) l.write(u); };
const ask = (requestHex) => push({ peer: Buffer.from(F.channel_node, 'hex'), path_key: Buffer.alloc(33, 2), onion: Buffer.alloc(8), encrypted_recipient_data: Buffer.alloc(50), custom_records: { 64: Buffer.from(requestHex, 'hex') }, reply_path: replyOf(F.answer_route) });
const sendNow = (pathKeyHex) => push({ peer: Buffer.from(F.channel_node, 'hex'), path_key: Buffer.from(pathKeyHex, 'hex'), onion: Buffer.alloc(8), encrypted_recipient_data: Buffer.alloc(50), custom_records: { 74: Buffer.alloc(0) } });
const waiting = (pathKeyHex, route) => push(Object.assign({ peer: Buffer.from(F.channel_node, 'hex'), path_key: Buffer.from(pathKeyHex, 'hex'), onion: Buffer.alloc(8), encrypted_recipient_data: Buffer.alloc(50), custom_records: { 72: Buffer.alloc(0) } }, route ? { reply_path: replyOf(route) } : {}));

// the stand-in adapter
const A = { room: true, active: undefined, wakes: [], connects: [], gos: [], goAnswer: { ok: true, state: 'let_go' }, goDown: false };
const adapterServer = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://127.0.0.1'); let body = '';
  req.on('data', (c) => { body += c; }); req.on('end', () => {
    const end = (o) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
    if (u.pathname === '/offers/facts') return end(Object.assign({ self: F.provider, height: 930000, room: A.room }, A.active === undefined ? {} : { active: A.active }));
    if (u.pathname === '/offers/wake') { A.wakes.push(JSON.parse(body).wallet); return end({ ok: true }); }
    if (u.pathname === '/offers/hold_go') { if (A.goDown) { res.writeHead(500); return res.end('{}'); } A.gos.push(JSON.parse(body)); return end(A.goAnswer); }
    if (u.pathname === '/offers/connect') { A.connects.push(JSON.parse(body).node); return end({ ok: true }); }
    res.writeHead(404); res.end('{}');
  });
});
const WALLET = '0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798';
const OTHER = '02c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee5';
const entry = (n) => ({ hash: require('crypto').createHash('sha256').update('async entry ' + n).digest('hex'), routes: F.payment_routes, last_block: 934000 });

(async () => {
  const lndPort = await new Promise((res, rej) => server.bindAsync('localhost:0', grpc.ServerCredentials.createSsl(null, [{ private_key: fs.readFileSync(keyFile), cert_chain: fs.readFileSync(certFile) }]), (e, p) => e ? rej(e) : res(p)));
  await new Promise((r) => adapterServer.listen(0, '127.0.0.1', r));
  const base = { OFFERS_ADAPTER_DIR: ADAPTER_DIR, LND_GRPC_ENDPOINT: 'localhost:' + lndPort, LND_TLS_CERT_PATH: certFile, OFFERS_MACAROON_FILE: macFile, OFFERS_PORT: '0', OFFERS_ADAPTER_URL: 'http://127.0.0.1:' + adapterServer.address().port };
  const startOne = async (extra, dataName) => {
    const dataDir = path.join(dir, dataName); const lines = [];
    const h = await helper.start(Object.assign({}, base, { OFFERS_DATA_DIR: dataDir }, extra), { say: (l) => lines.push(l) });
    const secret = fs.readFileSync(path.join(dataDir, 'secret'), 'utf8').trim();
    const call = (method, p, body) => new Promise((resolve) => {
      const data = body ? JSON.stringify(body) : null;
      const req = http.request({ host: '127.0.0.1', port: h.port, path: p, method, headers: Object.assign({ 'x-offers-secret': secret }, data ? { 'content-type': 'application/json' } : {}) }, (res) => { let b = ''; res.on('data', (c) => { b += c; }); res.on('end', () => { let j = null; try { j = JSON.parse(b); } catch (e) {} resolve({ code: res.statusCode, j }); }); });
      if (data) req.write(data); req.end();
    });
    return { h, lines, call, dataDir };
  };

  // ── o: off unless OFFERS_ASYNC=1 ──
  {
    const { h, lines, call } = await startOne({}, 'off');
    await until(() => L.listeners.length === 1);
    await call('POST', '/offer/put', { wallet: WALLET, offer: F.offer, secret: F.offer_secret, entries: [entry(1), entry(2)] });
    let r = await call('GET', '/offer/free?wallet=' + WALLET);
    check(h.asyncOn === false && r.j.async === false && r.j.static_until === 0, 'o1 off: the helper says so to a wallet', r.j);
    r = await call('POST', '/offer/static', { wallet: WALLET, static_invoice: F.static_invoice, path_keys: [F.static_path_key] });
    check(r.j.ok === false && r.j.error === 'async_off', 'o2 off: a static invoice is not taken', r.j);
    A.active = false; const n = L.sends.length; ask(F.requests.small);
    check(await until(() => L.sends.length === n + 1) && !(await until(() => L.sends.length > n + 1, 300)), 'o3 off: a closed wallet\'s ask is answered with today\'s invoice alone');
    waiting(F.static_path_key, F.waiting_answer_route);
    check(await until(() => lines.some((l) => /a message that ends at this node/.test(l) && /field\(s\) 72/.test(l))) && A.wakes.length === 0, 'o4 off: "a payment is waiting" is written into the journal and nothing else is done');
    await h.stop(); L.listeners.length = 0;
  }

  // ── on ──
  A.active = undefined; A.wakes = [];
  const { h, lines, call, dataDir } = await startOne({ OFFERS_ASYNC: '1', OFFERS_ASYNC_LOOK_MS: '100' }, 'on');
  await until(() => L.listeners.length === 1);
  check(h.asyncOn === true && lines.some((l) => /async payments are ON here/.test(l)), 'o5 on: the start says so');
  await call('POST', '/offer/put', { wallet: WALLET, offer: F.offer, secret: F.offer_secret, entries: [entry(1), entry(2), entry(3), entry(4), entry(5), entry(6)] });
  await call('POST', '/offer/put', { wallet: OTHER, offer: F.other_offer, secret: F.other_offer_secret, entries: [entry(11)] });

  // ── s: the static invoice ──
  let r = await call('GET', '/offer/free?wallet=' + WALLET);
  check(r.j.async === true && r.j.static_until === 0, 's1 on, and nothing kept yet', r.j);
  r = await call('POST', '/offer/static', { wallet: WALLET, static_invoice: F.static_invoice_of_the_other_offer, path_keys: [F.static_path_key] });
  check(r.code === 400 && r.j.error === 'not_this_offer', 's2 another wallet\'s static invoice is refused', r.j);
  r = await call('POST', '/offer/static', { wallet: WALLET, static_invoice: F.static_invoice_run_out, path_keys: [F.static_path_key] });
  check(r.code === 400 && r.j.error === 'out_of_date', 's3 one that has run out is refused', r.j);
  r = await call('POST', '/offer/static', { wallet: WALLET, static_invoice: F.static_invoice, path_keys: [] });
  const r2 = await call('POST', '/offer/static', { wallet: WALLET, static_invoice: F.static_invoice, path_keys: ['zz'] });
  check(r.j.error === 'bad_path_keys' && r2.j.error === 'bad_path_keys', 's4 no path key, or one that is no key: refused', [r.j, r2.j]);
  r = await call('POST', '/offer/static', { wallet: WALLET, static_invoice: F.static_invoice.slice(0, -4) + 'ffff', path_keys: [F.static_path_key] });
  check(r.code === 400 && r.j.error === 'bad_static_invoice', 's5 a changed byte: refused (the signature)', r.j);
  r = await call('POST', '/offer/static', { wallet: WALLET, static_invoice: F.static_invoice, path_keys: [F.static_path_key] });
  check(r.j.ok === true && r.j.until > 1800000000 && r.j.path_keys === 1, 's6 the wallet\'s own is kept', r.j);
  r = await call('GET', '/offer/free?wallet=' + WALLET);
  check(r.j.static_until > 1800000000 && /^[0-9a-f]{64}$/.test(r.j.static_id), 's7 the wallet reads back that it is held', r.j);
  r = await call('POST', '/offer/static', { wallet: OTHER, static_invoice: F.static_invoice_of_the_other_offer, path_keys: [F.static_path_key] });
  check(r.code === 400 && r.j.error === 'taken', 's8 a path key is one wallet\'s only', r.j);
  r = await call('POST', '/offer/static', { wallet: OTHER, static_invoice: F.static_invoice_of_the_other_offer, path_keys: [F.static_path_key_of_the_other] });
  check(r.j.ok === true, 's9 the other wallet\'s own, with its own path key, is kept', r.j);
  r = await call('POST', '/offer/static', { wallet: WALLET, static_invoice: F.static_invoice_again, path_keys: [F.static_path_key_again] });
  check(r.j.ok === true && h.state.byPathKey[F.static_path_key] === WALLET && h.state.byPathKey[F.static_path_key_again] === WALLET && h.state.wallets[WALLET].path_keys.length === 2, 's10 a newer one takes its place; the path key of the earlier one stays known while that one could still be in a payer\'s hands', r.j);

  // ── a: an ask ──
  const sends = async (fn, want, ms) => { const n = L.sends.length; fn(); const ok = await until(() => L.sends.length === n + want, 4000); await sleep(ms || 250); return ok && L.sends.length === n + want ? L.sends.slice(n) : null; };
  A.active = false; A.room = true;
  let got = await sends(() => ask(F.requests.small), 2);
  check(!!got && got[0].peer === F.answer_route_first_node && got[1].peer === F.answer_route_first_node && lines.some((l) => /the wallet is closed: its static invoice →/.test(l)), 'a1 the wallet is closed and has room: two messages go to the payer — the static invoice, then today\'s invoice', got);
  A.active = true;
  got = await sends(() => ask(F.requests.small_by_another_payer), 1);
  check(!!got, 'a2 the wallet\'s channel is active: today\'s invoice alone');
  A.active = undefined;
  got = await sends(() => ask(F.requests.small), 1);
  check(!!got, 'a3 an adapter that does not say whether the channel is active: today\'s invoice alone');
  A.active = false;
  got = await sends(() => ask(F.requests.for_the_code), 1);
  check(!!got, 'a4 a code for an amount and a memo has no static invoice: today\'s invoice alone');
  A.room = false;
  got = await sends(() => ask(F.requests.big), 1);
  check(!!got && lines.some((l) => /refused \("This wallet cannot receive this amount right now"\)/.test(l)), 'a5 no room: no static invoice (a new channel is never opened by one) — the answer of 0.3.0');
  A.room = true;
  r = await call('POST', '/offer/invoice', { request: F.requests.small });
  check(r.j.ok === true && r.j.static_invoice === F.static_invoice_again && typeof r.j.invoice === 'string', 'a6 asked inside a connection while the wallet is closed: the static invoice beside the invoice', Object.keys(r.j || {}));
  A.active = true;
  r = await call('POST', '/offer/invoice', { request: F.requests.small });
  check(r.j.ok === true && r.j.static_invoice === undefined, 'a7 and none beside it while the channel is active', Object.keys(r.j || {}));

  // ── w: "a payment is waiting" ──
  A.active = false; A.wakes = [];
  let n0 = L.sends.length; waiting(F.static_path_key, F.waiting_answer_route);
  check(await until(() => A.wakes.length === 1) && A.wakes[0] === WALLET && lines.some((l) => /"a payment is waiting" kept/.test(l)) && h.state.wallets[WALLET].waiting.length === 1 && L.sends.length === n0,
    'w1 for a closed wallet: found by its path key, the route to answer by kept, the push asked of the adapter, nothing sent', [A.wakes, h.state.wallets[WALLET].waiting]);
  check(JSON.parse(fs.readFileSync(path.join(dataDir, 'offers.json'), 'utf8')).wallets[WALLET].waiting.length === 1, 'w2 it is in the file (a restart keeps it)');
  waiting(F.static_path_key, F.waiting_answer_route);
  check(await until(() => lines.some((l) => /again \(already kept\)/.test(l))) && A.wakes.length === 1 && h.state.wallets[WALLET].waiting.length === 1, 'w3 the same message again: kept once, no second push');
  await sleep(350);
  check(L.sends.length === n0, 'w4 while the wallet stays closed nothing is sent, however often the helper looks');
  A.active = true;
  check(await until(() => L.sends.length === n0 + 1) && L.sends[n0].peer === F.other_provider && lines.some((l) => /its channel is active: "send it now" →/.test(l)), 'w5 the wallet\'s channel is active: "send it now" goes to the route\'s first node', L.sends.slice(n0));
  check(await until(() => h.state.wallets[WALLET].waiting.length === 0) && JSON.parse(fs.readFileSync(path.join(dataDir, 'offers.json'), 'utf8')).wallets[WALLET].waiting.length === 0, 'w6 and the kept route is gone, in the file too');
  n0 = L.sends.length; A.wakes = []; waiting(F.static_path_key_again, F.waiting_answer_route);
  check(await until(() => L.sends.length === n0 + 1) && A.wakes.length === 0, 'w7 for a wallet whose channel is active (the newer static invoice\'s path key): "send it now" at once, no push');
  n0 = L.sends.length; const before = lines.length;
  waiting('02' + '77'.repeat(32), F.waiting_answer_route);
  check(await until(() => lines.slice(before).some((l) => /on a path key no wallet here has/.test(l))) && L.sends.length === n0, 'w8 a path key no wallet has: dropped');
  waiting(F.static_path_key, null);
  check(await until(() => lines.slice(before).some((l) => /came with no route to answer by/.test(l))) && L.sends.length === n0, 'w9 no route to answer by: dropped');
  waiting(F.static_path_key, F.answer_route_starting_here);
  check(await until(() => lines.slice(before).some((l) => /the route to answer by starts at this box/.test(l))) && L.sends.length === n0, 'w10 a route to answer by that starts at this box: dropped');
  // a wallet's own call is a look too
  A.active = false; A.wakes = []; waiting(F.static_path_key_of_the_other, F.waiting_answer_route);
  await until(() => A.wakes.length === 1);
  await h.stop(); L.listeners.length = 0;
  // after a restart with the look far apart: the wallet's own call (it is open) sends "send it now"
  const again = await startOne({ OFFERS_ASYNC: '1', OFFERS_ASYNC_LOOK_MS: '600000' }, 'on');
  await until(() => L.listeners.length === 1);
  check(again.h.state.wallets[OTHER].waiting.length === 1, 'w11 after a restart the kept message is still there');
  A.active = true; n0 = L.sends.length;
  await again.call('GET', '/offer/free?wallet=' + OTHER);
  check(await until(() => L.sends.length === n0 + 1) && again.h.state.wallets[OTHER].waiting.length === 0, 'w12 the wallet calls the helper (it is open): "send it now" goes out then');
  // ── p: the paying side ──
  {
    const core = require('../core/lijox_offers_core.js'); const rnd = () => require('crypto').randomBytes(32).toString('hex');
    const P = again; const PAYER = OTHER; const HASH = 'c1'.repeat(32), HASH2 = 'c2'.repeat(32), HASH3 = 'c3'.repeat(32);
    const far = core.route_ending_at('[]', F.other_provider, rnd(), rnd());                    // a payee at another provider
    const farVia = core.route_ending_at(JSON.stringify([F.channel_node]), F.other_provider, rnd(), rnd());
    A.active = false; A.wakes = []; A.gos = []; n0 = L.sends.length; const b0 = P.lines.length;
    let r = await P.call('POST', '/hold/waiting', { wallet: PAYER, payment_hash: HASH, routes: [far, farVia] });
    check(r.j.ok === true && r.j.sent === 2 && r.j.local === false && L.sends.length === n0 + 2 && L.sends[n0].peer === F.other_provider && L.sends[n0 + 1].peer === F.channel_node,
      'p1 a payment is held here: "a payment is waiting" goes out on each of the payee\'s routes, to each route\'s first node', [r.j, L.sends.slice(n0)]);
    const keys = Object.keys(P.h.state.holds || {});
    check(keys.length === 2 && keys.every((k) => /^0[23][0-9a-f]{64}$/.test(k) && P.h.state.holds[k].hash === HASH && P.h.state.holds[k].wallet === PAYER) && JSON.parse(fs.readFileSync(path.join(P.dataDir, 'offers.json'), 'utf8')).holds[keys[0]].hash === HASH,
      'p2 the path key "send it now" will arrive with is kept beside the payment\'s hash, in the file too', P.h.state.holds);
    r = await P.call('GET', '/health');
    check(r.j.async && r.j.async.on === true && r.j.async.holds === 2 && r.j.async.statics >= 1, 'p3 the health answer carries the numbers for the Console card', r.j.async);
    sendNow('02' + '55'.repeat(32));
    check(await until(() => P.lines.slice(b0).some((l) => /"send it now" came from peer .* on a path key no payment held here has/.test(l))) && A.gos.length === 0, 'p4 "send it now" on a path key no held payment has: dropped, nothing let go');
    A.goDown = true; sendNow(keys[0]);
    check(await until(() => P.lines.slice(b0).some((l) => /the adapter did not answer — asked again at the next look/.test(l))) && P.h.state.holds[keys[0]].go === true, 'p5 "send it now" while the adapter does not answer: kept, to be asked again');
    A.goDown = false; await P.h.stop(); L.listeners.length = 0;
    const P2 = await startOne({ OFFERS_ASYNC: '1', OFFERS_ASYNC_LOOK_MS: '100' }, 'on');
    await until(() => L.listeners.length === 1);
    check(await until(() => A.gos.length === 1) && A.gos[0].payment_hash === HASH && await until(() => Object.keys(P2.h.state.holds || {}).length === 0), 'p6 after a restart the look asks again: the adapter lets the payment go, and both routes kept for it are forgotten', [A.gos, P2.h.state.holds]);
    // "send it now" arriving in the ordinary way
    A.gos = []; r = await P2.call('POST', '/hold/waiting', { wallet: PAYER, payment_hash: HASH2, routes: [far] });
    const k2 = Object.keys(P2.h.state.holds)[0]; sendNow(k2);
    check(r.j.sent === 1 && await until(() => A.gos.length === 1) && A.gos[0].payment_hash === HASH2 && /send it now/.test(A.gos[0].how) && await until(() => Object.keys(P2.h.state.holds).length === 0) && P2.lines.some((l) => /"send it now" came for its held payment .*: the adapter let it go/.test(l)),
      'p7 "send it now" on the kept route: the adapter is told to let THAT payment go', A.gos);
    // a hold that ended at the adapter
    A.gos = []; A.goAnswer = { ok: false, state: 'cancelled' };
    await P2.call('POST', '/hold/waiting', { wallet: PAYER, payment_hash: HASH3, routes: [far] }); sendNow(Object.keys(P2.h.state.holds)[0]);
    check(await until(() => P2.lines.some((l) => /the adapter no longer held it/.test(l))) && Object.keys(P2.h.state.holds).length === 0, 'p8 "send it now" for a hold the adapter has ended: said, and forgotten');
    A.goAnswer = { ok: true, state: 'let_go' };
    await P2.call('POST', '/hold/waiting', { wallet: PAYER, payment_hash: HASH3, routes: [far] });
    r = await P2.call('POST', '/hold/ended', { wallet: PAYER, payment_hash: HASH3 });
    check(r.j.ok === true && r.j.dropped === 1 && Object.keys(P2.h.state.holds).length === 0, 'p9 the adapter says a hold has ended: what was kept for it is dropped', r.j);
    // the payee is a wallet of this same provider
    const hereSecret = rnd(); const here = core.route_ending_at('[]', F.provider, rnd(), hereSecret); const hereKey = JSON.parse(core.route_parts(here)).path_key;
    r = await P2.call('POST', '/offer/static', { wallet: WALLET, static_invoice: F.static_invoice, path_keys: [hereKey] });
    check(r.j.ok === true, 'p10 (a wallet here whose route for "a payment is waiting" ends at this box)', r.j);
    A.active = false; A.wakes = []; A.gos = []; n0 = L.sends.length;
    r = await P2.call('POST', '/hold/waiting', { wallet: PAYER, payment_hash: HASH, routes: [here] });
    check(r.j.ok === true && r.j.local === true && r.j.sent === 0 && L.sends.length === n0 && P2.h.state.wallets[WALLET].waiting.some((x) => x.local === HASH), 'p11 payer and payee at this provider: no message is sent; the held payment is noted for the payee', [r.j, P2.h.state.wallets[WALLET].waiting]);
    const viaBack = core.route_ending_at(JSON.stringify([F.channel_node]), F.provider, rnd(), rnd());   // the payee's other route: through another node, back to this box
    r = await P2.call('POST', '/hold/waiting', { wallet: PAYER, payment_hash: HASH, routes: [viaBack, here] });
    check(r.j.ok === true && r.j.local === true && r.j.sent === 0 && L.sends.length === n0 && Object.keys(P2.h.state.holds).length === 0, '0.4.1 p11b the payee is here and has a second route through another node: still no message on any route, and nothing kept for an answer', [r.j, L.sends.slice(n0), P2.h.state.holds]);
    check(await until(() => A.wakes.length === 1) && A.wakes[0] === WALLET && A.gos.length === 0, 'p12 the payee\'s wallet is closed: the push is asked for, nothing is let go');
    A.active = true;
    check(await until(() => A.gos.length === 1) && A.gos[0].payment_hash === HASH && /channel at this provider is active/.test(A.gos[0].how) && await until(() => !P2.h.state.wallets[WALLET].waiting.some((x) => x.local)), 'p13 the payee\'s channel is active: the adapter lets the held payment go', A.gos);
    r = await P2.call('POST', '/hold/waiting', { wallet: PAYER, payment_hash: HASH2, routes: [core.route_ending_at('[]', F.provider, rnd(), rnd())] });
    check(r.j.ok === false && r.j.error === 'not_sent' && /no wallet here has/.test(r.j.words), 'p14 a route that ends at this box on a path key no wallet has: nothing is noted, and the adapter is told so', r.j);
    r = await P2.call('POST', '/hold/waiting', { wallet: PAYER, payment_hash: 'zz', routes: [far] });
    const r3 = await P2.call('POST', '/hold/waiting', { wallet: PAYER, payment_hash: HASH2, routes: [] });
    check(r.j.error === 'bad_request' && r3.j.error === 'bad_request', 'p15 a call that is not whole is refused');
    again.lines.push(...P2.lines); await P2.h.stop(); L.listeners.length = 0;
    const off = await startOne({}, 'off2');
    r = await off.call('POST', '/hold/waiting', { wallet: PAYER, payment_hash: HASH, routes: [far] });
    check(r.j.ok === false && r.j.error === 'async_off', 'p16 a helper with async payments off sends nothing and says so', r.j);
    await off.h.stop(); L.listeners.length = 0;
  }
  const text = lines.concat(again.lines).join('\n');
  check(!text.includes(WALLET) && !text.includes(F.offer_secret) && !text.includes(F.static_path_key) && !/[0-9a-f]{80,}/.test(text), 'z1 no key in full, no static invoice and no request is printed');

  server.forceShutdown(); adapterServer.close(); try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) {}
  console.log((fail ? 'FAIL' : 'PASS') + ' · test/async.test.js · ' + pass + ' ok, ' + fail + ' failed');
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.log('FAIL · the test stopped: ' + (e && e.stack || e)); process.exit(1); });
