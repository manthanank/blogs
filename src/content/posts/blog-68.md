---
author: Manthan Ankolekar
pubDatetime: 2026-12-28T11:50:00Z
modDatetime: 2026-12-28T11:50:00Z
title: "Building a Multi-Tenant WhatsApp Ordering SaaS with Next.js, BullMQ, PostgreSQL RLS & Gemini"
postSlug: building-a-multi-tenant-whatsapp-ordering-saas-with-nextjs-bullmq-postgresql-rls-gemini
featured: false
draft: false
tags:
  - Next.js
  - TypeScript
  - PostgreSQL
  - AI
ogImage: ""
description: "How to architect a production WhatsApp Business Cloud API ordering engine using idempotent webhooks, Redis + BullMQ workers, PostgreSQL Row-Level Security, AES-256-GCM secrets, and Gemini structured outputs."
canonicalURL: https://dev.to/manthanank/building-a-multi-tenant-whatsapp-ordering-saas-with-nextjs-bullmq-postgresql-rls-gemini-58ei
---

Building a toy WhatsApp bot takes 30 lines of Express. Building a **multi-tenant SaaS** where independent coffee shops accept real-time orders, customize drinks, process Stripe payments, and update a live Barista Kitchen Display System (KDS) inside WhatsApp requires solving four hard backend problems:

1. **Meta webhook retries & strict response SLAs** (never run LLM calls or slow DB writes inside the webhook handler).
2. **Messy natural-language replies** (*"Yes, and warm it up please"* or *"Where is my coffee?!"*) mixed with deterministic cart state.
3. **Multi-tenant data & secret isolation** when multiple shops share one PostgreSQL cluster.
4. **Order lifecycle timers** (expiring unpaid Stripe sessions after 15 minutes without manual cron hacks).

In this walkthrough—based on **[BrewPulse (`whatsapp-coffee-saas`)](https://github.com/manthanank/whatsapp-coffee-saas)**—we will break down how **Next.js**, **BullMQ**, **Redis**, **PostgreSQL RLS**, and **Gemini (`@google/genai`)** fit together cleanly.

---

## Architecture Overview

Every inbound WhatsApp message flows through a decoupled pipeline:

- **Next.js Webhook Route (`/api/webhooks/whatsapp`)**: Verifies Meta's raw-body HMAC signature, deduplicates message IDs in Redis + PostgreSQL, pushes the payload to **BullMQ**, and returns `200 OK` immediately.
- **BullMQ Worker (`src/worker.ts`)**: Enforces per-shop rate limits, drives the Redis-backed cart state machine (`6h` TTL), runs background timers (15-minute unpaid order expiration), and broadcasts updates via Redis Pub/Sub to **Socket.io** KDS rooms.
- **Hybrid AI Parser (`src/lib/ai/parser.ts`)**: Uses Gemini structured JSON (`@google/genai` + Zod) with a zero-dependency deterministic fallback so an LLM outage never drops an order.
- **PostgreSQL + Prisma + RLS (`prisma/rls-policies.sql`)**: Enforces tenant boundaries directly at the database layer alongside **AES-256-GCM** encrypted shop access tokens.

---

## Step 1: Idempotent, Sub-2s WhatsApp Webhook Ingestion

Meta retries webhook deliveries if your endpoint is slow or throws, and network retries can fire concurrently. Doing heavy work inline risks timeouts and duplicate orders.

In `src/app/api/webhooks/whatsapp/route.ts`, we do three fast checks before queuing:

1. **Verify `X-Hub-Signature-256` against the exact raw body** using `crypto.timingSafeEqual`.
2. **Deduplicate in Redis (`SET NX EX 86400`)** to drop concurrent retries in under a millisecond.
3. **Record a durable `webhookEvent` row in PostgreSQL** (catching Prisma `P2002` unique constraint errors as a second safety net) and enqueue to BullMQ:

```typescript
// 1. Verify Meta HMAC-SHA256 on the raw request string
const rawBody = await req.text();
const signature = req.headers.get("x-hub-signature-256");

if (!verifyMetaSignature(rawBody, signature, env.WHATSAPP_APP_SECRET)) {
  return NextResponse.json({ error: "Invalid signature" }, { status: 401 });
}

// 2. Fast Redis deduplication across concurrent Meta retries
const acquired = await getRedis().set(
  `webhook:wa:dedup:${eventId}`,
  "1",
  "EX",
  86_400,
  "NX",
);
if (acquired !== "OK") {
  return NextResponse.json({ status: "duplicate_ignored", eventId }, { status: 200 });
}

// 3. Durable PostgreSQL dedup + BullMQ handoff (< 2s SLA)
const webhookRecord = await prisma.webhookEvent.create({
  data: { provider: "whatsapp", eventId, shopId: shop?.id ?? null, payload, status: "RECEIVED" },
  select: { id: true },
});

await getWhatsAppInboundQueue().add("inbound-message", {
  webhookEventId: webhookRecord.id,
  payload,
});

return NextResponse.json({ status: "queued" }, { status: 200 });
```

Inside `src/lib/crypto.ts`, `verifyMetaSignature` hashes the raw body and uses `crypto.timingSafeEqual` so signature checks never leak timing information.

---

## Step 2: Hybrid Gemini + Deterministic State Machine

WhatsApp flows work best when buttons/lists handle structured picks and AI handles **free-text replies** (like *"Yes, warm it up please"* during an upsell, or *"I have a nut allergy, can I talk to staff?"*).

In `src/lib/ai/parser.ts`, we call the Gemini Interactions API (`@google/genai`) with `store: false` and a strict JSON schema, then validate with **Zod** (`ParsedCustomerMessageSchema`):

```typescript
async function parseWithGemini(
  userText: string,
  ctx: ParseContext,
  apiKey: string,
  model: string,
): Promise<ParsedCustomerMessage> {
  const ai = new GoogleGenAI({ apiKey });
  const interaction = await ai.interactions.create({
    model,
    system_instruction: buildSystemPrompt(ctx),
    input: userText,
    store: false,
    response_format: {
      type: "text",
      mime_type: "application/json",
      schema: JSON_SCHEMA,
    },
  });

  if (!interaction.output_text) {
    throw new Error("Gemini returned empty output_text");
  }
  return ParsedCustomerMessageSchema.parse(JSON.parse(interaction.output_text));
}
```

### Always Build a Deterministic Fallback

What if an upstream LLM call times out during the morning rush? `parseCustomerMessage()` catches any failure and falls back to `deterministicFallbackParse()`:

- Explicit `"stop"` / `"unsubscribe"` replies short-circuit immediately (`opt_out`) without spending tokens.
- Allergy keywords, refund disputes, or `"talk to a human"` trigger `shouldHandoff: true` and pause bot replies (`botPaused`) for that customer.
- Prep phrases (`extra hot`, `no foam`, `light ice`, `warm it up`) are still extracted cleanly into `itemNotes`.

That way, **an AI outage degrades gracefully instead of dropping customer orders**.

---

## Step 3: Multi-Tenant Isolation with PostgreSQL RLS & AES-256-GCM

In a multi-tenant SaaS, an accidental missing `WHERE shop_id = ...` in a query is a serious leak. In `prisma/rls-policies.sql`, we add **PostgreSQL Row-Level Security (RLS)** as defense-in-depth across every tenant table (`users`, `menu_items`, `orders`, `customers`, `message_logs`, and `order_items`):

```sql
ALTER TABLE orders ENABLE ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation_orders ON orders
  USING (
    current_setting('app.current_shop_id', true) IS NULL
    OR current_setting('app.current_shop_id', true) = ''
    OR shop_id = current_setting('app.current_shop_id', true)
  )
  WITH CHECK (
    current_setting('app.current_shop_id', true) IS NULL
    OR current_setting('app.current_shop_id', true) = ''
    OR shop_id = current_setting('app.current_shop_id', true)
  );
```

And because each shop brings its own Meta WhatsApp Cloud API token, `src/lib/crypto.ts` encrypts tokens at rest using **AES-256-GCM** with versioned envelopes (`v1:<iv_base64>:<authTag_base64>:<ciphertext_base64>`)—failing closed if the IV, auth tag, or ciphertext is altered.

---

## Step 4: BullMQ Lifecycle Timers & Real-Time Barista KDS

Once an order enters `PENDING_PAYMENT` and generates a Stripe Checkout link, BullMQ schedules a delayed `expire-unpaid-order` job for 15 minutes later (`src/worker.ts`):

1. If the customer already paid (`order.status !== "PENDING_PAYMENT"`), the job exits immediately.
2. Otherwise, it expires the Stripe Checkout session, marks the order `CANCELLED`, and publishes an `order:updated` event over Redis Pub/Sub to the shop's authenticated Socket.io room—updating the `/kds` screen in real time without polling.

---

## Production Checklist for WhatsApp + AI SaaS

- **Acknowledge webhooks fast:** Queue first, process in BullMQ workers.
- **Keep pricing server-side:** Never trust client or LLM-extracted prices—compute totals from database prices (`basePriceCents` + modifier `priceDeltaCents`) on the server.
- **Enforce the 24-hour Customer Service Window:** Route proactive re-order or review messages through pre-approved Meta templates once the 24-hour session window closes.
- **Separate human handoff cleanly:** Pause automated bot responses (`botPaused`) when `frustrationScore` or allergy keywords fire so a human barista can take over without the bot talking over them.

---

## Wrapping Up

Combining **Next.js** for the portal & webhooks, **Redis + BullMQ** for durable state and background timers, **PostgreSQL RLS** for tenant isolation, and **Gemini structured outputs with deterministic fallback** gives you a resilient conversational commerce stack.

What part of building multi-tenant WhatsApp or AI workflows have you found trickiest—webhook idempotency, state machines, or tenant isolation?
