import type { UTxO } from "@meshsdk/common";
import { resolvePaymentKeyHash } from "@meshsdk/core-cst";
import { BrowserWallet } from "@meshsdk/wallet";

/** The wallet calls the gateway makes: a CIP-30 browser wallet, or the DevKit devnet wallet. */
export interface SigningWallet {
  getUtxos(): Promise<UTxO[]>;
  getCollateral(): Promise<UTxO[]>;
  signTx(unsignedTx: string, partialSign?: boolean, returnFullTx?: boolean): Promise<string>;
  submitTx(signedTx: string): Promise<string>;
}

export interface ConnectedWallet {
  wallet: SigningWallet;
  walletId: string;
  address: string;
  paymentKeyHash: string;
  networkId: number;
}

export function installedWallets() {
  return BrowserWallet.getInstalledWallets();
}

export async function connectPreviewWallet(walletId: string): Promise<ConnectedWallet> {
  const wallet = await BrowserWallet.enable(walletId);
  const networkId = await wallet.getNetworkId();
  if (networkId !== 0) {
    throw new Error("Switch the wallet to Cardano Preview testnet before connecting.");
  }
  const address = await wallet.getChangeAddress();
  return { wallet, walletId, address, paymentKeyHash: resolvePaymentKeyHash(address), networkId };
}

const refuse = () => Promise.reject(new Error("Connect a wallet first; this process was opened for reading."));
/** Stands in for a wallet when a process is opened from the dashboard without one. */
export const readOnlyWallet: ConnectedWallet = {
  wallet: { getUtxos: async () => [], getCollateral: async () => [], signTx: refuse, submitTx: refuse },
  walletId: "", address: "", paymentKeyHash: "", networkId: 0,
};
