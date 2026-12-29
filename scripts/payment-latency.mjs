#!/usr/bin/env node
/**
 * Baseline for the timing evaluation: how long plain payments without any script take on Preview.
 *
 *   npm run timing:payments -- address  --key key.json
 *   npm run timing:payments -- run      --key key.json --out payments.json [--count 50] [--gap 12] [--return addr_test1…] [--split <tx hash>]
 *
 * `address` creates a throwaway key and prints its address; fund it with test ADA. `run` first
 * splits the funds into one output per payment, so that no payment waits for another. It then sends
 * the payments at random moments, about `gap` seconds apart, reads the block times from Koios, and
 * can return the rest. `--split` continues with the outputs of an earlier split. TEST NETWORK ONLY: the key lies unencrypted in the key file.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { MeshTxBuilder } from "@meshsdk/transaction";
import { MeshWallet } from "@meshsdk/wallet";
import { resolveTxHash } from "@meshsdk/core-cst";
import { DEPTH, KOIOS_URL, chainTimes, summarize, summaryTable } from "./timing-stats.mjs";

const PAYMENT = 1_000_000; // lovelace in each payment's own output
const FEE = 180_000; // above the minimum fee of these small payments; the same for all of them
const args = process.argv.slice(2);
const option = (name) => { const index = args.indexOf(name); return index >= 0 ? args.splice(index, 2)[1] : undefined; };
const keyPath = option("--key");
const out = option("--out");
const count = Number(option("--count") ?? 50);
const gap = Number(option("--gap") ?? 12);
const returnTo = option("--return");
const earlierSplit = option("--split");
const command = args[0];
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

if (!keyPath || !["address", "run"].includes(command) || (command === "run" && !out)) {
  console.error("usage: payment-latency.mjs address --key key.json\n       payment-latency.mjs run --key key.json --out payments.json [--count 50] [--gap 12] [--return addr_test1…]");
  process.exit(2);
}
if (!existsSync(keyPath)) {
  if (command === "run") { console.error(`${keyPath} does not exist; use the address command first.`); process.exit(2); }
  writeFileSync(keyPath, JSON.stringify({ network: "preview", cborHex: `5820${randomBytes(32).toString("hex")}` }), { mode: 0o600 });
}
const wallet = new MeshWallet({ networkId: 0, key: { type: "cli", payment: JSON.parse(readFileSync(keyPath, "utf8")).cborHex } });
await wallet.init();
const address = wallet.addresses.enterpriseAddressBech32 ?? await wallet.getChangeAddress();
if (command === "address") { console.log(address); process.exit(0); }

async function koios(path, body) {
  for (let attempt = 0; ; attempt++) {
    const response = await fetch(`${KOIOS_URL}/${path}`, { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json" }, body: JSON.stringify(body) }).catch(() => null);
    if (response?.ok) return response.json();
    if (attempt >= 4) throw new Error(`Koios ${path} failed (${response?.status ?? "no connection"}).`);
    await sleep(1_000 * 2 ** attempt);
  }
}
const funds = async () => (await koios("address_utxos", { _addresses: [address], _extended: true }))
  .filter((utxo) => !utxo.asset_list?.length)
  .map((utxo) => ({ txHash: utxo.tx_hash, index: utxo.tx_index, lovelace: Number(utxo.value) }));

/** Spends exactly `inputs`; the last output takes what is left after the fixed fee. */
async function sign(inputs, outputs, fee) {
  const builder = new MeshTxBuilder({ network: "preview" });
  for (const input of inputs) builder.txIn(input.txHash, input.index, [{ unit: "lovelace", quantity: String(input.lovelace) }], address, 0);
  for (const output of outputs) builder.txOut(output.address, [{ unit: "lovelace", quantity: String(output.lovelace) }]);
  return wallet.signTx(await builder.setFee(String(fee)).changeAddress(address).complete());
}
/**
 * Sends the same signed transaction again when Koios does not answer: some of its servers accept the
 * connection and then stay silent, and a server that is behind the chain calls inputs it does not
 * know yet "spent". Returns when the first and the accepted attempt started.
 */
async function submit(signed) {
  const firstAt = Date.now();
  for (let attempt = 1; ; attempt++) {
    const startedAt = Date.now();
    const response = await fetch(`${KOIOS_URL}/submittx`, { method: "POST", headers: { "Content-Type": "application/cbor" }, body: Buffer.from(signed, "hex"), signal: AbortSignal.timeout(6_000) }).catch(() => null);
    const text = await response?.text().catch(() => null);
    if (response?.ok && text) return { txHash: JSON.parse(text), firstAt, startedAt, acceptedAt: Date.now(), attempts: attempt };
    const silent = !response || !text || response.status >= 500 || response.status === 429;
    const behind = /All inputs are spent|BadInputsUTxO/.test(text ?? "");
    if (behind && attempt > 1) {
      const txHash = resolveTxHash(signed); // an attempt without an answer may have arrived after all
      const [status] = await koios("tx_status", { _tx_hashes: [txHash] });
      if (status?.num_confirmations != null) return { txHash, firstAt, startedAt, acceptedAt: null, attempts: attempt };
    }
    if (!silent && !behind) throw new Error(`The node refused the transaction (attempt ${attempt}): ${text.slice(0, 400)}`);
    if (attempt >= 40) throw new Error("Koios did not accept 40 submissions of the same transaction.");
    await sleep(500);
  }
}
async function waitFor(hashes, confirmations) {
  for (let left = [...hashes]; left.length;) {
    await sleep(5_000);
    const status = await koios("tx_status", { _tx_hashes: left });
    left = left.filter((hash) => !(Number(status.find((row) => row.tx_hash === hash)?.num_confirmations ?? -1) >= confirmations));
  }
}

const inputs = await funds();
const total = inputs.reduce((sum, input) => sum + input.lovelace, 0);
const splitFee = 400_000;
const each = PAYMENT + FEE;
if (!earlierSplit && total < count * each + splitFee + 1_000_000) {
  console.error(`${address} holds ${(total / 1e6).toFixed(2)} tADA; ${count} payments need ${((count * each + splitFee + 1_000_000) / 1e6).toFixed(2)}.`);
  process.exit(1);
}
const split = earlierSplit ?? (await submit(await sign(inputs, Array.from({ length: count }, () => ({ address, lovelace: each })), splitFee))).txHash;
console.error(`Split into ${count} outputs: ${split}. Waiting for its block.`);
await waitFor([split], 1);

const signed = [];
for (let index = 0; index < count; index++) signed.push(await sign([{ txHash: split, index, lovelace: each }], [{ address, lovelace: PAYMENT }], FEE));
const payments = [];
for (const [index, tx] of signed.entries()) {
  await sleep(Math.random() * 2 * gap * 1_000);
  const sent = await submit(tx);
  payments.push({ txHash: sent.txHash, attempts: sent.attempts, firstAttemptAt: new Date(sent.firstAt).toISOString(), startedAt: new Date(sent.startedAt).toISOString(), submittedAt: new Date(sent.acceptedAt ?? sent.firstAt).toISOString(), unanswered: sent.acceptedAt === null });
  writeFileSync(out, JSON.stringify({ network: "preview", address, split, payments }, null, 2));
  console.error(`${index + 1}/${count} ${sent.txHash} (attempt ${sent.attempts})`);
}
await waitFor(payments.map((payment) => payment.txHash), DEPTH);
const chain = await chainTimes(payments.map((payment) => payment.txHash));
for (const payment of payments) {
  const block = chain.get(payment.txHash);
  const submitted = Date.parse(payment.submittedAt) / 1_000;
  Object.assign(payment, { height: block.height, inBlock: block.blockTime - submitted, deep: block.deepTime ? block.deepTime - submitted : null });
}
writeFileSync(out, JSON.stringify({ network: "preview", address, split, payments }, null, 2));
console.log(summaryTable([["In a block", summarize(payments.map((row) => row.inBlock))], [`${DEPTH} blocks deep`, summarize(payments.map((row) => row.deep))]]));
if (returnTo) {
  const rest = await funds();
  const sum = rest.reduce((value, input) => value + input.lovelace, 0);
  console.error(`Returned ${((sum - splitFee) / 1e6).toFixed(2)} tADA: ${(await submit(await sign(rest, [{ address: returnTo, lovelace: sum - splitFee }], splitFee))).txHash}`);
}
