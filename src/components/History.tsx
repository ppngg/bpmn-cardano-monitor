import { useEffect, useState } from "react";
import { stateLabels } from "../domain/process";
import type { ExecutionRecord } from "../domain/types";
import type { ProcessGateway } from "../chain/gateway";
import { verifyStoredEvidence, type EvidenceCheck } from "../evidence/verify";
import { DatabaseDisabledError, ProcessDatabaseApi, type DbProcess, type IntegrityReport } from "../evidence/api";

const shortHash = (value: string) => `${value.slice(0, 9)}…${value.slice(-6)}`;

type CheckState = EvidenceCheck | "checking";

const statusText: Record<EvidenceCheck["status"], { label: string; tone: "ok" | "bad" | "warn" }> = {
  verified: { label: "Evidence verified", tone: "ok" },
  manifest_mismatch: { label: "Manifest tampered", tone: "bad" },
  manifest_invalid: { label: "Manifest invalid", tone: "bad" },
  binding_mismatch: { label: "Wrong step binding", tone: "bad" },
  file_mismatch: { label: "File tampered", tone: "bad" },
  manifest_missing: { label: "Manifest missing", tone: "warn" },
  file_missing: { label: "File missing", tone: "warn" },
  store_unavailable: { label: "Store offline", tone: "warn" },
  error: { label: "Check failed", tone: "warn" },
};

async function checkRecord(gateway: ProcessGateway, record: ExecutionRecord): Promise<EvidenceCheck> {
  const failed = (summary: string, onChainSource = "unavailable"): EvidenceCheck =>
    ({ status: "error", summary, onChainHash: "", onChainSource, checkedAt: new Date().toISOString() });
  let commitment;
  try {
    commitment = await gateway.getEvidenceCommitment(record);
  } catch (error) {
    return failed(`Could not read the on-chain commitment: ${error instanceof Error ? error.message : "unknown error"}`);
  }
  if (!commitment.hash) return failed("The ledger records no evidence commitment for this step.", commitment.source);
  return verifyStoredEvidence({
    store: gateway.evidenceStore,
    onChainHash: commitment.hash,
    onChainSource: commitment.source,
    expected: { instanceId: record.instanceId, step: record.step, taskId: record.taskId },
  });
}

function CheckResult({ check }: { check: EvidenceCheck }) {
  const { label, tone } = statusText[check.status];
  return <div className={`evidence-check ${tone}`}>
    <strong>{tone === "ok" ? "✓" : tone === "bad" ? "✕" : "!"} {label}</strong>
    <p>{check.summary}</p>
    <dl>
      {check.onChainHash && <><dt>On-chain</dt><dd><code>{check.onChainHash}</code></dd></>}
      {check.manifestHash && <><dt>Manifest</dt><dd><code className={check.manifestHash === check.onChainHash ? "match" : "differ"}>{check.manifestHash}</code></dd></>}
      {check.expectedFileHash && <><dt>File (manifest)</dt><dd><code>{check.expectedFileHash}</code></dd></>}
      {check.fileHash && <><dt>File (recomputed)</dt><dd><code className={check.fileHash === check.expectedFileHash ? "match" : "differ"}>{check.fileHash}</code></dd></>}
    </dl>
    {check.fileUrl && <a href={check.fileUrl} download={check.manifest?.fileName}>Open {check.manifest?.fileName ?? "evidence"}</a>}
  </div>;
}

const database = new ProcessDatabaseApi();

type DbState =
  | { kind: "idle" | "syncing" }
  | { kind: "synced"; process: DbProcess }
  | { kind: "disabled" | "error"; message: string };

/** Cardano gateways expose the process id (thread-token policy) and their network; the simulator does not. */
async function processIdOf(gateway: ProcessGateway): Promise<string | null> {
  const candidate = gateway as ProcessGateway & { getProcessId?: () => Promise<string | null> };
  return candidate.getProcessId ? candidate.getProcessId().catch(() => null) : null;
}

function networkOf(gateway: ProcessGateway): string {
  return (gateway as ProcessGateway & { network?: { id?: string } }).network?.id ?? "preview";
}

function ModelNote({ process }: { process: DbProcess }) {
  const model = process.model;
  if (!model) return <li>Model hash {process.modelHash.slice(0, 12)}… is not a registered BPMN model.</li>;
  if (model.placeholder) return <li>This process carries the placeholder model hash from before models/document-approval-v1.bpmn existed.</li>;
  return <li>Model: {model.file} ({process.modelHash.slice(0, 12)}…){model.problems.length ? `, ${model.problems.length} inconsistencies with the implementation` : ", consistent with the implementation"}.</li>;
}

/** " · latest step 3 blocks deep (included)" as of the last sync. */
function depthNote(process: DbProcess): string {
  const latest = process.transitions.at(-1);
  if (!latest || latest.depth == null) return "";
  return ` · latest step ${latest.depth} block${latest.depth === 1 ? "" : "s"} deep (${latest.confirmation})`;
}

function DbBadge({ db, txHash }: { db: DbState; txHash: string }) {
  if (db.kind !== "synced") return null;
  const row = db.process.transitions.find((item) => item.txHash === txHash);
  if (!row) return <span className="db-badge warn">not in database</span>;
  const depth = row.depth != null ? ` · ${row.confirmation}, ${row.depth} deep` : "";
  if (!row.evidenceHash) return <span className="db-badge">in database{depth}</span>;
  const status = row.evidence?.status;
  return <span className={`db-badge ${status === "confirmed" ? "ok" : "warn"}`}>
    {status === "confirmed" ? "evidence confirmed in database" : status ? `evidence ${status}` : "evidence not received"}
    {row.lastCheck ? ` · last check: ${row.lastCheck.result.replace(/_/g, " ")}` : ""}{depth}
  </span>;
}

function revoke(check: CheckState | undefined) {
  if (check && check !== "checking" && check.fileUrl) URL.revokeObjectURL(check.fileUrl);
}

export function History({ records, gateway }: { records: ExecutionRecord[]; gateway: ProcessGateway }) {
  const [checks, setChecks] = useState<Record<string, CheckState>>({});
  const withEvidence = records.filter((record) => record.evidenceManifestHash);
  const [db, setDb] = useState<DbState>({ kind: "idle" });
  const [processId, setProcessId] = useState<string | null>(null);

  const network = networkOf(gateway);
  const chainLabel = network === "devkit" ? "DevKit" : "Preview";
  const [serverCheck, setServerCheck] = useState<IntegrityReport | "checking" | string | null>(null);

  async function syncDatabase(policyId: string) {
    setDb({ kind: "syncing" });
    try {
      await database.sync(policyId, network);
      setDb({ kind: "synced", process: await database.getProcess(policyId, network) });
    } catch (error) {
      setDb(error instanceof DatabaseDisabledError
        ? { kind: "disabled", message: error.message }
        : { kind: "error", message: error instanceof Error ? error.message : "Database sync failed." });
    }
  }

  // Each new confirmed step is mirrored into the database from the chain (server-side Koios read).
  const latestTx = records.at(-1)?.txHash;
  useEffect(() => {
    let cancelled = false;
    void processIdOf(gateway).then((id) => {
      if (cancelled) return;
      setProcessId(id);
      if (id && latestTx) void syncDatabase(id); else setDb({ kind: "idle" });
    });
    return () => { cancelled = true; };
  }, [gateway, latestTx]);

  async function runServerCheck(policyId: string) {
    setServerCheck("checking");
    try {
      setServerCheck(await database.check(policyId, network));
      setDb({ kind: "synced", process: await database.getProcess(policyId, network) });
    } catch (error) {
      setServerCheck(error instanceof Error ? error.message : "Server check failed.");
    }
  }

  // Results belong to one ledger view; drop them (and their object URLs) when the gateway changes.
  useEffect(() => {
    setChecks((current) => { Object.values(current).forEach(revoke); return {}; });
  }, [gateway]);

  async function verify(record: ExecutionRecord) {
    setChecks((current) => ({ ...current, [record.txHash]: "checking" }));
    const result = await checkRecord(gateway, record);
    setChecks((current) => { revoke(current[record.txHash]); return { ...current, [record.txHash]: result }; });
    // Log the outcome for the audit trail; the check itself never depends on the database.
    if (processId) {
      await database.recordVerification(record.txHash, result, network).catch(() => null);
      if (db.kind === "synced") setDb({ kind: "synced", process: await database.getProcess(processId, network).catch(() => db.process) });
    }
  }

  return <section className="panel history-panel">
    <div className="panel-heading"><div><p className="eyebrow">From confirmed transactions</p><h2>Execution history</h2></div>
      <div className="heading-actions">
        {withEvidence.length > 0 && <button className="verify-button" onClick={() => withEvidence.forEach((record) => void verify(record))}>Verify all evidence</button>}
        <span className="record-count">{records.length} records</span>
      </div>
    </div>
    {processId && <div className={`db-status ${db.kind}`}>
      <span>Process database: {db.kind === "synced" ? `${db.process.transitions.length} transitions synced from ${chainLabel}${db.process.syncedAt ? ` at ${new Date(db.process.syncedAt).toLocaleTimeString()}` : ""}${depthNote(db.process)}`
        : db.kind === "syncing" ? `syncing from ${chainLabel}…`
        : db.kind === "disabled" || db.kind === "error" ? db.message : "not synced"}</span>
      <span className="db-actions">
        <button className="verify-button" disabled={db.kind === "syncing"} onClick={() => void syncDatabase(processId)}>Sync now</button>
        {db.kind === "synced" && <button className="verify-button" disabled={serverCheck === "checking"} onClick={() => void runServerCheck(processId)}>{serverCheck === "checking" ? "Checking…" : "Server integrity check"}</button>}
      </span>
      {serverCheck && serverCheck !== "checking" && <p className={typeof serverCheck === "string" || serverCheck.failed ? "server-check bad" : "server-check ok"}>
        {typeof serverCheck === "string" ? serverCheck
          : `Server check (fresh chain read, every file re-hashed): ${serverCheck.verified}/${serverCheck.commitments} commitments verified${serverCheck.failed ? `; failed: ${serverCheck.results.filter((item) => item.status !== "verified").map((item) => `step ${item.step} ${item.status.replace(/_/g, " ")}`).join(", ")}` : ""}.`}
      </p>}
      {db.kind === "synced" && <ul><ModelNote process={db.process} />{db.process.warnings.map((warning) => <li key={warning}>{warning}</li>)}
        {(db.process.orphaned ?? []).map((item) => <li key={`${item.txHash}-${item.orphanedAt}`}>Rolled back: step {item.step} ({item.txHash.slice(0, 12)}…) {item.reason === "replaced" ? `was replaced by ${item.replacedBy?.slice(0, 12)}…` : "is no longer on chain"}.</li>)}</ul>}
    </div>}
    <div className="timeline">
      {[...records].reverse().map((record) => {
        const check = checks[record.txHash];
        return <article className="timeline-item" key={record.txHash}>
          <div className="timeline-marker">{record.step}</div>
          <div className="timeline-content">
            <div className="timeline-title"><strong>{record.taskLabel}</strong><span className="status"><i /> Confirmed</span></div>
            <p>{record.fromState ? `${stateLabels[record.fromState]} → ` : ""}{stateLabels[record.toState]} · {record.role}</p>
            <div className="hash-row">
              <code>{shortHash(record.txHash)}</code>
              {record.evidenceManifestHash && <code className="evidence">evidence {shortHash(record.evidenceManifestHash)}</code>}
              <DbBadge db={db} txHash={record.txHash} />
              {record.evidenceManifestHash && <button className="verify-button" disabled={check === "checking"} onClick={() => void verify(record)}>{check === "checking" ? "Verifying…" : check ? "Re-verify" : "Verify evidence"}</button>}
            </div>
            {record.actorKeyHash && <p className="mono">signer {shortHash(record.actorKeyHash)}{record.blockHeight != null ? ` · block ${record.blockHeight}` : ""}</p>}
            {record.evidenceManifestHash && !record.evidenceManifest && !check && <p className="evidence-missing">Manifest not found in the evidence store; only its hash is on-chain.</p>}
            {check && check !== "checking" && <CheckResult check={check} />}
            <time>{new Date(record.confirmedAt).toLocaleString()}</time>
          </div>
        </article>;
      })}
    </div>
  </section>;
}
