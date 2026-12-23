---
author: Manthan Ankolekar
pubDatetime: 2026-12-23T10:10:00Z
modDatetime: 2026-12-23T10:10:00Z
title: Building a RAG Document Assistant with Next.js 15, TypeScript, and pgvector
postSlug: building-a-rag-document-assistant-with-nextjs-15-typescript-and-pgvector
featured: false
draft: false
tags:
  - Next.js
  - TypeScript
  - PostgreSQL
  - AI
ogImage: ""
description: "Architect an enterprise RAG pipeline using Next.js 15 App Router, PostgreSQL pgvector HNSW indexes, verifiable source citations, and graceful offline fallbacks."
canonicalURL: https://dev.to/manthanank/building-a-rag-document-assistant-with-nextjs-15-typescript-and-pgvector-2m4n
---

Most Retrieval-Augmented Generation (RAG) demos stop at "upload a text file and stuff it into a prompt." Once you move toward a real document assistant, three practical requirements show up immediately:

1. **Fast vector retrieval without managing a separate vector database** alongside your relational data.
2. **Verifiable source citations** showing the exact document title, page number, chunk index, and similarity score—not vague answers.
3. **Zero-config local fallbacks & token budgets** so the app runs cleanly in CI or demo environments while guarding API spend in production.

In this guide—walking through the architecture of **[DocuMind AI (`ai-document-assistant`)](https://github.com/manthanank/ai-document-assistant)**—we will build a RAG pipeline using **Next.js 15 (App Router)**, **TypeScript**, and **PostgreSQL with `pgvector`**.

---

## Architecture Overview

Rather than splitting metadata in Postgres and vectors in a second service, we store documents, chunks, embeddings, and monthly token quotas inside a single PostgreSQL database:

- **`db/schema.sql`**: Defines `documents`, `document_chunks` (`VECTOR(1536)`), an **HNSW** cosine index, `usage_quotas`, and a `match_document_chunks()` SQL function.
- **`lib/db.ts`**: Shares a serverless-safe `pg.Pool` via `globalThis` and wraps embedding generation + grounded chat completions.
- **`app/api/chat/route.ts`**: Runs `pgvector` similarity search when configured, falls back cleanly to in-memory chunk scoring (`lib/rag-engine.ts`) when offline, and returns structured `citations` plus `tokensUsed`.

---

## Step 1: Design the `pgvector` Schema with an HNSW Index

For sub-50ms nearest-neighbor retrieval without full table scans, add an **HNSW (Hierarchical Navigable Small World)** index using `vector_cosine_ops`. Unlike `IVFFlat`, HNSW does not require a pre-populated training step before indexing rows.

Here is the core schema from `db/schema.sql`:

```sql
CREATE EXTENSION IF NOT EXISTS vector;
CREATE EXTENSION IF NOT EXISTS "uuid-ossp";

CREATE TABLE IF NOT EXISTS public.documents (
  id UUID DEFAULT uuid_generate_v4() PRIMARY KEY,
  title TEXT NOT NULL,
  file_name TEXT NOT NULL,
  file_size INT NOT NULL,
  token_count INT DEFAULT 0,
  uploaded_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS public.document_chunks (
  id UUID DEFAULT uuid_generate_v4() PRIMARY KEY,
  document_id UUID REFERENCES public.documents(id) ON DELETE CASCADE NOT NULL,
  chunk_index INT NOT NULL,
  content TEXT NOT NULL,
  page_number INT DEFAULT 1,
  token_length INT NOT NULL,
  embedding VECTOR(1536),
  created_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_document_chunks_embedding
ON public.document_chunks
USING hnsw (embedding vector_cosine_ops)
WITH (m = 16, ef_construction = 64);

CREATE TABLE IF NOT EXISTS public.usage_quotas (
  user_id UUID PRIMARY KEY,
  monthly_budget_tokens INT DEFAULT 100000,
  tokens_consumed INT DEFAULT 0,
  last_query_at TIMESTAMPTZ DEFAULT NOW()
);
```

Next, encapsulate cosine similarity filtering (`1 - (dc.embedding <=> query_embedding)`) inside a reusable PostgreSQL function so your Next.js route stays clean:

```sql
CREATE OR REPLACE FUNCTION match_document_chunks(
  query_embedding VECTOR(1536),
  match_threshold FLOAT,
  match_count INT,
  target_document_id UUID DEFAULT NULL
)
RETURNS TABLE (
  id UUID,
  document_id UUID,
  chunk_index INT,
  content TEXT,
  page_number INT,
  similarity FLOAT
)
LANGUAGE plpgsql
AS $$
BEGIN
  RETURN QUERY
  SELECT
    dc.id,
    dc.document_id,
    dc.chunk_index,
    dc.content,
    dc.page_number,
    1 - (dc.embedding <=> query_embedding) AS similarity
  FROM public.document_chunks dc
  WHERE (target_document_id IS NULL OR dc.document_id = target_document_id)
    AND 1 - (dc.embedding <=> query_embedding) > match_threshold
  ORDER BY dc.embedding <=> query_embedding
  LIMIT match_count;
END;
$$;
```

---

## Step 2: Serverless-Safe `pg` Pool & Grounded Prompting (`lib/db.ts`)

In Next.js App Router development (HMR) and serverless deployments, creating a new `Pool` per request quickly exhausts database connections. Cache the pool on `globalThis`:

```typescript
import { Pool } from "pg";

const globalForPg = globalThis as unknown as {
  pgPool: Pool | undefined;
};

export const isDatabaseConfigured = (): boolean =>
  Boolean(process.env.DATABASE_URL?.trim());

export function getPool(): Pool | null {
  if (!isDatabaseConfigured()) return null;
  if (!globalForPg.pgPool) {
    globalForPg.pgPool = new Pool({
      connectionString: process.env.DATABASE_URL,
      max: 10,
    });
  }
  return globalForPg.pgPool;
}
```

When generating the final answer, label every retrieved chunk with its document title, page number, and chunk index, and keep `temperature` low (`0.2`) so the model stays strictly grounded in your retrieved excerpts:

```typescript
const contextText = contexts
  .map(
    (c, i) =>
      `[Source ${i + 1}: ${c.title}, Page ${c.pageNumber}, Chunk ${c.chunkIndex}]\n${c.content}`
  )
  .join("\n\n");
```

---

## Step 3: Query `pgvector` and Return Verifiable Citations (`app/api/chat/route.ts`)

Inside `POST /api/chat`, convert the query embedding array into a `vector` literal (`[${queryEmbedding.join(",")}]`), join `match_document_chunks` against `public.documents` to fetch titles, and return both the generated answer and structured citation metadata:

```typescript
import { NextResponse } from "next/server";
import {
  createOpenAiEmbedding,
  generateOpenAiRagAnswer,
  getPool,
  isDatabaseConfigured,
  isOpenAiConfigured,
} from "@/lib/db";
import { generateRagResponse, searchSimilarChunks } from "@/lib/rag-engine";

export async function POST(request: Request) {
  try {
    const { query, documents } = await request.json();
    if (!query) {
      return NextResponse.json({ error: "Query is required" }, { status: 400 });
    }

    if (isOpenAiConfigured()) {
      let matchedContexts = [];

      if (isDatabaseConfigured()) {
        const pool = getPool();
        const queryEmbedding = pool ? await createOpenAiEmbedding(query) : null;

        if (pool && queryEmbedding) {
          const vecLiteral = `[${queryEmbedding.join(",")}]`;
          const res = await pool.query(
            `SELECT d.title, m.page_number, m.chunk_index, m.content, m.similarity
             FROM match_document_chunks($1::vector, 0.25, 3) m
             JOIN public.documents d ON d.id = m.document_id`,
            [vecLiteral]
          );

          matchedContexts = res.rows.map((r) => ({
            title: r.title,
            pageNumber: r.page_number,
            chunkIndex: r.chunk_index,
            content: r.content,
            similarity: Number(r.similarity),
          }));
        }
      }

      // Fallback to in-memory chunk scoring if DB has no matches or isn't connected
      if (
        matchedContexts.length === 0 &&
        Array.isArray(documents) &&
        documents.length > 0
      ) {
        matchedContexts = searchSimilarChunks(query, documents, 3).map(
          ({ chunk, doc, similarity }) => ({
            title: doc.title,
            pageNumber: chunk.pageNumber,
            chunkIndex: chunk.chunkIndex,
            content: chunk.content,
            similarity,
          })
        );
      }

      const aiResult = await generateOpenAiRagAnswer(query, matchedContexts);
      if (aiResult) {
        const citations = matchedContexts.map((c) => ({
          documentTitle: c.title,
          pageNumber: c.pageNumber,
          chunkIndex: c.chunkIndex,
          snippet: `${c.content.slice(0, 160)}...`,
          similarity: Number(c.similarity.toFixed(2)),
        }));

        return NextResponse.json({
          answer: aiResult.answer,
          citations,
          tokensUsed: aiResult.tokensUsed,
          timestamp: new Date().toISOString(),
        });
      }
    }

    // Zero-config simulator fallback when API keys are omitted
    const { answer, citations, tokensUsed } = generateRagResponse(
      query,
      documents || []
    );
    return NextResponse.json({
      answer,
      citations,
      tokensUsed,
      timestamp: new Date().toISOString(),
    });
  } catch {
    return NextResponse.json(
      { error: "Failed to generate document response" },
      { status: 500 }
    );
  }
}
```

### Why This Layered Fallback Matters

1. **Production mode (`DATABASE_URL` + `OPENAI_API_KEY`):** Uses 1536-dimensional embeddings + `pgvector` HNSW cosine search in PostgreSQL.
2. **No-DB mode:** Uses `searchSimilarChunks()` over client-supplied chunks while still calling the LLM for synthesis.
3. **Zero-config demo/CI mode:** Runs `generateRagResponse()` offline so UI tests, Vitest suites, and live previews work immediately without secrets.

---

## Step 4: Surface Citations & Token Quotas in the UI

Because `/api/chat` returns `citations` and `tokensUsed` on every turn, the UI can render:

- **Clickable citation pills** (`documentTitle`, `pageNumber`, `similarity`) backed by a `CitationDetailModal` showing the exact retrieved chunk text.
- **A `ChunkInspectorModal`** to debug how documents were split (`250`, `500`, or `1000` characters) during ingestion.
- **A `TokenQuotaMeter`** comparing `tokensUsed` against the monthly allowance in `usage_quotas`.

---

## Production Checklist Before You Deploy

- **Tune `match_threshold`:** Start around `0.25–0.35` for `1 - cosine_distance` and adjust based on your real PDF chunk lengths.
- **Use `ON DELETE CASCADE`:** Deleting a row from `documents` automatically cleans up all orphaned vectors in `document_chunks`.
- **Keep relational & vector data together:** Filtering by `target_document_id`, tenant ID, or access permissions inside SQL prevents unauthorized chunks from ever reaching the prompt.

---

## Wrapping Up

Pairing **Next.js 15 Route Handlers** with **PostgreSQL + `pgvector`** gives you ACID transactions, relational joins, and fast HNSW vector search without adding another database to operate.

You can check out the full source code—including the Chunk Inspector, Citation Modal, and Vitest API tests—on GitHub at **[manthanank/ai-document-assistant](https://github.com/manthanank/ai-document-assistant)** or try the **[live demo](https://ai-document-assistant-app-a1nx.netlify.app)**.

How are you storing and citing retrieved chunks in your RAG apps?
