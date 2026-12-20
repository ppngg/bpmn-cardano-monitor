import type { IEvaluator, IFetcher, UTxO } from "@meshsdk/common";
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

export function previewNetwork(): ChainNetwork {
  return {
    id: "preview",
    label: "Preview",
    indexLabel: "Koios",
    reader: new BrowserKoiosClient(),
    fetcher: new KoiosBuilderFetcher(),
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
