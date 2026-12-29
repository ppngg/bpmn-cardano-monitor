import type { Action, UTxO } from "@meshsdk/common";

/**
 * Koios base URL. `VITE_KOIOS_URL` overrides it. In `npm run dev` requests go through the Vite
 * proxy at /koios (see vite.config.ts), because public Koios answers some browser requests
 * (e.g. tx_info) without CORS headers, which the browser then blocks as "Failed to fetch".
 */
export const DEFAULT_KOIOS_URL: string = import.meta.env?.VITE_KOIOS_URL
  ?? (import.meta.env?.DEV ? "/koios/api/v1" : "https://preview.koios.rest/api/v1");

interface KoiosAsset {
  policy_id: string;
  asset_name: string;
  quantity: string | number;
}

interface KoiosUtxo {
  tx_hash: string;
  tx_index: number;
  value: string | number;
  asset_list?: KoiosAsset[];
  datum_hash?: string | null;
  inline_datum?: { bytes?: string } | null;
  reference_script?: { hash?: string } | null;
}

interface KoiosAddressInfo {
  utxo_set?: KoiosUtxo[];
}

interface KoiosEvaluation {
  validator?: { index: number; purpose: string };
  budget?: { memory: number; cpu: number };
}

/** One entry of Ogmios v6 `evaluateTransaction` `additionalUtxo`. */
export interface OgmiosUtxo {
  transaction: { id: string };
  index: number;
  address: string;
  value: Record<string, Record<string, number>>;
  datumHash?: string;
  datum?: string;
}

const RETRY_STATUSES = new Set([429, 500, 502, 503, 504]);

/**
 * `fetch` with retries for what public Koios does under load: rate limiting (429), gateway
 * errors, and dropped connections. A 429 without CORS headers reaches the browser as
 * "Failed to fetch", so network errors are retried too. Backoff: 1 s, 2 s, 4 s.
 */
export async function koiosFetch(url: string, init: RequestInit = {}, attempts = 4, baseDelayMs = 1_000): Promise<Response> {
  let lastError: unknown;
  for (let attempt = 0; attempt < attempts; attempt++) {
    if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, baseDelayMs * 2 ** (attempt - 1)));
    try {
      const response = await fetch(url, init);
      if (!RETRY_STATUSES.has(response.status) || attempt === attempts - 1) return response;
      lastError = new Error(`HTTP ${response.status}`);
    } catch (error) {
      lastError = error;
    }
  }
  const reason = lastError instanceof Error ? lastError.message : String(lastError);
  let host = url;
  try { host = new URL(url, globalThis.location?.href ?? "http://localhost").host; } catch { /* keep url */ }
  throw new Error(`Koios at ${host} could not be reached after ${attempts} attempts (${reason}). Check your connection, and that no ad blocker or browser shield is blocking koios.rest.`);
}

function errorText(value: unknown): string {
  if (typeof value === "string") return value;
  try { return JSON.stringify(value); } catch { return "Unknown Koios error"; }
}

export function koiosUtxoToMesh(utxo: KoiosUtxo, address: string): UTxO {
  return {
    input: { txHash: utxo.tx_hash, outputIndex: utxo.tx_index },
    output: {
      address,
      amount: [
        { unit: "lovelace", quantity: String(utxo.value) },
        ...(utxo.asset_list ?? []).map((asset) => ({
          unit: `${asset.policy_id}${asset.asset_name}`,
          quantity: String(asset.quantity),
        })),
      ],
      dataHash: utxo.datum_hash ?? undefined,
      plutusData: utxo.inline_datum?.bytes ?? undefined,
      scriptHash: utxo.reference_script?.hash ?? undefined,
    },
  };
}

/** One row of Koios `asset_txs` (every transaction that touched an asset). */
export interface KoiosAssetTx {
  tx_hash: string;
  epoch_no?: number;
  block_height?: number | null;
  block_time?: number;
}

/** Output shape of Koios `tx_info`; only the fields the history rebuild reads. */
export interface KoiosTxOutput {
  payment_addr?: { bech32?: string; cred?: string };
  tx_hash: string;
  tx_index: number;
  value: string | number;
  asset_list?: KoiosAsset[];
  datum_hash?: string | null;
  inline_datum?: { bytes?: string } | null;
  reference_script?: { hash?: string } | null;
}

export interface KoiosTxInfo {
  tx_hash: string;
  block_height?: number | null;
  block_time?: number;
  tx_timestamp?: number;
  inputs?: KoiosTxOutput[];
  outputs?: KoiosTxOutput[];
}

export function koiosTxOutputToMesh(output: KoiosTxOutput): UTxO {
  return koiosUtxoToMesh(output, output.payment_addr?.bech32 ?? "");
}

/**
 * Converts a Mesh UTxO to the Ogmios v6 UTxO shape used by Koios `/ogmios`.
 * Asset units are `policyId (56 hex) + assetName (hex)`; Ogmios keys assets by policy, then name.
 * Reference scripts are not forwarded: the builder only hands remote evaluators UTxOs given via
 * `inputForEvaluation`/`chainTx`, and this application never places scripts in those.
 */
export function meshUtxoToOgmios(utxo: UTxO): OgmiosUtxo {
  const value: OgmiosUtxo["value"] = {};
  for (const { unit, quantity } of utxo.output.amount) {
    if (unit === "lovelace") {
      value.ada = { lovelace: Number(quantity) };
      continue;
    }
    const policyId = unit.slice(0, 56);
    const assetName = unit.slice(56);
    value[policyId] = { ...value[policyId], [assetName]: Number(quantity) };
  }
  if (!value.ada) value.ada = { lovelace: 0 };
  const mapped: OgmiosUtxo = {
    transaction: { id: utxo.input.txHash },
    index: utxo.input.outputIndex,
    address: utxo.output.address,
    value,
  };
  if (utxo.output.plutusData) mapped.datum = utxo.output.plutusData;
  else if (utxo.output.dataHash) mapped.datumHash = utxo.output.dataHash;
  return mapped;
}

export class BrowserKoiosClient {
  readonly network = "preview";

  constructor(private readonly baseUrl = DEFAULT_KOIOS_URL) {}

  private async post<T>(path: string, body: unknown): Promise<T> {
    const response = await koiosFetch(`${this.baseUrl}/${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify(body),
    });
    const result: unknown = await response.json().catch(() => null);
    if (!response.ok) throw new Error(`Koios ${path} failed (${response.status}): ${errorText(result)}`);
    return result as T;
  }

  async fetchAddressUTxOs(address: string, asset?: string): Promise<UTxO[]> {
    const data = await this.post<KoiosAddressInfo[]>("address_info", { _addresses: [address] });
    const utxos = data.flatMap((entry) => entry.utxo_set ?? []).map((utxo) => koiosUtxoToMesh(utxo, address));
    return asset ? utxos.filter((utxo) => utxo.output.amount.some((amount) => amount.unit === asset)) : utxos;
  }

  private async get<T>(path: string, query: Record<string, string>): Promise<T> {
    const response = await koiosFetch(`${this.baseUrl}/${path}?${new URLSearchParams(query)}`, {
      headers: { Accept: "application/json" },
    });
    const result: unknown = await response.json().catch(() => null);
    if (!response.ok) throw new Error(`Koios ${path} failed (${response.status}): ${errorText(result)}`);
    return result as T;
  }

  /** Every transaction that minted, moved or spent the given asset. */
  async fetchAssetTxs(policyId: string, assetNameHex: string): Promise<KoiosAssetTx[]> {
    return this.get<KoiosAssetTx[]>("asset_txs", {
      _asset_policy: policyId,
      _asset_name: assetNameHex,
      _history: "true",
    });
  }

  /** Full transaction bodies, with inputs and inline datums, in batches Koios accepts. */
  async fetchTxInfo(txHashes: string[], batchSize = 50): Promise<KoiosTxInfo[]> {
    const results: KoiosTxInfo[] = [];
    for (let offset = 0; offset < txHashes.length; offset += batchSize) {
      results.push(...await this.post<KoiosTxInfo[]>("tx_info", {
        _tx_hashes: txHashes.slice(offset, offset + batchSize),
        _inputs: true,
        _metadata: false,
        _assets: true,
        _withdrawals: false,
        _certs: false,
        // Koios returns an inline datum's CBOR bytes only with _scripts and _bytecode; history needs them.
        _scripts: true,
        _bytecode: true,
      }));
    }
    const found = new Set(results.map((tx) => tx.tx_hash));
    const missing = txHashes.filter((hash) => !found.has(hash));
    return missing.length ? [...results, ...await this.txInfoFromOutputs(missing)] : results;
  }

  /**
   * The same rows from `tx_utxos` (inputs and outputs) and `utxo_info` (datums and block). Since
   * Preview entered the Dijkstra era (2026-12-28), Koios `tx_info` returns no row for newer
   * transactions, while these two endpoints do. Transactions Koios does not know stay left out.
   */
  private async txInfoFromOutputs(txHashes: string[], batchSize = 40): Promise<KoiosTxInfo[]> {
    const txs: KoiosTxInfo[] = [];
    for (let offset = 0; offset < txHashes.length; offset += batchSize) {
      txs.push(...await this.post<KoiosTxInfo[]>("tx_utxos", { _tx_hashes: txHashes.slice(offset, offset + batchSize) }));
    }
    const refs = txs.flatMap((tx) => (tx.outputs ?? []).map((output) => `${tx.tx_hash}#${output.tx_index}`));
    const details = new Map<string, KoiosTxOutput & { block_height?: number; block_time?: number }>();
    for (let offset = 0; offset < refs.length; offset += batchSize) {
      const rows = await this.post<Array<KoiosTxOutput & { block_height?: number; block_time?: number }>>(
        "utxo_info", { _utxo_refs: refs.slice(offset, offset + batchSize), _extended: true });
      for (const row of rows) details.set(`${row.tx_hash}#${row.tx_index}`, row);
    }
    return txs.map((tx) => {
      const outputs = (tx.outputs ?? []).map((output) => {
        const detail = details.get(`${tx.tx_hash}#${output.tx_index}`);
        return { ...output, datum_hash: detail?.datum_hash, inline_datum: detail?.inline_datum, reference_script: detail?.reference_script };
      });
      const block = (tx.outputs ?? []).map((output) => details.get(`${tx.tx_hash}#${output.tx_index}`)).find((detail) => detail?.block_height != null);
      return { tx_hash: tx.tx_hash, block_height: block?.block_height ?? null, block_time: block?.block_time, inputs: tx.inputs, outputs };
    });
  }

  async evaluateTx(
    tx: string,
    additionalUtxos: UTxO[] = [],
    additionalTxs: string[] = [],
  ): Promise<Omit<Action, "data">[]> {
    if (additionalTxs.length) {
      throw new Error("BrowserKoiosClient cannot evaluate against unsubmitted chained transactions; pass their outputs as additionalUtxos.");
    }
    const seen = new Set<string>();
    const additionalUtxo = additionalUtxos
      .filter((utxo) => {
        const key = `${utxo.input.txHash}#${utxo.input.outputIndex}`;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      })
      .map(meshUtxoToOgmios);
    const response = await this.post<{ result?: KoiosEvaluation[]; error?: unknown }>("ogmios", {
      jsonrpc: "2.0",
      method: "evaluateTransaction",
      params: { transaction: { cbor: tx }, additionalUtxo },
    });
    if (response.error) throw new Error(`Koios evaluation failed: ${errorText(response.error)}`);
    return (response.result ?? []).map((item) => {
      if (!item.validator || !item.budget) throw new Error("Koios returned an invalid evaluation result.");
      return {
        index: item.validator.index,
        tag: (item.validator.purpose.toUpperCase() === "PUBLISH"
          ? "CERT"
          : item.validator.purpose.toUpperCase()) as Omit<Action, "data">["tag"],
        budget: { mem: item.budget.memory, steps: item.budget.cpu },
      };
    });
  }

  /**
   * Submits a signed transaction through Koios (/submittx). Used by the wrong-wallet negative test,
   * because Koios passes the node's ledger error back verbatim; normal steps submit via the wallet.
   */
  async submitTx(tx: string): Promise<string> {
    const bytes = new Uint8Array(tx.match(/../g)!.map((pair) => parseInt(pair, 16)));
    const response = await fetch(`${this.baseUrl}/submittx`, { method: "POST", headers: { "Content-Type": "application/cbor" }, body: bytes });
    const text = await response.text();
    if (!response.ok) throw new Error(`The Preview node rejected the transaction (${response.status}): ${text}`);
    return text.replace(/"/g, "").trim();
  }

  async waitForConfirmation(txHash: string, timeoutMs = 180_000, pollMs = 3_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      // A failed poll (rate limit, dropped connection) is not a failed transaction: keep polling.
      const rows = await this.post<Array<{ tx_hash?: string; num_confirmations?: number | null }>>("tx_status", { _tx_hashes: [txHash] }).catch(() => []);
      if (rows.some((row) => row.tx_hash === txHash && row.num_confirmations != null)) return;
      await new Promise((resolve) => setTimeout(resolve, pollMs));
    }
    throw new Error(`Transaction ${txHash} was not confirmed within ${Math.round(timeoutMs / 1000)} seconds.`);
  }
}
