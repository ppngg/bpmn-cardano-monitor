#!/usr/bin/env node
/**
 * Server-side evidence integrity check for one process.
 *
 *   npm run evidence:check -- <policy-id> [--network devkit] [--out report.md] [--no-record]
 *
 * Re-reads the process from the chain (Koios for preview, Yaci Store for devkit), compares it with
 * the database, re-hashes every manifest and evidence file, and logs each result in
 * verification_runs (checked_by = 'server'). Needs DATABASE_URL; files from EVIDENCE_DIR
 * (default ./evidence-data). Exit code 1 if any commitment fails.
 */
import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { createDatabase } from "../evidence-server/db.mjs";
import { createChainSources } from "../evidence-server/chain-sync.mjs";
import { checkProcess, integrityReportMarkdown } from "../evidence-server/integrity.mjs";

const args = process.argv.slice(2);
const option = (name) => { const index = args.indexOf(name); return index >= 0 ? args.splice(index, 2)[1] : undefined; };
const network = option("--network") ?? "preview";
const out = option("--out");
const record = !args.includes("--no-record");
const policyId = args.find((arg) => /^[0-9a-f]{56}$/i.test(arg))?.toLowerCase();

if (!policyId) { console.error("usage: npm run evidence:check -- <policy-id> [--network devkit] [--out report.md] [--no-record]"); process.exit(2); }
if (!process.env.DATABASE_URL) { console.error("Set DATABASE_URL first (the same value the evidence server uses)."); process.exit(2); }

const db = createDatabase(process.env.DATABASE_URL);
try {
  await db.migrate();
  const source = createChainSources()[network];
  if (!source) throw new Error(`Unknown network ${network}; use preview or devkit.`);
  const report = await checkProcess({ db, dataDir: resolve(process.env.EVIDENCE_DIR ?? "evidence-data"), source, network, policyId, record });
  const markdown = integrityReportMarkdown(report);
  console.log(markdown);
  if (out) { writeFileSync(out, markdown); console.log(`Written to ${out}`); }
  if (report.failed) process.exitCode = 1;
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
} finally {
  await db.close();
}
