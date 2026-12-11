'use strict';
// lijox-offers — the whole helper against a STAND-IN LND (the two calls over TLS, checking the macaroon) and a
// STAND-IN ADAPTER (the facts and the connect), with the real core and real signed requests (fixtures.json).
// The stand-in LND cannot open an onion packet; what is inside an answer is shown by the core's own tests and by
// answerer.test.js. Here: that the parts work together.
//   OFFERS_ADAPTER_DIR=<the adapter's folder, for its two gRPC libraries> node test/helper.test.js   (needs openssl)
const fs = require('fs'); const os = require('os'); const path = require('path'); const http = require('http'); const { execFileSync } = require('child_process');
process.env.GRPC_SSL_CIPHER_SUITES = 'HIGH+ECDSA';
const ADAPTER_DIR = process.env.OFFERS_ADAPTER_DIR || ['lijox-adapter', 'lijox-lnd-adapter'].map((n) => require('path').join(__dirname, '..', '..', n)).find((d) => require('fs').existsSync(d)) || require('path').join(__dirname, '..', '..', 'lijox-lnd-adapter');   // the adapter's checkout beside this one (its two gRPC libraries), or OFFERS_ADAPTER_DIR
const grpc = require(require.resolve('@grpc/grpc-js', { paths: [ADAPTER_DIR] })); const protoLoader = require(require.resolve('@grpc/proto-loader', { paths: [ADAPTER_DIR] }));
const helper = require('../helper.js'); const lnd = require('../lnd.js');
const F = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures.json'), 'utf8'));
let pass = 0, fail = 0; const check = (ok, m, extra) => { (ok ? pass++ : fail++); console.log((ok ? '  ok · ' : '  FAIL · ') + m + (!ok && extra !== undefined ? ' — ' + JSON.stringify(extra).slice(0, 400) : '')); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms) => { const t0 = Date.now(); while (Date.now() - t0 < (ms || 4000)) { if (fn()) return true; await sleep(25); } return false; };

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lijox-offers-h-'));
const keyFile = path.join(dir, 'key.pem'), certFile = path.join(dir, 'cert.pem'), macFile = path.join(dir, 'offers.macaroon.hex'), dataDir = path.join(dir, 'data');
execFileSync('openssl', ['ecparam', '-genkey', '-name', 'prime256v1', '-noout', '-out', keyFile]);
execFileSync('openssl', ['req', '-new', '-x509', '-key', keyFile, '-out', certFile, '-days', '1', '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost'], { stdio: 'ignore' });
const MAC = 'cd'.repeat(152); fs.writeFileSync(macFile, MAC + '\n');
const protoFile = path.join(dir, 'l.proto'); fs.writeFileSync(protoFile, lnd.PROTO);
const service = grpc.loadPackageDefinition(protoLoader.loadSync(protoFile, { keepCase: true, longs: String, enums: String, defaults: true, oneofs: true })).lnrpc.Lightning.service;

// the stand-in LND
const L = { sends: [], macs: new Set(), listeners: [], failNext: 0 };
const server = new grpc.Server();
server.addService(service, {
  SubscribeOnionMessages(call) { L.macs.add(String(call.metadata.get('macaroon')[0] || '')); L.listeners.push(call); },
  SendOnionMessage(call, cb) {
    L.macs.add(String(call.metadata.get('macaroon')[0] || ''));
    if (L.failNext > 0) { L.failNext--; return cb({ code: grpc.status.UNAVAILABLE, details: 'peer not connected' }); }
    L.sends.push({ peer: Buffer.from(call.request.peer).toString('hex'), pk: Buffer.from(call.request.path_key).length, onion: Buffer.from(call.request.onion).length });
    cb(null, { status: 'onion message sent successfully' });
  },
});
const ask = (requestHex, route) => {
  const r = route || F.answer_route;
  const u = { peer: Buffer.from(F.channel_node, 'hex'), path_key: Buffer.alloc(33, 2), onion: Buffer.alloc(8), encrypted_recipient_data: Buffer.alloc(50), custom_records: { 64: Buffer.from(requestHex, 'hex') },
    reply_path: { introduction_node: Buffer.from(r.first_node, 'hex'), blinding_point: Buffer.from(r.path_key, 'hex'), blinded_hops: r.hops.map((h) => ({ blinded_node: Buffer.from(h.node, 'hex'), encrypted_data: Buffer.from(h.data, 'hex') })) } };
  for (const l of L.listeners) l.write(u);
};

// the stand-in adapter
const A = { room: true, facts: [], connects: [], connectWallets: [], secretSeen: new Set(), jitOffered: undefined, jitAsks: [], jitAnswer: null };   // 0.3.0: jitOffered undefined — an adapter before 0.151.0 (its facts name no jit, and it does not know /offers/jit)
const adapterServer = http.createServer((req, res) => {
  A.secretSeen.add(String(req.headers['x-offers-secret'] || ''));
  const u = new URL(req.url, 'http://127.0.0.1'); let body = '';
  req.on('data', (c) => { body += c; }); req.on('end', () => {
    const end = (o) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
    if (u.pathname === '/offers/facts') { A.facts.push({ wallet: u.searchParams.get('wallet'), amount: u.searchParams.get('amount_msat') }); return end(Object.assign({ self: F.provider, height: 930000, room: A.room }, A.jitOffered === undefined ? {} : { jit: A.jitOffered })); }
    if (u.pathname === '/offers/jit' && A.jitOffered !== undefined) { const j = JSON.parse(body); A.jitAsks.push(j); return end(typeof A.jitAnswer === 'function' ? A.jitAnswer(j) : A.jitAnswer); }
    if (u.pathname === '/offers/connect') { const j = JSON.parse(body); A.connects.push(j.node); A.connectWallets.push(j.wallet); return end({ ok: true }); }
    res.writeHead(404); res.end('{}');
  });
});

const WALLET = '0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798';
const entry = (n) => ({ hash: require('crypto').createHash('sha256').update('entry ' + n).digest('hex'), routes: F.payment_routes, last_block: 934000 });

(async () => {
  const lndPort = await new Promise((res, rej) => server.bindAsync('localhost:0', grpc.ServerCredentials.createSsl(null, [{ private_key: fs.readFileSync(keyFile), cert_chain: fs.readFileSync(certFile) }]), (e, p) => e ? rej(e) : res(p)));
  await new Promise((r) => adapterServer.listen(0, '127.0.0.1', r));
  const E = { OFFERS_ADAPTER_DIR: ADAPTER_DIR, LND_GRPC_ENDPOINT: 'localhost:' + lndPort, LND_TLS_CERT_PATH: certFile, OFFERS_MACAROON_FILE: macFile, OFFERS_DATA_DIR: dataDir, OFFERS_PORT: '0', OFFERS_ADAPTER_URL: 'http://127.0.0.1:' + adapterServer.address().port };
  const lines = []; let h = await helper.start(E, { say: (l) => lines.push(l) });
  const secret = fs.readFileSync(path.join(dataDir, 'secret'), 'utf8').trim();
  const call = (method, p, body, sec) => new Promise((resolve) => {
    const data = body ? JSON.stringify(body) : null;
    const req = http.request({ host: '127.0.0.1', port: h.port, path: p, method, headers: Object.assign({ 'x-offers-secret': sec === undefined ? secret : sec }, data ? { 'content-type': 'application/json' } : {}) }, (res) => { let b = ''; res.on('data', (c) => { b += c; }); res.on('end', () => resolve({ code: res.statusCode, j: JSON.parse(b || '{}') })); });
    if (data) req.write(data); req.end();
  });
  await until(() => L.listeners.length === 1);

  console.log('a · start, the adapter\'s calls, registering');
  let r = await call('GET', '/health');
  check(h.port !== 8792 && r.code === 200 && r.j.ok && r.j.version === '0.4.2' && r.j.core === '0.4.0' && r.j.wallets === 0 && (fs.statSync(path.join(dataDir, 'secret')).mode & 0o777) === 0o600, 'a1 the helper is up; its secret file was made with mode 600', r.j);
  check((await call('GET', '/health', null, 'wrong')).code === 401 && (await call('POST', '/offer/put', { wallet: WALLET }, '')).code === 401, 'a2 a call without the secret is refused');
  r = await call('POST', '/offer/put', { wallet: WALLET, offer: F.offer, secret: F.offer_secret, entries: [entry(0), entry(1), entry(2)] });
  check(r.code === 200 && r.j.ok && r.j.free === 3 && r.j.added === 3, 'a3 a wallet\'s offer and three entries are registered', r.j);
  r = await call('POST', '/offer/put', { wallet: WALLET, offer: F.offer, secret: F.other_offer_secret, entries: [] });
  check(r.code === 400 && r.j.error === 'wrong_key', 'a4 a private key that is not the offer\'s is refused in words', r);

  console.log('b · an ask arrives as an onion message');
  ask(F.requests.small);
  check(await until(() => L.sends.length === 1) && L.sends[0].peer === F.answer_route_first_node && L.sends[0].pk === 33 && L.sends[0].onion === 1366, 'b1 the answer is sent through LND to the first node of the route to answer by', L.sends);
  check(A.facts.length === 1 && A.facts[0].wallet === WALLET && A.facts[0].amount === '250000' && [...A.secretSeen].join() === secret, 'b2 the adapter was asked the facts for that wallet and amount, with the secret', A.facts);
  ask(F.requests.small); ask(F.requests.small);
  check(await until(() => L.sends.length === 3) && (await call('GET', '/offer/free?wallet=' + WALLET)).j.free === 2, 'b3 the same ask twice more: two more sends, still ONE entry taken');
  check([...L.macs].join() === MAC, 'b4 every call to LND carried the helper\'s key');

  console.log('c · a refusal, a send that needs a connection first, an ask that is not ours');
  A.room = false; ask(F.requests.big);
  check(await until(() => L.sends.length === 4) && (await call('GET', '/offer/free?wallet=' + WALLET)).j.free === 2 && lines.some((l) => /refused \("This wallet cannot receive this amount right now"\)/.test(l)), 'c1 no room: a refusal is sent, no entry is taken');
  A.room = true; L.failNext = 1; ask(F.requests.big);
  check(await until(() => L.sends.length === 5) && A.connects.length === 1 && A.connects[0] === F.answer_route_first_node && A.connectWallets[0] === WALLET, 'c2 LND could not send: the adapter is asked to connect to that node (for the wallet whose offer it is), then the send goes through', A.connects);
  const n = L.sends.length; ask(F.requests.for_the_other_offer); ask(F.requests.small, F.answer_route_starting_here); await h.idle(); await sleep(200);
  check(L.sends.length === n && lines.some((l) => /dropped: the route to answer by starts at this box/.test(l)), 'c3 an ask for an offer not held here, and one whose route to answer by starts at this box: nothing is sent', L.sends.length - n);

  console.log('d · a payer at this same provider asks inside its connection');
  r = await call('POST', '/offer/invoice', { request: F.requests.small_by_another_payer });
  check(r.code === 200 && r.j.ok && /^[0-9a-f]{200,}$/.test(r.j.invoice) && r.j.amount_msat === 250000 && L.sends.length === n, 'd1 the invoice comes back in the call itself; nothing goes through LND', { code: r.code, j: Object.assign({}, r.j, { invoice: String(r.j.invoice || '').length }) });
  check((await call('POST', '/offer/invoice', { request: F.requests.for_the_other_offer })).j.error === 'not_here' && (await call('GET', '/offer/free?wallet=' + WALLET)).j.free === 0, 'd2 a request for an offer not held here: not_here; the stock is now empty (three given)');
  r = await call('GET', '/offer/issued?wallet=' + WALLET + '&since=0');
  check(r.j.issued.length === 3 && r.j.issued[0].payer_note === 'thanks' && r.j.issued.map((i) => i.amount_msat).join() === '250000,61000000,250000', 'd3 the wallet\'s list of issued invoices: three, with the note and the amounts', r.j.issued.map((i) => [i.amount_msat, i.payer_note]));
  { // 0.1.2: one issued invoice by its payment hash; the offer's text and the next entry number; a stock made again
    const h0 = r.j.issued[0].hash;
    const one = await call('GET', '/offer/issued?wallet=' + WALLET + '&hash=' + h0), none = await call('GET', '/offer/issued?wallet=' + WALLET + '&hash=' + 'ab'.repeat(32));
    check(one.j.issued.length >= 1 && one.j.issued.every((i) => i.hash === h0) && none.j.issued.length === 0, 'd4 an issued invoice is found by its payment hash (and none for a hash never issued)', [one.j, none.j]);
    const fr = await call('GET', '/offer/free?wallet=' + WALLET);
    check(/^lno1/.test(fr.j.offer || '') && fr.j.next_index === 0 && fr.j.has_offer === true, 'd5 the free count comes with the offer\'s text and the wallet\'s next entry number', fr.j);
  }

  console.log('m · 0.2.0: a code of the wallet\'s own making (an amount and a memo), which the helper has never seen');
  {
    r = await call('POST', '/offer/entries', { wallet: WALLET, entries: [entry(10), entry(11), entry(12), entry(13), entry(14)] });
    const free0 = r.j.free, s0 = L.sends.length, f0 = A.facts.length;
    ask(F.requests.for_the_code);
    check(free0 === 5 && await until(() => L.sends.length === s0 + 1) && (await call('GET', '/offer/free?wallet=' + WALLET)).j.free === 4 && lines.some((l) => /300000 msat · a code of its own making · an invoice →/.test(l)), 'm1 an ask for the wallet\'s code for 300 sats: found by the code\'s signing key and its check value, answered with an invoice on the wallet\'s stock', { sends: L.sends.length - s0, line: lines[lines.length - 1] });
    r = await call('GET', '/offer/issued?wallet=' + WALLET + '&since=0');
    check(r.j.issued[r.j.issued.length - 1].amount_msat === 300000 && r.j.issued[r.j.issued.length - 1].payer_note === 'thanks', 'm2 the issued invoice is on the wallet\'s list with the code\'s amount and the payer\'s note', r.j.issued.slice(-1));
    const s1 = L.sends.length; ask(F.requests.for_a_forged_code); await h.idle(); await sleep(200);
    check(L.sends.length === s1 && (await call('GET', '/offer/free?wallet=' + WALLET)).j.free === 4 && lines.some((l) => /dropped: the request names a code signed for by this wallet's key that does not carry its check value/.test(l)), 'm3 a code SOMEBODY ELSE wrote with this wallet\'s signing key (another amount, the real code\'s check value): dropped, nothing sent, no entry taken', L.sends.length - s1);
    ask(F.requests.for_the_code_naming_no_amount);
    check(await until(() => L.sends.length === s1 + 1) && A.facts[A.facts.length - 1].amount === '300000', 'm4 a request for the code that names no amount: the adapter is asked about the CODE\'s amount, and it is answered', A.facts.slice(-1));
    ask(F.requests.for_the_open_code);
    check(await until(() => L.sends.length === s1 + 2) && A.facts[A.facts.length - 1].amount === '7000', 'm5 a code with a memo and no amount: the payer\'s amount, answered');
    r = await call('POST', '/offer/invoice', { request: F.requests.for_the_code_by_another_payer });
    check(r.code === 200 && r.j.ok && r.j.amount_msat === 300000 && L.sends.length === s1 + 2, 'm6 a payer at this same provider asks for the code inside its connection: the invoice comes back in the call');
    check((await call('POST', '/offer/invoice', { request: F.requests.for_a_forged_code })).j.error === 'not_here', 'm7 the code somebody else wrote, asked inside a connection: not_here');
    ask(F.requests.small);
    check(await until(() => L.sends.length === s1 + 3) && lines.some((l) => /250000 msat · the same invoice again/.test(l)), 'm8 the wallet\'s first code is answered as before');
    const fr = await call('GET', '/offer/free?wallet=' + WALLET);
    check(fr.j.codes === true, 'm9 the free count says this helper answers such codes', fr.j);
    r = await call('POST', '/offer/put', { wallet: '03' + 'cd'.repeat(32), offer: F.offer, secret: F.offer_secret, entries: [] });
    check(r.code === 400 && r.j.error === 'taken', 'm10 another wallet cannot register an offer of this signing key', r.j);
  }

  console.log('t · the test tool registers a hand-made offer with the running helper');
  const tool = require('../tools/test-offer.js'); const W2 = '02c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee5';
  const made = await tool.run(Object.assign({}, E, { OFFERS_PORT: String(h.port) }), W2, F.channel_node);
  r = await call('GET', '/offer/free?wallet=' + W2);
  check(/^lno1/.test(made.offer) && made.free === 3 && made.self === F.provider && made.height === 930000 && r.j.has_offer === true && r.j.free === 3, 't1 an offer (lno1…) with three entries is held for the named wallet; the facts came from the adapter', { free: made.free, j: r.j });
  check(helper.adapterUrlOf({ ADAPTER_PORT: '3000' }) === 'http://127.0.0.1:3000' && helper.adapterUrlOf({ OFFERS_ADAPTER_URL: 'http://127.0.0.1:9', ADAPTER_PORT: '3000' }) === 'http://127.0.0.1:9' && helper.adapterUrlOf({}) === 'http://127.0.0.1:7000', 't2 the adapter is found by its own port from its .env (7000, its default, when the .env sets none), unless OFFERS_ADAPTER_URL says otherwise');

  console.log('j · the box check (check/jit-entry.js): a test code whose payment routes name a channel number no channel has');
  {
    const chk = require('../check/jit-entry.js'); const core2 = require('../check/core/lijox_offers_core.js');
    const W3 = '02f9308a019258c31049344f85f89d5229b531c845836f99b08601f113bce036f9';
    const E2 = Object.assign({}, E, { OFFERS_PORT: String(h.port) });
    const c1 = await chk.run(E2, W3, F.channel_node, false, { number: '17592186044416000777' });
    const held = h.state.wallets[W3];
    const rec = held && held.entries && held.entries[0] && held.entries[0].routes && held.entries[0].routes[0];
    const parts = rec ? JSON.parse(core2.route_parts(rec.route)) : null;
    check(/^lno1/.test(c1.offer) && c1.free === 3 && c1.number === '17592186044416000777' && c1.hex === 'f424000000000309' && c1.replaced === false, 'j1 a test code with three entries is held for the named wallet; the channel number is given back in both forms', { free: c1.free, number: c1.number, hex: c1.hex });
    check(!!parts && parts.first_node === F.provider && parts.hops.length === 2 && rec.cltv_expiry_delta === 144 + 18 && rec.fee_base_msat === 0 && rec.fee_ppm === 0, 'j2 each entry\'s payment route starts at this box and has two hops; its figures are the ones stated', rec && { delta: rec.cltv_expiry_delta, hops: parts && parts.hops.length });
    let stopped = ''; try { await chk.run(E2, W3, F.channel_node, false); } catch (e) { stopped = String(e.message); }
    check(/already holds a code for this wallet/.test(stopped), 'j3 a second run for a wallet that has a code STOPS in words (it would put a test code in its place)', stopped.slice(0, 80));
    const c4 = await chk.run(E2, W3, F.channel_node, true);
    check(c4.replaced === true && c4.free === 3 && /^[0-9]{1,20}$/.test(c4.number) && c4.number !== c1.number, 'j4 with the word replace it registers a new test code, with a new channel number of its own', { number: c4.number });
    A.room = false; stopped = ''; try { await chk.run(E2, '03' + 'ab'.repeat(32), F.channel_node, false); } catch (e) { stopped = String(e.message); } A.room = true;
    check(/cannot receive right now/.test(stopped), 'j5 a wallet the adapter says cannot receive: the check stops in words before anything is registered', stopped.slice(0, 80));
    check(chk.aNumber() !== chk.aNumber() && /^[0-9]{1,20}$/.test(chk.aNumber()), 'j6 a channel number is 8 random bytes as a whole number');
    stopped = ''; try { await chk.run(E2, 'last-test', F.channel_node, true); } catch (e) { stopped = String(e.message); }
    check(/holds 3 hand-made test codes/.test(stopped), 'j8 the word last-test with three hand-made codes held (the fixture wallet\'s, the tool\'s, this check\'s): it stops and names them, shortened', stopped.slice(0, 140));
    await call('POST', '/offer/entries', { wallet: WALLET, entries: [Object.assign(entry(901), { index: 1765300001 })] });   // the fixture wallet numbers an entry: its code is a wallet's own from here on
    await call('POST', '/offer/drop', { wallet: W2 });
    const c9 = await chk.run(E2, 'last-test', F.channel_node, true);
    check(c9.wallet === W3 && c9.replaced === true, 'j9 with exactly one hand-made code held, last-test names that wallet', { wallet: String(c9.wallet).slice(0, 12) });
    await tool.run(Object.assign({}, E, { OFFERS_PORT: String(h.port) }), W2, F.channel_node);
    r = await call('POST', '/offer/entries', { wallet: W3, entries: [Object.assign(entry(900), { index: 1765300000 })] });
    stopped = ''; try { await chk.run(E2, W3, F.channel_node, true); } catch (e) { stopped = String(e.message); }
    check(r.j && r.j.ok === true && /this wallet's OWN code/.test(stopped), 'j7 a wallet whose entries are numbered (a wallet\'s own code): the check stops even with the word replace', stopped.slice(0, 80));
  }

  console.log('k · 0.3.0: an ask the wallet has no room for — an invoice whose payment opens a new channel');
  {
    const WJ = '03e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7';   // a wallet with no channel, with the fixtures' other offer
    const V = (n) => require('crypto').createHash('sha256').update('value ' + n).digest('hex');
    const noRoute = (n) => ({ hash: require('crypto').createHash('sha256').update('k ' + n).digest('hex'), routes: [], last_block: 934000, payment_secret: V(n), index: 1796800000 + n });
    const amount = JSON.parse(require('../core/lijox_offers_core.js').request_facts(F.requests.for_the_other_offer)).amount_msat;
    const promise = (j) => ({ ok: true, scid: 'b0655d4fd172a1a9', scid_dec: '12710668120720843177', fee_msat: 100000, size_msat: j.amount_msat - 100000, min_shard_msat: 1000, height: 930000 });
    let fr = await call('GET', '/offer/free?wallet=' + WJ);
    check(fr.j.jit === false && fr.j.jit_on === null && fr.j.fee_limit_msat === null && fr.j.has_offer === false, 'k1 beside an adapter before 0.151.0: jit is false; a wallet that handed no switch has none here', fr.j);
    A.jitOffered = true;
    fr = await call('GET', '/offer/free?wallet=' + WJ);
    check(fr.j.jit === true && fr.j.has_offer === false, 'k2 the adapter says it offers new channels for codes: a wallet with NO offer here is told so (a wallet with no channel reads this before it can have a code)', fr.j);
    r = await call('POST', '/offer/put', { wallet: WJ, offer: F.other_offer, secret: F.other_offer_secret, entries: [noRoute(1), noRoute(2), noRoute(3)], jit_on: true, fee_limit_msat: 50000 });
    fr = await call('GET', '/offer/free?wallet=' + WJ);
    check(r.j.ok && r.j.free === 3 && fr.j.jit_on === true && fr.j.fee_limit_msat === 50000 && fr.j.next_index === 1796800004, 'k3 a wallet with no channel registers its offer with three entries that carry no route, and its user\'s switch and fee limit (50 sats)', [r.j, fr.j]);

    // refusals first (a refused ask takes no entry and is not remembered): the adapter refuses; the adapter does not know the call; the switch Off
    A.room = false; A.jitAsks = []; A.jitAnswer = { ok: false, error: 'fee_above_limit', fee_msat: 100000 };
    let n1 = L.sends.length; ask(F.requests.for_the_other_offer);
    check(await until(() => L.sends.length === n1 + 1) && A.jitAsks.length === 1 && A.jitAsks[0].wallet === WJ && A.jitAsks[0].payment_hash === noRoute(1).hash && A.jitAsks[0].payment_secret === V(1) && A.jitAsks[0].amount_msat === amount && A.jitAsks[0].fee_limit_msat === 50000 && A.jitAsks[0].good_for_secs === 600 && Object.keys(A.jitAsks[0]).length === 6,
      'k4 an ask as an onion message, no room: the adapter is asked for a promise — the wallet, the entry\'s hash and payment address value, the invoice\'s amount, the wallet user\'s limit, ten minutes', A.jitAsks);
    check(lines.some((l) => /refused \("This wallet cannot receive this amount right now"\) · no new channel: fee_above_limit → /.test(l)) && (await call('GET', '/offer/free?wallet=' + WJ)).j.free === 3,
      'k5 the adapter refuses the promise (the fee is above the wallet user\'s limit): the payer is sent the one sentence, the journal says why, no entry is taken', lines.slice(-1));
    const offered = A.jitOffered; A.jitOffered = undefined; A.jitAsks = [];   // an adapter that does not know the call
    r = await call('POST', '/offer/invoice', { request: F.requests.for_the_other_offer });
    check(r.j.ok === false && r.j.words === 'This wallet cannot receive this amount right now' && A.jitAsks.length === 0, 'k6 beside an adapter that does not offer it: refused as before, nothing asked', r.j);
    A.jitOffered = offered; A.jitAnswer = promise;
    await call('POST', '/offer/entries', { wallet: WJ, entries: [], jit_on: false });
    r = await call('POST', '/offer/invoice', { request: F.requests.for_the_other_offer });
    check(r.j.ok === false && A.jitAsks.length === 0 && (await call('GET', '/offer/free?wallet=' + WJ)).j.jit_on === false, 'k7 the wallet user\'s switch Off (handed alone, with no entry): the adapter is not asked, the ask is refused', r.j);
    await call('POST', '/offer/entries', { wallet: WJ, entries: [], jit_on: true, fee_limit_msat: 10000000 });

    // the invoice: a payer at this same provider asks inside its connection
    r = await call('POST', '/offer/invoice', { request: F.requests.for_the_other_offer });
    check(r.j.ok === true && /^[0-9a-f]{200,}$/.test(r.j.invoice) && r.j.amount_msat === amount && r.j.payment_hash === noRoute(1).hash && A.jitAsks.length === 1 && A.jitAsks[0].fee_limit_msat === 10000000,
      'k8 the switch On again, the limit 10,000 sats: the invoice comes back for what the payer asked, on the entry the promise was made for', Object.assign({}, r.j, { invoice: String(r.j.invoice || '').length }));
    check(lines.some((l) => /asked inside a connection · an invoice whose payment opens a new channel \(the opening fee of 100000 msat comes out of it\)/.test(l)), 'k9 the line for the journal says a new channel and the fee', lines.slice(-1));
    r = await call('GET', '/offer/issued?wallet=' + WJ + '&hash=' + noRoute(1).hash);
    check(r.j.issued.length === 1 && r.j.issued[0].amount_msat === amount && r.j.issued[0].jit_fee_msat === 100000 && r.j.issued[0].index === 1796800001, 'k10 the record the wallet reads before it takes the payment: the amount, the opening fee, the entry\'s number', r.j.issued);
    n1 = L.sends.length; ask(F.requests.for_the_other_offer);
    check(await until(() => L.sends.length === n1 + 1) && A.jitAsks.length === 1 && (await call('GET', '/offer/free?wallet=' + WJ)).j.free === 2 && lines.some((l) => /03e7e7e7e7e7e7e7… · \d+ msat · the same invoice again/.test(l)), 'k11 the same ask again, as an onion message: the same invoice; the adapter is not asked for a second promise, no second entry is taken');
    check(!lines.join('\n').includes(V(1)), 'k12 no payment address value is printed');
    { // THE ADAPTER'S OWN RULE takes what this helper asked, word for word (the adapter's offers-link.js, 0.151.0 or higher, where this test finds one)
      let linkFile = null; try { linkFile = require.resolve(path.join(ADAPTER_DIR, 'offers-link.js')); } catch (e) {}
      const mod = linkFile ? require(linkFile) : null;
      if (mod && typeof mod.JIT_PER_WALLET === 'number') {
        const promises = new Map(); const sf = path.join(dir, 'link-secret'); fs.writeFileSync(sf, 'ab'.repeat(32) + '\n');
        const link = mod.createOffersLink({ on: true, helperUrl: 'http://127.0.0.1:1', secretFile: sf, self: () => F.provider, getInfo: async () => ({ block_height: 930000 }), listChannels: async () => [],
          jit: { on: () => true, blocked: () => false, fee: () => 100000n, limits: () => ({ min_msat: 1000, max_msat: 1000000000, min_shard_msat: 1000, total_cap: 2000, quote_ms: 600000, reservation_ms: 86400000 }),
            promises: () => promises, busy: () => false, drop: (scid) => promises.delete(scid), newScid: () => 'b0655d4fd172a1a9', scarcity: () => 100 } });
        const got = await link.jit(A.jitAsks[0]); const made = promises.get(got.scid);
        check(got.ok === true && got.fee_msat === 100000 && got.size_msat === amount - 100000 && got.scid_dec === '12710668120720843177' && made && made.payment_secret.toString('hex') === V(1) && made.client_pubkey === WJ && made.total_amt_msat === amount - 100000,
          'k13 the adapter\'s own rule answers this helper\'s ask with a promise: the wallet, the payment address value, the amount less the fee', got);
      } else console.log('  (k13 not run: no adapter 0.151.0 or higher at ' + ADAPTER_DIR + ')');
    }
    A.room = true;
  }

  console.log('w · 0.3.1: a message with no invoice request is written into the journal (D27\'s check)');
  {
    const r72 = F.answer_route; const before = L.sends.length; const n0 = lines.length;
    const u = { peer: Buffer.from(F.channel_node, 'hex'), path_key: Buffer.concat([Buffer.from([3]), Buffer.alloc(32, 0x5a)]), onion: Buffer.alloc(8), encrypted_recipient_data: Buffer.alloc(50), custom_records: { 72: Buffer.alloc(0) },
      reply_path: { introduction_node: Buffer.from(r72.first_node, 'hex'), blinding_point: Buffer.from(r72.path_key, 'hex'), blinded_hops: r72.hops.map((h) => ({ blinded_node: Buffer.from(h.node, 'hex'), encrypted_data: Buffer.from(h.data, 'hex') })) } };
    for (const l of L.listeners) l.write(u);
    await until(() => lines.slice(n0).some((l) => /field\(s\) 72 \(0 byte\(s\)\)/.test(l)));
    const line = lines.slice(n0).find((l) => /field\(s\) 72/.test(l)) || '';
    check(/with no invoice request/.test(line) && line.includes('path key 03' + '5a'.repeat(9) + '…' + '5a'.repeat(4)) && line.includes('a route to answer by: yes') && line.includes('path key ' + r72.path_key.slice(0, 20) + '…' + r72.path_key.slice(-8)) && line.includes(r72.hops.length + ' hop(s)'),
      'w1 the line names field 72, the path key the message arrived with, and the route to answer by', line);
    check(L.sends.length === before, 'w2 nothing is sent in answer', L.sends.length - before);
    const p = lnd.plain(u);
    check(p.request === null && p.fields.length === 1 && p.fields[0].field === '72' && p.fields[0].value === '' && p.path_key === '03' + '5a'.repeat(32), 'w3 lnd.plain gives the fields and the path key', p);
    const q = lnd.plain({ peer: Buffer.alloc(33, 2), custom_records: { 64: Buffer.from('aa', 'hex') } });
    check(q.request === 'aa' && q.fields.length === 1 && q.fields[0].field === '64', 'w4 an invoice request is read as before', q);
  }

  console.log('e · after a restart');
  await h.stop(); h = await helper.start(E, { say: (l) => lines.push(l) }); await until(() => L.listeners.length === 2);
  r = await call('GET', '/health');
  check(r.j.wallets === 4 && lines.some((l) => /4 offer\(s\) held/.test(l)), 'e1 the offers are held across a restart', r.j);
  { const fr3 = await call('GET', '/offer/free?wallet=' + '03e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7'); check(fr3.j.jit_on === true && fr3.j.fee_limit_msat === 10000000 && fr3.j.free === 2, 'e6 0.3.0: a wallet\'s switch, fee limit and entries with no route are kept across a restart', fr3.j); }
  { // 0.2.0: what a restart must not lose
    const fr = await call('GET', '/offer/free?wallet=' + WALLET);
    check(fr.j.next_index === 1765300002, 'e4 the wallet\'s next entry number is kept across a restart (0.1.2 kept it in memory only)', fr.j);
    const m2 = L.sends.length; ask(F.requests.for_the_code);
    check(await until(() => L.sends.length === m2 + 1) && lines.filter((l) => /a code of its own making · the same invoice again/.test(l)).length >= 1, 'e5 after the restart the wallet is still found by its code\'s signing key: the same invoice again');
  }
  const m = L.sends.length; ask(F.requests.small);
  check(await until(() => L.sends.length === m + 1) && lines.filter((l) => /the same invoice again/.test(l)).length >= 3, 'e2 an ask answered before the restart gets the same invoice after it');
  const text = lines.join('\n');
  check(!text.includes(WALLET) && !text.includes(F.offer_secret) && !text.includes(MAC) && !/[0-9a-f]{80,}/.test(text), 'e3 no key in full, no invoice and no request is printed');

  await h.stop(); server.forceShutdown(); adapterServer.close(); try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) {}
  console.log((fail ? 'FAIL' : 'PASS') + ' · test/helper.test.js · ' + pass + ' ok, ' + fail + ' failed');
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.log('FAIL · the test stopped: ' + (e && e.stack || e)); process.exit(1); });
