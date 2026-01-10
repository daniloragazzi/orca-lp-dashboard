import express from "express";
import cors from "cors";

const app = express();
app.use(cors());
app.use(express.json({ limit: "2mb" }));

const SOLANA_RPC = process.env.SOLANA_RPC ?? "https://api.mainnet-beta.solana.com";

// ===== Config =====
const MAX_CONCURRENCY = 1;          // 1 = serializa (melhor p/ evitar 429)
const MIN_DELAY_MS = 250;           // espaçamento entre calls
const MAX_RETRIES = 5;              // retries em 429
const BASE_BACKOFF_MS = 400;        // backoff inicial
const CACHE_TTL_MS = 10_000;        // cache curto (10s) já ajuda MUITO

// ===== Fila simples =====
let active = 0;
const queue = [];

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function runQueued(fn) {
  if (active >= MAX_CONCURRENCY) {
    await new Promise((resolve, reject) => queue.push({ resolve, reject }));
  }
  active++;
  try {
    const out = await fn();
    return out;
  } finally {
    active--;
    const next = queue.shift();
    if (next) next.resolve();
  }
}

// ===== Cache simples em memória =====
const cache = new Map(); // key -> { ts, status, bodyText }

function getCache(key) {
  const hit = cache.get(key);
  if (!hit) return null;
  if (Date.now() - hit.ts > CACHE_TTL_MS) {
    cache.delete(key);
    return null;
  }
  return hit;
}

function setCache(key, status, bodyText) {
  cache.set(key, { ts: Date.now(), status, bodyText });
}

async function fetchWithRetry(body) {
  let attempt = 0;

  while (true) {
    const res = await fetch(SOLANA_RPC, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });

    const text = await res.text();

    if (res.status !== 429) {
      return { status: res.status, text };
    }

    // 429: retry com backoff
    if (attempt >= MAX_RETRIES) {
      return { status: res.status, text };
    }

    const backoff = BASE_BACKOFF_MS * Math.pow(2, attempt);
    attempt++;
    await sleep(backoff);
  }
}

app.post("/rpc", async (req, res) => {
  // chave de cache: body completo (método+params)
  const cacheKey = JSON.stringify(req.body);

  const cached = getCache(cacheKey);
  if (cached) {
    res.status(cached.status).type("application/json").send(cached.bodyText);
    return;
  }

  try {
    const result = await runQueued(async () => {
      // espaça requests (anti-burst)
      await sleep(MIN_DELAY_MS);

      const { status, text } = await fetchWithRetry(req.body);
      setCache(cacheKey, status, text);
      return { status, text };
    });

    res.status(result.status).type("application/json").send(result.text);
  } catch (err) {
    res.status(500).json({ error: String(err) });
  }
});

app.listen(8787, () => {
  console.log("RPC proxy on http://localhost:8787/rpc");
  console.log("Upstream RPC:", SOLANA_RPC);
});
