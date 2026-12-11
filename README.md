# lijox-offers

The LIJOX offers helper: a small program that runs on a provider's box beside `lijox-adapter`. It lets a LiJ wallet
be paid by a BOLT 12 offer while the wallet is closed ("BOLT-12 non-async").

- The wallet makes the offer, its signing key and a stock of entries ahead of time (a payment hash whose secret
  stays on the phone, and one hidden payment route for that hash), and hands them to its provider inside the
  Lightning connection.
- This helper listens to LND for invoice requests that name a registered offer, answers each with a normal BOLT 12
  invoice on the next unused entry, and keeps the list of invoices it issued.
- The adapter holds the payment, wakes the phone and releases — its existing code. The helper never faces the
  network: it talks to LND and to the adapter, both on the box.

Rights on LND: read onion messages, send onion messages. Nothing else.

A provider turns the helper on by its own decision. While it runs, the provider's registry record carries the word
`offers`.

Setting it up: `docs/setup.md`. The core's source is the folder `offers-core/` of the wallet's repository
(https://github.com/dav1dpgit/lightninginajar); `core/` here holds it built, with its hashes. The adapter is
https://github.com/dav1dpgit/lijox-lnd-adapter; the standard is in https://github.com/dav1dpgit/LIJOX
(`docs/lijox-async-payments-standard-r1.md`). MIT licence.

## State

0.4.2 (2026-12-10). The helper runs as a service on the author's two nodes since 2026-12-09 (a general unit file
is in `service/`). No third-party audit. It needs lijox-adapter 0.150.1 or higher on the box, with `OFFERS_ON=1` in the adapter's `.env`; what
0.3.0 adds needs lijox-adapter 0.151.0 or higher (beside an older adapter it answers as 0.2.0 did).

0.4.2 (2026-12-10): THE STOCK THAT ASKS CAN EMPTY. Every ask for an invoice takes one of a wallet's 30 entries
(payment hashes), paid or not, and a closed wallet cannot hand more: a printed code that 30 people scanned and did
not pay stopped working until its wallet was opened. Now an entry comes back into the stock when it was given out
7 days ago or more and its wallet never asked the helper about its hash. A wallet asks before it takes any payment,
so such a hash was never paid and its secret never left the phone. Three rules hold it (`store.js`, `answerer.js`,
`test/back.test.js`):

- The asking is written into the helper's file and saved before the wallet is answered. A hash its wallet asked
  about is never given out again.
- An entry comes back only when it is of the wallet's stock as it stands (a wallet makes its stock again when its
  channel or its provider's fee figures change), its routes have more than 144 blocks left, and the stock is not
  full. An entry given out by a helper before 0.4.2 never comes back.
- What is given out again on a hash asks no less than any earlier invoice on it asked. The wallet takes a payment on
  a hash only when at least the most any invoice on it asked has arrived; and a payer could otherwise ask for a
  large invoice, not pay it, pay a small one on the same hash a week on, and hold the payment's secret as a proof
  for the large one. An entry never given before is always taken first.

What remains: a payer who pays an invoice that ran out a week ago, within the one hour a new invoice on its hash is
good for. **Never put `data/offers.json` back from an earlier copy:** the askings written since would be gone, and a
hash that was paid could be given out again. If the file is lost, start with none; each wallet hands its offer and
a new stock over by itself the next time it opens. Nothing else is changed; no setting is new.

0.4.1 (2026-12-10): when the payee of a held payment is a wallet of this same provider, no message is sent on ANY
of its routes. 0.4.0 noted the held payment for the payee and still sent "a payment is waiting" on the payee's other
routes — through another node and back to this box, where the message was dropped. Found by reading the code before
0.4.0 ran on a box; nothing else is changed.

0.4.0 (2026-12-10): ASYNC PAYMENTS (BOLT 12 Step 3) — both sides. Each provider's own choice: `OFFERS_ASYNC=1` in
the `.env`, and only beside an LND that hands the helper the two async messages (LND (Terminus) from its second
build on; stock LND 0.21.8 refuses them). Off, the helper is 0.3.2's. It needs lijox-adapter 0.152.0 on the box.
THE RECEIVING SIDE:
- A wallet hands over its STATIC INVOICE (`POST /offer/static`), made and signed ahead of time with its code's own
  key, with the path keys its routes for "a payment is waiting" arrive with at this node. The core (0.4.0,
  `static_invoice_facts`) takes it only when it is that wallet's code's; the helper only when it is in date.
- An ask while the wallet's channel is NOT active (the adapter's fact `active`, from 0.152.0) and the wallet has room:
  the static invoice goes to the payer first (field 70), today's invoice after it. In every other case — the
  channel active, an adapter that does not say, no room, a code for an amount or a memo — today's invoice alone.
- "A payment is waiting" (field 72) that ends at this node: the wallet is found by the path key, the route to answer
  by is kept (20 for a wallet, 7 days, in the file), and the adapter is asked for the push (`/offers/wake`).
  "Send it now" (field 74) goes out on each kept route when the wallet's channel is active: at once, when the
  wallet next calls the helper, or at the helper's own look every 5 seconds.
THE PAYING SIDE (the adapter's `OFFER_HOLD=1`, its `offer-hold.js`): a wallet of this provider pays a payee whose
wallet is closed, and the adapter holds that payment at this provider.
- The adapter tells the helper (`POST /hold/waiting`: the payment's hash and the payee's routes from its static
  invoice). On each route the helper sends "a payment is waiting" (field 72) with a route to answer by that ends at
  this node; the path key "send it now" will arrive with is kept beside the hash, in the file.
- "Send it now" (field 74) that ends at this node: the held payment is found by that path key and the adapter is
  told to let it go (`POST /offers/hold_go`). An adapter that does not answer is asked again at the next look.
- A route that ends at THIS box: payer and payee are both wallets of this provider. No message is sent; the held
  payment is noted for the payee, the push is asked for while its wallet is closed, and its channel being active
  lets the payment go.
- `POST /hold/ended` (the wallet cancelled, the hold ran out): what was kept is dropped. `GET /health` carries the
  numbers for the adapter's Console card (static invoices held, messages kept, routes kept).
The two messages carry no signature of their own (the async payments rule has none): "send it now" is believed by
the path key it arrives with, and only the route this helper made for that payment arrives with it.

0.3.2: the check's tool sends an ODD field. The run of 0.3.1 on the two nodes showed nothing in either journal, and
the cause is in LND's source (0.21.8, `lnwire/onion_msg_payload.go`): LND refuses a message whose final field has an
even number it does not know, and it knows 64, 66 and 68 only. The draft rule's "a payment is waiting" (72) and
"send it now" (74) are even. LND hands on a final field with an odd number it does not know. `tools/test-waiting.js`
now sends LIJOX's own odd field 525001 unless another number is given as the last word. Nothing else is changed.

0.3.1: ONE CHECK, no change to how an ask is answered (BOLT 12 Step 3, async payments — the wallet repository's
`docs/design/bolt12/step3-r3.md`, section 7). A message that ends at this node and carries no invoice request is
now written into the journal with what LND handed over: its fields, its path key, and whether a route to answer by
came with it. `tools/test-waiting.js` sends one such message (field 72, "a payment is waiting") to another node.
No money moves and no channel is opened.

0.3.0: a payment on a wallet's code may open a new channel (BOLT 12 Step 2b — the wallet repository's
`docs/design/bolt12/step2b-r2.md` and `step2b-r3.md`). When a payer asks for an amount the wallet has no room for —
or the wallet has no channel yet — the helper asks the adapter for a promise of a new channel on the next free
entry (`/offers/jit`), makes the invoice's hidden payment route itself with the promise's channel number in it
(the core's `payment_route_for_promise`), and answers with an invoice for the amount the payer asked. The provider's
opening fee comes OUT of that amount; the wallet's user sets the most it may be and can turn the whole thing off
(`jit_on`, `fee_limit_msat`, handed with the wallet's entries). For this an entry carries its payment address value
(`payment_secret`: it lets a sender's payment be accepted, it does not take one), and an entry may come with no
route at all (a wallet with no channel). The record of an issued invoice gains the entry's number and, for such an
invoice, the opening fee: the wallet reads both before it takes the payment. Such an invoice is good for ten
minutes. Where the wallet HAS room, nothing changes — and no new channel is ever opened for an amount that fits.

0.2.0: a wallet's codes for an amount and a memo. A wallet makes any number of them and the helper keeps NO list:
each code carries a check value made from the private signing key the helper holds since the wallet's first code was
registered; a request for a code the helper does not hold is answered when that value is right (the wallet
repository's `docs/design/bolt12/step2a-r6.md`). And the file of state keeps each wallet's next entry number, which
0.1.2 kept in memory only.

- `core/` — the built core (one wasm file for Node, its loader, their SHA256, and what it was built from).
- `answerer.js` — the rules for one ask: which requests are answered, with which entry, what is refused or dropped;
  and what must be asked of the adapter first (`plan`). No clock, no network, no file.
- `store.js` — the helper's one file of state.
- `lnd.js` — the two calls to LND.
- `helper.js` — the program: `node helper.js` (its settings are at the top of the file).
- `service/lijox-offers.service` — the helper as a systemd service, in a general form; its top says what to fill in
  and how to install it.
- `docs/setup.md` — setting up BOLT 12 on a provider's box: the second LND (Terminus) build, the adapter's
  settings, this helper, a check between two providers, and how the core is built.
- `check/jit-entry.js` — a check run by hand on a box (Step 2b, D14): registers a test code whose payment routes tell
  the box to forward into a channel number no channel has, to see whether LND hands such a payment to the adapter's
  interceptor. It carries its own copy of the core (`check/core`, 0.1.2); the running helper is not touched. It never
  replaces a wallet's own code. No money moves.
- `tools/test-offer.js` — a test tool: registers a hand-made offer with the running helper, to show an ask and its
  answer on a box before any wallet makes offers itself. Its payment routes lead nowhere; no money moves.
- Tests: `node test/answerer.test.js` (the rules and the state, with the real core and real signed requests —
  `test/fixtures.json`, made by the library's own payer code) and
  `OFFERS_ADAPTER_DIR=<the adapter's folder> node test/helper.test.js` (the whole helper against a stand-in LND and
  a stand-in adapter).

The design is in the wallet's private repository: `docs/design/bolt12/step2a-r1.md` and `step2a-r2.md`.
