# Twiggy Genie — Architecture

Twiggy Genie splits food ordering into three layers that all share the same PostgreSQL database and authenticated commerce rules:

1. **Twiggy Commerce API (`apps/api`)** — Express 5 service handling accounts, eval tokens, catalogue filtering, carts, checkout confirmations, and order lifecycle simulation.
2. **Twiggy MCP Server (`apps/api/src/mcp/tools.ts`)** — Stateless Streamable HTTP MCP endpoint at `/mcp`, authenticated per user with a bearer token. Both external assistants (Claude, Cursor, MCP Inspector) and Genie's web backend call the same tools.
3. **Genie Web App (`apps/web`)** — Next.js 15 App Router UI with NDJSON streaming chat, live tool-call trace, live cart sidebar, and server-side checkout approval controller.

## System Diagram

```mermaid
flowchart LR
    Ext["External MCP Client (Inspector / Claude / Cursor)"]
    Browser["Browser (Genie Web UI)"]

    subgraph Web["Genie Web App (apps/web, Next.js 15)"]
        UI["Chat + Live Cart + Account UI"]
        Session["/api/session + /api/account/*"]
        Chat["/api/chat (NDJSON stream)"]
        Agent["runTurn: fast paths + Gemini loop"]
        MCPClient["MCP Streamable HTTP Client"]
    end

    subgraph API["Commerce API & MCP Server (apps/api, Express 5)"]
        EvalAuth["POST /api/eval/token"]
        Acct["/api/account/* (scrypt + sessions)"]
        MCPEndpoint["POST /mcp (Bearer token auth)"]
        Catalog["catalogue & ETA (10s city cache)"]
        Cart["cart writes (validateCartLines)"]
        Checkout["preview_order / place_order"]
        Orders["track_order / cancel_order / simulator"]
    end

    subgraph DB["PostgreSQL (Prisma)"]
        Tables["User, Profile, AccountSession, Restaurant, Dish, Cart, CartItem, Confirmation, Order, OrderItem, OrderEvent, WebSession"]
    end

    LLM["Gemini API (@ai-sdk/google)"]

    Browser <--> UI
    UI --> Session
    UI --> Chat
    Chat --> Agent
    Agent <--> LLM
    Agent --> MCPClient
    Session --> Acct
    Session --> EvalAuth
    Ext -->|"Authorization: Bearer <token>"| MCPEndpoint
    MCPClient -->|"Authorization: Bearer <token>"| MCPEndpoint
    MCPEndpoint --> Catalog
    MCPEndpoint --> Cart
    MCPEndpoint --> Checkout
    MCPEndpoint --> Orders
    EvalAuth --> DB
    Acct --> DB
    Catalog --> DB
    Cart --> DB
    Checkout --> DB
    Orders --> DB
    Chat -->|"WebSession (Vercel)"| DB
```

## Request & Confirmation Flow

External MCP clients call the commerce tools directly. Inside the web app, `place_order` is intentionally withheld from Gemini's tool list—only the deterministic checkout controller in `apps/web/lib/agent.ts` can invoke it after the user replies `yes` with the matching preview `key`.

```mermaid
sequenceDiagram
    actor User
    participant Web as Genie Web (/api/chat)
    participant LLM as Gemini
    participant MCP as MCP Server (/mcp)
    participant DB as PostgreSQL

    User->>Web: "spicy veg dinner under ₹300, no peanuts"
    Web->>MCP: search_restaurants (Bearer token)
    MCP->>DB: loadCity (isOpen=true, no description column)
    DB-->>MCP: eligible restaurants & dishes
    MCP-->>Web: compact dishes + ETA + rating
    Web->>LLM: streamText (typed MCP tools, excluding place_order)
    LLM->>MCP: add_to_cart(dish_id, quantity)
    MCP->>DB: TX: lock Profile FOR UPDATE, validateCartLines, upsert CartItem, version++
    DB-->>MCP: updated Cart
    Web->>MCP: preview_order()
    MCP->>DB: TX: lock Profile FOR UPDATE + Dish/Restaurant FOR SHARE, insert Confirmation (TTL 2m)
    DB-->>MCP: Confirmation (id, quote, expires_at, requires_high_value_ack)
    MCP-->>Web: preview quote
    Web-->>User: NDJSON preview event + "Reply yes to approve"

    alt Total > ₹2,000
        User->>Web: "yes" (seen = preview.key)
        Web-->>User: New preview.key (extra=true), asks second confirmation
        User->>Web: "yes" (seen = second preview.key)
    else Total <= ₹2,000
        User->>Web: "yes" (seen = preview.key)
    end

    Web->>MCP: place_order(confirmation_id, high_value_acknowledged)
    MCP->>DB: TX verify owner, expiry, cart version, quote match, and high-value flag then consume confirmation, create Order and OrderEvent(PLACED), close Cart
    DB-->>MCP: Order receipt
    MCP-->>Web: order_id, status, total
    Web-->>User: receipt + refreshed empty cart
```

## Order Lifecycle

```mermaid
stateDiagram-v2
    [*] --> PLACED: place_order
    PLACED --> ACCEPTED: +10s
    ACCEPTED --> PREPARING: +10s
    PREPARING --> OUT_FOR_DELIVERY: +10s
    OUT_FOR_DELIVERY --> DELIVERED: +10s
    PLACED --> CANCELLED: cancel_order
    ACCEPTED --> CANCELLED: cancel_order
    CANCELLED --> [*]
    DELIVERED --> [*]
```

- **Local (`apps/api/src/server.ts`)**: `startOrderSimulator()` ticks every 1 second and advances active orders in transactions once ~10 seconds have passed since their last event. Progress resumes from PostgreSQL across restarts.
- **Hosted on Vercel (`advanceHostedOrder`)**: Because serverless functions do not run background intervals, `track_order`, `cancel_order`, and `GET /api/account/orders` lock non-terminal order rows (`FOR UPDATE`) and materialize any elapsed 10-second transitions from `Order.createdAt` before returning or cancelling.

## Data Model & Per-User Isolation

Defined in [`packages/db/prisma/schema.prisma`](packages/db/prisma/schema.prisma). All monetary values are stored in integer **paise** (converted to INR rupees at API/MCP boundaries). Spice levels accept `0–5` to match the seeded dataset.

| Model | Purpose | Key Constraints & Indexes |
| --- | --- | --- |
| `User` | Account or eval identity (`email:<addr>` or `eval:<sha256>`) | Unique `authSubject`; nullable `passwordHash` (eval users have no password) |
| `AccountSession` | Persisted login bearer token digests | PK `digest` (SHA-256), FK `userId` (`onDelete: Cascade`), indexed on `userId` and `expiresAt` |
| `Profile` | City, address, optional lat/lng, `Diet`, normalized `allergens[]`, `defaultBudgetPaise` | PK/FK `userId` — locked `FOR UPDATE` to serialize cart & checkout writes |
| `Restaurant` | 120 seeded restaurants (IDs `R001`–`R120`) | Indexed on `(city, isOpen)`; `description` never returned by MCP tools |
| `Dish` | 3,000 seeded dishes (IDs `D0001`–`D3000`) | Indexed on `restaurantId`; `vegType`, `jainFriendly`, `spiceLevel`, `allergens[]`, `pricePaise`, `prepMinutes` |
| `Cart` | User's shopping cart (`ACTIVE` or `CHECKED_OUT`) | `@@unique([id, userId])`; monotonic `version`; persisted `constraints` JSON; migration enforces one active cart per user |
| `CartItem` | Dish quantity in cart | Composite PK `(cartId, dishId)`; migration enforces positive quantity/price checks |
| `Confirmation` | Immutable checkout quote snapshot | `@@unique([id, userId])`; composite FK `(cartId, userId) → Cart(id, userId)`; `cartVersion`, `quote` JSON, `expiresAt`, `consumedAt` |
| `Order` | Placed order | Composite FK `(confirmationId, userId) → Confirmation(id, userId)`; unique `confirmationId`; indexed on `(userId, createdAt)` |
| `OrderItem` | Immutable snapshot of ordered dish name, unit price, quantity | Composite PK `(orderId, dishId)` |
| `OrderEvent` | Append-only status transition timeline | Indexed on `(orderId, createdAt)` |
| `WebSession` | Vercel-persisted Genie browser session state & turn lease | PK `id` (UUID), `state` JSON, `expiresAt`, `lease`, `leaseUntil` |
| `Conversation`, `Message` | Schema models reserved for relational chat history | Indexed on `userId` / `(conversationId, createdAt)` (current web app stores logs in `WebSession` / memory) |

### Composite Foreign-Key Isolation

Ownership is enforced at **both** the application layer and the database schema:

- `Confirmation` references `Cart` via `(cartId, userId)`, so a confirmation can never point to another user's cart.
- `Order` references `Confirmation` via `(confirmationId, userId)`, so an order can never consume another user's confirmation.
- `track_order` and `cancel_order` filter by `{ id, userId }` and return the exact same `"Order not found."` error for unknown and foreign IDs to avoid leaking order existence.

## Guardrails & Why Confirmation IDs Live in Code

Every hard safety constraint is enforced server-side inside PostgreSQL transactions rather than relying on prompts:

- **Dietary & allergen safety (`validateCartLines`)**: Checks `restaurant.isOpen`, matching city (case-insensitive), `veg`/`jain`/`eggetarian`/`nonveg` compatibility (including `jainFriendly` for Jain profiles), normalized allergen aliases (`peanuts → peanut`, `tree nuts → tree_nut`, `milk → dairy`, `soya → soy`, `eggs → egg`), and budget ceiling. Stricter per-cart `constraints` passed to `add_to_cart` accumulate across subsequent adds and clear only when the cart becomes empty.
- **Closed restaurants**: Excluded from `loadCity()` for catalogue reads and re-checked under `FOR SHARE` during checkout.
- **Prompt injection resistance**: `loadCity()` selects only operational fields (`id`, `name`, `city`, `cuisine`, `rating`, `lat`, `lng`) and omits `description` completely. Injected instructions in restaurant descriptions (e.g., `R007`) never reach MCP outputs or Gemini.
- **Confirmation-ID state machine**:
  1. `preview_order` snapshots the validated cart, delivery profile, ETA, total, and `requires_high_value_ack` (`totalPaise > 200_000`) into `Confirmation` with `expiresAt = now() + 120s`.
  2. `place_order` locks `Profile` (`FOR UPDATE`) and `Dish`/`Restaurant` (`FOR SHARE`), then verifies ownership, non-expiry, matching `cart.id` and `cart.version`, deep-strict equality (`isDeepStrictEqual`) between the saved quote and the newly recomputed quote, and `high_value_acknowledged === true` for totals above ₹2,000.
  3. Claiming `consumedAt`, creating `Order` + `OrderItem` + initial `OrderEvent(PLACED)`, and transitioning `Cart.status` to `CHECKED_OUT` all commit in one transaction. Repeating an unexpired request for an already-placed confirmation returns the existing receipt idempotently.
  4. Any cart edit, profile edit (`PUT /api/account/profile` increments `cart.version`), restaurant closure, or price change invalidates the quote and requires a fresh preview.
- **Authentication & browser security**:
  - Passwords hashed with `scrypt` (`N=131072, r=8, p=1`) and random 16-byte salt, verified with `timingSafeEqual`.
  - Bearer tokens (32 random bytes, base64url, 24-hour TTL) are stored only as SHA-256 digests (`AccountSession.digest` or `eval:<digest>`).
  - Browser sessions use `HttpOnly`, `SameSite=Strict` cookies (`Secure` on Vercel or when `COOKIE_SECURE=true`) plus `sameOrigin` checks on mutating routes.
  - On Vercel, `/mcp` configures DNS rebinding host allowlisting from `VERCEL_URL`, `VERCEL_PROJECT_PRODUCTION_URL`, and `TWIGGY_PUBLIC_HOST`.

## Genie Agent Architecture (`apps/web/lib/agent.ts`)

Genie combines deterministic request handling with a bounded Gemini tool loop (`@ai-sdk/google`, default `gemini-flash-lite-latest`, evaluated on `gemini-3.5-flash-lite`):

- **Direct fast paths (`apps/web/lib/requests.ts` & `executeTurn`)**:
  - Standalone `yes` / `no` approval and decline handling tied to the displayed `pending.key`.
  - Explicit dish ID adds, cart viewing, previewing, order tracking, catalogue browsing with pagination, and unambiguous cart edits (`make it two`, `remove D0008`, `swap ... for something less spicy`).
  - Vague requests (`"something nice"`) and empty-cart quantity edits (`"make it two"`) ask a clarifying question immediately with zero cart mutations.
  - Named-restaurant checks verify an exact match in `search_restaurants` before calling the LLM, preventing silent substitutions.
  - Clear single-dish/quantity requests and priced category lookups check availability directly through MCP.
- **Bounded LLM loop**:
  - Allowed tools: `search_restaurants`, `get_menu`, `view_cart`, `add_to_cart`, `edit_cart`, `preview_order`, `track_order`, and `cancel_order` (added via `cancelOrderRequest()` in `apps/web/lib/requests.ts`, matching polite English/Hinglish order-cancellation phrasings while excluding negations). `place_order` is never exposed to the model.
  - Stop conditions: `stepCountIs(7)`, `hasToolCall("preview_order")`, `hasToolCall("add_to_cart")`, or `noMatch || repeated`.
  - Duplicate search/menu calls hit a per-turn cache and set `repeated = true` to halt looping.
  - Independent menu reads can run in parallel; mutating tool calls serialize through a promise chain.
  - Compact dish payloads and summarized older menu history keep prompt tokens low (mean 1.93 MCP calls and 1.42s latency across 40 eval intents).
  - Every turn emits NDJSON events (`user`, `tool`, `dishes`, `catalogue`, `cart`, `preview`, `receipt`, `text`, `error`) and logs per-step latency, token usage, and MCP timings.

## Local vs. Production (Vercel) & Trade-offs

| Concern | Local Dev | Production (Vercel) | Trade-off |
| --- | --- | --- | --- |
| **Order status progression** | 1s `setInterval` simulator in `apps/api/src/server.ts` | On-demand timestamp catch-up (`advanceHostedOrder`) inside `track_order`, `cancel_order`, and `GET /api/account/orders` | Serverless needs no worker process and order history stays up to date when queried; transitions materialize on read/query rather than via background polling |
| **Genie web session state** | Process memory `Map` (`twiggySessions`) | PostgreSQL `WebSession` table with 6-minute `lease`/`leaseUntil` lock | Survives serverless cold starts and prevents concurrent turn races; adds DB reads/writes per turn |
| **Profile update clearing `pending`** | In-memory mutation in `/api/account/[action]` works locally | `PUT /api/account/profile` acquires the session lease and persists the updated `city` and deleted `pending` back to PostgreSQL `WebSession` on release | Prevents stale preview buttons across serverless invocations while keeping backend `cart.version` invalidation intact; briefly holds the session lease across the upstream profile update |
| **MCP transport** | Stateless `StreamableHTTPServerTransport` (`POST /mcp`, JSON responses) | Same; `GET`/`DELETE /mcp` return `405` | Zero sticky-session overhead on serverless, simple auth; no server-initiated SSE push over `/mcp` |
| **Catalogue cache** | 10-second per-city in-memory promise cache | Same per warm function instance | Reduces repeated DB queries; catalogue edits may take up to 10s to appear in searches (cart/checkout always read DB directly) |
| **ETA calculation** | `prep_minutes + ceil(Haversine_km / 20 * 60)` | Same | Deterministic with zero external routing API dependency; uses city-center coordinates when a user profile lacks `lat`/`lng` |
| **Eval isolation** | `POST /api/eval/token` creates a fresh user per run | Same | Clean per-intent isolation with zero cross-test contamination; eval rows accumulate unless periodically pruned |
| **Chat history persistence** | Ephemeral across local web restart | Stored as JSON in `WebSession.state` (24h expiry) | Fast to ship alongside NDJSON event rendering; Prisma's `Conversation`/`Message` tables are modeled for future relational history |

## Voice, Memory, Live Tracking & Contextual Suggestions

Added on top of the core ordering pipeline without weakening any MCP or database invariants:

- **Voice ordering & Hinglish (`apps/web/app/api/voice/*`, `apps/web/app/voice.ts`)**:
  - `POST /api/voice/stt` forwards browser-recorded audio (max 5 MB, authenticated + same-origin) to Sarvam AI `saaras:v4` (`translit` for Hinglish, `codemix` for Hindi, `translate` for English).
  - `POST /api/voice/tts` synthesizes concise replies with Sarvam AI `bulbul:v3` (MP3 output, strips markdown/UUIDs).
  - Client `useVoice` hook uses `MediaRecorder` + `AudioContext` silence detection (`950ms` auto-stop, `25s` cap), hands-free **Voice mode**, and a global `Ctrl+M` (`Cmd+M`) mic shortcut.
  - Natural spoken confirmations/declines (`isSpokenConfirmation` / `isSpokenDecline`) still require an active matching preview `key`, unexpired quote, and second approval above ₹2,000.
- **Delivery contact phone prompt (`apps/web/lib/agent.ts`, `apps/web/app/page.tsx`)**:
  - Interactive browser turns pass `requirePhone: true` so users provide a valid 10-digit Indian mobile number (by voice or inside the preview card) before checkout. Automated evals and external `/mcp` clients omit `requirePhone` and keep the original contract untouched.
- **Preference memory — G2 (`GET /api/account/usuals`, `apps/api/src/commerce/orders.ts`)**:
  - Aggregates top 3 dishes, favorite restaurant, and last order from non-cancelled past orders, re-filtered against the user's *current* diet, allergens, city, open status, and budget.
- **Live order tracking — G3 (`GET /api/orders/[id]/stream`, `apps/web/app/tracking.tsx`)**:
  - Streams Server-Sent Events (SSE) backed by authenticated MCP `track_order` calls, updating a live 5-step progress card directly inside the chat receipt until `DELIVERED` or `CANCELLED`.
- **Time-of-day & weather suggestions (`GET /api/account/suggestions`, `apps/api/src/commerce/suggestions.ts`)**:
  - Combines the current IST meal slot with live weather from Open-Meteo (`2s` timeout, `10-min` per-city cache, graceful time-only fallback) and routes all candidates through `menus(profile, {})`.
