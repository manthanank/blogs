---
author: Manthan Ankolekar
pubDatetime: 2026-12-17T16:50:00Z
modDatetime: 2026-12-17T16:50:00Z
title: Deterministic AI Routing with the Gemini Decisions API, Next.js, and TypeScript
postSlug: deterministic-ai-routing-with-the-gemini-decisions-api-nextjs-and-typescript
featured: false
draft: false
tags:
  - AI
  - Gemini
  - TypeScript
  - WebDev
ogImage: ""
description: "Stop parsing free-form LLM text for if/else branching. Learn how to evaluate parallel yes/no, choice, and rubric checks with 0 output tokens using the Gemini Decisions API and TypeScript."
canonicalURL: https://dev.to/manthanank/deterministic-ai-routing-with-the-gemini-decisions-api-nextjs-and-typescript-58nl
---

When building AI features into a web app, most of the time you do not actually need the model to write a paragraph. You need a **judgment your backend can branch on**:

- Is this support ticket reporting a hardware defect?
- Which queue should handle this request (`instant_refund`, `replacement_shipment`, `human_escalation`)?
- On a 0–3 rubric, how likely is this customer to churn?

With a standard `generateContent` call, you prompt the model for JSON, wait for text tokens to stream, and wrap `JSON.parse()` in defensive fallbacks. Even with structured output schemas, you still pay for output tokens and still lack **calibrated probabilities** to tell a confident call apart from a borderline one.

The **Gemini Decisions API** (`v1beta`) flips that pattern around: you send shared multimodal input plus 1 to 1,000 closed-ended questions, and the model evaluates every question in **one forward pass** with **0 output tokens**, returning calibrated probabilities and `confidence` scores your code can route on directly.

In this walkthrough—based on [Gemini Decisions Studio](https://github.com/manthanank/gemini-decisions-studio)—we will build a deterministic routing pipeline using **Next.js**, **TypeScript**, and **`@google/genai`**.

---

## How the Gemini Decisions API Works

Unlike text generation, `ai.decisions.create()` evaluates typed questions against shared input (text, JSON, images, PDFs, audio, or video) using `gemini-decision-2` (or `gemini-decision-1`).

Every question uses one of three types:

| Type | Use case | Returned fields |
| --- | --- | --- |
| **`noul`** | Yes/No check | `noul` probability (`[0, 1]` on `gemini-decision-2`), `confidence` |
| **`choice`** | Single-select from 2–255 fixed IDs | `choice` (top option), `probabilities` map, `confidence` |
| **`score`** | Ordered rubric (2–255 levels) | `score` (expected value), `probabilities`, `legend`, `confidence` |

Three properties make it ideal for production routing:

1. **Parallel, isolated scoring:** Questions cannot see each other and run together in a single forward pass—so asking 10 atomic checks takes nearly the same latency as asking 1.
2. **Zero output tokens:** `usage.total_output_tokens` is always `0` (`$0.10 / 1M` input tokens on Paid Tier).
3. **Atomic checks, composed in code:** Instead of cramming 5 policy rules into one mega-prompt, ask small independent questions and combine their probabilities using plain TypeScript `if` statements.

---

## Step 1: Install the SDK and Configure `v1beta`

The Decisions API requires `@google/genai` `>= 3.2.0` and `apiVersion: "v1beta"`:

```bash
npm install @google/genai@latest
```

Initialize the client on the server with your `GEMINI_API_KEY`:

```typescript
import { GoogleGenAI } from "@google/genai";

const ai = new GoogleGenAI({
  apiVersion: "v1beta",
  apiKey: process.env.GEMINI_API_KEY,
});
```

---

## Step 2: Define Atomic Questions (`noul`, `choice`, `score`)

Let's model a **Support & Refund Triage** workflow where we inspect an order JSON + customer message and run three checks at once:

1. `is_defect` (`noul`) — Does the message describe an actual product defect?
2. `next_action` (`choice`) — Which resolution path fits best?
3. `churn_risk` (`score`) — How severe is the cancellation risk on a `0..3` rubric?

```typescript
const customerInput = JSON.stringify(
  {
    order: { id: "8821", item: "Studio Wireless Headphones", price_usd: 240 },
    tier: "Gold",
    message:
      "Audio cuts out on the left earcup after 2 days. Fix it today or I cancel my membership.",
  },
  null,
  2,
);

const result = await ai.decisions.create({
  model: "gemini-decision-2",
  input: customerInput,
  questions: {
    is_defect: {
      type: "noul",
      instructions:
        "Does the customer message describe a hardware or product defect?",
      criteria: {
        true_description:
          "The product itself is broken, cracked, malfunctioning, or faulty.",
        false_description:
          "Preference, sizing, shipping delay, or pricing complaint.",
      },
    },
    next_action: {
      type: "choice",
      instructions:
        "What is the right resolution given the customer tier, order price, and message?",
      criteria: {
        instant_refund:
          "Refund without return. Low value or clear transit damage.",
        replacement_shipment:
          "Ship a replacement. Customer returns the original item.",
        troubleshooting_flow:
          "The issue may be fixable by the customer with guided steps.",
        human_escalation:
          "High-value order, churn threat, or ambiguous policy case.",
      },
    },
    churn_risk: {
      type: "score",
      instructions:
        "How likely is the customer to churn if the issue is not resolved right now?",
      criteria: [
        "No churn signal: calm, routine inquiry.",
        "Mild frustration: disappointed tone, no cancellation mention.",
        "Mentions alternatives: compares competitors or expresses strong dissatisfaction.",
        "Threatens to cancel: explicitly warns they will cancel or leave.",
      ],
    },
  },
});
```

Notice how clean the criteria are:

- `noul` accepts `true_description` and `false_description` to remove edge-case ambiguity.
- `choice` maps fixed option keys (`instant_refund`, `replacement_shipment`, etc.) to descriptions.
- `score` accepts an ordered array of rubric strings (`0` to `N - 1`) and returns a probability-weighted expected `score`.

---

## Step 3: Build a Next.js Route Handler with Token Telemetry

In Next.js App Router (`src/app/api/decisions/route.ts`), validate the incoming blocks and questions on the server, forward them to `ai.decisions.create()`, and return both `answers` and input-only token usage:

```typescript
import { NextRequest, NextResponse } from "next/server";
import { GoogleGenAI } from "@google/genai";

export async function POST(req: NextRequest) {
  const { input, questions } = await req.json();

  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey) {
    return NextResponse.json(
      { error: "Missing GEMINI_API_KEY on server." },
      { status: 500 },
    );
  }

  const start = Date.now();
  const ai = new GoogleGenAI({ apiVersion: "v1beta", apiKey });

  const rawResult = await ai.decisions.create({
    model: "gemini-decision-2",
    input,
    questions,
  });

  const totalInput = rawResult.usage?.total_input_tokens ?? 0;

  return NextResponse.json({
    model: "gemini-decision-2",
    latencyMs: Date.now() - start,
    answers: rawResult.answers ?? {},
    usage: {
      total_input_tokens: totalInput,
      input_tokens_by_modality: rawResult.usage?.input_tokens_by_modality ?? [],
      total_output_tokens: rawResult.usage?.total_output_tokens ?? 0,
    },
    estimatedPaidCostUsd: (totalInput / 1_000_000) * 0.1,
  });
}
```

Because `total_output_tokens` is `0`, cost is predictable purely from your input size—even when evaluating multimodal inputs like PNGs, audio clips, or PDFs alongside your JSON payload.

---

## Step 4: Compose Deterministic Routing Rules in TypeScript

Once `ai.decisions.create()` returns calibrated probabilities, **keep business policy in code**, not in prompts. That way you can unit-test every threshold with Vitest and trace exactly why a request took a specific branch.

Here is the pattern from `rule-engine.ts` in Gemini Decisions Studio:

```typescript
type DecisionAnswer =
  | { type: "noul"; noul: number; confidence: number }
  | {
      type: "choice";
      choice: string;
      probabilities: Record<string, number>;
      confidence: number;
    }
  | {
      type: "score";
      score: number;
      probabilities: Record<string, number>;
      confidence: number;
    };

export function routeSupportTicket(answers: Record<string, DecisionAnswer>): {
  action: string;
  reason: string;
} {
  const churn = answers.churn_risk;
  const defect = answers.is_defect;
  const nextAction = answers.next_action;

  // 1. Guardrail first: escalate high churn risk regardless of defect score
  if (churn?.type === "score" && churn.score >= 2.2) {
    return {
      action: "human_escalation",
      reason: `High churn risk (score=${churn.score.toFixed(2)}, confidence=${churn.confidence.toFixed(2)})`,
    };
  }

  // 2. Auto-resolve only when both defect probability and action confidence are high
  if (
    defect?.type === "noul" &&
    defect.noul >= 0.85 &&
    defect.confidence >= 0.75 &&
    nextAction?.type === "choice" &&
    nextAction.confidence >= 0.75
  ) {
    return {
      action: nextAction.choice,
      reason: `Auto-routed via confident defect check (${defect.noul.toFixed(2)})`,
    };
  }

  // 3. Safe default for borderline or low-confidence cases
  return {
    action: "human_escalation",
    reason: "Fallback guardrail: confidence below auto-resolution threshold",
  };
}
```

Why this works so well in production:

- **Auditable traces:** You know the exact numerical rule (`churn_risk.score >= 2.2`) that triggered `human_escalation`.
- **Confidence gating:** Low-confidence edge cases automatically fall through to `human_escalation` instead of hallucinating a refund.
- **Instant threshold tuning:** Changing `0.85` to `0.90` doesn't require re-prompting or re-deploying model weights—just a config change and a fast unit test.

---

## Upgrading from `gemini-decision-1` to `gemini-decision-2`

If you are migrating an existing app from `gemini-decision-1` to `gemini-decision-2`, keep three calibration changes in mind before swapping the model string:

1. **`noul` bounds widened:** `gemini-decision-1` bounded `noul` to `[0.01, 0.99]`, whereas `gemini-decision-2` spans the full `[0, 1]` range (e.g., `0.004` or `0.997`). Avoid asserting `[0.01, 0.99]` in validation logic.
2. **`score` `confidence` semantics changed:** `gemini-decision-2` measures clustering around the expected `score` rather than `max(probabilities)`—recalibrate any `score` confidence thresholds on your eval set.
3. **`ultra_high` media resolution:** `resolution: "ultra_high"` is image-only (`low`, `medium`, `high` work for both images and video).

---

## Wrapping Up

If your backend uses an LLM solely to decide *which branch to take*, the Gemini Decisions API removes output-token overhead, eliminates fragile JSON text parsing, and gives you calibrated probabilities plus `confidence` out of the box.

You can explore the full Next.js workbench—including **multimodal inputs (images, PDFs, audio, video)**, an **offline Simulator Mode**, and a **TypeScript / Python / cURL code exporter**—in my open-source repo: **[manthanank/gemini-decisions-studio](https://github.com/manthanank/gemini-decisions-studio)**.

How are you handling AI-to-code routing in your apps today?
