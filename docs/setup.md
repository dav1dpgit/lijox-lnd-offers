# Setting up BOLT 12 on a LIJOX provider: the LND patch, the adapter's settings, the helper

This is for an operator who already runs a LIJOX provider: LND (Terminus) and the LIJOX adapter
(`lijox-lnd-adapter`) on one box. It adds three things, each the provider's own choice:

| What a wallet at your provider can then do | What it needs |
|---|---|
| Pay a BOLT 12 offer | adapter 0.149.0 or later and an LND that passes onion messages (the registry record then carries `bolt12`); nothing else to set up |
| Be paid by its own offer while it is closed | this helper, `OFFERS_ON=1` (part 3) |
| Async payments: a payment for a closed wallet waits at the PAYER's provider | all of the above, the second LND (Terminus) build (part 1), `OFFERS_ASYNC=1` and `OFFER_HOLD=1` (part 2) |

Nothing here moves money by itself, opens a channel by itself or changes a channel. Every step can be taken back; each
part says how. The standard these parts serve is `docs/lijox-async-payments-standard-r1.md` in the LIJOX repository.

## 1. The LND patch: LND (Terminus), second build

**Why.** The two messages of async payments — "a payment is waiting" and "send it now" — are onion messages whose
final field has the number 72 or 74. LND 0.21.8 as released refuses an onion message whose final field has an even
number it does not know, and it knows 64, 66 and 68 only. The second build of LND (Terminus) makes 72 and 74 known and
hands such a message to the programs that listen for onion messages. That is the whole change:
https://github.com/dav1dpgit/lnd/commit/935d6f1b18507dd31874dc948876cbf6eef6bc60 (branch `v0.21.8-beta-terminus-2`, on
top of the first build's one patch). Channels, payments, the wallet and the database are not touched; going back to
the first build needs no step beyond putting its files back.

You need this build only for async payments. Being paid by an offer (part 3) works on the first build.

**The files.**
- A program for Linux on amd64: release `terminus-v0.21.8-beta-2` of https://github.com/dav1dpgit/lnd —
  `lnd-terminus-linux-amd64-v0.21.8-beta-2.tar.gz`, sha256
  `f33f89d5c0d95c091730ba8115c03c631bada843eb29d0cb0b18068160591be7`. It holds `lnd` and `lncli` in the folder
  `lnd-terminus-linux-amd64-v0.21.8-beta-2/`.
- A container image: `ghcr.io/dav1dpgit/lnd-terminus:v0.21.8-beta-2`, digest
  `sha256:65410aa193ad6bf7174a7a8b06857cdaed896e08b0151be6f31a0576298ad3c2`.
- Or build it yourself from the branch, the way you build LND.

**LND as a program on the box.** Adapt the folders to your box; keep the files you replace.

```
mkdir -p ~/lnd-terminus-2 && cd ~/lnd-terminus-2
curl -fL -O https://github.com/dav1dpgit/lnd/releases/download/terminus-v0.21.8-beta-2/lnd-terminus-linux-amd64-v0.21.8-beta-2.tar.gz
echo "f33f89d5c0d95c091730ba8115c03c631bada843eb29d0cb0b18068160591be7  lnd-terminus-linux-amd64-v0.21.8-beta-2.tar.gz" | sha256sum -c
tar -xzf lnd-terminus-linux-amd64-v0.21.8-beta-2.tar.gz
lncli listchannels | grep -c '"incoming"'
```

The last line counts the payments in flight through your node right now. Zero is the quiet moment to go on; a
payment that is held for a closed wallet stays held across the restart. The units' names below are examples: use
your own.

```
sudo systemctl stop lijox-adapter
sudo systemctl stop lnd
sudo cp -n -p /usr/local/bin/lnd /usr/local/bin/lnd-before-terminus-2
sudo cp -n -p /usr/local/bin/lncli /usr/local/bin/lncli-before-terminus-2
sudo install -m 0755 lnd-terminus-linux-amd64-v0.21.8-beta-2/lnd /usr/local/bin/lnd
sudo install -m 0755 lnd-terminus-linux-amd64-v0.21.8-beta-2/lncli /usr/local/bin/lncli
sudo systemctl start lnd
```

Unlock LND if yours needs it, wait until `lncli getinfo` says `"synced_to_chain": true`, then:

```
lncli version
sudo systemctl start lijox-adapter
```

`lncli version` names the commit `935d6f1` for both `lncli` and `lnd`. To go back: stop the adapter and LND, install
the two files you kept, start LND, start the adapter.

**LND in a container.** Pull the image by its digest, stop the LND container the way your platform stops it, put the
image's name with the digest in place of the one your platform's file names (keep a copy of that file first), start
it again. `lncli version` inside the container names `terminus-v0.21.8-beta-2`. To go back, put the kept file back.

## 2. The adapter's settings

All in the adapter's `.env`; the adapter and the helper both read that file. Keep a copy before you change it, and
restart the adapter (and the helper) after.

| Setting | What it turns on | From |
|---|---|---|
| `OFFERS_ON=1` | the adapter's link to the helper: wallets hand over their offers; the registry record carries the word `offers` while the helper answers | adapter 0.150.0 |
| `OFFERS_SECRET_FILE=<the helper's folder>/data/secret` | where the adapter reads the word it and the helper show each other (the helper makes the file at its first start) | adapter 0.150.0 |
| `OFFERS_JIT=0` | turns OFF, alone, that a payment on a wallet's offer may open a new channel (on by default with `OFFERS_ON=1`) | adapter 0.151.0 |
| `OFFERS_ASYNC=1` | the helper keeps wallets' static invoices, hands them out, and answers "a payment is waiting" | helper 0.4.0 |
| `OFFER_HOLD=1` | the adapter holds a payment of one of YOUR wallets for a closed payee, at your node | adapter 0.152.0 |
| `OFFER_HOLD_MAX_PER_WALLET` | payments held or listed for one sending wallet at once (5) | adapter 0.152.0 |
| `OFFER_HOLD_MAX_BLOCKS` | the longest hold, in blocks (432, about 3 days) | adapter 0.152.0 |
| `OFFER_HOLD_FLOOR_BLOCKS` | a payment with no more blocks left than this is sent back (160) | adapter 0.152.0 |

`OFFERS_ASYNC=1` and `OFFER_HOLD=1` need part 1. What `OFFER_HOLD=1` means for you: an amount of your wallet's own
payment stays locked in that wallet's channel with you for up to the hold's blocks. Nothing of yours is locked, no
fee is taken, and you hold no secret of the payment. The adapter's console shows what is held ("Held for a closed
payee"); it has no button.

## 3. The helper

The helper is a small Node program beside the adapter. It never faces the network: it talks to LND and to the
adapter, both on the box. Its rights on LND are two: read onion messages, send onion messages.

1. **The code.** Put this repository in a folder of its own beside the adapter's, at a release tag. Check the built
   core against its hashes:

   ```
   cd <the helper's folder>/core && sha256sum -c SHA256SUMS
   ```

   The helper has no packages of its own to install: it uses the adapter's two gRPC libraries from the adapter's
   folder.

2. **Its key on LND**, with the two rights and nothing else, written into the adapter's folder:

   ```
   lncli bakemacaroon uri:/lnrpc.Lightning/SubscribeOnionMessages uri:/lnrpc.Lightning/SendOnionMessage > <the adapter's folder>/offers.macaroon.hex
   chmod 600 <the adapter's folder>/offers.macaroon.hex
   ```

   Add `--root_key_id <a number of your own>` after `bakemacaroon` if you want to be able to delete this one key
   later without touching your others.

3. **A first start by hand**, to read what it says:

   ```
   cd <the helper's folder> && OFFERS_ADAPTER_DIR=<the adapter's folder> node helper.js
   ```

   The first line names the helper's version, the core's version, where LND is and how many offers are held. With
   `OFFERS_ASYNC=1` a second line says "async payments are ON here". Stop it with Ctrl-C.

4. **As a service.** `service/lijox-offers.service` is a general form; its top says what to fill in and how to
   install it. Then set the adapter's settings of part 2 and restart the adapter. Within a minute the registry record
   of your provider carries `offers` in its `rpc` list.

**What the helper keeps:** one file, `data/offers.json` (each wallet's offer, its stock of entries, the invoices
issued, static invoices, routes kept for "send it now"), and `data/secret`. No wallet's secret is ever in it: a
payment's secret stays on the wallet's phone.

**Never put `data/offers.json` back from an earlier copy.** The file says which payment hashes were given out and
which of them their wallet asked about. In an earlier copy, hashes that were paid since look unused, and the helper
would give one out a second time; a payment hash is never used twice. If the file is lost or damaged, start the
helper with no file: each wallet hands its offer and a new stock over by itself the next time it opens. The helper
keeps the file before its last write beside it as `offers.json.bak`; that one is for reading, not for putting back.

**To turn it off:** stop the service. The registry record loses `offers` within a minute; wallets' offers are no
longer answered; nothing that was paid is affected.

## 4. A check between two providers

`tools/test-waiting.js` sends ONE onion message with one final field to another node; that node's helper writes into
its journal what its LND handed over. No money moves and no channel is opened.

```
cd <the helper's folder> && OFFERS_ADAPTER_DIR=<the adapter's folder> node tools/test-waiting.js key
cd <the helper's folder> && OFFERS_ADAPTER_DIR=<the adapter's folder> node tools/test-waiting.js <the other node's key> 72
```

The first prints your node's key, to hand to the other operator. After the second, the other helper's journal has a
line about it that contains `"a payment is waiting" came from peer`. If nothing appears there, that node's LND is not
the second build.

## 5. The core, and where it is built from

`core/` holds the helper's core as built files: one wasm file for Node, its loader, their SHA256 and
`BUILT-FROM.txt`. Its source is the folder `offers-core/` of the wallet's repository
(https://github.com/dav1dpgit/lightninginajar), because it is built against the same copy of the Lightning library
and the same vendored sources as the wallet's engine. To build it yourself, in a checkout of that repository:

```
cd offers-core
cargo test --offline
wasm-pack build . --target nodejs --out-dir pkg
sha256sum pkg/lijox_offers_core_bg.wasm pkg/lijox_offers_core.js
```

with wasm-pack v0.15.0, binaryen version_117 and the Rust toolchain `offers-core/rust-toolchain.toml` names — the
same pins as the wallet's engine (that repository's `docs/reproducible-build.md`). Compare the two hashes with
`core/SHA256SUMS` here.
