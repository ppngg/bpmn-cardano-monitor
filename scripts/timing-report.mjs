#!/usr/bin/env node
/**
 * How long the DApp's own transactions took on Preview.
 *
 *   npm run timing:report -- [policy-id ...] [--payments payments.json] [--out timing.md]
 *
 * Reads the times the DApp recorded (EVIDENCE_DIR/timings.jsonl, default ./evidence-data) and adds
 * the block times from Koios. Without policy IDs, every Preview transaction in the file is used.
 * "In a block" compares this computer's clock with the block's slot time, so the clock should be
 * synchronised (Windows: Settings > Time & language > Sync now).
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { DEPTH, blockGaps, chainTimes, summarize, summaryTable } from "./timing-stats.mjs";

const args = process.argv.slice(2);
const option = (name) => { const index = args.indexOf(name); return index >= 0 ? args.splice(index, 2)[1] : undefined; };
const out = option("--out");
const payments = option("--payments");
const policies = args.map((arg) => arg.toLowerCase());

const path = join(resolve(process.env.EVIDENCE_DIR ?? "evidence-data"), "timings.jsonl");
const timings = readFileSync(path, "utf8").trim().split("\n").map((line) => JSON.parse(line))
  .filter((timing) => timing.network === "preview" && (!policies.length || policies.includes(timing.processId)));
if (!timings.length) { console.error(`No matching Preview transactions in ${path}.`); process.exit(1); }

const chain = await chainTimes(timings.map((timing) => timing.txHash));
const ms = (iso) => Date.parse(iso) / 1_000;
const rows = timings.map((timing) => {
  const block = chain.get(timing.txHash);
  const submitted = ms(timing.submittedAt);
  return {
    ...timing, height: block?.height ?? null,
    inBlock: block ? block.blockTime - submitted : null,
    visible: ms(timing.visibleAt) - submitted,
    deep: block?.deepTime ? block.deepTime - submitted : null,
    secondSignature: timing.firstSignedAt ? submitted - ms(timing.firstSignedAt) : null,
  };
});
const paid = payments ? JSON.parse(readFileSync(payments, "utf8")).payments : [];
const s = (value) => (value == null ? "–" : value.toFixed(1));
const markdown = [
  "# Transaction times on Cardano Preview", "",
  `Made ${new Date().toISOString()} from ${rows.length} DApp transactions${paid.length ? ` and ${paid.length} plain payments` : ""}. All times count from the moment the node accepted the transaction.`, "",
  summaryTable([
    ["DApp: in a block", summarize(rows.map((row) => row.inBlock))],
    ["DApp: new state visible in the DApp", summarize(rows.map((row) => row.visible))],
    [`DApp: ${DEPTH} blocks deep`, summarize(rows.map((row) => row.deep))],
    ["Plain payment: in a block", summarize(paid.map((row) => row.inBlock))],
    [`Plain payment: ${DEPTH} blocks deep`, summarize(paid.map((row) => row.deep))],
    ["Gap between two blocks, last 1,000 blocks", summarize(await blockGaps())],
  ]), "",
  "| Process | Step | Transaction | Second signature came after (s) | In a block (s) | Visible (s) | Confirmed (s) |", "|---|---|---|---|---|---|---|",
  ...rows.map((row) => `| ${(row.processId ?? "").slice(0, 8)}… | ${row.step} ${row.label} | \`${row.txHash}\` | ${s(row.secondSignature)} | ${s(row.inBlock)} | ${s(row.visible)} | ${s(row.deep)} |`), "",
].join("\n");
console.log(markdown);
if (out) { writeFileSync(out, markdown); console.error(`Written to ${out}`); }
