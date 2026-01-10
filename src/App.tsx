import { useMemo, useState } from "react";
import { address, createSolanaRpc } from "@solana/kit";
import { fetchPositionsForOwner, setWhirlpoolsConfig } from "@orca-so/whirlpools";
import { fetchWhirlpool } from "@orca-so/whirlpools-client";
import { sqrtPriceToPrice, tickIndexToPrice } from "@orca-so/whirlpools-core";

type Chain = "solana" | "eclipse";
type Network = "mainnet" | "testnet";

// ===== RPCs =====
// Solana via Proxy local (backend B)
const SOLANA_RPC_PROXY = "http://localhost:8787/rpc";

// Eclipse: RPC público oficial (rate-limited)
const ECLIPSE_RPC: Record<Network, string> = {
  mainnet: "https://mainnetbeta-rpc.eclipse.xyz",
  testnet: "https://testnet.dev2.eclipsenetwork.xyz",
};

function safeStringify(obj: any) {
  return JSON.stringify(
    obj,
    (_key, value) => (typeof value === "bigint" ? value.toString() : value),
    2
  );
}

function shortAddr(s: string) {
  const t = (s ?? "").trim();
  if (t.length <= 10) return t;
  return `${t.slice(0, 4)}…${t.slice(-4)}`;
}

async function rpcCall(rpcUrl: string, body: any) {
  const res = await fetch(rpcUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });

  // Proxy pode devolver texto; vamos tratar como JSON
  const text = await res.text();
  let json: any;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error(`RPC retornou não-JSON (status ${res.status}): ${text.slice(0, 200)}`);
  }

  if (json?.error) throw new Error(json.error.message || "RPC error");
  return json.result;
}

// Lê decimals do Mint via getAccountInfo(jsonParsed)
async function getMintDecimals(rpcUrl: string, mint: string): Promise<number> {
  const result = await rpcCall(rpcUrl, {
    jsonrpc: "2.0",
    id: 1,
    method: "getAccountInfo",
    params: [mint, { encoding: "jsonParsed" }],
  });

  const decimals = result?.value?.data?.parsed?.info?.decimals;
  if (typeof decimals !== "number") {
    throw new Error(`Não consegui ler decimals do mint ${mint}`);
  }
  return decimals;
}

export default function App() {
  const [chain, setChain] = useState<Chain>("solana");
  const [network, setNetwork] = useState<Network>("mainnet");
  const [ownerStr, setOwnerStr] = useState<string>("");

  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string>("");

  const [positionsRaw, setPositionsRaw] = useState<any[]>([]);
  const [positionCards, setPositionCards] = useState<any[]>([]);

  const rpcUrl = useMemo(() => {
    if (chain === "solana") return SOLANA_RPC_PROXY;
    return ECLIPSE_RPC[network];
  }, [chain, network]);

  const rpc = useMemo(() => {
    return createSolanaRpc(rpcUrl as any);
  }, [rpcUrl]);

  async function onFetchPositions() {
    setError("");
    setPositionsRaw([]);
    setPositionCards([]);

    const ownerInput = ownerStr.trim();
    if (!ownerInput) {
      setError("Informe um endereço de carteira.");
      return;
    }

    setLoading(true);
    try {
      // 1) Config Orca conforme chain/rede
      const whirlpoolsEnv =
        chain === "solana"
          ? network === "testnet"
            ? "solanaDevnet"
            : "solanaMainnet"
          : network === "testnet"
            ? "eclipseTestnet"
            : "eclipseMainnet";

      await setWhirlpoolsConfig(whirlpoolsEnv);

      // 2) Buscar posições por owner
      const owner = address(ownerInput);
      const pos = await fetchPositionsForOwner(rpc as any, owner);
      const posArr = (pos as any[]) ?? [];

      setPositionsRaw(posArr);

      if (posArr.length === 0) return;

      // 3) Hidratação: buscar whirlpool data + decimals e calcular preços/range
      const mintDecimalsCache: Record<string, number> = {};
      const whirlpoolCache: Record<string, any> = {};

      // whirlpools únicos
      const whirlpoolAddrs = Array.from(new Set(posArr.map((p) => p.data.whirlpool as string)));

      // buscar cada whirlpool com whirlpools-client (fetchWhirlpool)
      // doc: fetchWhirlpool(rpc, address) :contentReference[oaicite:4]{index=4}
      for (const wpAddr of whirlpoolAddrs) {
        const wpAccount = await fetchWhirlpool(rpc as any, address(wpAddr));
        const wpData = wpAccount.data; // struct Whirlpool decodado
        whirlpoolCache[wpAddr] = wpData;

        const tokenMintA = wpData.tokenMintA as string;
        const tokenMintB = wpData.tokenMintB as string;

        if (mintDecimalsCache[tokenMintA] === undefined) {
          mintDecimalsCache[tokenMintA] = await getMintDecimals(rpcUrl, tokenMintA);
        }
        if (mintDecimalsCache[tokenMintB] === undefined) {
          mintDecimalsCache[tokenMintB] = await getMintDecimals(rpcUrl, tokenMintB);
        }
      }

      const cards = posArr.map((p) => {
        const wpAddr = p.data.whirlpool as string;
        const wpData = whirlpoolCache[wpAddr];

        const tokenMintA = wpData.tokenMintA as string;
        const tokenMintB = wpData.tokenMintB as string;

        const decimalsA = mintDecimalsCache[tokenMintA];
        const decimalsB = mintDecimalsCache[tokenMintB];

        const tickCurrentIndex = wpData.tickCurrentIndex as number;
        const sqrtPrice = wpData.sqrtPrice as bigint;

        const lowerTick = p.data.tickLowerIndex as number;
        const upperTick = p.data.tickUpperIndex as number;

        const inRange = tickCurrentIndex >= lowerTick && tickCurrentIndex < upperTick;

        const currentPrice = sqrtPriceToPrice(sqrtPrice, decimalsA, decimalsB);
        const lowerPrice = tickIndexToPrice(lowerTick, decimalsA, decimalsB);
        const upperPrice = tickIndexToPrice(upperTick, decimalsA, decimalsB);

        return {
          positionAddress: p.address,
          positionMint: p.data.positionMint,
          whirlpool: wpAddr,

          tokenMintA,
          tokenMintB,
          decimalsA,
          decimalsB,

          tickCurrentIndex,
          lowerTick,
          upperTick,
          inRange,

          currentPrice,
          lowerPrice,
          upperPrice,

          liquidity: p.data.liquidity,
          feeOwedA: p.data.feeOwedA,
          feeOwedB: p.data.feeOwedB,

          tokenProgram: p.tokenProgram,
          isPositionBundle: p.isPositionBundle,
        };
      });

      setPositionCards(cards);
    } catch (e: any) {
      setError(e?.message ?? String(e));
    } finally {
      setLoading(false);
    }
  }

  const canFetch = ownerStr.trim().length > 20 && !loading;

  return (
    <div style={{ maxWidth: 1100, margin: "28px auto", padding: 16, fontFamily: "system-ui" }}>
      <h2 style={{ margin: 0 }}>Orca Whirlpools — Dashboard de Posições</h2>
      <div style={{ opacity: 0.8, marginTop: 6 }}>
        Cole uma wallet e liste as posições. Mostramos tokens, range e status in-range.
      </div>

      <div style={{ display: "flex", gap: 12, flexWrap: "wrap", marginTop: 16 }}>
        <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
          <label style={{ fontSize: 12, opacity: 0.8 }}>Chain</label>
          <select
            value={chain}
            onChange={(e) => setChain(e.target.value as Chain)}
            style={{ padding: 10, borderRadius: 8, border: "1px solid #ccc" }}
          >
            <option value="solana">Solana</option>
            <option value="eclipse">Eclipse</option>
          </select>
        </div>

        <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
          <label style={{ fontSize: 12, opacity: 0.8 }}>Rede</label>
          <select
            value={network}
            onChange={(e) => setNetwork(e.target.value as Network)}
            style={{ padding: 10, borderRadius: 8, border: "1px solid #ccc" }}
          >
            <option value="mainnet">Mainnet</option>
            <option value="testnet">Testnet/Dev</option>
          </select>
        </div>

        <div style={{ flex: 1, minWidth: 340, display: "flex", flexDirection: "column", gap: 6 }}>
          <label style={{ fontSize: 12, opacity: 0.8 }}>Wallet address</label>
          <input
            value={ownerStr}
            onChange={(e) => setOwnerStr(e.target.value)}
            placeholder="Cole o endereço da carteira (base58)"
            style={{ padding: 10, borderRadius: 8, border: "1px solid #ccc" }}
          />
        </div>

        <div style={{ display: "flex", flexDirection: "column", justifyContent: "flex-end" }}>
          <button
            onClick={onFetchPositions}
            disabled={!canFetch}
            style={{
              padding: "10px 14px",
              borderRadius: 8,
              cursor: canFetch ? "pointer" : "not-allowed",
            }}
          >
            {loading ? "Buscando..." : "Buscar posições"}
          </button>
        </div>
      </div>

      <div style={{ marginTop: 10, fontSize: 12, opacity: 0.85 }}>
        <b>RPC:</b> {rpcUrl}
        {chain === "solana" && (
          <>
            {"  "}•{"  "}
            <span>Solana via proxy local (porta 8787)</span>
          </>
        )}
      </div>

      {error && (
        <div style={{ marginTop: 12, color: "crimson" }}>
          <b>Erro:</b> {error}
        </div>
      )}

      <div style={{ marginTop: 18 }}>
        <h3 style={{ marginBottom: 8 }}>
          Posições encontradas: <span>{positionCards.length}</span>
        </h3>

        {positionCards.length === 0 && !loading && (
          <div style={{ opacity: 0.8 }}>
            Nenhuma posição renderizada ainda. Se você sabe que tem, tente alternar chain/rede.
          </div>
        )}

        {positionCards.map((c, i) => (
          <div
            key={c.positionMint}
            style={{
              marginTop: 10,
              padding: 12,
              border: "1px solid #e5e5e5",
              borderRadius: 10,
            }}
          >
            <div style={{ display: "flex", justifyContent: "space-between", gap: 12 }}>
              <div>
                <div style={{ fontWeight: 700 }}>Posição #{i + 1}</div>
                <div style={{ fontSize: 12, opacity: 0.8 }}>
                  Pool: {shortAddr(c.whirlpool)} • Mint: {shortAddr(c.positionMint)}
                </div>
                <div style={{ fontSize: 12, opacity: 0.75 }}>
                  Token Program: {shortAddr(c.tokenProgram)} • Bundle: {String(c.isPositionBundle)}
                </div>
              </div>

              <div
                style={{
                  padding: "4px 10px",
                  borderRadius: 999,
                  border: "1px solid #ddd",
                  fontSize: 12,
                  fontWeight: 700,
                  height: "fit-content",
                }}
              >
                {c.inRange ? "IN RANGE ✅" : "OUT OF RANGE ⚠️"}
              </div>
            </div>

            <div style={{ marginTop: 10, display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10 }}>
              <div>
                <div style={{ fontSize: 12, opacity: 0.75 }}>Token A (mint)</div>
                <div style={{ fontFamily: "monospace" }}>{c.tokenMintA}</div>
              </div>
              <div>
                <div style={{ fontSize: 12, opacity: 0.75 }}>Token B (mint)</div>
                <div style={{ fontFamily: "monospace" }}>{c.tokenMintB}</div>
              </div>

              <div>
                <div style={{ fontSize: 12, opacity: 0.75 }}>Preço atual (B por A)</div>
                <div style={{ fontWeight: 700 }}>{Number(c.currentPrice).toPrecision(10)}</div>
              </div>

              <div>
                <div style={{ fontSize: 12, opacity: 0.75 }}>Range (B por A)</div>
                <div style={{ fontWeight: 700 }}>
                  {Number(c.lowerPrice).toPrecision(10)} → {Number(c.upperPrice).toPrecision(10)}
                </div>
              </div>

              <div>
                <div style={{ fontSize: 12, opacity: 0.75 }}>Ticks</div>
                <div style={{ fontFamily: "monospace" }}>
                  current {c.tickCurrentIndex} | [{c.lowerTick}, {c.upperTick})
                </div>
              </div>

              <div>
                <div style={{ fontSize: 12, opacity: 0.75 }}>Liquidity / Fees</div>
                <div style={{ fontFamily: "monospace" }}>
                  L: {String(c.liquidity)} | feeA: {String(c.feeOwedA)} | feeB: {String(c.feeOwedB)}
                </div>
              </div>
            </div>

            <details style={{ marginTop: 10 }}>
              <summary style={{ cursor: "pointer" }}>Ver JSON do card (hidratado)</summary>
              <pre style={{ marginTop: 10, overflowX: "auto", fontSize: 12 }}>{safeStringify(c)}</pre>
            </details>
          </div>
        ))}
      </div>

      <details style={{ marginTop: 18 }}>
        <summary style={{ cursor: "pointer" }}>Ver JSON bruto (positionsRaw)</summary>
        <pre style={{ marginTop: 10, overflowX: "auto", fontSize: 12 }}>
          {safeStringify(positionsRaw)}
        </pre>
      </details>
    </div>
  );
}
