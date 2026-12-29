import type { Action, IEvaluator, IFetcher, UTxO } from "@meshsdk/common";
import { OfflineEvaluatorScalus } from "@meshsdk/core-cst";
import { BrowserKoiosClient, type KoiosAssetTx, type KoiosTxInfo } from "./koios";
import { KoiosBuilderFetcher } from "./koios-fetcher";
import { YaciBuilderFetcher, YaciDevkitClient } from "./yaci";

/** What the gateway reads from a chain index, in Koios shapes (Koios on Preview, Yaci Store on DevKit). */
export interface ChainReader extends IEvaluator {
  fetchAddressUTxOs(address: string, asset?: string): Promise<UTxO[]>;
  fetchAssetTxs(policyId: string, assetNameHex: string): Promise<KoiosAssetTx[]>;
  fetchTxInfo(txHashes: string[]): Promise<KoiosTxInfo[]>;
  waitForConfirmation(txHash: string): Promise<void>;
  /** Submits a signed transaction straight to the node and returns its hash, or throws the ledger error. */
  submitTx(tx: string): Promise<string>;
}

export interface BuilderFetcher extends IFetcher {
  /** UTxOs the app already holds, so the builder does not have to look them up remotely. */
  remember(utxos: UTxO[]): void;
}

export type NetworkId = "preview" | "devkit";

/** The chain a gateway talks to: where it reads, evaluates and (for DevKit) submits. */
export interface ChainNetwork {
  id: NetworkId;
  /** Shown in the UI and status messages. */
  label: string;
  /** Name of the index, for "Rebuilt from … via …". */
  indexLabel: string;
  reader: ChainReader;
  fetcher: BuilderFetcher;
  /** Typical time to the first confirmation, for status messages. */
  confirmationHint: string;
}

/**
 * Koios for Preview, with a local script run for when its evaluator cannot answer. Koios evaluates on
 * an Ogmios node of its own; when that node is behind (it stopped at the Dijkstra hard fork), it does
 * not know recent outputs and reports them as unknown inputs (3004) or as redeemers without a script
 * (3110). The same compiled validator is then run here with Scalus and the network's current cost
 * models. This only sets the script budget and finds rejections early: every node still runs the
 * validator before it accepts the transaction. A script that ran and refused (3012) is final.
 */
export class PreviewReader extends BrowserKoiosClient {
  constructor(private readonly fetcher: KoiosBuilderFetcher, baseUrl?: string) { super(baseUrl); }

  async evaluateTx(tx: string, additionalUtxos: UTxO[] = [], additionalTxs: string[] = []): Promise<Omit<Action, "data">[]> {
    try {
      return await super.evaluateTx(tx, additionalUtxos, additionalTxs);
    } catch (error) {
      if (/"code":\s*3012\b/.test(String(error))) throw error;
      const local = new OfflineEvaluatorScalus(this.fetcher, "preview", undefined, await this.fetcher.fetchCostModels());
      return local.evaluateTx(tx, additionalUtxos, additionalTxs);
    }
  }
}

export function previewNetwork(): ChainNetwork {
  const fetcher = new KoiosBuilderFetcher();
  return {
    id: "preview",
    label: "Preview",
    indexLabel: "Koios",
    reader: new PreviewReader(fetcher),
    fetcher,
    confirmationHint: "usually under a minute on Preview",
  };
}

export function devkitNetwork(client = new YaciDevkitClient()): ChainNetwork & { client: YaciDevkitClient; fetcher: YaciBuilderFetcher } {
  return {
    id: "devkit",
    label: "Yaci DevKit",
    indexLabel: "Yaci Store",
    client,
    reader: client,
    fetcher: new YaciBuilderFetcher(client),
    confirmationHint: "a few seconds on the local devnet",
  };
}
