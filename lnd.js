'use strict';
// lijox-offers — THE TWO CALLS TO LND (step2a-r2.md, section 3): listen to the onion messages LND hands out, and
// send one. gRPC, with the adapter's own two libraries (taken from the adapter's folder: OFFERS_ADAPTER_DIR, or the
// folder the helper is started in), the adapter's .env for the endpoint and the certificate, and the helper's own
// macaroon of two rights (/lnrpc.Lightning/SubscribeOnionMessages, /lnrpc.Lightning/SendOnionMessage) in hex in a
// file. The message shapes are LND 0.21.8's (lnrpc/lightning.proto 560–693, 3783–3804).
const fs = require('fs'); const os = require('os'); const path = require('path'); const crypto = require('crypto');
if (!process.env.GRPC_SSL_CIPHER_SUITES) process.env.GRPC_SSL_CIPHER_SUITES = 'HIGH+ECDSA';

const PROTO = `syntax = "proto3";
package lnrpc;
service Lightning {
  rpc SendOnionMessage (SendOnionMessageRequest) returns (SendOnionMessageResponse);
  rpc SubscribeOnionMessages (SubscribeOnionMessagesRequest) returns (stream OnionMessageUpdate);
}
message SubscribeOnionMessagesRequest {}
message BlindedHop { bytes blinded_node = 1; bytes encrypted_data = 2; }
message BlindedPath { bytes introduction_node = 1; bytes blinding_point = 2; repeated BlindedHop blinded_hops = 3; }
message OnionMessageUpdate {
  bytes peer = 1;
  bytes path_key = 2;
  bytes onion = 3;
  BlindedPath reply_path = 4;
  bytes encrypted_recipient_data = 5;
  map<uint64, bytes> custom_records = 6;
}
message SendOnionMessageRequest { bytes peer = 1; bytes path_key = 2; bytes onion = 3; }
message SendOnionMessageResponse { string status = 1; }`;

function libraries(E) {
  const from = [E.OFFERS_ADAPTER_DIR || process.cwd(), __dirname];
  const need = (name) => { try { return require(require.resolve(name, { paths: from })); } catch (e) { throw new Error('the library ' + name + ' is not in the adapter\'s folder (' + from[0] + ')'); } };
  return { grpc: need('@grpc/grpc-js'), protoLoader: need('@grpc/proto-loader') };
}

function connect(E) {
  const { grpc, protoLoader } = libraries(E);
  const endpoint = E.LND_GRPC_ENDPOINT || 'localhost:10009';
  const certPath = E.LND_TLS_CERT_PATH || path.join(os.homedir(), '.lnd', 'tls.cert');
  const macFile = E.OFFERS_MACAROON_FILE || path.join(E.OFFERS_ADAPTER_DIR || process.cwd(), 'offers.macaroon.hex');
  let cert, mac;
  try { cert = fs.readFileSync(certPath); } catch (e) { throw new Error('cannot read LND\'s certificate at ' + certPath); }
  try { mac = fs.readFileSync(macFile, 'utf8').trim(); } catch (e) { throw new Error('cannot read the macaroon file ' + macFile); }
  if (!/^[0-9a-f]{100,}$/.test(mac)) throw new Error('the macaroon file does not hold a key in hex (' + mac.length + ' letters)');
  const protoFile = path.join(os.tmpdir(), 'lijox-offers-' + process.pid + '-' + crypto.randomBytes(4).toString('hex') + '.proto');
  fs.writeFileSync(protoFile, PROTO);
  const def = protoLoader.loadSync(protoFile, { keepCase: true, longs: String, enums: String, defaults: true, oneofs: true });
  try { fs.unlinkSync(protoFile); } catch (e) {}
  const Lightning = grpc.loadPackageDefinition(def).lnrpc.Lightning;
  const creds = grpc.credentials.combineChannelCredentials(
    grpc.credentials.createSsl(cert),
    grpc.credentials.createFromMetadataGenerator((_p, cb) => { const md = new grpc.Metadata(); md.add('macaroon', mac); cb(null, md); }));
  return { client: new Lightning(endpoint, creds), endpoint, macBytes: mac.length / 2 };
}

const hex = (b) => Buffer.from(b || []).toString('hex');
// a 64-bit field number comes out of the proto library as 8 raw bytes (low byte first) unless it is plain digits
const num = (k) => { if (/^[0-9]+$/.test(k)) return k; const b = Buffer.from(k, 'binary'); return b.length === 8 ? b.readBigUInt64LE(0).toString() : '?'; };

// One message LND handed over, as the rules take it: the peer it came from, the invoice request (final field 64)
// or null, and the route to answer by or null.
// 0.3.1 (BOLT 12 Step 3, D27's check): also every final field's number with its value (`fields`), and the path key
// the message arrived with (`path_key`) — what a "payment is waiting" message (field 72) is known by.
function plain(u) {
  let request = null; const fields = [];
  for (const k of Object.keys((u && u.custom_records) || {})) { if (num(k) === '64') request = hex(u.custom_records[k]); fields.push({ field: num(k), value: hex(u.custom_records[k]) }); }
  const rp = u && u.reply_path; let answer_route = null;
  if (rp && rp.introduction_node && Buffer.from(rp.introduction_node).length === 33 && Array.isArray(rp.blinded_hops) && rp.blinded_hops.length) {
    answer_route = { first_node: hex(rp.introduction_node), path_key: hex(rp.blinding_point), hops: rp.blinded_hops.map((h) => ({ node: hex(h.blinded_node), data: hex(h.encrypted_data) })) };
  }
  return { peer: hex(u && u.peer), request, answer_route, fields, path_key: hex(u && u.path_key) };
}

// Listen, and listen again after a break: 1 s, 2 s, 4 s … up to 60 s between tries; back to 1 s once a message or
// two quiet minutes show the call holds. Returns a function that stops it.
function listen(c, onMessage, say) {
  let stopped = false, stream = null, wait = 1000, timer = null, calm = null;
  const start = () => {
    if (stopped) return;
    stream = c.client.SubscribeOnionMessages({});
    calm = setTimeout(() => { wait = 1000; }, 120000);
    const again = (why) => {
      if (stopped || !stream) return; stream = null; clearTimeout(calm);
      say('LND\'s listening call ended (' + why + '); again in ' + Math.round(wait / 1000) + ' s');
      timer = setTimeout(start, wait); wait = Math.min(wait * 2, 60000);
    };
    stream.on('data', (u) => { wait = 1000; try { onMessage(plain(u)); } catch (e) { say('a message could not be read: ' + e.message); } });
    stream.on('error', (e) => again(e.details || e.message));
    stream.on('end', () => again('closed by LND'));
  };
  start();
  return () => { stopped = true; clearTimeout(timer); clearTimeout(calm); try { if (stream) stream.cancel(); } catch (e) {} try { c.client.close(); } catch (e) {} };
}

function send(c, packet) {
  return new Promise((resolve, reject) => {
    c.client.SendOnionMessage({ peer: Buffer.from(packet.peer, 'hex'), path_key: Buffer.from(packet.path_key, 'hex'), onion: Buffer.from(packet.onion, 'hex') },
      (err, res) => err ? reject(new Error(err.details || err.message)) : resolve((res && res.status) || 'sent'));
  });
}

module.exports = { connect, listen, send, plain, PROTO };
