'use strict';
// lijox-offers — THE HELPER (the wallet repository's docs/design/bolt12/step2a-r2.md). It runs on a provider's box
// beside lijox-adapter and answers BOLT 12 invoice requests for the offers LiJ wallets registered, while those
// wallets are closed. It talks to LND (lnd.js) and to the adapter, both on the box; it never faces the network.
//
//   node helper.js          started in the helper's own folder; settings from the adapter's .env and the environment
//
// SETTINGS
//   OFFERS_ADAPTER_DIR    the adapter's folder: its .env (LND_GRPC_ENDPOINT, LND_TLS_CERT_PATH), its two gRPC
//                         libraries, and the helper's macaroon offers.macaroon.hex (or OFFERS_MACAROON_FILE)
//   OFFERS_ADAPTER_URL    where the adapter answers the helper on this box (default: http://127.0.0.1:<the adapter's
//                         own ADAPTER_PORT from its .env>)
//   OFFERS_PORT           the helper's own port on 127.0.0.1 for the adapter's calls (default 8792)
//   OFFERS_DATA_DIR       the helper's files: offers.json (the state) and secret (default: data/ beside this file)
//   OFFERS_SECRET_FILE    the word the adapter and the helper show each other (default: <data>/secret; made at the
//                         first start, mode 600; the adapter reads the same file)
//
// WHAT IT PRINTS: one line per request it answers, refuses or drops — the wallet's key shortened, the amount, what
// was done. No key in full, no invoice, no request.
const fs = require('fs'); const http = require('http'); const path = require('path'); const crypto = require('crypto');
const rules = require('./answerer.js'); const store = require('./store.js'); const lnd = require('./lnd.js');
const VERSION = '0.4.2';

function envOf(file) {
  const out = {}; let text = '';
  try { text = fs.readFileSync(file, 'utf8'); } catch (e) { return out; }
  for (const line of text.split('\n')) { const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line); if (m && !line.trim().startsWith('#')) out[m[1]] = m[2].replace(/\s+#.*$/, '').replace(/^["']|["']$/g, ''); }
  return out;
}
function coreChecked() {
  const dir = path.join(__dirname, 'core'); const want = {};
  for (const line of fs.readFileSync(path.join(dir, 'SHA256SUMS'), 'utf8').split('\n')) { const m = /^([0-9a-f]{64})\s+(\S+)$/.exec(line.trim()); if (m) want[m[2]] = m[1]; }
  for (const f of ['lijox_offers_core.js', 'lijox_offers_core_bg.wasm']) {
    const got = crypto.createHash('sha256').update(fs.readFileSync(path.join(dir, f))).digest('hex');
    if (!want[f] || got !== want[f]) throw new Error('the core\'s file ' + f + ' is not the built one');
  }
  return require('./core/lijox_offers_core.js');
}
const short = (k) => String(k || '?').slice(0, 16) + '…';
const stamp = () => new Date().toISOString().replace('T', ' ').slice(0, 19) + ' UTC';

// Where the adapter answers on this box: OFFERS_ADAPTER_URL, or the adapter's own ADAPTER_PORT from its .env (7000
// when the .env does not set it — the adapter's own default).
function adapterUrlOf(E) {
  if (E.OFFERS_ADAPTER_URL) return E.OFFERS_ADAPTER_URL;
  if (E.ADAPTER_PORT === undefined || E.ADAPTER_PORT === '') return 'http://127.0.0.1:7000';   // the adapter's own default (lij-adapter.js: ADAPTER_PORT || '7000')
  if (/^[0-9]{2,5}$/.test(String(E.ADAPTER_PORT))) return 'http://127.0.0.1:' + E.ADAPTER_PORT;
  throw new Error('the adapter\'s ADAPTER_PORT is not a port number: set OFFERS_ADAPTER_URL to where the adapter answers on this box');
}

// The adapter, as the helper asks it: the facts for one ask, and a connection to a node.
function adapterOf(url, secret) {
  const call = (method, p, body) => new Promise((resolve, reject) => {
    const u = new URL(p, url); const data = body ? JSON.stringify(body) : null;
    const req = http.request(u, { method, timeout: 8000, headers: Object.assign({ 'x-offers-secret': secret }, data ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) } : {}) }, (res) => {
      let b = ''; res.on('data', (c) => { b += c; if (b.length > 65536) req.destroy(); });
      res.on('end', () => { let j = null; try { j = JSON.parse(b); } catch (e) {} (res.statusCode === 200 && j) ? resolve(j) : reject(new Error('the adapter answered ' + res.statusCode)); });
    });
    req.on('timeout', () => req.destroy(new Error('the adapter did not answer in time')));
    req.on('error', (e) => reject(new Error(e.message))); if (data) req.write(data); req.end();
  });
  return {
    facts: async (wallet, amountMsat) => {
      const j = await call('GET', '/offers/facts?wallet=' + wallet + '&amount_msat=' + (Number(amountMsat) || 0));
      if (!/^0[23][0-9a-f]{64}$/.test(String(j.self || '')) || !Number.isSafeInteger(j.height) || j.height <= 0) throw new Error('the adapter\'s facts are not complete');
      return { self: j.self, height: j.height, room: j.room === true, jit: j.jit === true,
        active: j.active === true ? true : (j.active === false ? false : null) };   // 0.4.0: active — is the wallet's channel with this provider active now (the adapter's word from 0.152.0; null: it does not say)
      // 0.3.0: jit — the adapter's word (0.151.0): a payment on a code may open a new channel here now
    },
    // 0.3.0: a promise of a new channel for one payment on one entry (the adapter 0.151.0's /offers/jit). Its refusal
    // is an answer ({ ok: false, error }); an adapter that does not know the call, or does not answer, is one too.
    jit: async (body) => { try { const j = await call('POST', '/offers/jit', body); return (j && typeof j === 'object') ? j : { ok: false, error: 'no_answer' }; } catch (e) { return { ok: false, error: 'no_answer' }; } },
    connect: (node, wallet) => call('POST', '/offers/connect', { node, wallet }),
    // 0.4.0 (BOLT 12 Step 3): the push "A payment is waiting. Open LiJ to receive it." to a closed wallet (the
    // adapter's /offers/wake, from 0.152.0). An adapter that does not know the call, or does not answer: false.
    // 0.4.0, the paying side: a payment HELD at this provider is let go (the adapter's /offers/hold_go, from 0.152.0).
    // Its answer as it came ({ ok, state } or { ok: false, error }); an adapter that does not answer: no_answer.
    holdGo: async (payment_hash, how) => { try { const j = await call('POST', '/offers/hold_go', { payment_hash, how }); return (j && typeof j === 'object') ? j : { ok: false, error: 'no_answer' }; } catch (e) { return { ok: false, error: 'no_answer' }; } },
    wake: async (wallet) => { try { const j = await call('POST', '/offers/wake', { wallet }); return !!(j && j.ok === true); } catch (e) { return false; } },   // the adapter's bounded connect, counted against the wallet whose offer is answered
  };
}

async function start(E, io) {
  const say = (io && io.say) || ((l) => console.log('[offers] ' + stamp() + ' · ' + l));
  const core = coreChecked();
  const dataDir = E.OFFERS_DATA_DIR || path.join(__dirname, 'data');
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const stateFile = path.join(dataDir, 'offers.json'); const state = store.load(stateFile);
  const secretFile = E.OFFERS_SECRET_FILE || path.join(dataDir, 'secret');
  if (!fs.existsSync(secretFile)) fs.writeFileSync(secretFile, crypto.randomBytes(32).toString('hex') + '\n', { mode: 0o600 });
  const secret = fs.readFileSync(secretFile, 'utf8').trim();
  if (!/^[0-9a-f]{64}$/.test(secret)) throw new Error('the secret file ' + secretFile + ' does not hold 64 hex letters');
  const adapter = (io && io.adapter) || adapterOf(adapterUrlOf(E), secret);
  const c = lnd.connect(E);
  const now = (io && io.now) || (() => Math.floor(Date.now() / 1000));
  const save = () => store.save(stateFile, state);
  let lastPrune = 0, listening = true; const since = now();

  // one thing at a time: two asks never take the same entry, and the file is never written twice at once
  let chain = Promise.resolve();
  const inTurn = (fn) => { const p = chain.then(fn); chain = p.catch(() => {}); return p; };

  const factsFor = async (ask) => {
    const f = await adapter.facts(ask.wallet, ask.facts.amount_msat);
    if (now() - lastPrune > 600) {
      lastPrune = now();
      // 0.4.2 (D21, store.js): entries given a week ago whose wallet never asked about their hash come back into
      // the stock — looked at here, before this ask is answered, every 10 minutes at most
      const back = store.giveBack(state, f.height, now());
      const gone = store.prune(state, f.height, now());
      if (gone || Object.keys(back).length) save();
      for (const k of Object.keys(back)) say(short(k) + ' · ' + back[k] + ' of its payment hashes, given out 7 days ago or more and never asked about by the wallet, ' + (back[k] === 1 ? 'is' : 'are') + ' back in its stock · ' + store.freeCount(state, k) + ' free entries');
    }
    const facts = { now: now(), height: f.height, self: f.self, room: f.room, seed: crypto.randomBytes(32).toString('hex'), route_seed: crypto.randomBytes(32).toString('hex'),
      jit_offered: f.jit === true && typeof core.payment_route_for_promise === 'function',
      active: f.active };   // 0.4.0: is the wallet's channel active now (null: the adapter does not say)
    // 0.3.0 (Step 2b): the wallet has no room for this ask → the rules say whether a promise of a new channel is to
    // be asked for (answerer.js `plan`); the adapter's answer goes to the rules as a fact
    const pl = rules.plan(core, state, ask, facts);
    if (pl.jit && typeof adapter.jit === 'function') facts.jit = Object.assign({}, await adapter.jit(Object.assign({ wallet: ask.wallet }, pl.jit)), { hash: pl.jit.payment_hash });   // `hash`: the entry the promise is for, for the rules
    return facts;
  };
  const opened = (d) => (d && Number.isSafeInteger(d.jit_fee_msat)) ? ' whose payment opens a new channel (the opening fee of ' + d.jit_fee_msat + ' msat comes out of it)' : '';

  // ── 0.4.0 (BOLT 12 Step 3, the RECEIVING side — the wallet repository's docs/design/bolt12/step3-r3.md section 2
  // and step3-r5.md) ──
  // ASYNC PAYMENTS ARE EACH PROVIDER'S OWN CHOICE: OFFERS_ASYNC=1 in the .env, and only on a box whose LND hands the
  // helper the two async messages (LND (Terminus) from its second build on; stock LND 0.21.8 refuses them). Off:
  // no static invoice is kept or handed out and field 72 is only written into the journal, as in 0.3.1.
  const asyncOn = String(E.OFFERS_ASYNC || '') === '1' && typeof core.static_invoice_facts === 'function';
  const seedNow = () => crypto.randomBytes(32).toString('hex');
  const sendPacket = async (p, wallet) => {
    try { await lnd.send(c, p); }
    catch (e1) { await adapter.connect(p.peer, wallet); await lnd.send(c, p); }
  };
  // "SEND IT NOW" (field 74) on every route kept for a wallet — when its channel with this provider is active.
  // `woke`: a message has just arrived for a closed wallet, so the adapter is asked for the push; a later look
  // (the wallet called, or the clock) asks for none.
  const release = async (wallet, arrived) => {
    const list = store.waitingOf(state, wallet, now());
    if (!list.length) return 0;
    let f; try { f = await adapter.facts(wallet, 0); } catch (e) { return 0; }
    if (f.active !== true) {
      if (arrived) { const pushed = await adapter.wake(wallet); say(short(wallet) + ' · its wallet is closed: ' + (pushed ? 'the push "a payment is waiting" was asked of the adapter' : 'no push (the adapter did not take the ask)') + ' · ' + list.length + ' waiting'); }
      return 0;
    }
    let sent = 0;
    for (const x of list) {
      if (x.local) {   // the payment waits at THIS provider (payer and payee are both its wallets): the adapter lets it go
        const r = await letGo(x.local, 'the payee\'s channel at this provider is active');
        if (r !== 'later') { store.dropWaiting(state, wallet, x); store.dropHoldsOf(state, x.local); sent++; say(short(wallet) + ' · its channel is active: the payment held here for it (hash ' + x.local.slice(0, 16) + '…) ' + (r === 'gone' ? 'is let go' : 'was no longer held') + ' (it had waited ' + Math.max(0, now() - x.at) + ' s)'); }
        continue;
      }
      try {
        const route = core.route_from_parts(x.route.first_node, x.route.path_key, JSON.stringify(x.route.hops));
        const p = JSON.parse(core.packet_for(route, 74, '', seedNow(), ''));
        await sendPacket(p, wallet);
        store.dropWaiting(state, wallet, x); sent++;
        say(short(wallet) + ' · its channel is active: "send it now" → ' + short(p.peer) + ' (the payment had waited ' + Math.max(0, now() - x.at) + ' s)');
      } catch (e) { say(short(wallet) + ' · "send it now" could NOT be sent on a kept route: ' + String((e && e.message) || e).slice(0, 160)); }
    }
    if (sent) save();
    return sent;
  };
  // ── 0.4.0, THE PAYING SIDE (the wallet repository's docs/design/bolt12/step3-r3.md sections 3 and 4) ──
  // The adapter holds a payment of one of this provider's wallets (offer-hold.js, adapter 0.152.0) and tells the
  // helper. For each of the payee's routes (they come from the payee's static invoice, through the paying wallet):
  //   · the route ENDS AT THIS BOX with no node before it — the payee is a wallet of this same provider. No message
  //     is sent: the payee is found by the route's path key, the held payment is noted in its waiting list, and
  //     `release` lets it go when the payee's channel is active (and asks for the push when it is not).
  //   · any other route — "a payment is waiting" (field 72) is sent on it, with a route to answer by that ends at
  //     this node; the path key "send it now" will arrive with is kept beside the payment's hash.
  // 'gone': the adapter let it go · 'ended': the adapter no longer holds it · 'later': no answer — asked again
  const letGo = async (hash, how) => {
    const r = await adapter.holdGo(hash, how);
    if (r && r.ok === true && r.state === 'let_go') return 'gone';
    if (r && r.ok === true && r.state === 'listed') return 'gone';   // the payment is not at the adapter yet: it goes on the moment it comes
    if (r && r.error === 'no_answer') return 'later';
    return 'ended';
  };
  const onHeld = async (b) => {
    if (!asyncOn) return { ok: false, error: 'async_off', words: 'This provider\'s helper does not send the async messages' };
    const hash = String(b.payment_hash || '').toLowerCase(); const routesIn = Array.isArray(b.routes) ? b.routes.slice(0, 6) : [];
    if (!/^[0-9a-f]{64}$/.test(hash) || !routesIn.length) return { ok: false, error: 'bad_request' };
    let self = ''; try { self = String((await adapter.facts(b.wallet, 0)).self || '').toLowerCase(); } catch (e) { return { ok: false, error: 'no_facts', words: e.message }; }
    let sent = 0, local = false; const failed = []; const far = [];
    // 0.4.1: FIRST, IS THE PAYEE A WALLET OF THIS PROVIDER? One of its routes then ends at this box with no node
    // before it. When it is, the held payment is noted for the payee and NO message is sent on any route (0.4.0
    // still sent on the payee's other routes — through another node and back to this box, where it was dropped).
    for (const hex of routesIn) {
      try {
        const parts = JSON.parse(core.route_parts(String(hex)));
        if (String(parts.first_node).toLowerCase() !== self) { far.push(String(hex)); continue; }
        if (parts.hops.length !== 1) { failed.push('a route that starts at this box and goes on'); continue; }
        const payee = store.walletOfPathKey(state, parts.path_key, now());
        if (!payee) { failed.push('a route that ends at this box on a path key no wallet here has'); continue; }
        if (local) continue;   // a second route to the same payee here: already noted
        const k = store.addWaitingLocal(state, payee, hash, now()); local = true;
        say(short(b.wallet) + ' · a payment is held here for it (hash ' + hash.slice(0, 16) + '…) and its payee ' + short(payee) + ' is a wallet of this provider: no message is sent' + (k.again ? ' (already noted)' : ''));
        save();
        await release(payee, k.kept);
      } catch (e) { failed.push(String((e && e.message) || e).slice(0, 120)); }
    }
    for (const hex of (local ? [] : far)) {
      try {
        const answer = core.route_ending_at('[]', self, seedNow(), seedNow());
        const key = JSON.parse(core.route_parts(answer)).path_key;
        const p = JSON.parse(core.packet_for(String(hex), 72, '', seedNow(), answer));
        await sendPacket(p, b.wallet);
        store.addHold(state, key, hash, b.wallet, now()); sent++;
        say(short(b.wallet) + ' · a payment is held here for it (hash ' + hash.slice(0, 16) + '…): "a payment is waiting" → ' + short(p.peer));
      } catch (e) { failed.push(String((e && e.message) || e).slice(0, 120)); }
    }
    if (sent) save();
    if (!sent && !local) say(short(b.wallet) + ' · a payment is held here for it (hash ' + hash.slice(0, 16) + '…) and "a payment is waiting" could NOT be sent on any of its ' + routesIn.length + ' route(s): ' + failed.join(' · '));
    return (sent || local) ? { ok: true, sent, local } : { ok: false, error: 'not_sent', words: failed.join(' · ').slice(0, 300) };
  };
  // "SEND IT NOW" (field 74) that ended at this node: which held payment it is for by the path key it arrived with
  // (only the route this helper made for that payment arrives with it); the adapter lets the payment go.
  const onGo = async (m) => {
    const hold = store.holdOfPathKey(state, m.path_key, now());
    if (!hold) return say('"send it now" came from peer ' + short(m.peer) + ' on a path key no payment held here has (' + part(m.path_key) + ') — dropped');
    const r = await letGo(hold.hash, '"send it now" came back');
    if (r === 'later') { hold.go = true; save(); return say(short(hold.wallet) + ' · "send it now" came for its held payment (hash ' + hold.hash.slice(0, 16) + '…) and the adapter did not answer — asked again at the next look'); }
    store.dropHoldsOf(state, hold.hash); save();
    say(short(hold.wallet) + ' · "send it now" came for its held payment (hash ' + hold.hash.slice(0, 16) + '…): ' + (r === 'gone' ? 'the adapter let it go, after ' + Math.max(0, now() - hold.at) + ' s' : 'the adapter no longer held it'));
  };
  // "A PAYMENT IS WAITING" (field 72) that ended at this node: whose it is by the path key it arrived with; the
  // route to answer by is kept; then `release`.
  const onWaiting = async (m) => {
    const wallet = store.walletOfPathKey(state, m.path_key, now());
    if (!wallet) return say('"a payment is waiting" came from peer ' + short(m.peer) + ' on a path key no wallet here has (' + part(m.path_key) + ') — dropped');
    const r = m.answer_route;
    if (!r || !Array.isArray(r.hops) || !r.hops.length) return say(short(wallet) + ' · "a payment is waiting" came with no route to answer by — dropped');
    let self = ''; try { self = String((await adapter.facts(wallet, 0)).self || '').toLowerCase(); } catch (e) { return say(short(wallet) + ' · "a payment is waiting" dropped: ' + e.message); }
    if (String(r.first_node).toLowerCase() === self) return say(short(wallet) + ' · "a payment is waiting" dropped: the route to answer by starts at this box');
    const k = store.addWaiting(state, wallet, r, now());
    if (k.kept) save();
    say(short(wallet) + ' · "a payment is waiting" ' + (k.again ? 'again (already kept)' : 'kept') + ' · from peer ' + short(m.peer) + ' · ' + k.count + ' waiting for this wallet');
    await release(wallet, k.kept);
  };
  // every 5 seconds: a wallet with a message kept — is its channel active now?
  const waitingTimer = asyncOn ? setInterval(() => { inTurn(async () => {
    for (const wallet of store.walletsWaiting(state, now())) await release(wallet, false);
    for (const hold of store.holdsToGo(state, now())) {   // a "send it now" the adapter did not answer to: asked again
      const r = await letGo(hold.hash, '"send it now" came back');
      if (r !== 'later') { store.dropHoldsOf(state, hold.hash); save(); say(short(hold.wallet) + ' · its held payment (hash ' + hold.hash.slice(0, 16) + '…): ' + (r === 'gone' ? 'the adapter let it go' : 'the adapter no longer held it')); }
    }
  }); }, Number(E.OFFERS_ASYNC_LOOK_MS) > 0 ? Number(E.OFFERS_ASYNC_LOOK_MS) : 5000) : null;
  if (waitingTimer && typeof waitingTimer.unref === 'function') waitingTimer.unref();
  // THE STATIC INVOICE GOES TO A PAYER FIRST (D23) — only when: async is on here; the ask is for the wallet's first
  // code (a code for an amount or a memo has none, D25); the wallet has room for the amount, so no new channel is
  // in play (D25); the adapter says the wallet's channel is NOT active; and the wallet's static invoice is in date.
  const staticFor = (ask, f) => (asyncOn && ask && !ask.code && f && f.room === true && f.active === false) ? store.staticOf(state, ask.wallet, now()) : null;

  // an ask that came as an onion message
  // a path key in the journal: its first 20 and last 8 letters — enough to tell it from any other, and no key is
  // printed in full (the journal's rule)
  const part = (k) => (typeof k === 'string' && k.length === 66) ? k.slice(0, 20) + '…' + k.slice(-8) : 'none';
  const handle = (m) => inTurn(async () => {
    // 0.3.1 (BOLT 12 Step 3, D27's check — the wallet repository's docs/design/bolt12/step3-r3.md, section 7): a
    // message that ENDS at this node and carries no invoice request is written into the journal with what LND
    // handed over — its fields, its path key, whether a route to answer by came with it. Nothing else is done
    // with it (0.3.0 dropped it without a word). Field 72 is "a payment is waiting", 74 "send it now".
    if (asyncOn && m && !m.request && Array.isArray(m.fields) && m.fields.length === 1 && Number(m.fields[0].field) === 72) return onWaiting(m);   // 0.4.0
    if (asyncOn && m && !m.request && Array.isArray(m.fields) && m.fields.length === 1 && Number(m.fields[0].field) === 74) return onGo(m);        // 0.4.0, the paying side
    if (m && !m.request && Array.isArray(m.fields) && m.fields.length) {
      return say('a message that ends at this node, with no invoice request, came from peer ' + short(m.peer)
        + ' · field(s) ' + m.fields.map((f) => f.field + ' (' + (f.value.length / 2) + ' byte(s))').join(', ')
        + ' · path key ' + part(m.path_key)
        + ' · a route to answer by: ' + (m.answer_route ? 'yes, first node ' + short(m.answer_route.first_node) + ', path key ' + part(m.answer_route.path_key) + ', ' + m.answer_route.hops.length + ' hop(s)' : 'none'));
    }
    const ask = rules.look(core, state, m);
    if (ask.kind === 'bad') return say('a request that cannot be read came from peer ' + short(m.peer) + ' — dropped');
    if (ask.kind === 'not_checked') return say(short(ask.wallet) + ' · dropped: the request names a code signed for by this wallet\'s key that does not carry its check value');   // 0.2.0
    if (ask.kind !== 'ask') return;
    const who = short(ask.wallet) + ' · ' + (ask.facts.amount_msat == null ? 'no amount' : ask.facts.amount_msat + ' msat') + (ask.code ? ' · a code of its own making' : '');
    let f; try { f = await factsFor(ask); } catch (e) { return say(who + ' · dropped: ' + e.message); }
    const d = rules.decide(core, state, ask, f);
    if (d.changed) save();
    if (d.action !== 'send') return say(who + ' · dropped: ' + d.why);
    const what = d.kind === 'refusal' ? 'refused ("' + d.words + '")' + (d.code && /^jit_/.test(String(d.code)) ? ' · no new channel: ' + String(d.code).slice(4) : '') : d.kind === 'same invoice' ? 'the same invoice again' : 'an invoice' + opened(d);
    // 0.4.0: the wallet is closed and has room → its static invoice first, on the same route to answer by; today's
    // invoice follows whatever becomes of this one (a payer that does not read a static invoice takes that)
    const st = d.kind === 'refusal' ? null : staticFor(ask, f);
    if (st) {
      try {
        const route = core.route_from_parts(ask.answer_route.first_node, ask.answer_route.path_key, JSON.stringify(ask.answer_route.hops));
        await sendPacket(JSON.parse(core.packet_for(route, 70, st.invoice, seedNow(), '')), ask.wallet);
        say(who + ' · the wallet is closed: its static invoice → ' + short(d.peer) + ' (today\'s invoice follows)');
      } catch (e0) { say(who + ' · the static invoice could NOT be sent: ' + String((e0 && e0.message) || e0).slice(0, 160) + ' (today\'s invoice follows)'); }
    }
    try { await lnd.send(c, d); }
    catch (e1) {
      try { await adapter.connect(d.peer, ask.wallet); await lnd.send(c, d); }
      catch (e2) { return say(who + ' · ' + what + ' could NOT be sent to ' + short(d.peer) + ': ' + e2.message); }
    }
    say(who + ' · ' + what + ' → ' + short(d.peer));
  });

  // the adapter's calls, on this box only
  const KEY = /^0[23][0-9a-f]{64}$/;
  const routes = {
    'GET /health': async () => ({ ok: true, version: VERSION, core: core.version(), listening, wallets: Object.keys(state.wallets).length, since,
      async: Object.assign({ on: asyncOn }, store.asyncNumbers(state, now())) }),   // 0.4.0: for the adapter's Console card — numbers only
    // 0.4.0, the paying side: the adapter holds a payment of the wallet `wallet` (its hash, the payee's routes) …
    'POST /hold/waiting': (b) => inTurn(() => onHeld(b)),
    // … and a hold has ended (let go, cancelled, run out): what was kept for it is dropped
    'POST /hold/ended': (b) => inTurn(async () => { const n = store.dropHoldsOf(state, b.payment_hash); if (n) save(); return { ok: true, dropped: n }; }),
    'POST /offer/put': (b) => inTurn(async () => { const r = store.putOffer(state, core, b.wallet, b.offer, b.secret, b.entries || [], { jit_on: b.jit_on, fee_limit_msat: b.fee_limit_msat }); save(); say(short(b.wallet) + ' · an offer registered' + (r.replaced ? ' (in place of its old one)' : '') + ' · ' + r.free + ' free entries'); return Object.assign({ ok: true }, r); }),
    'POST /offer/entries': (b) => inTurn(async () => { const r = store.addEntries(state, b.wallet, b.entries, b.replace === true, { jit_on: b.jit_on, fee_limit_msat: b.fee_limit_msat }); save(); if (r.removed) say(short(b.wallet) + ' · its stock made again · ' + r.removed + ' free entries out, ' + r.added + ' in'); return Object.assign({ ok: true }, r); }),
    // 0.3.0: `jit` — a payment on a code may open a new channel at this provider now (this helper can make the route
    // and the adapter says it offers it; asked of the adapter at every call, false when it does not answer); and what
    // the helper holds of the wallet user's switch and fee limit (null: never handed)
    'GET /offer/free': async (b) => {
      let jit = false; if (typeof core.payment_route_for_promise === 'function') { try { jit = (await adapter.facts(b.wallet, 0)).jit === true; } catch (e) { jit = false; } }
      // 0.4.0: `async` — this provider takes a wallet's static invoice (its own choice, OFFERS_ASYNC=1);
      // `static_until` — the end of the one it holds for this wallet (0: none, or it has run out)
      const st = asyncOn ? store.staticOf(state, b.wallet, now()) : null;
      if (asyncOn && state.wallets[b.wallet]) inTurn(() => release(b.wallet, false));   // the wallet is calling: it is open
      return Object.assign({ ok: true, has_offer: !!state.wallets[b.wallet], free: store.freeCount(state, b.wallet), offer: store.offerOf(state, b.wallet), next_index: store.nextIndex(state, b.wallet), codes: typeof core.answer_code === 'function', jit,
        async: asyncOn, static_until: st ? st.until : 0, static_id: st ? st.id : '' }, store.settingsOf(state, b.wallet));
    },
    // 0.4.0: a wallet's static invoice and the path keys its routes for "a payment is waiting" arrive with here
    'POST /offer/static': (b) => inTurn(async () => {
      if (!asyncOn) return { ok: false, error: 'async_off', words: 'This provider does not take static invoices' };
      const r = store.putStatic(state, core, b.wallet, b.static_invoice, b.path_keys, now());
      save(); say(short(b.wallet) + ' · its static invoice kept · good until ' + new Date(r.until * 1000).toISOString().slice(0, 10) + ' · ' + r.path_keys + ' path key(s)');
      return Object.assign({ ok: true }, r);
    }),   // 0.2.0: `codes` — this helper answers a wallet's codes for an amount and a memo (step2a-r6.md); a wallet reads it before it shows one   // 0.1.2: the offer's text and the next entry number, for a restored wallet
    // 0.1.2: by a payment hash (the wallet checks the amount before it takes a payment)
    // 0.4.2 (D21, store.js): THE WALLET ASKED ABOUT THIS HASH — written into the entry and saved BEFORE the wallet
    // is answered; a hash its wallet asked about is never given out (again). When the file cannot be written the
    // wallet gets no answer, asks again, and takes nothing meanwhile.
    'GET /offer/issued': (b) => inTurn(async () => {
      const byHash = /^[0-9a-f]{64}$/.test(String(b.hash || ''));
      if (byHash && store.noteAsked(state, b.wallet, b.hash, now())) save();
      return { ok: true, issued: byHash ? store.issuedFor(state, b.wallet, b.hash) : store.issuedSince(state, b.wallet, b.since) };
    }),
    'POST /offer/drop': (b) => inTurn(async () => { const dropped = store.dropOffer(state, b.wallet); if (dropped) { save(); say(short(b.wallet) + ' · its offer ended'); } return { ok: true, dropped }; }),
    // a payer at this same provider: its request inside its Lightning connection, the invoice back the same way
    'POST /offer/invoice': (b) => inTurn(async () => {
      const ask = rules.look(core, state, { request: String(b.request || '') });
      if (ask.kind !== 'ask') return { ok: false, error: ask.kind === 'bad' ? 'bad_request' : 'not_here' };
      const who = short(ask.wallet) + ' · ' + (ask.facts.amount_msat == null ? 'no amount' : ask.facts.amount_msat + ' msat') + (ask.code ? ' · a code of its own making' : '') + ' · asked inside a connection';
      const fIn = await factsFor(ask);
      const r = rules.settle(core, state, ask, fIn);
      if (r.changed) save();
      if (r.result === 'refusal') { say(who + ' · refused ("' + r.words + '")' + (r.code && /^jit_/.test(String(r.code)) ? ' · no new channel: ' + String(r.code).slice(4) : '')); return { ok: false, error: 'refused', words: r.words }; }
      const stIn = staticFor(ask, fIn);   // 0.4.0: the wallet is closed and has room → its static invoice beside the invoice
      say(who + ' · ' + (r.result === 'same invoice' ? 'the same invoice again' : 'an invoice' + opened(r)) + (stIn ? ' · and its static invoice (the wallet is closed)' : ''));
      return Object.assign({ ok: true, invoice: r.invoice, payment_hash: r.payment_hash, amount_msat: r.amount_msat }, stIn ? { static_invoice: stIn.invoice } : {});
    }),
  };
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1'); const fn = routes[req.method + ' ' + u.pathname];
    const end = (code, obj) => { const t = JSON.stringify(obj); res.writeHead(code, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(t) }); res.end(t); };
    const shown = Buffer.from(String(req.headers['x-offers-secret'] || '')); const want = Buffer.from(secret);
    if (shown.length !== want.length || !crypto.timingSafeEqual(shown, want)) return end(401, { ok: false, error: 'auth' });
    if (!fn) return end(404, { ok: false, error: 'not found' });
    let body = ''; let over = false;
    req.on('data', (ch) => { body += ch; if (body.length > 524288) { over = true; req.destroy(); } });
    req.on('end', async () => {
      if (over) return;
      let b = Object.fromEntries(u.searchParams);
      if (req.method === 'POST') { try { b = JSON.parse(body || '{}'); } catch (e) { return end(400, { ok: false, error: 'bad json' }); } }
      if (u.pathname !== '/health' && u.pathname !== '/offer/invoice' && !KEY.test(String(b.wallet || ''))) return end(400, { ok: false, error: 'bad_wallet' });
      try { end(200, await fn(b)); } catch (e) { const m = String((e && e.message) || e); end(/^[a-z_]+: /.test(m) ? 400 : 500, { ok: false, error: m.split(': ')[0], words: m }); }
    });
  });
  const port = (E.OFFERS_PORT === undefined || E.OFFERS_PORT === '') ? 8792 : Number(E.OFFERS_PORT);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('OFFERS_PORT is not a port number');
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', resolve); });
  const stopListening = lnd.listen(c, (m) => { handle(m); }, (l) => say(l));
  say('lijox-offers ' + VERSION + ' · core ' + core.version() + ' · LND at ' + c.endpoint + ' · the key has ' + c.macBytes + ' bytes · ' + Object.keys(state.wallets).length + ' offer(s) held · the adapter\'s calls on 127.0.0.1:' + server.address().port);
  if (asyncOn) say('async payments are ON here (OFFERS_ASYNC=1): static invoices are kept and handed out; "a payment is waiting" is answered');
  return { port: server.address().port, state, handle, idle: () => chain, asyncOn, stop: () => { listening = false; if (waitingTimer) clearInterval(waitingTimer); stopListening(); return new Promise((r) => server.close(() => r())); } };
}

if (require.main === module) {
  const dir = process.env.OFFERS_ADAPTER_DIR || process.cwd();
  start(Object.assign({ OFFERS_ADAPTER_DIR: dir }, envOf(path.join(dir, '.env')), process.env))
    .catch((e) => { console.log('[offers] STOPPED: ' + e.message); process.exit(1); });
}
module.exports = { start, envOf, adapterUrlOf, VERSION };
