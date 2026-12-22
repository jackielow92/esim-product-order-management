# eSIM product & order management

A TypeScript service that sells an upstream provider's travel eSIMs on **our website, Shopee MY and Lazada MY**. It:

- groups the provider's 570 products into per-channel **listings**, within each platform's limits;
- prices them in MYR, with admin overrides pushed to the marketplaces;
- takes orders from all three channels and buys **one eSIM per unit** from the asynchronous provider API, safe against duplicates and retries;
- delivers the QR codes;
- handles refunds before activation, after use, and partial, keeping what the buyer got back separate from what the provider credited us;
- shows the real profit of each order, plus a profit report.

The provider API spec is in [`docs/provider-api.md`](docs/provider-api.md).

To run it and try every flow yourself, follow [Try it yourself](#try-it-yourself) below (`make setup`, then `make start`).

**Contents:**
0. [Try it yourself](#try-it-yourself)
1. [Stack](#1-stack-and-why)
2. [Architecture](#2-architecture)
3. [Database](#3-database-structure)
4. [Listing grouping](#4-listing-grouping)
5. [Pricing](#5-pricing)
6. [Orders](#6-incoming-orders-and-fulfilment)
7. [Refunds](#7-refunds)
8. [Profit](#8-profit-per-order)
9. [Report](#9-report)
10. [API](#10-api)
11. [Running it](#11-running-it-from-a-clean-machine)
12. [Tests](#12-tests)
13. [Assumptions](#13-assumptions)
14. [Next steps](#14-what-i-would-do-next)

## Try it yourself

Everything runs on your machine with no accounts or credentials. The eSIM provider is a built-in mock, and Shopee and Lazada run in **stub mode**: our code builds and signs real API requests, but answers come from a fake marketplace instead of the network.

### What you need

- **Node.js 20.12 or newer** (`node -v`)
- **Docker Desktop**, for the database. Already have PostgreSQL 14+? You can use that instead (step 2).
- **make**
  - macOS: run `xcode-select --install` if `make` is missing.
  - Linux: usually installed; otherwise `sudo apt install make`.
  - Windows: `winget install ezwinports.make`, then run every command below in **Git Bash** (installed with Git for Windows) or **WSL**. They do not work in plain PowerShell or cmd.
  - No make at all? Each step lists the npm command it runs (see [Without make](#without-make)).

Run `make` on its own at any time to list every command.

### 1. Get the code

```bash
git clone https://github.com/jackielow92/esim-product-order-management.git
```

```bash
cd esim-product-order-management
```

### 2. Set everything up (once)

```bash
make setup
```

This installs the npm packages, creates `.env` from `.env.example`, starts PostgreSQL in Docker, creates the database tables, and loads the 570 provider products, the pricing rule and the listings for all three channels. It is safe to run again.

**Using your own PostgreSQL instead of Docker:** run `make env`, edit `DATABASE_URL` and `TEST_DATABASE_URL` in `.env`, then run:

```bash
make setup USE_DOCKER=0
```

### 3. Run the automated tests

```bash
make test
```

```bash
make test-e2e
```

`make test` runs the unit tests (no database). `make test-e2e` runs the end-to-end tests against the real database: it creates its own temporary schema and removes it afterwards, so your data is not touched. `make check` runs the type check and both suites.

### 4. See how the products are grouped into listings

```bash
make listings
```

Prints every listing per channel: its variations, prices, and the Shopee/Lazada limits it satisfies.

### 5. Watch the scripted walkthrough

```bash
make demo
```

Runs every main scenario over the real HTTP API in one go: a website order, a repeated provider webhook that changes nothing, a partial refund, a Shopee order that is used and then returned, profit per order, and the profit report.

### 6. Start the server

```bash
make start
```

The API listens on http://localhost:3000, and background workers buy eSIMs, deliver QR codes and push prices. Leave this terminal open and use a **second terminal** for the next steps. Stop the server with Ctrl+C.

### 7. Place a website order by hand

Ask for a price quote:

```bash
curl -s -X POST localhost:3000/website/quote -H 'content-type: application/json' -d '{"items":[{"sku":"TH-D-1GB-5D","quantity":2}]}'
```

Place the order. `amountMyr` must equal the quote's `totalMyr` (35.28 with the default pricing):

```bash
curl -s -X POST localhost:3000/website/orders -H 'content-type: application/json' -d '{"orderRef":"TRY-001","buyer":{"name":"Ali","email":"ali@example.com"},"items":[{"sku":"TH-D-1GB-5D","quantity":2}],"payment":{"pspRef":"pay_TRY-001","amountMyr":35.28,"feeMyr":1.2}}'
```

Wait a few seconds, then look at the order as the buyer sees it. `status` should be `FULFILLED`, with one ICCID and QR code per eSIM:

```bash
curl -s localhost:3000/website/orders/TRY-001
```

Sending the same order again returns the same order (`"created": false`) and buys nothing more.

Ask for a refund before the eSIMs are installed:

```bash
curl -s -X POST localhost:3000/website/orders/TRY-001/refunds -H 'content-type: application/json' -d '{"reason":"Trip cancelled"}'
```

### 8. Simulate Shopee and Lazada orders

```bash
make simulate-shopee-order
```

```bash
make simulate-lazada-order
```

Each one goes through the same path as a real marketplace order:

1. puts a fake order on the stub marketplace, at that channel's current price;
2. sends our webhook a "new order" push, signed the way that marketplace signs it (a wrong signature gets HTTP 403);
3. our server fetches the order through the marketplace API, buys one eSIM per unit from the provider, and sends the QR codes to the buyer by marketplace chat;
4. prints the order's profit;
5. sends the same push again, as marketplaces do on retries, and shows that no second order or extra eSIM appears.

Choose the product and quantity with `SKU` and `QTY`:

```bash
make simulate-shopee-order SKU=CN-D-2GB-3D QTY=3
```

SKUs are listed by `make listings`, or by `curl -s "localhost:3000/admin/listings?channel=SHOPEE"`.

### 9. Look around

| What | Command |
|---|---|
| Profit report by channel (or `day`, `destination`) | `curl -s "localhost:3000/admin/reports/profit?groupBy=channel"` |
| One order in full: eSIMs, provider attempts, deliveries, refunds | `curl -s localhost:3000/admin/orders/1` |
| Profit of one order, with where each number comes from | `curl -s localhost:3000/admin/orders/1/profit` |
| Change the default markup, then see prices change | `curl -s -X PUT localhost:3000/admin/pricing-rule -H 'content-type: application/json' -d '{"fxUsdMyr":4,"markup":1.6}'` |

Every endpoint is listed in [section 10](#10-api).

### 10. Stop

Press Ctrl+C in the server terminal, then stop the database (your data is kept for next time):

```bash
make db-down
```

### Troubleshooting

- **`Cannot reach the server at http://localhost:3000`**: start it first with `make start` in another terminal.
- **Port 5432 already in use** when the database starts: another PostgreSQL is running. Stop it, or use it with `USE_DOCKER=0` (step 2).
- **Port 3000 already in use**: set `PORT=3001` in `.env`. The simulate commands follow the same setting.
- **`... is not listed on SHOPEE`**: the SKU does not exist; pick one from `make listings`.

### Without make

| make | npm / npx equivalent |
|---|---|
| `make setup` | `npm install`, copy `.env.example` to `.env`, `docker compose up -d`, `npx prisma migrate deploy`, `npm run seed` |
| `make test` / `make test-e2e` | `npm test` / `npm run test:e2e` |
| `make listings` / `make demo` | `npm run listings:print` / `npm run demo` |
| `make start` | `npm run build`, then `npm start` |
| `make simulate-shopee-order` | `npx tsx scripts/simulate.ts shopee --sku=TH-D-1GB-5D --qty=2` |
| `make simulate-lazada-order` | `npx tsx scripts/simulate.ts lazada --sku=SG-P-10GB-5D --qty=2` |

---

## 1. Stack and why

| Choice | Why |
|---|---|
| **TypeScript + NestJS 11** | Typed end to end. Nest's modules and dependency injection keep the domain services (fulfilment, refunds, pricing) as plain classes. Seed and scripts build them by hand, and tests swap the provider and marketplace transports for stubs with one `overrideProvider`. |
| **Prisma 6 + PostgreSQL 16** | Prisma is required. Postgres adds what correctness here depends on: real transactions, `Decimal` money, arrays and JSON, and a **partial unique index** (hand-written in the migration). Prisma 6 rather than 7 because the 7.x configuration and driver changes add nothing here. |
| **zod** | Request validation at the HTTP edge, in a few lines per endpoint. |
| **Jest + supertest** | Unit tests for the pure parts. End-to-end tests boot the real Nest app on a real Postgres schema and drive it over HTTP. |
| No queue or Redis | Work that must not be lost (purchases, price pushes, deliveries, webhook events) lives in **database tables** as an outbox, and a worker drains it. That is one less moving part, it is transactional with the business data, and every step is idempotent. Moving the worker to a real queue later does not change the model. |

## 2. Architecture

```
src/
  catalogue/   provider product normalisation (pure) + sync service
  listings/    grouping engine (pure, the core of the catalogue) + DB sync of listings
  pricing/     price math (pure), overrides, rules, price-push outbox
  provider/    provider API client, mock provider, webhook signature
  channels/    Shopee and Lazada adapters (signed requests, push verification) over a swappable transport
  orders/      order ingest (idempotent), website orders, marketplace push/poll, order status
  fulfilment/  buying eSIMs (purchase attempts, idempotency keys) + provider webhook handling
  delivery/    exactly-once eSIM delivery (outbox)
  refunds/     refunds and provider credits
  finance/     profit per order + profit report
  http/        controllers (website, webhooks, admin, sandbox for stub mode)
  workers/     background loop (buy, deliver, push prices, reconcile, poll marketplaces)
```

How an eSIM is bought and delivered:

```mermaid
sequenceDiagram
  participant B as Buyer / Shopee / Lazada
  participant S as This service
  participant DB as PostgreSQL
  participant P as eSIM provider
  B->>S: order (website API / marketplace push or poll)
  S->>DB: Order + OrderItems + 1 EsimUnit per unit (one tx, unique per channel order)
  S->>DB: worker claims unit (PENDING→PURCHASING), creates PurchaseAttempt with idempotencyKey
  S->>P: POST /order/create {productCode, channelOrderNo, idempotencyKey}
  P-->>S: {orderNo}  (or timeout → re-send later with the SAME key)
  P->>S: webhook eventType 1 (signed) — ICCID + QR, or failure code
  S->>DB: store event (dedupe) → attempt SUCCEEDED, unit ISSUED (conditional updates)
  S->>DB: unit ISSUED→DELIVERED if no active refund + DeliveryMessage (one tx)
  S->>B: QR code (e-mail / Shopee chat / Lazada IM)
```

## 3. Database structure

Schema: [`prisma/schema.prisma`](prisma/schema.prisma). It is commented field by field, and reading it top to bottom follows the life of a sale. The migration is [`prisma/migrations`](prisma/migrations).

```mermaid
erDiagram
  Destination ||--o{ ProviderProduct : has
  Destination ||--o{ Listing : has
  ProviderProduct ||--o{ ListingVariation : "sold as (≤1 per channel)"
  ProviderProduct ||--o{ ListingExclusion : "left off a channel"
  Listing ||--o{ ListingVariation : "Tier1 × Tier2 grid"
  ListingVariation ||--o{ PriceChange : audit
  ListingVariation ||--o{ PricePushJob : outbox
  Order ||--o{ OrderItem : lines
  OrderItem }o--|| ListingVariation : "sold via"
  OrderItem ||--o{ EsimUnit : "1 per unit"
  EsimUnit ||--o{ PurchaseAttempt : "1 key per attempt"
  EsimUnit ||--o{ DeliveryMessage : outbox
  Order ||--o{ Refund : has
  Refund ||--o{ RefundUnit : "per eSIM"
  EsimUnit ||--o{ RefundUnit : "≤1 active"
  Order ||--o{ ChannelFinanceEntry : "what the channel pays"
  PricingRule
  ProviderWebhookEvent
```

### Walk-through

**Catalogue.**
- `ProviderProduct` is the provider's product, normalised: data per day or in total, `isUnlimited`, days, cost in USD. The raw JSON is kept too. It is synced and never edited by hand.
- `onSale = false` marks products that vanish from the provider list. History is kept.
- `Destination` exists because one product can cover several countries: Hong Kong & Macau products cover both, so they form one destination, `HKMO`.

**Listings.**
- A `Listing` is one product page on one channel. It is a two-tier grid, with tier names and option order stored on it.
- A `ListingVariation` is one cell of that grid, and it is exactly one provider product.
- The variation copies `channel` from its listing so the database itself can enforce the grouping's core invariant: `@@unique([channel, providerProductId])`, i.e. **a product is sold at most once per channel**.
- `sellerSku` (e.g. `CN-D-1GB-5D`) is what we put on Shopee and Lazada, and it is how marketplace order lines map back to a product. It is unique per channel.
- `groupKey` is the grouping engine's natural key (`SHOPEE:CN:DAILY_PACK:1GB-UNL:3D-5D`). Regenerating listings therefore upserts instead of duplicating, keeps overrides and marketplace ids, and retires listings that disappear.
- `ListingExclusion` records any product deliberately left off a channel, with the reason.

**Pricing.**
- A `PricingRule` (FX, markup) is versioned by `effectiveFrom`, not edited, and can be global or per channel.
- The admin override sits on the variation (`priceOverrideMyr`), so prices can differ per channel.
- `PriceChange` is the audit trail.
- `PricePushJob` is the outbox for Shopee/Lazada price updates. It is written in the same transaction as the price change, and `lastPushedPriceMyr` records what the platform shows.

**Orders.**
- `Order` is unique on `(channel, externalOrderId)`.
- `OrderItem` is unique on `(orderId, lineRef)`, where `lineRef` is the channel's line id.
- **`EsimUnit` is one row per eSIM**, created with the order (`quantity 3` → 3 rows), unique on `(orderItemId, unitIndex)`. Everything per eSIM lives here: ICCID, QR/LPA string, the provider's order and profile status, the cost snapshot (`costUsd` plus the `fxUsdMyr` used to book it), and its own status. Because units exist only as children of a unique order, a duplicate order can never produce duplicate units.
- `PurchaseAttempt` holds one idempotency key and one `channelOrderNo`, both unique. Retries after a timeout reuse the attempt. A new attempt, with a new key, is made only after the provider *confirms* a failure.
- `ProviderWebhookEvent` stores every event, deduplicated by a hash of its signed content. Failed processing is retried by the worker.
- `DeliveryMessage` is the delivery outbox. `dedupeKey = initial:<unitId>` is unique, so there is one initial delivery per eSIM.

**Refunds.**
- A `Refund` is the money back to the buyer (`buyerRefundMyr`, from the platform or our admin). It is unique on `(channel, externalRefundId)`, so a re-sent marketplace callback is a no-op.
- `RefundUnit` names the exact eSIMs refunded (partial refunds are natural). For each it records:
  - the usage stage when refunded (`NOT_PURCHASED` / `NOT_ACTIVATED` / `IN_USE` / `ENDED`);
  - its share of the buyer refund;
  - separately, the **provider credit** (`providerCreditUsd`, which can be 0) and the claim status (`NOT_APPLICABLE` / `TO_REQUEST` / `REQUESTED` / `RECORDED`).
- A **partial unique index** (`RefundUnit(unitId) WHERE active`) guarantees an eSIM is in at most one live refund, even when requests race. A rejected refund deactivates its rows, so the eSIM can be refunded later.

**Money in.** `ChannelFinanceEntry` holds what the channel actually pays, in signed MYR lines: Shopee escrow, Lazada finance transactions, or our PSP's payment/fee/refund. It is unique on `(source, externalRef)`, so re-imports are idempotent.

**Conventions.**
- Money is always `Decimal`: MYR `(12,2)`, provider USD `(28,2)` as in the spec, FX `(12,6)`.
- Statuses are enums.
- Order status is derived from its units (`deriveOrderStatus`), never set by hand, so it cannot drift.

## 4. Listing grouping

Engine: [`src/listings/grouping.ts`](src/listings/grouping.ts), pure and deterministic. Limits: [`src/listings/channel-rules.ts`](src/listings/channel-rules.ts). The full generated output is in **[`docs/LISTINGS.md`](docs/LISTINGS.md)**, regenerated with `npm run listings:print -- --write`.

### What the catalogue looks like

Each destination × type is a complete rectangular grid:

| | Data options | Days |
|---|---|---|
| Day passes, CN/TH/SG/VN | 1GB, 2GB, 3GB, Unlimited per day | 1–10, 12, 15, 20, 25, 30 (15 options) → 60 products |
| Day passes, HK & MO | 1GB, 2GB, 3GB, Unlimited per day | every day 1–30 → 120 products |
| Data plans, all 5 | 1, 3, 5, 10, 20, 30, 50GB in total | 3, 5, 7, 10, 15, 30 → 42 products |

That is 4 × 102 + 162 = **570**.

Two quirks:
- **Unlimited is not described consistently.** CN/TH/SG/VN unlimited passes have no `highSpeed`. HK & MO ones claim `highSpeed = 100GB` per day. Every one has a productCode ending in `-Unlimited`, the provider's unchangeable id, so that is what we trust.
- **One price inversion.** China 1GB, 5 days (8.76 MYR) costs more than 7 days (8.40 MYR). It is kept, since it doesn't affect any limit; an admin may want to override it.

### Algorithm

A listing is a **rectangle of the grid**: a contiguous *band* of data options × a contiguous *range* of days. Its two tiers are those data options and those days, so every listing is a clean "Data × Days" picker, and every cell is one product.

1. Try every way to cut the data options into contiguous bands. That is 2^(n−1) ways; n ≤ 7, so at most 64.
2. For each band, cut the days into contiguous ranges with an **exact dynamic programme**. Each range either becomes a listing (it must pass the channel's SKU limit, price-ratio limit and our minimum listing size), or its products are excluded with a reason.
3. Pick the cut with, in priority order:
   1. **fewest excluded products**: sell the whole catalogue if possible;
   2. **fewest listings**: each listing gathers more choice, reviews and sales history;
   3. **fewest bands**: keep 1GB/2GB/3GB/Unlimited side by side where the ratio allows, so buyers compare and upgrade on one page;
   4. **largest smallest listing**: avoid tidy splits that leave 2-SKU scraps;
   5. **lowest worst price ratio**: headroom for admin overrides on Shopee.

Price ratios are measured on selling prices. With the default rule (cost × markup × FX) the ratio equals the cost ratio, so **changing FX or markup never invalidates a grouping**; a unit test checks this. Only per-variation overrides can break it, and the pricing service refuses an override that would push a Shopee listing past 7× (unless forced).

Tier order:
- Day passes: **Data per day × Days**, because the buyer picks an allowance, then the trip length.
- Data plans: **Days × Data**: trip length first, then how much data.

### Result

| Channel | Listings | Products listed | Excluded | Largest listing | Widest range |
|---|---|---|---|---|---|
| Website | 10 | 570 | 0 | 120 SKUs | no limit |
| Shopee MY | 35 | 570 | 0 | 32 SKUs (≤ 50) | 6.95× (≤ 7×) |
| Lazada MY | 11 | 570 | 0 | 60 SKUs (≤ 60) | no limit |

**No product had to be dropped on any channel.** The engine can still exclude products (with a reason, stored in `ListingExclusion`): a product that could only stand alone in a 1-SKU listing, or a second product for the same plan, where the cheaper one is kept. Unit tests cover both cases on synthetic grids.

#### Shopee MY (≤ 50 SKUs, ≤ 7× price range)

The binding constraint is the **7× price range**. Within one destination, prices vary along two axes:
- day passes: Unlimited is ~3–4× 1GB at the same length, and 30 days is ~15–20× 1 day;
- data plans: 50GB is ~25–30× 1GB.

The engine therefore cuts:
- **day passes by trip length**, keeping all four daily allowances together: 1–2, 3–5, 6–9, 10–15 and 20–30 days, with HK & MO's 30 day options in five ranges;
- **data plans by data size** (small vs large), keeping all six durations, since duration barely moves a data plan's price.

| # | Listing | Tier 1 | Tier 2 | SKUs | Price range (MYR) |
|---|---|---|---|---|---|
| 1 | China eSIM Day Pass 1GB/2GB/3GB/Unlimited per Day, 1–2 Days | Data per day: 1GB, 2GB, 3GB, Unlimited | Days: 1, 2 | 8 | 6.60 – 38.04 (5.76×) |
| 2 | China eSIM Day Pass 1GB/2GB/3GB/Unlimited per Day, 3–5 Days | Data per day: 1GB, 2GB, 3GB, Unlimited | Days: 3, 4, 5 | 12 | 14.88 – 91.44 (6.15×) |
| 3 | China eSIM Day Pass 1GB/2GB/3GB/Unlimited per Day, 6–9 Days | Data per day: 1GB, 2GB, 3GB, Unlimited | Days: 6, 7, 8, 9 | 16 | 24.72 – 157.92 (6.39×) |
| 4 | China eSIM Day Pass 1GB/2GB/3GB/Unlimited per Day, 10–15 Days | Data per day: 1GB, 2GB, 3GB, Unlimited | Days: 10, 12, 15 | 12 | 39.72 – 263.28 (6.63×) |
| 5 | China eSIM Day Pass 1GB/2GB/3GB/Unlimited per Day, 20–30 Days | Data per day: 1GB, 2GB, 3GB, Unlimited | Days: 20, 25, 30 | 12 | 76.80 – 526.56 (6.86×) |
| 6 | China eSIM Data Plan 1–5GB, 3–30 Days | Days: 3, 5, 7, 10, 15, 30 | Data: 1GB, 3GB, 5GB | 18 | 7.32 – 31.44 (4.30×) |
| 7 | China eSIM Data Plan 10–50GB, 3–30 Days | Days: 3, 5, 7, 10, 15, 30 | Data: 10GB, 20GB, 30GB, 50GB | 24 | 43.92 – 230.40 (5.25×) |
| 8 | Thailand eSIM Day Pass 1GB/2GB/3GB/Unlimited per Day, 1–2 Days | Data per day: 1GB, 2GB, 3GB, Unlimited | Days: 1, 2 | 8 | 4.68 – 27.48 (5.87×) |
| 9 | Thailand eSIM Day Pass 1GB/2GB/3GB/Unlimited per Day, 3–5 Days | Data per day: 1GB, 2GB, 3GB, Unlimited | Days: 3, 4, 5 | 12 | 11.76 – 61.44 (5.22×) |
| 10 | Thailand eSIM Day Pass 1GB/2GB/3GB/Unlimited per Day, 6–9 Days | Data per day: 1GB, 2GB, 3GB, Unlimited | Days: 6, 7, 8, 9 | 16 | 21.24 – 110.52 (5.20×) |
| 11 | Thailand eSIM Day Pass 1GB/2GB/3GB/Unlimited per Day, 10–15 Days | Data per day: 1GB, 2GB, 3GB, Unlimited | Days: 10, 12, 15 | 12 | 34.44 – 184.32 (5.35×) |
| 12 | Thailand eSIM Day Pass 1GB/2GB/3GB/Unlimited per Day, 20–30 Days | Data per day: 1GB, 2GB, 3GB, Unlimited | Days: 20, 25, 30 | 12 | 66.84 – 368.52 (5.51×) |
| 13 | Thailand eSIM Data Plan 1–10GB, 3–30 Days | Days: 3, 5, 7, 10, 15, 30 | Data: 1GB, 3GB, 5GB, 10GB | 24 | 8.88 – 44.28 (4.99×) |
| 14 | Thailand eSIM Data Plan 20–50GB, 3–30 Days | Days: 3, 5, 7, 10, 15, 30 | Data: 20GB, 30GB, 50GB | 18 | 58.92 – 176.88 (3.00×) |
| 15 | Singapore eSIM Day Pass 1GB/2GB/3GB/Unlimited per Day, 1–2 Days | Data per day: 1GB, 2GB, 3GB, Unlimited | Days: 1, 2 | 8 | 4.68 – 27.48 (5.87×) |
| 16 | Singapore eSIM Day Pass 1GB/2GB/3GB/Unlimited per Day, 3–5 Days | Data per day: 1GB, 2GB, 3GB, Unlimited | Days: 3, 4, 5 | 12 | 11.76 – 61.44 (5.22×) |
| 17 | Singapore eSIM Day Pass 1GB/2GB/3GB/Unlimited per Day, 6–9 Days | Data per day: 1GB, 2GB, 3GB, Unlimited | Days: 6, 7, 8, 9 | 16 | 21.24 – 110.52 (5.20×) |
| 18 | Singapore eSIM Day Pass 1GB/2GB/3GB/Unlimited per Day, 10–15 Days | Data per day: 1GB, 2GB, 3GB, Unlimited | Days: 10, 12, 15 | 12 | 34.44 – 184.32 (5.35×) |
| 19 | Singapore eSIM Day Pass 1GB/2GB/3GB/Unlimited per Day, 20–30 Days | Data per day: 1GB, 2GB, 3GB, Unlimited | Days: 20, 25, 30 | 12 | 66.84 – 368.52 (5.51×) |
| 20 | Singapore eSIM Data Plan 1–10GB, 3–30 Days | Days: 3, 5, 7, 10, 15, 30 | Data: 1GB, 3GB, 5GB, 10GB | 24 | 8.88 – 44.28 (4.99×) |
| 21 | Singapore eSIM Data Plan 20–50GB, 3–30 Days | Days: 3, 5, 7, 10, 15, 30 | Data: 20GB, 30GB, 50GB | 18 | 58.92 – 176.88 (3.00×) |
| 22 | Vietnam eSIM Day Pass 1GB/2GB/3GB/Unlimited per Day, 1–2 Days | Data per day: 1GB, 2GB, 3GB, Unlimited | Days: 1, 2 | 8 | 7.20 – 50.04 (6.95×) |
| 23 | Vietnam eSIM Day Pass 1GB/2GB/3GB/Unlimited per Day, 3–5 Days | Data per day: 1GB, 2GB, 3GB, Unlimited | Days: 3, 4, 5 | 12 | 16.20 – 92.88 (5.73×) |
| 24 | Vietnam eSIM Day Pass 1GB/2GB/3GB/Unlimited per Day, 6–9 Days | Data per day: 1GB, 2GB, 3GB, Unlimited | Days: 6, 7, 8, 9 | 16 | 27.72 – 153.48 (5.54×) |
| 25 | Vietnam eSIM Day Pass 1GB/2GB/3GB/Unlimited per Day, 10–15 Days | Data per day: 1GB, 2GB, 3GB, Unlimited | Days: 10, 12, 15 | 12 | 44.76 – 244.44 (5.46×) |
| 26 | Vietnam eSIM Day Pass 1GB/2GB/3GB/Unlimited per Day, 20–30 Days | Data per day: 1GB, 2GB, 3GB, Unlimited | Days: 20, 25, 30 | 12 | 83.40 – 482.04 (5.78×) |
| 27 | Vietnam eSIM Data Plan 1–5GB, 3–30 Days | Days: 3, 5, 7, 10, 15, 30 | Data: 1GB, 3GB, 5GB | 18 | 7.56 – 37.92 (5.02×) |
| 28 | Vietnam eSIM Data Plan 10–50GB, 3–30 Days | Days: 3, 5, 7, 10, 15, 30 | Data: 10GB, 20GB, 30GB, 50GB | 24 | 43.92 – 246.36 (5.61×) |
| 29 | Hong Kong & Macau eSIM Day Pass 1GB/2GB/3GB/Unlimited per Day, 1–3 Days | Data per day: 1GB, 2GB, 3GB, Unlimited | Days: 1, 2, 3 | 12 | 6.72 – 40.32 (6.00×) |
| 30 | Hong Kong & Macau eSIM Day Pass 1GB/2GB/3GB/Unlimited per Day, 4–8 Days | Data per day: 1GB, 2GB, 3GB, Unlimited | Days: 4, 5, 6, 7, 8 | 20 | 14.88 – 102.60 (6.90×) |
| 31 | Hong Kong & Macau eSIM Day Pass 1GB/2GB/3GB/Unlimited per Day, 9–15 Days | Data per day: 1GB, 2GB, 3GB, Unlimited | Days: 9, 10, 11, 12, 13, 14, 15 | 28 | 28.92 – 188.52 (6.52×) |
| 32 | Hong Kong & Macau eSIM Day Pass 1GB/2GB/3GB/Unlimited per Day, 16–22 Days | Data per day: 1GB, 2GB, 3GB, Unlimited | Days: 16, 17, 18, 19, 20, 21, 22 | 28 | 49.68 – 274.20 (5.52×) |
| 33 | Hong Kong & Macau eSIM Day Pass 1GB/2GB/3GB/Unlimited per Day, 23–30 Days | Data per day: 1GB, 2GB, 3GB, Unlimited | Days: 23, 24, 25, 26, 27, 28, 29, 30 | 32 | 71.40 – 372.36 (5.22×) |
| 34 | Hong Kong & Macau eSIM Data Plan 1–5GB, 3–30 Days | Days: 3, 5, 7, 10, 15, 30 | Data: 1GB, 3GB, 5GB | 18 | 5.16 – 26.88 (5.21×) |
| 35 | Hong Kong & Macau eSIM Data Plan 10–50GB, 3–30 Days | Days: 3, 5, 7, 10, 15, 30 | Data: 10GB, 20GB, 30GB, 50GB | 24 | 30.00 – 165.48 (5.52×) |

**Compared with keeping Unlimited separate.** A common alternative separates "1/2/3GB" from "Unlimited". Covering all 60 China day passes that way takes at least 5 listings: 1/2/3GB for 1–3, 4–12 and 15–30 days, plus Unlimited for 1–5 and 6–30 days. Cutting Unlimited at 3–20 days leaves 1–2 and 25–30 over, which makes 6. That is never fewer than ours. Ours keeps Unlimited next to 1/2/3GB, so a buyer looking at their trip length sees every option, and the upsell, on one page. China's data plans split 1–5GB / 10–50GB. For Thailand and Singapore, cheaper large plans let the cut move to 1–10GB / 20–50GB. If the business prefers separate "Unlimited" listings for search, that is a one-line policy change (force a band cut before Unlimited); the limits still hold.

#### Lazada MY (≤ 60 SKUs, no price-range limit)

Only the 60-SKU limit binds, so each destination × type is **one listing**:
- a CN/TH/SG/VN day pass is 4 × 15 = 60 SKUs, exactly the limit;
- a data plan is 42 SKUs;
- HK & MO day passes (120) split into 1–15 and 16–30 days, 60 each.

| # | Listing | Tier 1 | Tier 2 | SKUs | Price range (MYR) |
|---|---|---|---|---|---|
| 1 | China eSIM Day Pass 1GB/2GB/3GB/Unlimited per Day, 1–30 Days | Data per day: 1GB, 2GB, 3GB, Unlimited | Days: 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 12, 15, 20, 25, 30 | 60 | 6.60 – 526.56 (79.78×) |
| 2 | China eSIM Data Plan 1–50GB, 3–30 Days | Days: 3, 5, 7, 10, 15, 30 | Data: 1GB, 3GB, 5GB, 10GB, 20GB, 30GB, 50GB | 42 | 7.32 – 230.40 (31.48×) |
| 3 | Thailand eSIM Day Pass 1GB/2GB/3GB/Unlimited per Day, 1–30 Days | Data per day: 1GB, 2GB, 3GB, Unlimited | Days: 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 12, 15, 20, 25, 30 | 60 | 4.68 – 368.52 (78.74×) |
| 4 | Thailand eSIM Data Plan 1–50GB, 3–30 Days | Days: 3, 5, 7, 10, 15, 30 | Data: 1GB, 3GB, 5GB, 10GB, 20GB, 30GB, 50GB | 42 | 8.88 – 176.88 (19.92×) |
| 5 | Singapore eSIM Day Pass 1GB/2GB/3GB/Unlimited per Day, 1–30 Days | Data per day: 1GB, 2GB, 3GB, Unlimited | Days: 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 12, 15, 20, 25, 30 | 60 | 4.68 – 368.52 (78.74×) |
| 6 | Singapore eSIM Data Plan 1–50GB, 3–30 Days | Days: 3, 5, 7, 10, 15, 30 | Data: 1GB, 3GB, 5GB, 10GB, 20GB, 30GB, 50GB | 42 | 8.88 – 176.88 (19.92×) |
| 7 | Vietnam eSIM Day Pass 1GB/2GB/3GB/Unlimited per Day, 1–30 Days | Data per day: 1GB, 2GB, 3GB, Unlimited | Days: 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 12, 15, 20, 25, 30 | 60 | 7.20 – 482.04 (66.95×) |
| 8 | Vietnam eSIM Data Plan 1–50GB, 3–30 Days | Days: 3, 5, 7, 10, 15, 30 | Data: 1GB, 3GB, 5GB, 10GB, 20GB, 30GB, 50GB | 42 | 7.56 – 246.36 (32.59×) |
| 9 | Hong Kong & Macau eSIM Day Pass 1GB/2GB/3GB/Unlimited per Day, 1–15 Days | Data per day: 1GB, 2GB, 3GB, Unlimited | Days: 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15 | 60 | 6.72 – 188.52 (28.05×) |
| 10 | Hong Kong & Macau eSIM Day Pass 1GB/2GB/3GB/Unlimited per Day, 16–30 Days | Data per day: 1GB, 2GB, 3GB, Unlimited | Days: 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30 | 60 | 49.68 – 372.36 (7.50×) |
| 11 | Hong Kong & Macau eSIM Data Plan 1–50GB, 3–30 Days | Days: 3, 5, 7, 10, 15, 30 | Data: 1GB, 3GB, 5GB, 10GB, 20GB, 30GB, 50GB | 42 | 5.16 – 165.48 (32.07×) |

#### Website (no limits)

**One listing per destination × type**, with all variations, i.e. a page per "China day pass" with Data and Days selectors. HK & MO's day pass has 120 combinations, which is fine for our own UI (two selectors) and better than splitting a product across pages.

| # | Listing | Tier 1 | Tier 2 | SKUs | Price range (MYR) |
|---|---|---|---|---|---|
| 1 | China eSIM Day Pass 1GB/2GB/3GB/Unlimited per Day, 1–30 Days | Data per day: 1GB, 2GB, 3GB, Unlimited | Days: 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 12, 15, 20, 25, 30 | 60 | 6.60 – 526.56 (79.78×) |
| 2 | China eSIM Data Plan 1–50GB, 3–30 Days | Days: 3, 5, 7, 10, 15, 30 | Data: 1GB, 3GB, 5GB, 10GB, 20GB, 30GB, 50GB | 42 | 7.32 – 230.40 (31.48×) |
| 3 | Thailand eSIM Day Pass 1GB/2GB/3GB/Unlimited per Day, 1–30 Days | Data per day: 1GB, 2GB, 3GB, Unlimited | Days: 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 12, 15, 20, 25, 30 | 60 | 4.68 – 368.52 (78.74×) |
| 4 | Thailand eSIM Data Plan 1–50GB, 3–30 Days | Days: 3, 5, 7, 10, 15, 30 | Data: 1GB, 3GB, 5GB, 10GB, 20GB, 30GB, 50GB | 42 | 8.88 – 176.88 (19.92×) |
| 5 | Singapore eSIM Day Pass 1GB/2GB/3GB/Unlimited per Day, 1–30 Days | Data per day: 1GB, 2GB, 3GB, Unlimited | Days: 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 12, 15, 20, 25, 30 | 60 | 4.68 – 368.52 (78.74×) |
| 6 | Singapore eSIM Data Plan 1–50GB, 3–30 Days | Days: 3, 5, 7, 10, 15, 30 | Data: 1GB, 3GB, 5GB, 10GB, 20GB, 30GB, 50GB | 42 | 8.88 – 176.88 (19.92×) |
| 7 | Vietnam eSIM Day Pass 1GB/2GB/3GB/Unlimited per Day, 1–30 Days | Data per day: 1GB, 2GB, 3GB, Unlimited | Days: 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 12, 15, 20, 25, 30 | 60 | 7.20 – 482.04 (66.95×) |
| 8 | Vietnam eSIM Data Plan 1–50GB, 3–30 Days | Days: 3, 5, 7, 10, 15, 30 | Data: 1GB, 3GB, 5GB, 10GB, 20GB, 30GB, 50GB | 42 | 7.56 – 246.36 (32.59×) |
| 9 | Hong Kong & Macau eSIM Day Pass 1GB/2GB/3GB/Unlimited per Day, 1–30 Days | Data per day: 1GB, 2GB, 3GB, Unlimited | Days: 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30 | 120 | 6.72 – 372.36 (55.41×) |
| 10 | Hong Kong & Macau eSIM Data Plan 1–50GB, 3–30 Days | Days: 3, 5, 7, 10, 15, 30 | Data: 1GB, 3GB, 5GB, 10GB, 20GB, 30GB, 50GB | 42 | 5.16 – 165.48 (32.07×) |

## 5. Pricing

- `price = override ?? round2(cost USD × FX × markup)`. Defaults are 4.00 MYR/USD and ×1.5 (from env, stored as the first `PricingRule`). FX and markup can be changed globally or per channel: `PUT /admin/pricing-rule`.
- **Admin override** per variation per channel: `PUT /admin/variations/:id/price {priceMyr | null}`. Website prices are read live at checkout. The website never trusts a price from the client: the order total is computed server-side and must match the captured payment.
- **Pushing to Shopee / Lazada.** Every change that moves a marketplace price writes a `PricePushJob` in the same transaction (outbox):
  - a newer price supersedes an unsent one;
  - the worker sends Shopee `POST /api/v2/product/update_price` or Lazada `/product/price_quantity/update`, both fully built and signed;
  - it retries with backoff and records `lastPushedPriceMyr`;
  - a rule change re-prices every variation without override and queues only those whose price really changed;
  - a provider **cost change** found by the catalogue sync re-prices the same way.

## 6. Incoming orders and fulfilment

### Getting orders: push first, polling as a safety net

| Channel | Primary | Fallback |
|---|---|---|
| Website | `POST /website/orders`, called by our site after payment capture; `orderRef` makes it idempotent | — |
| Shopee | Push `code 3` (order status), verified with `HMAC-SHA256(partner_key, url + "\|" + body)` | `get_order_list` by update time every 5 min, with overlap |
| Lazada | Push `message_type 0` (trade order), verified with `HMAC-SHA256(app_secret, app_key + body)` | `/orders/get` by update time |

A push only says "order X changed": **we always re-read the order through the API** before acting. So a stale, out-of-order or replayed push cannot inject data, and the push body format barely matters. Only paid orders are fulfilled: Shopee `READY_TO_SHIP` onward, Lazada `pending` onward. An unpaid order is picked up again when it is paid. A cancelled order becomes a cancellation refund.

### One eSIM per unit, exactly once

- **Ingest.** In one transaction: `Order` + `OrderItem`s + one `EsimUnit` per unit. A duplicate (retried webhook, push + poll, two concurrent requests) hits the unique `(channel, externalOrderId)` and returns the existing order. The e2e tests fire 4 concurrent identical requests.
- **Claim.** The worker moves a unit `PENDING → PURCHASING` with a conditional update. Only the winner creates attempt #1 with a fresh UUID v4 `idempotencyKey` and `channelOrderNo` (`WEB-<order>-<item>-<unit>`, `-R2` for retries).
- **Create.**
  - *Timeout, network error, `0429`, `2000`, or subCode `5000` ("still processing"):* the outcome is unknown. Re-send later with **the same key**, with backoff. The provider returns the same order instead of a new eSIM.
  - *`4010` balance / `5013` currency:* hold for 10 min with the same key, and log an alert.
  - *Rejected (`4001`, `4009`, `4013`, parameter errors):* nothing was bought, so the unit is `FAILED` and the order is `ATTENTION`.
- **Asynchronous result (`eventType 1`).** The webhook is the source of truth. It moves the attempt to `SUCCEEDED` and the unit to `ISSUED` with conditional updates, stores ICCID + QR/LPA + cost snapshot, then delivers. A second copy of the event finds nothing to move.
  - The webhook may arrive **before** the create response. That is handled: the response only moves `PENDING → ACCEPTED`.
  - A failure (`5044` no card, `4000`, `4010`) is a *confirmed* failure, so only then is a new attempt with a **new key** made, up to 3. After that the unit is `FAILED`, and an admin can retry it (`POST /admin/units/:id/retry`).
- **Lost webhooks.** The provider gives up after 2 h. A reconciliation job looks up stale attempts with `order/orders` by `channelOrderNo` and applies what it finds through the same code path.
- **Webhook endpoint.**
  - It verifies the signature (bad → `401`).
  - It stores the event (deduplicated by content hash, with `receiveCount`).
  - It answers exactly `{"code":"0000","msg":"success"}`, including for events about orders we don't know.
  - If applying an event fails, it is kept and re-applied by the worker, rather than relying on the provider's retry schedule.
  - `eventType 5` / `4` update the unit's provider order status / profile state, which later tells refunds "before activation" from "after use".
- **Signature: how arrays are flattened.** The provider doesn't specify this. I chose **bracketed index paths**: `data.data[0].iccid`, `data.data[0].iccidOrderList[1]`.
  - It is lossless: order and position are signed, so elements can't be swapped or dropped.
  - It extends the spec's own dot-path rule.
  - It treats arrays of objects and of strings alike.

  Because it is a guess, verification also accepts the two other plausible rules (`a.0.b`, and the array as JSON). All of them still require the secret. The service logs which rule real events use, so the extras can be removed after the first live event. ([`src/provider/signature.ts`](src/provider/signature.ts); the spec example is a unit test.)

### Delivery

`ISSUED → DELIVERED` is a conditional update that also requires **no active refund**. Only the caller that wins it writes the `DeliveryMessage` (unique `initial:<unitId>`), in the same transaction. Transport by channel:
- website: e-mail outbox stub;
- Shopee: `sellerchat/send_message`;
- Lazada: IM, through the stub transport.

Failed sends are retried by the worker, which re-checks the refund state before sending. The QR/LPA string is stored on the `EsimUnit` it belongs to. The buyer's order view (`GET /website/orders/:ref`) shows a QR only for delivered, non-refunded eSIMs.

## 7. Refunds

Refunds name **specific eSIMs**:
- website buyers and admins pass unit ids;
- marketplace returns name lines and quantities, mapped through the platform's line id (Lazada's reverse line is the exact eSIM), and otherwise the least-used eSIMs are chosen first.

| Case | What happens |
|---|---|
| **Before activation** | Website: auto-approved, buyer gets the full price back. Units not bought yet are `CANCELLED` and never bought (no cost, provider claim `NOT_APPLICABLE`). Bought units are `REFUNDED` and flagged `TO_REQUEST` (expect full credit). A unit refunded *while being bought* stays `REFUNDED` when the eSIM arrives: it is recorded (it cost us) but never delivered. If the purchase then fails, the claim becomes `NOT_APPLICABLE`. |
| **After a few days of use** | Detected from the provider's order status (`ACTIVATED`/`INUSE` → `IN_USE`, `USED`/`EXPIRED` → `ENDED`). Website: `PENDING_REVIEW`; an admin approves with the amount (or rejects, which releases the eSIM). Shopee/Lazada: the platform has already decided what the buyer gets, so we record it. Provider credit is partial or 0. |
| **Partial (1 of 3)** | Only the chosen `RefundUnit` changes. The other eSIMs stay `DELIVERED` and visible, and the order becomes `PARTIALLY_REFUNDED`. |
| Marketplace cancellation | Shopee `CANCELLED` / Lazada `canceled`: every eSIM not yet refunded is refunded for what is left of the paid amount. |

**Two amounts, kept apart:**
- **Buyer refund.** `Refund.buyerRefundMyr` (from Shopee `refund_amount`, Lazada reverse lines, or our admin), allocated per eSIM to the cent.
- **Provider credit.** The provider has no refund API, so an admin files a claim (`POST /admin/refund-units/:id/provider-claim {ticketRef}`), then records what was credited (`POST /admin/refund-units/:id/provider-credit {amountUsd}`). It may be 0, and it is never more than the eSIM's cost. `GET /admin/refund-units/pending-provider` is the to-do list.

**Duplicates and races.** Marketplace refunds are unique on `(channel, externalRefundId)`. The partial unique index stops two live refunds of one eSIM, even when requests race (tested with 3 concurrent requests).

## 8. Profit per order

`GET /admin/orders/:id/profit` returns `profit = channel revenue − eSIM cost + provider credits`, all in **MYR**, with each number's source. Item-level rows feed the report.

| Number | Source |
|---|---|
| Channel revenue (settled) | **Shopee:** `payment/get_escrow_detail` → `order_income.escrow_amount`, net of commission, service and transaction fees and of return refunds. **Lazada:** sum of `finance/transaction/details/get` lines for the order (item price credit, commission, payment fee, reversals). **Website:** our PSP's lines: payment − PSP fee − refunds paid back. |
| Channel revenue (until settled) | Estimate: `(buyer paid − buyer refunds) × (1 − estimated fee rate)`. The rates are configurable (`EST_FEE_RATE_*`, defaults 15% Shopee, 12% Lazada, 3% website). The response says `basis: "ESTIMATED"`. |
| eSIM cost | Σ over eSIMs **actually bought**: provider `netPrice` (USD, snapshot at purchase) × the FX rate booked at purchase (the pricing rule's rate, default 4.00). Cancelled or failed eSIMs cost nothing. |
| Provider credits | Σ recorded credits × the same booked rate, so a full credit cancels the cost exactly. Claims not yet answered are counted in `pendingProviderClaims`: the profit is provisional until they are. |

Buyer refunds are already inside the settled numbers (escrow, reversals, PSP refund lines), so they are subtracted only when estimating. They are never counted twice.

## 9. Report

`GET /admin/reports/profit?groupBy=day|channel|destination|product&from&to&channel` returns, per group: orders, units sold, units refunded, **refund rate**, revenue, eSIM cost, provider credits, **profit, margin**, and the share of revenue that is still an estimate. Days are Malaysian business days (UTC+8).

**Why this one:** this business buys every eSIM before it earns anything, pays different fees per channel, and loses money on refunds after use. The question pricing has to answer is *"which channel and destination actually make money once fees and refunds are in?"*. This report answers it from the same numbers as per-order profit, and a test checks the two agree.

## 10. API

| Method & path | Purpose |
|---|---|
| `GET /website/listings?destination=CN` | Shop page data: listings, tiers, variations, live prices |
| `POST /website/quote` | Price a cart |
| `POST /website/orders` | Place an order (idempotent on `orderRef`) |
| `GET /website/orders/:ref` | Buyer's view: status and the QR codes they may see |
| `POST /website/orders/:ref/refunds` | Buyer asks for a refund (`unitIds` for a partial refund) |
| `POST /webhooks/provider` | Provider events (signed) |
| `POST /webhooks/shopee`, `POST /webhooks/lazada` | Marketplace pushes (signed) |
| `GET /admin/listings?channel=`, `GET /admin/listings/plan/:channel`, `POST /admin/listings/regenerate/:channel` | Listings and grouping |
| `PUT /admin/variations/:id/price`, `PUT /admin/pricing-rule` | Pricing |
| `GET /admin/orders/:id`, `GET /admin/orders/:id/profit`, `POST /admin/orders/:id/import-finance`, `POST /admin/units/:id/retry` | Orders |
| `POST /admin/orders/:id/refunds`, `POST /admin/refunds/:id/approve` and `/reject`, `POST /admin/refund-units/:id/provider-claim` and `/provider-credit`, `GET /admin/refund-units/pending-provider` | Refunds |
| `GET /admin/reports/profit` | Report |
| `POST /admin/catalogue/sync`, `POST /admin/workers/run` | Ops |
| `POST /sandbox/shopee/orders`, `POST /sandbox/lazada/orders` | Stub mode only: put a fake order on the marketplace (used by `make simulate-*-order`); 404 with `CHANNEL_MODE=live` |

Admin routes require `x-admin-key` when `ADMIN_API_KEY` is set.

## 11. Running it from a clean machine

Step by step: see [Try it yourself](#try-it-yourself). In short: Node 20.12+ and Docker (or any PostgreSQL 14+), then `make setup`, `make check`, `make start`.

Environment (`.env.example` documents all of them):

| Variable | Default | Meaning |
|---|---|---|
| `DATABASE_URL` / `TEST_DATABASE_URL` | local `esim` / `esim_test` | Databases |
| `DEFAULT_FX_USD_MYR`, `DEFAULT_MARKUP` | 4.00, 1.5 | Initial pricing rule |
| `PROVIDER_MODE` | `mock` | `http` uses the real provider client (`PROVIDER_BASE_URL`, `PROVIDER_ACCOUNT_ID`, `PROVIDER_SECRET`) |
| `PROVIDER_WEBHOOK_SECRET` | | Secret for webhook signatures |
| `CHANNEL_MODE` | `stub` | `live` sends Shopee/Lazada requests over the network with the `SHOPEE_*` / `LAZADA_*` credentials |
| `WORKERS_ENABLED` | `true` | Run the background loop in the API process |
| `ADMIN_API_KEY` | unset | Protect `/admin` |
| `EST_FEE_RATE_SHOPEE` / `_LAZADA` / `_WEBSITE` | 0.15 / 0.12 / 0.03 | Revenue estimate until settlement |

With `PROVIDER_MODE=mock` the app behaves end to end without any credentials. The mock provider is idempotent per key, issues eSIMs asynchronously, and signs its webhooks; the worker feeds them to the same webhook service the HTTP endpoint uses.

## 12. Tests

```bash
npm test             # unit: fast, no database
npm run test:e2e     # end to end: needs PostgreSQL (TEST_DATABASE_URL)
```

The e2e run creates a **fresh schema of its own** in the test database with `prisma migrate deploy`, seeds it, and drops only that schema at the end. It never resets or wipes an existing database. Set `KEEP_E2E_SCHEMA=1` to inspect it afterwards.

**Unit tests (45):**
- grouping on the real catalogue: limits per channel, every product listed exactly once, one destination and type per listing, China's data-plan split, determinism, independence from FX/markup;
- grouping on synthetic grids: exclusions, duplicate plans, SKU splitting, holes;
- catalogue quirks;
- price math, including reference prices from the catalogue;
- webhook signature: the spec's example, arrays, tampering;
- Shopee/Lazada signing and order normalisation;
- money allocation, order status, provider error classes, usage stages.

**E2E tests (39), the real app over HTTP on Postgres:**
- **Orders:** 2 lines × (3 + 1) → 4 purchases and 4 deliveries; concurrent duplicate orders; a webhook three times; two differently-signed copies racing; lost response then same-key retry; network error + 429 retried with one key; 5044 → new key → delivered; max attempts → `ATTENTION` → admin retry; rejected create; balance hold; bad and forged signatures; unknown-order events; status events; Shopee push + repeat push + poll; unpaid Shopee order; Lazada multi-unit order.
- **Refunds:** before activation with full provider credit and exact profit; refund before purchase (never bought); refund in flight (recorded, not delivered); in flight + failed issue; Shopee cancellation; Shopee return after use with partial credit, escrow import and exact profit; website after-use review/approve with 0 credit; reject + re-request; partial 1 of 3 on the website, Shopee and Lazada (exact line); credit above cost; racing refunds of one eSIM.
- **Pricing and report:** seeded listings, idempotent regeneration keeping overrides; Shopee override pushed and signed; 7× guard; per-channel website price; superseded pushes; rule change and revert; report vs per-order profit.

## 13. Assumptions

- **Currency.** Everything is sold and reported in MYR. Provider costs are booked at the pricing rule's FX when bought (default 4.00). In reality, the rate of the USD balance top-up could be used instead; the snapshot column makes that a data change, not a model change.
- **Marketplace APIs.** These were written from the Shopee Open Platform v2 and Lazada Open Platform references, without credentials or a sandbox. Request building and signing are implemented and unit-tested, and the network goes through a swappable transport (stub by default). Field names in responses should be checked against live payloads first. Specific spots: Lazada reverse-order amounts, which I assumed are in cents; Shopee return statuses; and Lazada push `message_type` values.
- **Creating marketplace items** (Shopee `add_item`/`init_tier_variation`, Lazada `CreateProduct`) is out of scope. `markPublishedStub` assigns the ids those calls would return, so price pushes and order mapping work.
- **Delivery on marketplaces.** The QR is sent by Shopee chat / Lazada IM. Marking the order shipped (digital goods) is not modelled.
- **Refund policy.**
  - Website refunds before activation are automatic and in full. After use, a human decides.
  - Marketplace refunds are applied when the platform marks them completed, with the platform's amount.
  - Which eSIM a marketplace return refers to: the exact line when the platform says (Lazada), otherwise the least-used eSIM of that line.
- **Shopee `escrow_amount`** is treated as final and already net of return refunds; it is re-imported, and updated in place, if it changes.
- The `minSkus = 2` rule (no 1-SKU marketplace listings) is my product choice, not a platform rule.

## 14. What I would do next

- Create and update the marketplace items themselves from `Listing` rows (tier/model creation, images, descriptions), and make regrouping a reviewed diff (which items to create, retire or move) instead of an immediate change.
- Run workers out of process with `SELECT … FOR UPDATE SKIP LOCKED` claiming, metrics, and alerts (balance hold, `ATTENTION` orders, pending provider claims older than N days).
- Terminate in-use eSIMs at the provider (`order/terminate`, K7 cards) when refunded after use, and show data usage (`order/usage`) to support staff deciding refunds.
- Hosted QR page with a signed link instead of raw LPA strings in chat messages; resend-delivery endpoint.
- Settlement reconciliation job: import Shopee escrow / Lazada finance automatically after the return window, and flag orders whose estimated and settled revenue differ a lot.
- Authentication and roles for admin routes, and audit of who changed what (price changes already are).
- Report as a SQL view / nightly rollup once volumes grow; a small admin UI.
