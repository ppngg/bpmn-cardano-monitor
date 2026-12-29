import {
  castProtocol,
  DEFAULT_V1_COST_MODEL_LIST,
  DEFAULT_V2_COST_MODEL_LIST,
  type AccountInfo,
  type Action,
  type Asset,
  type AssetMetadata,
  type BlockInfo,
  type GovernanceProposalInfo,
  type IEvaluator,
  type IFetcher,
  type ISubmitter,
  type Protocol,
  type TransactionInfo,
  type UTxO,
} from "@meshsdk/common";
import type { KoiosAssetTx, KoiosTxInfo, KoiosTxOutput } from "./koios";

/**
 * Yaci DevKit: a private Cardano devnet on this PC (real cardano-node, ~1 s blocks).
 * Yaci Store (the devnet's indexer, Blockfrost-style API) answers on port 8080 and the DevKit
 * admin API (top-ups) on port 10000. In `npm run dev` both go through the Vite proxy
 * (/yaci and /yaci-admin in vite.config.ts) so the browser never needs CORS from them.
 */
const env = import.meta.env;
export const DEFAULT_YACI_STORE_URL: string = env?.VITE_YACI_STORE_URL
  ?? (env?.DEV ? "/yaci/api/v1" : "http://localhost:8080/api/v1");
export const DEFAULT_YACI_ADMIN_URL: string = env?.VITE_YACI_ADMIN_URL
  ?? (env?.DEV ? "/yaci-admin" : "http://localhost:10000");

/** One amount entry as Yaci Store returns it (`unit` = policy id + asset name hex, or "lovelace"). */
interface YaciAmount {
  unit: string;
  quantity: string | number;
}

/** A UTxO or transaction output in Yaci Store's Blockfrost-style shape. */
export interface YaciOutput {
  tx_hash?: string;
  output_index: number;
  address: string;
  amount: YaciAmount[];
  data_hash?: string | null;
  inline_datum?: string | null;
  reference_script_hash?: string | null;
}

/** Yaci Store `/txs/{hash}` (Yaci's own shape: inputs, outputs and required signers inline). */
export interface YaciTx {
  hash: string;
  block_height?: number | null;
  slot?: number;
  fees?: number | string;
  inputs?: YaciOutput[];
  outputs?: YaciOutput[];
  required_signers?: string[] | null;
  invalid?: boolean;
}

interface YaciParams {
  epoch?: number;
  min_fee_a: number;
  min_fee_b: number;
  max_block_size: number;
  max_tx_size: number;
  max_block_header_size: number;
  key_deposit: string | number;
  pool_deposit: string | number;
  decentralisation_param?: number | null;
  min_pool_cost: string | number;
  price_mem: number;
  price_step: number;
  max_tx_ex_mem: string | number;
  max_tx_ex_steps: string | number;
  max_block_ex_mem: string | number;
  max_block_ex_steps: string | number;
  max_val_size: string | number;
  collateral_percent: number;
  max_collateral_inputs: number;
  coins_per_utxo_size: string | number;
  min_fee_ref_script_cost_per_byte?: number | null;
  cost_models_raw?: Record<string, number[] | undefined> | null;
}

export function yaciParamsToProtocol(params: YaciParams): Protocol {
  return castProtocol({
    epoch: params.epoch ?? 0,
    minFeeA: params.min_fee_a,
    minFeeB: params.min_fee_b,
    maxBlockSize: params.max_block_size,
    maxTxSize: params.max_tx_size,
    maxBlockHeaderSize: params.max_block_header_size,
    keyDeposit: params.key_deposit,
    poolDeposit: params.pool_deposit,
    decentralisation: params.decentralisation_param ?? 0,
    minPoolCost: String(params.min_pool_cost),
    priceMem: params.price_mem,
    priceStep: params.price_step,
    maxTxExMem: String(params.max_tx_ex_mem),
    maxTxExSteps: String(params.max_tx_ex_steps),
    maxBlockExMem: String(params.max_block_ex_mem),
    maxBlockExSteps: String(params.max_block_ex_steps),
    maxValSize: Number(params.max_val_size),
    collateralPercent: params.collateral_percent,
    maxCollateralInputs: params.max_collateral_inputs,
    coinsPerUtxoSize: params.coins_per_utxo_size,
    minFeeRefScriptCostPerByte: params.min_fee_ref_script_cost_per_byte ?? undefined,
  });
}

/**
 * The devnet's cost models in Mesh's `[PlutusV1, PlutusV2, PlutusV3]` order. Newer DevKit
 * genesis files (cardano-node 11, protocol 11) list only the languages they configure, often
 * PlutusV3 alone; a missing version falls back to Mesh's default list. The validators here are
 * PlutusV3, and only the languages a transaction uses enter its script integrity hash.
 */
export function yaciCostModels(params: YaciParams): number[][] {
  const models = params.cost_models_raw ?? {};
  const v3 = models.PlutusV3;
  if (!Array.isArray(v3) || v3.length === 0) throw new Error("Yaci Store returned no cost models for PlutusV3.");
  const or = (model: unknown, fallback: number[]) => (Array.isArray(model) && model.length > 0 ? model as number[] : fallback);
  return [or(models.PlutusV1, DEFAULT_V1_COST_MODEL_LIST), or(models.PlutusV2, DEFAULT_V2_COST_MODEL_LIST), v3 as number[]];
}

export function yaciOutputToMesh(output: YaciOutput, txHash = output.tx_hash ?? ""): UTxO {
  return {
    input: { txHash, outputIndex: output.output_index },
    output: {
      address: output.address,
      amount: output.amount.map((item) => ({ unit: item.unit, quantity: String(item.quantity) })),
      dataHash: output.data_hash ?? undefined,
      plutusData: output.inline_datum ?? undefined,
      scriptHash: output.reference_script_hash ?? undefined,
    },
  };
}

/** Maps a Yaci output to the Koios `tx_info` output shape the history rebuild reads. */
export function yaciOutputToKoios(output: YaciOutput, txHash: string): KoiosTxOutput {
  return {
    payment_addr: { bech32: output.address },
    tx_hash: txHash,
    tx_index: output.output_index,
    value: String(output.amount.find((item) => item.unit === "lovelace")?.quantity ?? "0"),
    asset_list: output.amount.filter((item) => item.unit !== "lovelace").map((item) => ({
      policy_id: item.unit.slice(0, 56),
      asset_name: item.unit.slice(56),
      quantity: String(item.quantity),
    })),
    datum_hash: output.data_hash ?? null,
    inline_datum: output.inline_datum ? { bytes: output.inline_datum } : null,
    reference_script: output.reference_script_hash ? { hash: output.reference_script_hash } : null,
  };
}

function hexToBytes(hex: string): Uint8Array {
  const bytes = new Uint8Array(hex.length / 2);
  for (let index = 0; index < bytes.length; index++) bytes[index] = parseInt(hex.slice(index * 2, index * 2 + 2), 16);
  return bytes;
}

async function yaciFetch(url: string, init?: RequestInit): Promise<Response> {
  try {
    return await fetch(url, init);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`Yaci DevKit at ${url.split("/api/")[0] || url} could not be reached (${reason}). Is the devnet running with Yaci Store? In the Ubuntu (WSL) window: devkit.sh start, then create-node -o --start inside the DevKit shell.`);
  }
}

const REDEEMER_PURPOSES: Record<string, Action["tag"]> = {
  spend: "SPEND", mint: "MINT", certificate: "CERT", publish: "CERT", withdraw: "REWARD", reward: "REWARD",
  vote: "VOTE", propose: "PROPOSE",
};

/**
 * Reads the devnet through Yaci Store with the same methods the gateway uses on Koios
 * (`BrowserKoiosClient`), returning Koios-shaped rows so the history rebuild is shared.
 * Also the transaction builder's fetcher, evaluator and submitter, and the DevKit top-up.
 */
export class YaciDevkitClient implements IEvaluator {
  readonly network = "devkit";
  private params?: Promise<YaciParams>;
  private readonly blockTimes = new Map<number, number>();
  /** UTxOs the app already holds (wallet, collateral, state UTxO), by tx hash then output index. */
  private readonly known = new Map<string, Map<number, UTxO>>();

  constructor(
    private readonly baseUrl = DEFAULT_YACI_STORE_URL,
    private readonly adminUrl = DEFAULT_YACI_ADMIN_URL,
  ) {}

  private async getJson<T>(path: string, notFound?: T): Promise<T> {
    const response = await yaciFetch(`${this.baseUrl}/${path}`, { headers: { Accept: "application/json" } });
    if (response.status === 404 && notFound !== undefined) return notFound;
    const body: unknown = await response.json().catch(() => null);
    if (!response.ok) throw new Error(`Yaci Store ${path} failed (${response.status}): ${JSON.stringify(body)}`);
    return body as T;
  }

  /** Yaci Store takes `application/cbor`: raw bytes for submit, the hex string for evaluate. */
  private async postCbor(path: string, txHex: string, asHex = false): Promise<Response> {
    return yaciFetch(`${this.baseUrl}/${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/cbor", Accept: "application/json" },
      body: asHex ? txHex : hexToBytes(txHex) as BodyInit,
    });
  }

  // --- what the gateway reads (same signatures as BrowserKoiosClient) ---

  async fetchAddressUTxOs(address: string, asset?: string): Promise<UTxO[]> {
    const utxos: UTxO[] = [];
    for (let page = 1; ; page++) {
      const rows = await this.getJson<YaciOutput[]>(`addresses/${address}/utxos?count=100&page=${page}`, []);
      utxos.push(...rows.map((row) => yaciOutputToMesh(row)));
      if (rows.length < 100) break;
    }
    return asset ? utxos.filter((utxo) => utxo.output.amount.some((item) => item.unit === asset)) : utxos;
  }

  async fetchAssetTxs(policyId: string, assetNameHex: string): Promise<KoiosAssetTx[]> {
    const rows = await this.getJson<Array<{ tx_hash: string; block_height?: number; block_time?: number }>>(
      `assets/${policyId}${assetNameHex}/transactions?count=100`, []);
    // That list only has transactions with an output holding the token. Closing burns it, so the
    // burning transaction comes from the mint history. (Koios lists it with the others.)
    const minted = await this.getJson<Array<{ tx_hash: string; block_number?: number; block_time?: number; quantity: number | string }>>(
      `assets/${policyId}${assetNameHex}/history?count=100`, []);
    const burns = minted.filter((item) => Number(item.quantity) < 0 && !rows.some((row) => row.tx_hash === item.tx_hash))
      .map((item) => ({ tx_hash: item.tx_hash, block_height: item.block_number, block_time: item.block_time }));
    return [...rows, ...burns].map((row) => ({ tx_hash: row.tx_hash, block_height: row.block_height ?? null, block_time: row.block_time }));
  }

  private async blockTime(height: number): Promise<number | undefined> {
    if (!this.blockTimes.has(height)) {
      const block = await this.getJson<{ time?: number } | null>(`blocks/${height}`, null).catch(() => null);
      if (block?.time) this.blockTimes.set(height, block.time);
    }
    return this.blockTimes.get(height);
  }

  /** Raw Yaci transaction (with required signers), or null while it is not in a block. */
  async fetchTx(txHash: string): Promise<YaciTx | null> {
    return this.getJson<YaciTx | null>(`txs/${txHash}`, null);
  }

  /** Transactions in Koios `tx_info` shape (outputs with inline datums), for the history rebuild. */
  async fetchTxInfo(txHashes: string[]): Promise<KoiosTxInfo[]> {
    const txs = await Promise.all(txHashes.map((hash) => this.fetchTx(hash)));
    return Promise.all(txs.filter((tx): tx is YaciTx => Boolean(tx)).map(async (tx) => ({
      tx_hash: tx.hash,
      block_height: tx.block_height ?? null,
      block_time: tx.block_height != null ? await this.blockTime(tx.block_height) : undefined,
      inputs: (tx.inputs ?? []).map((input) => yaciOutputToKoios(input, input.tx_hash ?? "")),
      outputs: (tx.outputs ?? []).map((output) => yaciOutputToKoios(output, tx.hash)),
    })));
  }

  async waitForConfirmation(txHash: string, timeoutMs = 60_000, pollMs = 1_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const tx = await this.fetchTx(txHash).catch(() => null);
      if (tx?.block_height != null) return;
      await new Promise((resolve) => setTimeout(resolve, pollMs));
    }
    throw new Error(`Transaction ${txHash} was not seen in a devnet block within ${timeoutMs / 1000} s.`);
  }

  // --- evaluator (Yaci Store runs the scripts with Scalus against the devnet ledger) ---

  async evaluateTx(tx: string): Promise<Omit<Action, "data">[]> {
    const response = await this.postCbor("utils/txs/evaluate", tx, true);
    const body = await response.json().catch(() => null) as
      | { result?: { EvaluationResult?: Record<string, { memory: number; steps: number }>; EvaluationFailure?: unknown } }
      | Array<{ validator?: { purpose: string; index: number }; budget?: { memory: number; cpu: number } }>
      | null;
    if (!response.ok) throw new Error(`Yaci Store could not evaluate the transaction (${response.status}): ${JSON.stringify(body)}`);
    // Ogmios v6 shape: [{ validator: { purpose, index }, budget: { memory, cpu } }]
    if (Array.isArray(body)) {
      return body.map((item) => ({
        tag: REDEEMER_PURPOSES[item.validator!.purpose] ?? "SPEND",
        index: item.validator!.index,
        budget: { mem: item.budget!.memory, steps: item.budget!.cpu },
      }));
    }
    // Ogmios v5 / Blockfrost shape: { result: { EvaluationResult: { "spend:0": { memory, steps } } } }
    const result = body?.result?.EvaluationResult;
    if (!result) throw new Error(`The validator rejected the transaction: ${JSON.stringify(body?.result?.EvaluationFailure ?? body)}`);
    return Object.entries(result).map(([key, budget]) => {
      const [purpose, index] = key.split(":");
      return { tag: REDEEMER_PURPOSES[purpose] ?? "SPEND", index: Number(index), budget: { mem: budget.memory, steps: budget.steps } };
    });
  }

  // --- submitter ---

  async submitTx(tx: string): Promise<string> {
    const response = await this.postCbor("tx/submit", tx);
    const text = await response.text();
    if (!response.ok) throw new Error(`The devnet rejected the transaction (${response.status}): ${text}`);
    return text.replace(/"/g, "").trim();
  }

  // --- builder fetcher ---

  private loadParams(): Promise<YaciParams> {
    this.params ??= this.getJson<YaciParams>("epochs/latest/parameters").catch((error: unknown) => {
      this.params = undefined;
      throw error;
    });
    return this.params;
  }

  async fetchProtocolParameters(_epoch?: number): Promise<Protocol> {
    return yaciParamsToProtocol(await this.loadParams());
  }

  async fetchCostModels(_epoch?: number): Promise<number[][]> {
    return yaciCostModels(await this.loadParams());
  }

  /** Same contract as KoiosBuilderFetcher.remember: inputs the builder looks up by reference. */
  remember(utxos: UTxO[]) {
    for (const utxo of utxos) {
      const hash = utxo.input.txHash.toLowerCase();
      const outputs = this.known.get(hash) ?? new Map<number, UTxO>();
      outputs.set(utxo.input.outputIndex, utxo);
      this.known.set(hash, outputs);
    }
  }

  async fetchUTxOs(hash: string, index?: number): Promise<UTxO[]> {
    const local = this.known.get(hash.toLowerCase());
    let utxos: UTxO[];
    if (local?.size && (index === undefined || local.has(index))) {
      utxos = [...local.values()];
    } else {
      const tx = await this.getJson<{ outputs?: YaciOutput[] }>(`txs/${hash}/utxos`);
      utxos = (tx.outputs ?? []).map((output) => yaciOutputToMesh(output, hash));
    }
    return index === undefined ? utxos : utxos.filter((utxo) => utxo.input.outputIndex === index);
  }

  // --- DevKit admin ---

  /** Sends `ada` test ADA from the devnet faucet to `address` (one new UTxO per call). */
  async topup(address: string, ada: number): Promise<void> {
    const response = await yaciFetch(`${this.adminUrl}/local-cluster/api/addresses/topup`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ address, adaAmount: ada }),
    });
    const body = await response.json().catch(() => null) as { status?: boolean; message?: string } | null;
    if (!response.ok || body?.status === false) {
      throw new Error(`DevKit top-up failed (${response.status}): ${body?.message ?? "no details"}`);
    }
  }

}

function unsupported(method: string): Promise<never> {
  return Promise.reject(new Error(`YaciBuilderFetcher does not implement ${method}.`));
}

/**
 * The `IFetcher`/`ISubmitter` handed to `MeshTxBuilder` and to the DevKit `MeshWallet`.
 * A separate class because `IFetcher.fetchTxInfo` clashes with the client's history method.
 */
export class YaciBuilderFetcher implements IFetcher, ISubmitter {
  constructor(readonly client: YaciDevkitClient) {}

  remember(utxos: UTxO[]) { this.client.remember(utxos); }
  fetchAddressUTxOs(address: string, asset?: string) { return this.client.fetchAddressUTxOs(address, asset); }
  fetchUTxOs(hash: string, index?: number) { return this.client.fetchUTxOs(hash, index); }
  fetchProtocolParameters(epoch?: number) { return this.client.fetchProtocolParameters(epoch); }
  fetchCostModels(epoch?: number) { return this.client.fetchCostModels(epoch); }
  submitTx(tx: string) { return this.client.submitTx(tx); }
  fetchTxInfo(_hash: string): Promise<TransactionInfo> { return unsupported("fetchTxInfo"); }
  fetchAccountInfo(_address: string): Promise<AccountInfo> { return unsupported("fetchAccountInfo"); }
  fetchAddressTxs(_address: string): Promise<TransactionInfo[]> { return unsupported("fetchAddressTxs"); }
  fetchAssetAddresses(_asset: string): Promise<{ address: string; quantity: string }[]> { return unsupported("fetchAssetAddresses"); }
  fetchAssetMetadata(_asset: string): Promise<AssetMetadata> { return unsupported("fetchAssetMetadata"); }
  fetchBlockInfo(_hash: string): Promise<BlockInfo> { return unsupported("fetchBlockInfo"); }
  fetchCollectionAssets(_policyId: string): Promise<{ assets: Asset[]; next?: string | number | null }> { return unsupported("fetchCollectionAssets"); }
  fetchGovernanceProposal(_txHash: string, _certIndex: number): Promise<GovernanceProposalInfo> { return unsupported("fetchGovernanceProposal"); }
  get(_url: string): Promise<unknown> { return unsupported("get"); }
}
