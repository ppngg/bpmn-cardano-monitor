// Koios tx_info rows built from tx_utxos (inputs and outputs) and utxo_info (datums and block).
// Since Preview entered the Dijkstra era (2026-12-28), Koios tx_info returns no row for newer
// transactions, while these two endpoints do. Mirrors txInfoFromOutputs in src/cardano/koios.ts.

const BATCH = 40;

/** `rows` plus the transactions of `hashes` that tx_info left out. `request(path, body)` calls Koios. */
export async function addMissingTxInfo(request, hashes, rows) {
  const found = new Set(rows.map((tx) => tx.tx_hash));
  const missing = hashes.filter((hash) => !found.has(hash));
  if (!missing.length) return rows;
  const txs = [];
  for (let i = 0; i < missing.length; i += BATCH) txs.push(...await request("tx_utxos", { _tx_hashes: missing.slice(i, i + BATCH) }));
  const refs = txs.flatMap((tx) => tx.outputs.map((output) => `${tx.tx_hash}#${output.tx_index}`));
  const details = new Map();
  for (let i = 0; i < refs.length; i += BATCH) {
    for (const row of await request("utxo_info", { _utxo_refs: refs.slice(i, i + BATCH), _extended: true })) details.set(`${row.tx_hash}#${row.tx_index}`, row);
  }
  const total = (items) => items.reduce((sum, item) => sum + BigInt(item.value), 0n);
  return [...rows, ...txs.map((tx) => {
    const known = tx.outputs.map((output) => details.get(`${tx.tx_hash}#${output.tx_index}`));
    const block = known.find((detail) => detail?.block_height != null);
    return {
      tx_hash: tx.tx_hash,
      block_height: block?.block_height ?? null,
      tx_timestamp: block?.block_time,
      // Our transactions have no withdrawals, deposits or donations, so the fee is what the outputs lack.
      fee: String(total(tx.inputs) - total(tx.outputs)),
      inputs: tx.inputs,
      outputs: tx.outputs.map((output, index) => ({ ...output, inline_datum: known[index]?.inline_datum ?? null })),
    };
  })];
}
