#!/usr/bin/env node
/**
 * Repeatable tamper experiment for the thesis evaluation.
 *
 *   npm run evidence:tamper -- <policy-id> [--network devkit] [--out TAMPER_EXPERIMENT.md]
 *
 * Copies the real evidence (EVIDENCE_DIR, default ./evidence-data) and a fresh chain read into
 * throwaway databases, applies 10 attacks one at a time (11 when a step has several files), and reports whether each was detected.
 * The live database and evidence folder are not modified. DATABASE_URL must belong to a user that
 * may CREATE DATABASE (the default postgres user can); temporary databases are dropped afterwards.
 */
import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { createChainSources } from "../evidence-server/chain-sync.mjs";
import { runTamperExperiment, tamperReportMarkdown } from "../evidence-server/tamper-experiment.mjs";

const args = process.argv.slice(2);
const option = (name) => { const index = args.indexOf(name); return index >= 0 ? args.splice(index, 2)[1] : undefined; };
const network = option("--network") ?? "preview";
const out = option("--out");
const policyId = args.find((arg) => /^[0-9a-f]{56}$/i.test(arg))?.toLowerCase();

if (!policyId) { console.error("usage: npm run evidence:tamper -- <policy-id> [--network devkit] [--out report.md]"); process.exit(2); }
if (!process.env.DATABASE_URL) { console.error("Set DATABASE_URL first (the same value the evidence server uses)."); process.exit(2); }

const adminUrl = new URL(process.env.DATABASE_URL);
adminUrl.pathname = "/postgres";
try {
  const source = createChainSources()[network];
  if (!source) throw new Error(`Unknown network ${network}; use preview or devkit.`);
  const result = await runTamperExperiment({
    adminUrl: adminUrl.toString(), sourceDataDir: resolve(process.env.EVIDENCE_DIR ?? "evidence-data"),
    source, network, policyId, log: (line) => console.error(line),
  });
  const markdown = tamperReportMarkdown(result);
  console.log(markdown);
  if (out) { writeFileSync(out, markdown); console.error(`Written to ${out}`); }
  if (result.rows.some((row) => row.outcome === "MISSED")) process.exitCode = 1;
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
