/**
 * Test funds on the devnet. Used by the live devnet tests only (needs Node, not the browser).
 */
import { MeshTxBuilder } from "@meshsdk/transaction";
import { MeshWallet } from "@meshsdk/wallet";
import type { YaciBuilderFetcher } from "../cardano/yaci";

const ACCOUNTS = 20;
const lovelace = (utxos: Array<{ output: { amount: Array<{ unit: string; quantity: string }> } }>) =>
  utxos.reduce((sum, utxo) => sum + BigInt(utxo.output.amount.find((item) => item.unit === "lovelace")?.quantity ?? 0), 0n);

/**
 * Sends every address `ada` and one 10 ADA collateral output, in one transaction from a pre-funded
 * account of the devnet (its documented test mnemonic). DevKit's own top-up API is not used, because
 * yaci-cli 0.12.0 with cardano-node 11 cannot build top-ups.
 */
export async function fundFromDevnet(addresses: string[], fetcher: YaciBuilderFetcher, ada = 1_000) {
  const { client } = fetcher;
  const needed = BigInt(addresses.length * (ada + 10) + 10) * 1_000_000n;
  // Start at a random account, so tests that run at the same time do not spend the same output.
  const start = Math.floor(Math.random() * ACCOUNTS);
  for (let offset = 0; offset < ACCOUNTS; offset++) {
    const faucet = new MeshWallet({ networkId: 0, accountIndex: (start + offset) % ACCOUNTS, key: { type: "mnemonic", words: [...Array<string>(23).fill("test"), "sauce"] } });
    await faucet.init();
    const from = await faucet.getChangeAddress();
    const utxos = await client.fetchAddressUTxOs(from);
    if (lovelace(utxos) < needed) continue;
    client.remember(utxos);
    const builder = new MeshTxBuilder({ fetcher, evaluator: null as never });
    for (const address of addresses) {
      builder.txOut(address, [{ unit: "lovelace", quantity: String(ada * 1_000_000) }]).txOut(address, [{ unit: "lovelace", quantity: "10000000" }]);
    }
    const unsigned = await builder.changeAddress(from).selectUtxosFrom(utxos).complete();
    const hash = await client.submitTx(await faucet.signTx(unsigned, true, true));
    await client.waitForConfirmation(hash);
    return hash;
  }
  throw new Error("No pre-funded devnet account has enough ADA left; reset the devnet.");
}
