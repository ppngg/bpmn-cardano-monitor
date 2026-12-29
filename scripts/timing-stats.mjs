/** Small helpers shared by the two timing scripts. */
import { createKoiosClient } from "../evidence-server/chain-sync.mjs";

export const KOIOS_URL = process.env.KOIOS_URL ?? "https://preview.koios.rest/api/v1";
/** A transaction counts as confirmed at this depth (evidence-server/confirmation.mjs). */
export const DEPTH = 10;

const seconds = (value) => (value == null ? "" : value.toFixed(1));

/** Nearest-rank percentile, so every reported value is one that was measured. */
export function percentile(sorted, p) {
  return sorted[Math.max(0, Math.ceil((p / 100) * sorted.length) - 1)];
}

export function summarize(values) {
  const sorted = values.filter((value) => value != null).sort((a, b) => a - b);
  if (!sorted.length) return null;
  return {
    n: sorted.length, min: sorted[0], median: percentile(sorted, 50),
    mean: sorted.reduce((sum, value) => sum + value, 0) / sorted.length, p95: percentile(sorted, 95), max: sorted.at(-1),
  };
}

export function summaryTable(rows) {
  return ["| Time in seconds | n | min | median | mean | 95th percentile | max |", "|---|---|---|---|---|---|---|",
    ...rows.filter(([, stats]) => stats).map(([name, s]) => `| ${name} | ${s.n} | ${seconds(s.min)} | ${seconds(s.median)} | ${seconds(s.mean)} | ${seconds(s.p95)} | ${seconds(s.max)} |`)].join("\n");
}

async function koios(path) {
  for (let attempt = 0; ; attempt++) {
    const response = await fetch(`${KOIOS_URL}/${path}`, { headers: { Accept: "application/json" } }).catch(() => null);
    if (response?.ok) return response.json();
    if (attempt >= 4) throw new Error(`Koios ${path.split("?")[0]} failed (${response?.status ?? "no connection"}).`);
    await new Promise((resolve) => setTimeout(resolve, 1_000 * 2 ** attempt));
  }
}

/** Block times (Unix seconds) by height, for all heights from `from` to `to`. */
export async function blockTimes(from, to) {
  const times = new Map();
  for (let low = from; low <= to; low += 1_000) {
    const high = Math.min(to, low + 999);
    for (const block of await koios(`blocks?block_height=gte.${low}&block_height=lte.${high}&select=block_height,block_time`)) {
      times.set(Number(block.block_height), Number(block.block_time));
    }
  }
  return times;
}

/** Block height, block time and time of the 10th block (its own block counts as the first) of each transaction. */
export async function chainTimes(hashes) {
  const infos = await createKoiosClient(KOIOS_URL).txInfo(hashes);
  const result = new Map();
  for (const info of infos) {
    if (info.block_height == null) continue;
    const height = Number(info.block_height);
    const blocks = await blockTimes(height, height + DEPTH - 1);
    result.set(info.tx_hash, { height, blockTime: Number(info.tx_timestamp ?? info.block_time), deepTime: blocks.get(height + DEPTH - 1) ?? null, fee: Number(info.fee ?? 0), size: Number(info.tx_size ?? 0) || null });
  }
  return result;
}

/** Gaps between consecutive blocks over the last `count` blocks: what any transaction on this network waits for. */
export async function blockGaps(count = 1_000) {
  const [tip] = await koios("tip");
  const to = Number(tip.block_no);
  const times = [...await blockTimes(to - count, to)].sort((a, b) => a[0] - b[0]).map(([, time]) => time);
  return times.slice(1).map((time, i) => time - times[i]);
}
