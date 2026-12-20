import { resolvePaymentKeyHash } from "@meshsdk/core-cst";
import { MeshWallet } from "@meshsdk/wallet";
import type { Role } from "../domain/types";
import type { ConnectedWallet, SigningWallet } from "./wallet";
import type { YaciBuilderFetcher } from "./yaci";

/**
 * A throwaway wallet for the local Yaci DevKit devnet. Browser wallets (Lace, Eternl) cannot
 * point at a private devnet, so the app generates one random Ed25519 signing key per role,
 * keeps them in this browser's localStorage and signs in-page. Four distinct keys give
 * separation of duties. (Plain keys rather than a recovery phrase: phrase derivation needs
 * Node's pbkdf2, which the browser build does not have.)
 *
 * DEVNET ONLY: these keys sit unencrypted in localStorage. Never fund their addresses on a
 * public network.
 */
const DEVKIT_KEYS_KEY = "bpmn-cardano-monitor.devkit.keys";

export const DEVKIT_ROLES: Role[] = ["applicant", "reviewer", "manager", "archivist"];

function randomKeyCbor(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return `5820${Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}

/** The role's signing key in cardano-cli CBOR hex (5820 + 32 bytes), created on first use. */
function devkitKey(role: Role): string {
  const keys = JSON.parse(localStorage.getItem(DEVKIT_KEYS_KEY) ?? "{}") as Partial<Record<Role, string>>;
  if (!keys[role]) {
    keys[role] = randomKeyCbor();
    localStorage.setItem(DEVKIT_KEYS_KEY, JSON.stringify(keys));
  }
  return keys[role]!;
}

/** Forgets the devnet keys (after a DevKit reset, their funds are gone anyway). */
export function forgetDevkitWallet() {
  localStorage.removeItem(DEVKIT_KEYS_KEY);
}

export async function connectDevkitWallet(role: Role, fetcher: YaciBuilderFetcher): Promise<ConnectedWallet> {
  const signer = new MeshWallet({ networkId: 0, key: { type: "cli", payment: devkitKey(role) } });
  await signer.init();
  const address = await signer.getChangeAddress();
  // UTxOs, collateral and submission go straight to Yaci Store: MeshWallet's own fetcher path
  // caches address UTxOs, which goes stale after every devnet block.
  const wallet: SigningWallet = {
    getUtxos: () => fetcher.fetchAddressUTxOs(address),
    async getCollateral() {
      const pureAda = (await fetcher.fetchAddressUTxOs(address))
        .filter((utxo) => utxo.output.amount.length === 1 && utxo.output.amount[0].unit === "lovelace")
        .filter((utxo) => BigInt(utxo.output.amount[0].quantity) >= 5_000_000n)
        .sort((a, b) => Number(BigInt(a.output.amount[0].quantity) - BigInt(b.output.amount[0].quantity)));
      return pureAda.slice(0, 1);
    },
    signTx: (unsignedTx, partialSign = true, returnFullTx = true) => signer.signTx(unsignedTx, partialSign, returnFullTx),
    submitTx: (signedTx) => fetcher.submitTx(signedTx),
  };
  return { wallet, walletId: `devkit:${role}`, address, paymentKeyHash: resolvePaymentKeyHash(address), networkId: 0 };
}

/** The four role addresses of the DevKit wallet, for the creation form's role keys. */
export async function devkitRoleAddresses(fetcher: YaciBuilderFetcher): Promise<Record<Role, string>> {
  const entries = await Promise.all(DEVKIT_ROLES.map(async (role) =>
    [role, (await connectDevkitWallet(role, fetcher)).address] as const));
  return Object.fromEntries(entries) as Record<Role, string>;
}

/**
 * Funds one DevKit account from the devnet faucet with two UTxOs: one to spend, and a 10 ADA
 * ADA-only UTxO that the wallet offers as collateral (the gateway never spends collateral).
 */
export async function fundDevkitAccount(address: string, fetcher: YaciBuilderFetcher, ada = 1_000) {
  const before = (await fetcher.fetchAddressUTxOs(address)).length;
  await fetcher.client.topup(address, ada);
  await fetcher.client.topup(address, 10);
  // Top-ups are ordinary devnet transactions: wait until the indexer shows both new UTxOs.
  for (let attempt = 0; attempt < 30; attempt++) {
    if ((await fetcher.fetchAddressUTxOs(address)).length >= before + 2) return;
    await new Promise((resolve) => setTimeout(resolve, 1_000));
  }
  throw new Error("The DevKit top-up was sent but the funds did not show up in Yaci Store within 30 s.");
}
