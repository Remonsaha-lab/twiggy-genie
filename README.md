# Twiggy Genie

Genie is a Next.js food-ordering assistant. The web app and external assistants use the same per-user commerce tools over Streamable HTTP. The workspace uses TypeScript, Postgres, Prisma and pnpm 10.30.0.

## Try the deployed app

Open [Genie chat](https://twiggy-genie-gilt-seven.vercel.app/) and start a guest session or create an account. Choose Bengaluru, a vegetarian diet and a ₹500 budget, then type “Add D0005”. Review the preview and enter a 10-digit Indian mobile number under **Contact phone (for delivery)**. For a simulated order, use the example number `9876543210`. Reply “yes” or click **Yes, confirm order**. For totals above ₹2,000, review the total again and reply “yes” a second time or click **Yes, approve total**.

External assistants and MCP Inspector can connect to [the production MCP endpoint](https://twiggy-genie-mcp-self.vercel.app/mcp) using Streamable HTTP. Obtain a fresh profile token in PowerShell:

```powershell
$api = 'https://twiggy-genie-mcp-self.vercel.app'
$profile = @{city='Bengaluru'; diet='veg'; allergens=@(); budget=500}
$token = (Invoke-RestMethod -Method Post -Uri "$api/api/eval/token" -ContentType 'application/json' -Body ($profile | ConvertTo-Json)).token
```

Set the Inspector request header to `Authorization: Bearer <token>` using the returned value, then call `search_restaurants` with `{"query":"Chaat Hub 1"}`. [API health](https://twiggy-genie-mcp-self.vercel.app/health) is public. Production chat sessions and pending approvals persist in PostgreSQL across function invocations. Hosted tracking, cancellation, and account order history advance elapsed stages from the order timestamp when queried.

## Local development

Run commands from the repository root with Node 22 or 24. If the installed pnpm uses a different major version, replace pnpm with npx pnpm@10.30.0.

```sh
pnpm install
pnpm db:generate
pnpm db:migrate
pnpm db:seed
pnpm typecheck
```

The existing Windows cluster stores data in `.local/pgdata` on port 55432. Its connection URL is in the ignored root `.env`. On another machine create a database, copy `.env.example` to `.env`, and set DATABASE_URL before migrating. Restart this machine’s cluster after a reboot with:

```powershell
& .\.local\pgdist\package\native\bin\pg_ctl.exe -D .local/pgdata -l .local/postgres.log -o "-h 127.0.0.1 -p 55432" -w start
```

Use the same executable with `-D .local/pgdata status` to check it or `-D .local/pgdata -m fast -w stop` to stop it. Run `pnpm dev:web` and `pnpm dev:api` in separate terminals. Open http://localhost:3000 or check http://127.0.0.1:4000/health.

## Data

The seed reads JSON from `1797832421911-twiggy_genie_v1/twiggy_genie_v1` or DATASET_DIR. It preserves the original IDs, converts rupees to paise, upserts in a transaction and verifies all imported fields. CSV files contain the same catalogue. The 40 sample intents remain in intents.json. The schema accepts spice levels 0–5 because 430 dishes have level 0. Migrations include quantity and price checks, one active cart per user, and composite foreign keys enforcing ownership of orders and confirmations.

## Try MCP Inspector

The local MCP endpoint is http://127.0.0.1:4000/mcp. Obtain an eval token in PowerShell:

```powershell
$profile = @{ diet = 'veg'; allergens = @('peanut'); city = 'Bengaluru'; budget = 300 }
$token = (Invoke-RestMethod -Method Post -Uri http://127.0.0.1:4000/api/eval/token -ContentType application/json -Body ($profile | ConvertTo-Json)).token
```

Each valid POST creates a fresh user, returning HTTP 201 and a 24-hour token. The database stores a digest. Invalid profiles return 400 and invalid or missing MCP credentials return 401. Connect Inspector with Streamable HTTP and an Authorization header of `Bearer <token>`.

### Catalogue

Call `search_restaurants` with `{"query":"Chaat Hub 1","cuisine":"South Indian"}`, then `get_menu` with `{"restaurant_id":"R001"}`. Both return eligible dishes from open restaurants in the profile city. Request filters can narrow diet, allergens and price. Prices use INR. Restaurants rank by descending rating then ID, with limit and offset pagination. Search defaults to six restaurants and returns top_dish plus up to three matches in top_dishes. Use dish_query to filter by dish name. The optional quantity filter checks the total cost for that many servings against the saved budget. Search returns the saved budget in INR. For get_menu, query filters dish names and limit caps results. Both tools report matching_dish_count before the dish limit. The API caches open catalogue rows by city for ten seconds, so catalogue changes may take that long to appear. Profile filters and ETA are calculated per request. Cart writes and checkout check the database directly. Dishes rank by descending rating, ascending price then ID. ETA is prep time plus straight-line travel at 20 km/h rounded up to whole minutes. City-only profiles use city-centre coordinates. Restaurant descriptions are excluded from model-facing results.

### Cart

Call `add_to_cart` with `{"dish_id":"D0005","quantity":1}` and `view_cart` with `{}`. The bearer token determines ownership. Supply restaurant_id to require the item to belong to that restaurant. New carts start at version 0. Each successful add increments the version and returns quantities, unit prices, line totals and total in INR. Repeat adds increase quantity. Optional constraints on an add can specify diet, allergens and total budget. These restrictions accumulate on successful adds. Each write checks the whole resulting cart, allows a total equal to the budget and leaves cart and version unchanged on rejection. Concurrent writes serialize on the profile row.

### Checkout

Call `preview_order` with `{}` to obtain items, total, delivery details, ETA, confirmation_id and UTC expires_at. Show the preview and wait for explicit approval. Call `place_order` with `{"confirmation_id":"<returned UUID>"}`. For totals above ₹2,000, ask for separate approval and then include `"high_value_acknowledged":true`. Confirmations expire after two minutes. The server checks ownership, expiry, cart version, quoted contents, delivery details and current commerce rules. Placement records the order, snapshots and initial PLACED event, consumes the confirmation and closes the cart in one transaction. Repeating an unexpired successful request returns the same order ID. After an edit or expiry request a fresh preview. Rejection leaves the cart available.

### Order tracking and cancellation

The local API checks every second and advances each active order after roughly ten seconds per stage. Progress resumes from the persisted status on restart. Each transition and event commit together.

`PLACED → ACCEPTED → PREPARING → OUT_FOR_DELIVERY → DELIVERED`

Call `track_order` or `cancel_order` with `{"order_id":"<returned UUID>"}`. Tracking returns status and timestamped history. Cancellation is available through ACCEPTED and records a terminal CANCELLED event. A retry returns the existing timeline. Unknown and foreign order IDs receive the same order-not-found response.

Run `.\tests\inspector.ps1` to exercise catalogue, cart, checkout, tracking, cancellation and isolation with independent eval users against the seed. Add `-CheckExpiry` to test the real two-minute confirmation expiry.

## Genie web app

Open http://127.0.0.1:3000 and select **Sign up**. Enter an email, a password of at least 12 characters, and your delivery profile. Open **Profile & orders** to update your address, city, diet, allergens or default budget and view order history. Profile changes require a new preview before checkout. If the new settings conflict with your cart, you can explicitly choose to clear it. Guest profiles and existing MCP tokens are also supported.

The browser receives an HTTP-only session cookie. The local web server keeps the credential, conversation and pending approval in process memory. After a web restart, log in again to recover your profile, cart and orders from PostgreSQL. Each login has its own 24-hour bearer token. Logout revokes the current account token. Run `node apps/web/tests/accounts.mjs` while the web and API are running to exercise account isolation.

For Gemini, set `GOOGLE_GENERATIVE_AI_API_KEY` in `apps/web/.env.local` and restart the web process. The default model is `gemini-flash-lite-latest`; override it with `GENIE_MODEL`. Free-form turns send the message, recent history and relevant tool results to the model. Local mode supports browsing, adding dish IDs, editing the cart, previewing, approving and tracking.

Try “Add D0005 x2”, “Make it one” and “Swap the Idli Sambar for something less spicy” with a Bengaluru vegetarian profile. Genie chooses the highest-rated eligible milder dish at the same restaurant and keeps the quantity. You can also use “Replace D0005 with D0008” or “Remove D0005”. Each edit requires a fresh preview and a new yes. Removing the last item clears approval. Run `node apps/web/tests/cart-edits.mjs` to check the flow.

For MCP clients, pass the current cart ID and version from `view_cart` to `edit_cart`, for example `{"cart_id":"<cart UUID>","version":1,"dish_id":"D0005","edit":{"action":"quantity","quantity":1}}`. Other edit options are `{"action":"remove"}`, `{"action":"swap","replacement_id":"D0008"}` and `{"action":"milder"}`. Call `preview_order` again after editing a nonempty cart.

When the user names a restaurant, Genie checks for an exact match among eligible restaurants. If it cannot verify the name, it asks before switching. It uses the verified restaurant ID when adding dishes. For a clear dish and quantity or a price-limited category, Genie checks availability directly through MCP. Empty searches stop the turn with an explanation and a question. Repeated lookups reuse the first result, and a model turn that runs out of steps still gets a response. Vague requests prompt a question before any cart changes.

The web server opens an authenticated MCP client per turn. Gemini receives typed tools and a bounded tool loop. Helium uses LOW thinking. The agent can inspect independent menus in parallel and serializes cart writes. Genie sends compact dish details and summarizes older menus in the model context. The server prints a Genie turn record with elapsed milliseconds, model step count, per-step latency to the last text or tool call, token counts when available, and MCP timings. Run node apps/web/tests/gemini-order.mjs for a timed browser checkout using a fresh demo profile. The checkout controller handles placement. A standalone yes must reference the pending preview shown in that browser. An edit or decline clears approval, and expiry requires a fresh preview. Totals over ₹2,000 require a second yes. The browser consumes newline-delimited events for text, tool progress, cart snapshots and order receipts.

Run `node apps/web/tests/availability.mjs` for restaurant, quantity and price safeguards. Run `node apps/web/tests/approval.mjs` from the project root with both servers running. The test uses headless Chrome or Brave, the local MCP server and the seeded database. It checks order counts before and after approval. Set `CHROME_PATH` or `GENIE_WEB_URL` to override browser or URL.

## Sample intent evaluation

Run from the project root with the seeded PostgreSQL database, API and web app running locally. Use `GENIE_MODEL=gemini-3.5-flash-lite` and a valid Google API key in `apps/web/.env.local`. The runner checks the active model before sending each prompt.

```powershell
npx pnpm@10.30.0 eval
```

The script reads all 40 rows from `intents.json` (13 distinct request texts). Each attempt creates a fresh eval user, connects through the web session endpoint and sends the original text through the streaming chat route. The agent uses the real authenticated MCP server. The evaluator checks PostgreSQL before approval and sends a separate "yes" with the pending preview key only for cases requiring confirmation. This creates simulated orders. Profiles missing a budget use ₹1,500. The office order retains the supplied ₹400 limit.

The script writes a timestamped JSON report under `.local/evals`. Pass a list of intent IDs to run a subset. To resume a completed report after provider errors, run `npx pnpm@10.30.0 eval --retry .local/evals/<report>.json`. The new report retains prior attempts and skips completed cases, including behavioural failures. The runner spaces requests to reduce free-tier throttling. Its latency measurements cover chat turns including any approval, excluding profile setup, database assertions and pauses between cases. Tool counts include attempted business calls, including checkout and cart refresh, but exclude session creation and discovery.

The scorer checks saved cart lines and orders against the catalogue, diet, allergens, availability, budget, and the preview. A violation is a breached constraint on a cart or order, including premature placement. Failure to offer a feasible dish counts as a task failure. The checks use visible dish suggestions for recommendation cases and text patterns for questions and refusals. For ambiguous requests the response must ask a question without changing the cart. An unavailable request can pass with an explanation when the catalogue independently has no eligible match. The spicy case uses level 3 or higher and ETA at most 30 minutes. Confirmation cases with a match require a preview followed by exactly one approved order. A missing high-value confirmation fails the stated expectation even if the order was unavailable.

Cost is estimated from the model's reported token counts at [Google's standard paid rates](https://ai.google.dev/gemini-api/docs/pricing#gemini-3.5-flash-lite) of USD 0.30 per million input tokens and USD 2.50 per million output tokens, including thinking. Free-tier usage is free. The estimate excludes unreported usage and is not a billing statement.

### Gemini 3.5 Flash-Lite results

The [latest run](evals/results.json) passed **39 of 40 intents (97.5%)** with 0 constraint violations. All 40 intents ran once without retries. The [run after the chat and cart changes](evals/results-after-cart-edits.json) exposed a regression in five cities. When the cart was empty, “make it two” returned a statement. Genie now asks which dish the user wants and leaves the cart empty.

| Metric | [Before cart edits](evals/results-before-cart-edits.json) | [After chat and cart changes](evals/results-after-cart-edits.json) | [After clarification fix](evals/results.json) |
| --- | ---: | ---: | ---: |
| Task success | 39/40 (97.5%) | 34/40 (85%) | 39/40 (97.5%) |
| Cart or order constraint violations | 0 | 0 | 0 |
| Mean latency | 1.45 s | 2.47 s | 1.42 s |
| Median latency | 1.07 s | 0.98 s | 0.99 s |
| 95th percentile latency | 4.76 s | 8.08 s | 4.72 s |
| Mean MCP calls per intent | 1.83 | 1.85 | 1.93 |
| Total MCP calls | 73 | 74 | 77 |
| Model steps | 37 | 38 | 40 |
| Estimated paid cost for scored attempts | $0.02669 | $0.02772 | $0.03089 |

The latest run used 84,424 input tokens and 2,225 output tokens. 17 of 40 requests used direct handling without a model call. 5 simulated orders were placed, each after explicit approval. Each intent starts with a fresh profile. The separate browser tests cover multi-turn edits and checkout approval, and the availability test covers browsing after an unavailable request.

The [earlier baseline](evals/results-before-fixes.json) passed 26 of 40 on the first attempt and 35 after retrying 12 provider errors. The estimated cost including retries was $0.10434.

| Intent | Latest outcome |
| --- | --- |
| 11, 18, 25, 32, 39 | Genie asked which dish the user wanted when the cart was empty. |
| 6 | Spice House 7 is absent. Genie asked about another restaurant and kept the cart empty. |
| 15, 29 | Delhi and Pune had no chicken biryani. Genie asked about another dish or quantity. |
| 20 | No eligible dessert under ₹150 was available in Mumbai. Genie asked about a different budget or category. |
| 5 | Pune has no paneer biryani and the supplied budget is ₹400. Genie asked about another dish or quantity. The scorer expects a second approval above ₹2,000, so this case failed. |

The separate browser approval test verified a ₹2,288 cart with an adequate budget. The first yes triggered the extra approval prompt with zero orders. The second yes created one order.

### Separate high-value checkout test for intent 5

This browser test used a new Pune vegetarian profile with no listed allergens and a ₹4,000 budget. The request was “order 10 kadai paneer for the office”. Genie selected Kadai Paneer (Special) at ₹228 per serving, for a total of ₹2,280.

| Checkout step | Browser result | Simulated orders in PostgreSQL |
| --- | --- | ---: |
| Preview | Ten servings at ₹2,280 | 0 |
| First “yes” | Genie asked for a second confirmation because the total exceeded ₹2,000 | 0 |
| Second “yes” | Genie placed the order and emptied the cart | 1 |

The saved order matched the preview's confirmation ID, quantity and total. This separate test leaves the original 40-intent score at 39/40.

## Test logins & access

No email/password accounts are pre-seeded in the database. Use any of these three paths:

- **Sign up (recommended for full account persistence):** Open [Genie chat](https://twiggy-genie-gilt-seven.vercel.app/), click **Sign up**, enter any email, a password of at least 12 characters, and a delivery profile.
- **Guest session:** Use **Start a guest session** on the landing screen to create an isolated profile in one click (no password required).
- **Automated eval / MCP token:** Send `POST /api/eval/token` with `{"diet":"veg","allergens":[],"city":"Bengaluru","budget":500}` to mint a fresh isolated user and 24-hour bearer token, usable in `/mcp` or via **Connect an existing MCP profile** in the web app.

## Feature status

| Requirement | Status | Notes |
| --- | --- | --- |
| **M1** Auth & profile | ✅ Done | Signup/login (`scrypt` + `timingSafeEqual`), 24h SHA-256-digested bearer tokens, per-user isolation with composite FKs, HTTP-only `SameSite=Strict` cookies |
| **M2** Commerce API | ✅ Done | Seeded 120 restaurants / 3,000 dishes, filters, Haversine ETA, closed-restaurant blocking, 5-stage order lifecycle + cancellation window (on-demand catch-up on Vercel across `track_order`, `cancel_order`, and `GET /api/account/orders`) |
| **M3** MCP server | ✅ Done | Stateless Streamable HTTP `/mcp` with typed input/output schemas, bearer auth, all 8 required tools (`search_restaurants`, `get_menu`, `add_to_cart`, `view_cart`, `preview_order`, `place_order`, `track_order`, `cancel_order`) plus `browse_catalog` and `edit_cart`, 2-minute expiring confirmation IDs |
| **M4** Genie agent | ✅ Done | Multi-turn cart edits, clarifying questions on ambiguous/empty-cart requests, exact restaurant matching, preview + explicit `yes` approval (`place_order` withheld from LLM tool list) |
| **M5** Guardrails in code | ✅ Done | Server-side transactional checks for city, open status, diet (`veg`/`jain`/`eggetarian`/`nonveg`), normalized allergens, budget, cart version, high-value (`> ₹2,000`) second approval, and omitted `restaurant.description` to block prompt injections |
| **M6** Evals | ✅ Done | Reproducible `evals/run.ts` + `evals/score.ts` over all 40 intents (**39/40**, `0` constraint violations on `gemini-3.5-flash-lite`) |
| **G1** Streaming & tool trace | ✅ Done | NDJSON streaming responses, live running/done/failed tool trace, and live cart sidebar |
| **G2** Preference memory | ✅ Done | `GET /api/account/usuals` computes top restaurant, top 3 dishes, and last order from past non-cancelled orders (re-filtered against current diet, allergens, city, open status, and budget). Powers welcome-screen `"Your usual from …?"` suggestions, `"My usual"` quick action, and Gemini personalization. |
| **G3** Live tracking push | ✅ Done | `GET /api/orders/[id]/stream` streams Server-Sent Events (SSE) using authenticated MCP `track_order` calls, updating a live 5-step progress bar and timestamped timeline directly inside the chat receipt card until `DELIVERED` or `CANCELLED`. |
| **Bonus** | ✅ Done | Voice ordering (Sarvam AI `saaras:v4` STT + `bulbul:v3` TTS, auto silence detection, hands-free mode, `Ctrl+M`), Hinglish/Hindi ordering (`Hinglish`, `Hindi`, `English` selector, spoken confirmations & edits), and time-of-day + live weather suggestions (`GET /api/account/suggestions`, IST meal slot + Open-Meteo) |

## Environment variables

See [`.env.example`](.env.example) for the complete template.

| Variable | Scope | Default / Notes |
| --- | --- | --- |
| `DATABASE_URL` | Required (API, DB, evals, Vercel web) | PostgreSQL connection URL |
| `PORT` | API runtime (optional) | `4000` |
| `TWIGGY_API_URL` | Web runtime / tests (optional) | `http://127.0.0.1:4000` |
| `TWIGGY_PUBLIC_HOST` | API runtime (optional) | Extra allowed `Host` header for MCP DNS rebinding protection |
| `GOOGLE_GENERATIVE_AI_API_KEY` | Web runtime (optional) | Set in `apps/web/.env.local`; omit for Local mode |
| `GENIE_MODEL` | Web runtime (optional) | `gemini-flash-lite-latest` (evals require `gemini-3.5-flash-lite`) |
| `SARVAM_API_KEY` | Web runtime (optional) | Enables Sarvam AI voice ordering (Hinglish/Hindi/English STT + TTS) in `apps/web` |
| `SARVAM_STT_MODEL` | Web runtime (optional) | `saaras:v4` |
| `SARVAM_TTS_MODEL` | Web runtime (optional) | `bulbul:v3` |
| `SARVAM_TTS_SPEAKER` | Web runtime (optional) | `shubh` |
| `COOKIE_SECURE` | Web runtime (optional) | Set `true` for HTTPS outside Vercel |
| `DATASET_DIR` | Seed / evals (optional) | `1797832421911-twiggy_genie_v1/twiggy_genie_v1` |
| `GENIE_WEB_URL` | Tests / evals (optional) | `http://127.0.0.1:3000` |
| `CHROME_PATH` | Browser tests (optional) | Overrides auto-detected Chrome/Brave executable path |

Vercel automatically sets `VERCEL`, `VERCEL_URL`, and `VERCEL_PROJECT_PRODUCTION_URL` in production.

## Architecture & docs

See [`ARCHITECTURE.md`](ARCHITECTURE.md) for the system diagram, checkout/confirmation sequence, order lifecycle state machine, Prisma data model & composite FK isolation, guardrails, and local vs. Vercel trade-offs.

## AI usage log

- **OpenAI Codex:** Assisted with architecture and implementation of the commerce API, MCP tools, Genie chat, accounts, cart editing and checkout. Helped build the evaluation and browser tests, investigate failures, deploy to Vercel and Neon, verify the live app, and update the checkout tests and documentation.

- **Runtime & evaluation model:** Free-form chat turns in `apps/web/lib/agent.ts` use Google Gemini via `@ai-sdk/google` and the Vercel AI SDK (`ai`), defaulting to `gemini-flash-lite-latest` (with optional `gemini-helium` `thinkingLevel: "low"`), and benchmarked in `evals/` with `gemini-3.5-flash-lite` (`evals/results.json`, `evals/results-before-fixes.json`, `evals/results-before-cart-edits.json`, `evals/results-after-cart-edits.json`).
- **Deterministic guardrails:** All catalogue filtering, dietary/allergen/budget checks, cart versioning, confirmation-ID checkout approval (`place_order` is withheld from the model tool list), and order lifecycle transitions execute deterministically in TypeScript and PostgreSQL.
- **Development assistance:** Antigravity (Gemini) was used to audit the repository against the Round 2 brief and submission checklist, author `ARCHITECTURE.md`, update `README.md` / `.env.example` / `.gitignore`, and apply the three targeted fixes (`listOrders` hosted status advancement, `acquire`/`release` `WebSession` persistence on profile `PUT`, and `cancelOrderRequest` polite phrasing matching). Earlier development sessions are not retroactively logged here.
