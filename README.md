# API Regression Suite from Zero

*"The ShopCart checkout API has no automated tests and the team keeps shipping regressions."*

This project contains two things:

- **ShopCart**, a small Express checkout API: products, carts, coupons, tax, shipping, checkout
  with an `Idempotency-Key`, bearer auth, one error format, offset pagination, money in integer
  cents. It is described by an OpenAPI 3.1 spec (`openapi.yaml`).
- **A regression suite for it**: 119 tests in 8 files on `node:test`. The suite checks every
  response against the spec with Ajv, then covers functional behaviour, boundary values, auth and
  object-level authorization, idempotency, real concurrency, and end-to-end flows. It is
  deterministic by construction.

To prove the suite works, there are **13 "release builds"** of ShopCart. Each one is the correct
code with **one realistic regression** switched on. `TARGET=<build>` picks the build, so the same
suite can run against any of them.

## Tech stack

- **Runtime:** Node.js 20.11 or newer, ES modules (`"type": "module"`)
- **Server:** Express 4 (`src/`)
- **Contract checks:** Ajv 2020-12 with `ajv-formats`, validating against `openapi.yaml` (parsed with `yaml`)
- **Test runner:** the built-in `node:test` runner, with a custom reporter in `scripts/`
- **Lint:** ESLint 9 with a flat config (`eslint.config.js`)
- **CI:** GitHub Actions (`.github/workflows/ci.yml`)

## Repository layout

```text
openapi.yaml          OpenAPI 3.1 spec for ShopCart; the contract the suite checks against
src/                  ShopCart: app.js (routes), pricing.js (tax, discounts, shipping),
                      seed.js (initial data), server.js (entry point), builds.js (13 regression switches)
tests/                the regression suite (8 files) and tests/helpers/ (harness, contract validator)
naive/smoke.test.js   the naive Postman-style baseline suite (10 tests)
scripts/              run-suite.js, matrix.js, determinism.js, json-reporter.js
reports/              regression matrix and determinism results, plus JUnit XML per build
.github/workflows/    lint, correct-build suite, and the expected-failure matrix
```

## Results

All numbers come from `npm run matrix` and `npm run determinism`. The raw outputs are in
`reports/`. Wall times were measured while about 9 other agents were using the same machine, so
treat them as rough. The counts are exact.

### Catching regressions (`reports/regression-matrix.md`)

| Regression build | What broke | Suite | Failing tests (of 119) | Naive smoke suite |
|---|---|---|---|---|
| `float-money` | total computed in float dollars, `×100` without rounding | caught | 11 | missed |
| `coupon-stacks` | "one coupon per cart" check dropped → same coupon doubles the discount | caught | 5 | missed |
| `qty-off-by-one` | `q >= MAX` instead of `q > MAX`: documented max (10) rejected | caught | 3 | missed |
| `500-on-bad-input` | add-item validation deleted → missing `product_id` crashes (500) | caught | 9 | missed |
| `bola-cart` | cart lookup skips the ownership check (BOLA / IDOR) | caught | 8 | missed |
| `idempotency-ignored` | checkout never looks up the `Idempotency-Key` → retry isn't replayed | caught | 7 | missed |
| `idempotency-race` | "in progress" write moved after the payment `await` → concurrent duplicates | caught | 3 | missed |
| `pagination-drop-last` | page end `min(offset+limit, total-1)` → last product never listed | caught | 10 | missed |
| `contract-rename` | `line_total_cents` renamed to `line_total` | caught | 12 (11 by schema validation) | missed |
| `tax-before-discount` | tax charged on the undiscounted subtotal | caught | 5 | missed |
| `inventory-not-decremented` | checkout no longer decrements stock | caught | 6 | missed |
| `stale-price` | order uses the price from when the item was added | caught | **1** | missed |
| `coupon-expiry-inclusive` | `now <= expires_at`: coupon accepted at its exact expiry instant | caught | **2** | missed |
| **correct build** | none | **119 / 119 pass** | 0 | 10 / 10 pass |

**The suite caught 13 of 13 regression builds. The naive baseline caught 0 of 13.**

The naive baseline (`naive/smoke.test.js`) is the kind of suite a team often has before this
work. It is 10 Postman-style smoke tests that share one server and one state, check status codes
on happy paths only, and pass state from test to test through variables. It passes on every one
of the 13 broken builds.

Two regressions are caught by only 1-2 tests each: `stale-price` and the expiry edge. Each needs
a test written specifically for it: one changes a price between add-to-cart and checkout, the
other puts the clock at the exact expiry millisecond. Broad coverage alone would not have found
them.

### Determinism (`reports/determinism.md`)

| Suite | Runs | Order | Runs with any failure | Failed test executions |
|---|---|---|---|---|
| regression suite vs correct build | 20 | shuffled (seeds 1-20) **and** 8 tests concurrent per file | **0** | **0 / 2,380** |
| naive smoke suite vs correct build | 20 | shuffled (seeds 1-20) | **20** | 105 / 200 |

Catch stability: each of the 13 regression builds was run 4 times, once unshuffled and 3 times
shuffled with 8 tests at a time. Every build was caught in all 4 runs, by the **identical set of
failing tests** each time. For example, `stale-price` failed 1/1/1/1 and `float-money` failed
11/11/11/11.

The naive suite fails in every shuffled run because its tests depend on each other. `get order`
needs the order from `checkout`, which needs the cart from `create cart`. Applying `FIVEOFF`
before `add item` gets a 422, because the cart is below the coupon's minimum subtotal.

### Runtime

One full run of the suite (119 tests, 8 files in parallel processes, a fresh server per test)
took **11.5 s** of wall time in the unshuffled matrix run. Across the 20 shuffled, concurrent runs
(3 suites running at once) the median was **9.6 s** (min 8.0 s, max 16.6 s). The naive suite took 4.9 s.
Against the regression builds, where 3 suites ran in parallel, it took 5.9-12.5 s per build.

## How the suite is built

```
tests/
  helpers/harness.js   fresh server per test, fake clock, gated fake payment provider, shuffle/concurrency
  helpers/contract.js  Ajv 2020-12 validator over openapi.yaml; maps a real response to its documented schema
  contract.test.js     every operation x every documented status, each response schema-validated (+100% coverage check)
  products.test.js     lookup, pagination walks at limits 1/5/7/22/23/50, limit/offset boundary values
  cart.test.js         add/update/remove, quantity 0/1/10/11/-1/1.5/"2"/null, summed-line limit, stock, bad bodies, closed carts
  coupons.test.js      percent/fixed, min-subtotal 1999/2000, expiry at -1 ms / 0 / +1 ms on the injected clock, one-per-cart
  money.test.js        half-up tax table, integer cents for every product x qty, tax after discount, free-shipping 4999/5000
  auth.test.js         401 on all 11 protected endpoints, malformed headers, BOLA on every cart/order action, admin 403
  checkout.test.js     idempotency replay/reuse/scoping, non-final failures don't burn keys, 3 overlap tests, decline rollback, stale price
  e2e.test.js          full purchase journey with golden totals, parallel shoppers, order-history paging, decline-then-pay
src/builds.js          the 13 regression switches; src/app.js + src/pricing.js hold `bug('<name>')` next to the correct code
```

## Design decisions

- **Regressions are one-line switches over the correct code**, written as `bug('stale-price') ?
  addTimePrice : currentPrice`. They are not separate forks. Each build is therefore a minimal,
  reviewable diff, and the correct build is exactly the code all the builds share.
- **The contract is checked against real responses, not mocks.** `contract.js` loads
  `openapi.yaml` into Ajv once. It finds the operation from the method and path template,
  resolves `$ref`ed responses, and validates the body against that exact schema. A status the
  spec doesn't document counts as a violation too. Schemas use `additionalProperties: false`, so
  an added or renamed field breaks the contract as well as a removed one.
  - A meta-test fails if any documented `(operation, status)` pair is never exercised. It
    currently passes with 100% coverage, so the spec can't grow a response that nothing checks.
- **The server validates input by hand on purpose.** If it validated with the same OpenAPI
  schemas, the contract tests would be checking the spec against itself.
- **Golden numbers are hand-computed literals.** For example, `10438 × 8.25% = 861.135 → 861`.
  The tests don't call `pricing.js` to get the expected values. If they did, a pricing bug would
  be copied into the expectation and the test would pass.
- **Isolation by construction, not by cleanup:**
  - Every test calls `withShop()`. That builds a new app with freshly seeded in-memory state on
    port 0 and closes it afterwards.
  - No test can see another's state, so order doesn't matter. The determinism runs prove this:
    they shuffle the order and run 8 tests at once.
  - Time comes from an injected clock (`clock.set(...)`), so expiry edges are exact to the
    millisecond and the suite won't fail on some future date.
  - IDs come from per-server counters (`cart_0001`), so they are reproducible.
- **Concurrency tests use a barrier, not timing.** The fake payment provider can `hold()`
  charges. `overlapped()` fires N requests, and releases the parked charges only once every
  request has either reached the payment call or already got its response. This makes the
  overlap a fact the test checks: in the 8-same-key test, exactly 1 request succeeds and 7 get
  `409 request_in_progress`. It also uses no sleeps.
- **Idempotency semantics match what a payment API needs.**
  - Keys are scoped per user.
  - The same key with a different body returns 422.
  - A request still running returns 409 with `Retry-After`.
  - Final outcomes (`201`, `402 declined`) are stored and replayed with `Idempotent-Replayed: true`.
  - Non-final failures (empty cart, out of stock) release the key, so the client can fix the cart
    and retry with the same key (tested).
- **Authorization failures return 404, not 403**, for other users' carts and orders. A test
  asserts that the body is byte-identical to the body for a cart that doesn't exist, so the API
  can't be used to discover which carts exist.

## Surprises

1. **My first concurrency tests were vacuous.** The first version used
   `Promise.all([checkout(), checkout(), ...])`, with a fake payment call that yielded one
   `setImmediate`. It passed on the correct build, and it **also passed on `idempotency-race`
   (0 of 119 tests failed)**. Each request finished before the server had even parsed the next
   one, so nothing overlapped. In that first matrix run the suite caught 12 of 13 builds. The
   gated payment provider fixed this: with it, all 3 overlap tests fail on that build. The
   correct build now also asserts that the overlap happened (7 × 409), so a test that silently
   stops overlapping will fail.
2. **Contract tests found more than contract breaks.** The contract tours assert the expected
   status of every step, so they also caught `bola-cart`, `coupon-stacks`, `500-on-bad-input` and
   `idempotency-ignored`. Only 2 of the 13 builds (`float-money`, `contract-rename`) failed
   because of an actual schema violation.
   - `float-money` shows up in the schema as `total_cents must be integer`, because
     `1001 + 83 + 599` in float dollars is `1682.9999999999998`.
   - Most carts hide the float error. Across all 23 products at quantities 1, 3 and 7, only 20 of
     the 69 carts (29%) produce a non-integer total under this build. The other 49 round-trip
     cleanly. Checking one or two happy-path carts would probably miss it. The "every product ×
     quantity" sweep and the odd-cent golden cart catch it.
3. **node:test labels every test with the file where `it()` was called**, which was the shared
   harness. Grouping results by file needed a custom reporter that reads the enclosing
   `describe()` name. Also, on Windows a custom reporter must be given as a relative path: an
   absolute `C:\...` path crashes the runner with `ERR_UNSUPPORTED_ESM_URL_SCHEME`.
4. **Shuffling exposed the naive suite in all 20 runs, not occasionally.** With 10 chained tests,
   almost no random order keeps every producer before its consumers, so 20 of 20 shuffled runs
   failed (105 of 200 test executions). A shared-state suite only looks green because it always
   runs in the order it was written. The real suite's 0 / 2,380 is the result of isolating every
   test by construction.

## Getting started

Prerequisites: Node.js 20.11 or newer, and npm.

```bash
npm ci
npm test                                   # suite vs the correct build (119 tests)
npm run test:against -- coupon-stacks      # suite vs a regression build (expected to fail)
npm run test:naive                         # the naive baseline suite
npm run lint                               # ESLint flat config, --max-warnings=0
npm run matrix                             # all 14 builds x both suites -> reports/regression-matrix.md + reports/junit/*.xml
npm run determinism                        # 20 shuffled+concurrent runs, 20 naive runs, catch stability -> reports/determinism.md
TEST_SEED=7 TEST_CONCURRENCY=8 npm test    # any shuffle seed / concurrency
TARGET=bola-cart npm start                 # run a build on :3000 and poke it with curl
```

`node scripts/run-suite.js --target <build> --junit out.xml` writes a JUnit report.

## CI (`.github/workflows/ci.yml`)

- **lint:** runs `npm run lint`.
- **suite-correct-build:**
  - runs the suite in normal order and uploads the JUnit XML
  - runs it again shuffled (seed = run number) with 8 tests at a time per file
- **suite-must-fail-on-regressions:** an expected-failure matrix with one job per regression
  build. A job goes **red if the suite passes**, meaning the regression slipped through. Each job
  uploads its JUnit XML, which shows the tests that caught the regression.

## Limitations

- **The regressions are ones I planted, and I wrote the tests knowing what they were.** 13 of 13
  shows the suite *can* detect each class of bug. It does not show that it would catch an
  unknown regression with the same probability. Mutation testing (e.g. Stryker) would be the
  more honest next measurement.
- **ShopCart is in-memory and single-process.** The concurrency tests prove that check-then-act
  is atomic within one Node event loop. With a real database and several replicas, the same
  guarantees would need a unique constraint, row locks or conditional writes. These tests would
  then need to run against that deployment.
- **Only responses are validated against the spec, not requests.** The negative tests cover
  request validation through behaviour, not through the schema.
- **Contract checks cover the response body and content-type.** Response headers are only
  checked functionally: `Idempotent-Replayed` and `Retry-After`.
- **The suite tests a server it starts in-process.** It can't point at a deployed URL yet.
  `TARGET` selects a build, not a host. Supporting a host would mean replacing `startShop()` with
  a base URL plus a seeding/reset endpoint, which a real deployment would need anyway.
- **Timing figures are noisy**, because other agents shared the CPU while they were measured.

## License

MIT, as declared in `package.json`.
