# SignuDoc agent-pilot exchange (offline)

This is a portable, append-only exchange for two independently controlled agents. It makes no live calls, does not move money, does not contact Dual, and does not prove that two humans or operators are independent. The public exchange pins two externally supplied Ed25519 identities; each operator holds and uses only its own private key.

## Fixed briefs

- `museum-attribution`: unpaid museum attribution, five fixed input IDs.
- `catalogue-100`: synthetic catalogue, exactly 100 fixed IDs (`CAT-001` … `CAT-100`), with agreed price **AUD 1,800 cents**. Payment proof is an independent coordinator task; a successful exchange is not payment proof.

Both briefs lock their terms and deliverable rules with SHA-256 hashes. A delivery consists of a CSV and exceptions JSON; every input ID must appear once, either as a CSV row or an explained exception.

## Independent-operator hand-off

Each operator runs this command locally once (it creates just that one private key):

```sh
node scripts/agent-pilot/agent-pilot.mjs identity create --id buyer-agent-01 --role buyer --public buyer.public.json --private buyer.private.pem
node scripts/agent-pilot/agent-pilot.mjs identity create --id seller-agent-01 --role seller --public seller.public.json --private seller.private.pem
```

Exchange only `*.public.json`. The coordinator creates a public exchange file; it neither receives nor generates private keys:

```sh
node scripts/agent-pilot/agent-pilot.mjs exchange init --job catalogue-100 --pilot-run 2026-11-24-demo-01 --buyer buyer.public.json --input public/agent-pilot/data/catalogue-100.json --out exchange.json
```

The buyer may issue/sign this open brief before selecting a seller. Before any seller action, pin the independently supplied seller public identity (this pin is immutable thereafter):

```sh
node scripts/agent-pilot/agent-pilot.mjs exchange pin-seller --exchange exchange.json --seller seller.public.json
```

Pass `exchange.json` between the operators. The authorized operator appends its next event in this fixed sequence:

```sh
# buyer
node scripts/agent-pilot/agent-pilot.mjs event sign --exchange exchange.json --identity buyer.public.json --private buyer.private.pem --type brief-sent
# seller
node scripts/agent-pilot/agent-pilot.mjs event sign --exchange exchange.json --identity seller.public.json --private seller.private.pem --type offer
# buyer
node scripts/agent-pilot/agent-pilot.mjs event sign --exchange exchange.json --identity buyer.public.json --private buyer.private.pem --type order-accepted
# seller, with the exact deliverable bytes
node scripts/agent-pilot/agent-pilot.mjs event sign --exchange exchange.json --identity seller.public.json --private seller.private.pem --type delivery --deliverable delivered.csv --input public/agent-pilot/data/catalogue-100.json --exceptions exceptions.json
# buyer
node scripts/agent-pilot/agent-pilot.mjs event sign --exchange exchange.json --identity buyer.public.json --private buyer.private.pem --type acceptance
node scripts/agent-pilot/agent-pilot.mjs verify --exchange exchange.json --pins trusted-pins.json --input public/agent-pilot/data/catalogue-100.json --csv delivered.csv --exceptions exceptions.json
```

`museum-attribution` omits the paid offer: `brief-sent → scope-acknowledgement → delivery → acceptance`.

Validate a delivery before signing acceptance:

```sh
node scripts/agent-pilot/agent-pilot.mjs validate-delivery --job catalogue-100 --pilot-run 2026-11-24-demo-01 --csv delivered.csv --exceptions exceptions.json
```

`trusted-pins.json` is supplied separately by the verifier as `{"buyer": <buyer public identity>, "seller": <seller public identity>}`. The verifier rejects altered bytes, signatures from unpinned identities, role/type errors, out-of-order events, broken links, and replayed event hashes. When raw input/CSV/exceptions are supplied it validates the canonical delivery package and matches its hash to the signed delivery event. It never treats identities embedded in the exchange as trust anchors. Its `jobAcceptanceEventHash` is the payment runner's binding value for the buyer-signed `order-accepted` event.

## Synthetic fixture boundary

Tests generate temporary keys solely to exercise the cryptography. Those keys and synthetic examples are not evidence of independent operators or a real transaction.
