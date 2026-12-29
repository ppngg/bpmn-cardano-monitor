import {
  castProtocol,
  type AccountInfo,
  type Asset,
  type AssetMetadata,
  type BlockInfo,
  type GovernanceProposalInfo,
  type IFetcher,
  type Protocol,
  type TransactionInfo,
  type UTxO,
} from "@meshsdk/common";
import { BrowserKoiosClient, DEFAULT_KOIOS_URL, koiosFetch, koiosTxOutputToMesh, type KoiosTxOutput } from "./koios";


/** The subset of Koios `epoch_params` fields that the transaction builder needs. */
export interface KoiosEpochParams {
  epoch_no: number;
  min_fee_a: number;
  min_fee_b: number;
  max_block_size: number;
  max_tx_size: number;
  max_bh_size: number;
  key_deposit: string | number;
  pool_deposit: string | number;
  decentralisation?: number | null;
  min_pool_cost: string | number;
  price_mem: number;
  price_step: number;
  max_tx_ex_mem: string | number;
  max_tx_ex_steps: string | number;
  max_block_ex_mem: string | number;
  max_block_ex_steps: string | number;
  max_val_size: number;
  collateral_percent: number;
  max_collateral_inputs: number;
  coins_per_utxo_size: string | number;
  min_fee_ref_script_cost_per_byte?: number | null;
  cost_models?: Record<string, number[] | undefined> | null;
}

/** The fields of Koios `cli_protocol_params` (the node's own parameter names) used below. */
interface CliProtocolParams {
  txFeePerByte: number;
  txFeeFixed: number;
  maxBlockBodySize: number;
  maxTxSize: number;
  maxBlockHeaderSize: number;
  stakeAddressDeposit: number;
  stakePoolDeposit: number;
  minPoolCost: number;
  executionUnitPrices: { priceMemory: number; priceSteps: number };
  maxTxExecutionUnits: { memory: number; steps: number };
  maxBlockExecutionUnits: { memory: number; steps: number };
  maxValueSize: number;
  collateralPercentage: number;
  maxCollateralInputs: number;
  utxoCostPerByte: number;
  minFeeRefScriptCostPerByte?: number;
  costModels: Record<string, number[]>;
}

export function cliParamsToEpochParams(params: CliProtocolParams, epochNo: number): KoiosEpochParams {
  return {
    epoch_no: epochNo,
    min_fee_a: params.txFeePerByte,
    min_fee_b: params.txFeeFixed,
    max_block_size: params.maxBlockBodySize,
    max_tx_size: params.maxTxSize,
    max_bh_size: params.maxBlockHeaderSize,
    key_deposit: params.stakeAddressDeposit,
    pool_deposit: params.stakePoolDeposit,
    min_pool_cost: params.minPoolCost,
    price_mem: params.executionUnitPrices.priceMemory,
    price_step: params.executionUnitPrices.priceSteps,
    max_tx_ex_mem: params.maxTxExecutionUnits.memory,
    max_tx_ex_steps: params.maxTxExecutionUnits.steps,
    max_block_ex_mem: params.maxBlockExecutionUnits.memory,
    max_block_ex_steps: params.maxBlockExecutionUnits.steps,
    max_val_size: params.maxValueSize,
    collateral_percent: params.collateralPercentage,
    max_collateral_inputs: params.maxCollateralInputs,
    coins_per_utxo_size: params.utxoCostPerByte,
    min_fee_ref_script_cost_per_byte: params.minFeeRefScriptCostPerByte,
    cost_models: params.costModels,
  };
}

export function koiosParamsToProtocol(params: KoiosEpochParams): Protocol {
  return castProtocol({
    epoch: params.epoch_no,
    minFeeA: params.min_fee_a,
    minFeeB: params.min_fee_b,
    maxBlockSize: params.max_block_size,
    maxTxSize: params.max_tx_size,
    maxBlockHeaderSize: params.max_bh_size,
    keyDeposit: params.key_deposit,
    poolDeposit: params.pool_deposit,
    decentralisation: params.decentralisation ?? 0,
    minPoolCost: String(params.min_pool_cost),
    priceMem: params.price_mem,
    priceStep: params.price_step,
    maxTxExMem: String(params.max_tx_ex_mem),
    maxTxExSteps: String(params.max_tx_ex_steps),
    maxBlockExMem: String(params.max_block_ex_mem),
    maxBlockExSteps: String(params.max_block_ex_steps),
    maxValSize: params.max_val_size,
    collateralPercent: params.collateral_percent,
    maxCollateralInputs: params.max_collateral_inputs,
    coinsPerUtxoSize: params.coins_per_utxo_size,
    minFeeRefScriptCostPerByte: params.min_fee_ref_script_cost_per_byte ?? undefined,
  });
}

/** Cost models in Mesh's `[PlutusV1, PlutusV2, PlutusV3]` order, as the ledger currently has them. */
export function koiosCostModels(params: KoiosEpochParams): number[][] {
  const models = params.cost_models ?? {};
  const versions = ["PlutusV1", "PlutusV2", "PlutusV3"].map((version) => models[version]);
  if (!versions.every((model) => Array.isArray(model) && model.length > 0)) {
    throw new Error(`Koios epoch ${params.epoch_no} has no usable PlutusV1/V2/V3 cost models.`);
  }
  return versions as number[][];
}

function unsupported(method: string): Promise<never> {
  return Promise.reject(new Error(`KoiosBuilderFetcher does not implement ${method}.`));
}

/**
 * The `IFetcher` handed to `MeshTxBuilder`. Without one, Mesh builds on its built-in protocol
 * parameters and cost models; wrong cost models give a script-data-hash mismatch on submission.
 * This reads Preview's current values from Koios `tip` + `epoch_params` (cached per instance)
 * and transaction outputs from `tx_info`. Methods the builder never calls here reject.
 * Kept separate from `BrowserKoiosClient` because that class's own `get`/`fetchTxInfo` helpers
 * have different signatures from `IFetcher`'s.
 */
export class KoiosBuilderFetcher implements IFetcher {
  readonly network = "preview";
  private epochParams?: Promise<KoiosEpochParams>;
  private readonly client: BrowserKoiosClient;
  /** UTxOs the app already holds (wallet, collateral, state UTxO), by tx hash then output index. */
  private readonly known = new Map<string, Map<number, UTxO>>();

  constructor(private readonly baseUrl = DEFAULT_KOIOS_URL) {
    this.client = new BrowserKoiosClient(baseUrl);
  }

  private async request<T>(path: string, init?: RequestInit): Promise<T> {
    const response = await koiosFetch(`${this.baseUrl}/${path}`, {
      ...init,
      headers: init?.body ? { "Content-Type": "application/json", Accept: "application/json" } : { Accept: "application/json" },
    });
    const result: unknown = await response.json().catch(() => null);
    if (!response.ok) throw new Error(`Koios ${path} failed (${response.status}): ${JSON.stringify(result)}`);
    return result as T;
  }

  /** Epoch parameters; the current epoch's are read once per fetcher. */
  async fetchEpochParams(epoch = Number.NaN): Promise<KoiosEpochParams> {
    const load = async () => {
      let epochNo = epoch;
      if (Number.isNaN(epochNo)) {
        const [tip] = await this.request<Array<{ epoch_no: number }>>("tip");
        if (!tip) throw new Error("Koios tip returned no rows.");
        epochNo = tip.epoch_no;
      }
      const [params] = await this.request<KoiosEpochParams[]>(`epoch_params?_epoch_no=${epochNo}`).catch(async (error: unknown) => {
        // epoch_params fails since Preview's Dijkstra hard fork; the current epoch's values also come from the node.
        if (!Number.isNaN(epoch)) throw error;
        return [cliParamsToEpochParams(await this.request<CliProtocolParams>("cli_protocol_params"), epochNo)];
      });
      if (!params) throw new Error(`Koios has no protocol parameters for epoch ${epochNo}.`);
      return params;
    };
    if (!Number.isNaN(epoch)) return load();
    this.epochParams ??= load().catch((error: unknown) => {
      this.epochParams = undefined;
      throw error;
    });
    return this.epochParams;
  }

  async fetchProtocolParameters(epoch = Number.NaN): Promise<Protocol> {
    return koiosParamsToProtocol(await this.fetchEpochParams(epoch));
  }

  async fetchCostModels(epoch?: number): Promise<number[][]> {
    return koiosCostModels(await this.fetchEpochParams(epoch ?? Number.NaN));
  }

  fetchAddressUTxOs(address: string, asset?: string): Promise<UTxO[]> {
    return this.client.fetchAddressUTxOs(address, asset);
  }

  /**
   * Registers UTxOs the app already read (wallet, collateral, process state). The builder looks up
   * every input it was given only by reference; with these it no longer depends on Koios for that.
   */
  remember(utxos: UTxO[]) {
    for (const utxo of utxos) {
      const hash = utxo.input.txHash.toLowerCase();
      const outputs = this.known.get(hash) ?? new Map<number, UTxO>();
      outputs.set(utxo.input.outputIndex, utxo);
      this.known.set(hash, outputs);
    }
  }

  /**
   * Outputs of a transaction. Remembered outputs answer first (the builder only asks for the
   * inputs it was given, all of which the app remembered); anything else comes from Koios.
   */
  async fetchUTxOs(hash: string, index?: number): Promise<UTxO[]> {
    const local = this.known.get(hash.toLowerCase());
    if (local?.size && (index === undefined || local.has(index))) {
      const utxos = [...local.values()];
      return index === undefined ? utxos : utxos.filter((utxo) => utxo.input.outputIndex === index);
    }
    const utxos = await this.fetchRemoteUTxOs(hash);
    return index === undefined ? utxos : utxos.filter((utxo) => utxo.input.outputIndex === index);
  }

  private async fetchRemoteUTxOs(hash: string): Promise<UTxO[]> {
    const transactions = await this.client.fetchTxInfo([hash]);
    const utxos = transactions.flatMap((transaction) => transaction.outputs ?? [])
      .map((output) => koiosTxOutputToMesh({ ...output, tx_hash: output.tx_hash ?? hash }));
    return utxos;
  }

  fetchAccountInfo(_address: string): Promise<AccountInfo> { return unsupported("fetchAccountInfo"); }
  fetchAddressTxs(_address: string): Promise<TransactionInfo[]> { return unsupported("fetchAddressTxs"); }
  fetchAssetAddresses(_asset: string): Promise<{ address: string; quantity: string }[]> { return unsupported("fetchAssetAddresses"); }
  fetchAssetMetadata(_asset: string): Promise<AssetMetadata> { return unsupported("fetchAssetMetadata"); }
  fetchBlockInfo(_hash: string): Promise<BlockInfo> { return unsupported("fetchBlockInfo"); }
  fetchCollectionAssets(_policyId: string): Promise<{ assets: Asset[]; next?: string | number | null }> { return unsupported("fetchCollectionAssets"); }
  fetchTxInfo(_hash: string): Promise<TransactionInfo> { return unsupported("fetchTxInfo"); }
  fetchGovernanceProposal(_txHash: string, _certIndex: number): Promise<GovernanceProposalInfo> { return unsupported("fetchGovernanceProposal"); }
  get(_url: string): Promise<unknown> { return unsupported("get"); }
}
