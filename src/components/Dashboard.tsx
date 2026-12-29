import { Fragment, useEffect, useState } from "react";
import { CANCEL, enabledTransitions, stateLabels, transitions } from "../domain/process";
import type { ProcessState } from "../domain/types";
import { DatabaseDisabledError, ProcessDatabaseApi, type DbProcess, type DbProcessSummary } from "../evidence/api";

const database = new ProcessDatabaseApi();
const NETWORKS = [{ id: "preview", label: "Cardano Preview" }, { id: "devkit", label: "Yaci DevKit" }];
const EXPLORER: Record<string, string> = { preview: "https://preview.cardanoscan.io/transaction/" };
const STATES = Object.keys(stateLabels) as ProcessState[];
const POLICY = /^[0-9a-f]{56}$/;

const stateLabel = (state: string) => stateLabels[state as ProcessState] ?? state;
const taskLabel = (taskId: string) => taskId === "create_process" ? "Create process" : taskId === "close_process" ? "Close process" : taskId === CANCEL.taskId ? CANCEL.label : transitions.find((t) => t.taskId === taskId)?.label ?? taskId;
/** The role(s) whose task is enabled in this state; at the end, the depositor until the process is closed. */
function waitingFor(row: DbProcessSummary) {
  if (row.status === "cancelled") return "—";
  const next = enabledTransitions(row.currentState as ProcessState);
  if (next.length) return [...new Set(next.map((t) => t.role))].join(" or ");
  return row.status === "finished" && row.closable ? "depositor (close)" : "—";
}
function when(value: string | null) {
  return value ? new Date(value).toLocaleString(undefined, { dateStyle: "short", timeStyle: "short" }) : "—";
}
function ada(lovelace: string | null | undefined) {
  return lovelace == null ? "—" : `${(Number(lovelace) / 1_000_000).toFixed(2)}`;
}
function evidenceNote(row: DbProcessSummary) {
  const { commitments, verified, failed } = row.evidence;
  if (!commitments) return "none";
  return `${verified}/${commitments} verified${failed ? `, ${failed} failed` : ""}`;
}

type Load = { kind: "loading" } | { kind: "ready"; rows: DbProcessSummary[] } | { kind: "disabled" | "error"; message: string };

/**
 * Dashboard of every process in the process database: where each one stands, who has to act,
 * its on-chain activity and the state of its evidence. The rows come from the PostgreSQL
 * projection, which is rebuilt from the chain ("Sync all from chain"); verifying evidence still
 * goes against the chain, through the server-side integrity check or the process view.
 */
export function Dashboard({ network: initialNetwork, onOpen }: {
  network: string;
  onOpen: (policyId: string, network: string) => void;
}) {
  const [network, setNetwork] = useState(initialNetwork);
  const [load, setLoad] = useState<Load>({ kind: "loading" });
  const [filter, setFilter] = useState<"all" | "active" | "finished" | "closed" | "cancelled">("all");
  const [expanded, setExpanded] = useState<{ policyId: string; process: DbProcess | null; error?: string } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [note, setNote] = useState("");
  const [addId, setAddId] = useState("");

  async function reload() {
    try {
      setLoad({ kind: "ready", rows: await database.listProcesses(network) });
    } catch (error) {
      setLoad(error instanceof DatabaseDisabledError ? { kind: "disabled", message: error.message }
        : { kind: "error", message: error instanceof Error ? error.message : "Could not read the process database." });
    }
  }
  useEffect(() => { setLoad({ kind: "loading" }); setExpanded(null); void reload(); }, [network]);

  async function work(label: string, action: () => Promise<string>) {
    setBusy(label);
    try { setNote(await action()); } catch (error) { setNote(error instanceof Error ? error.message : "The operation failed."); }
    finally { setBusy(null); await reload(); }
  }

  const syncAll = (rows: DbProcessSummary[]) => work("sync", async () => {
    let warnings = 0;
    for (const row of rows) warnings += (await database.sync(row.policyId, network)).warnings.length;
    return `Re-read ${rows.length} process(es) from the chain${warnings ? `, ${warnings} warning(s)` : ""}.`;
  });
  const addProcess = () => work("add", async () => {
    const id = addId.trim().toLowerCase();
    if (!POLICY.test(id)) throw new Error("A process id is the 56-character policy id of its thread token.");
    const result = await database.sync(id, network);
    setAddId("");
    return `Added ${id.slice(0, 12)}… from the chain: ${result.transitions} transaction(s).`;
  });
  const check = (policyId: string) => work(`check:${policyId}`, async () => {
    const report = await database.check(policyId, network);
    if (expanded?.policyId === policyId) setExpanded({ policyId, process: await database.getProcess(policyId, network) });
    return `Integrity check of ${policyId.slice(0, 12)}…: ${report.verified} of ${report.commitments} commitment(s) verified${report.failed ? `, ${report.failed} failed` : ""}.${report.validator === "unknown" ? " Warning: this process does not use our validator." : ""}`;
  });
  async function toggle(policyId: string) {
    if (expanded?.policyId === policyId) { setExpanded(null); return; }
    setExpanded({ policyId, process: null });
    try { setExpanded({ policyId, process: await database.getProcess(policyId, network) }); }
    catch (error) { setExpanded({ policyId, process: null, error: error instanceof Error ? error.message : "Could not load the process." }); }
  }

  const rows = load.kind === "ready" ? load.rows : [];
  const shown = rows.filter((row) => filter === "all" || row.status === filter);
  const active = rows.filter((row) => row.status === "active").length;
  const closed = rows.filter((row) => row.status === "closed").length;
  const cancelled = rows.filter((row) => row.status === "cancelled").length;
  const commitments = rows.reduce((sum, row) => sum + row.evidence.commitments, 0);
  const verified = rows.reduce((sum, row) => sum + row.evidence.verified, 0);
  const failed = rows.reduce((sum, row) => sum + row.evidence.failed, 0);
  const explorer = EXPLORER[network];

  return <section className="panel dashboard">
    <div className="panel-heading">
      <div><p className="eyebrow">Process database, rebuilt from the chain</p><h2>All processes</h2></div>
      <div className="mode-controls">
        <select aria-label="Network" value={network} onChange={(event) => setNetwork(event.target.value)}>
          {NETWORKS.map((item) => <option key={item.id} value={item.id}>{item.label}</option>)}
        </select>
        <button className="ghost" disabled={Boolean(busy)} onClick={() => void work("reload", async () => "Reloaded from the database.")}>Reload</button>
        <button className="ghost" disabled={Boolean(busy) || !rows.length} onClick={() => void syncAll(rows)}>{busy === "sync" ? "Syncing…" : "Sync all from chain"}</button>
      </div>
    </div>

    {load.kind === "loading" && <p className="dashboard-note">Loading…</p>}
    {(load.kind === "disabled" || load.kind === "error") && <p className="dashboard-note signer-hint">{load.message} The dashboard needs the evidence server with DATABASE_URL set.</p>}

    {load.kind === "ready" && <>
      <div className="metrics dashboard-metrics">
        <div><span>Processes</span><strong>{rows.length}</strong></div>
        <div><span>Running</span><strong>{active}</strong></div>
        <div><span>Finished</span><strong>{rows.length - active}{closed || cancelled ? ` (${[closed && `${closed} closed`, cancelled && `${cancelled} cancelled`].filter(Boolean).join(", ")})` : ""}</strong></div>
        <div><span>Evidence commitments</span><strong>{commitments}</strong></div>
        <div><span>Latest checks</span><strong className={failed ? "failed" : ""}>{verified} verified{failed ? `, ${failed} failed` : ""}</strong></div>
      </div>

      <div className="state-counts">
        {STATES.map((state) => {
          const count = rows.filter((row) => row.currentState === state).length;
          return <span key={state} className={count ? "has" : ""}>{stateLabel(state)} <b>{count}</b></span>;
        })}
      </div>

      <div className="mode-controls dashboard-filter">
        {(["all", "active", "finished", "closed", "cancelled"] as const).map((item) => <label key={item}><input type="radio" checked={filter === item} onChange={() => setFilter(item)} /> {item === "all" ? "All" : item === "active" ? "Running" : item === "finished" ? "Finished" : item === "closed" ? "Closed" : "Cancelled"}</label>)}
      </div>

      {shown.length ? <table className="dashboard-table">
        <thead><tr><th>Process id</th><th>Model</th><th>State</th><th>Step</th><th>Waiting for</th><th>Started</th><th>Last activity</th><th>Evidence</th><th>Fees (tADA)</th><th /></tr></thead>
        <tbody>{shown.map((row) => <Fragment key={row.policyId}>
          <tr className={expanded?.policyId === row.policyId ? "open" : ""}>
            <td><code title={row.policyId}>{row.policyId.slice(0, 12)}…</code>{row.orphaned > 0 && <small className="signer-hint"> {row.orphaned} rolled back</small>}{row.validator === "unknown" && <small className="failed"> not our validator</small>}{row.validator === null && <small> validator not checked, sync first</small>}</td>
            <td>{row.model ? (row.model.placeholder ? "placeholder" : row.model.modelId) : "unknown"}</td>
            <td><b>{stateLabel(row.currentState)}</b>{row.status === "closed" || row.status === "cancelled" ? `, ${row.status}` : ""}</td>
            <td>{row.currentStep}</td>
            <td className="role-cell">{waitingFor(row)}</td>
            <td>{when(row.startedAt)}</td>
            <td>{when(row.lastActivity)}</td>
            <td className={row.evidence.failed ? "failed" : ""}>{evidenceNote(row)}</td>
            <td>{ada(row.feesLovelace)}</td>
            <td className="row-actions">
              <button className="text-button" onClick={() => void toggle(row.policyId)}>{expanded?.policyId === row.policyId ? "Hide" : "History"}</button>
              <button className="text-button" disabled={Boolean(busy)} onClick={() => void check(row.policyId)}>{busy === `check:${row.policyId}` ? "Checking…" : "Check"}</button>
              <button className="text-button" onClick={() => onOpen(row.policyId, network)}>Open</button>
            </td>
          </tr>
          {expanded?.policyId === row.policyId && <tr className="detail"><td colSpan={10}>
            {expanded.error ? <p className="signer-hint">{expanded.error}</p> : !expanded.process ? <p>Loading…</p> :
              <table className="negative-table">
                <thead><tr><th>Step</th><th>Task</th><th>Signed by</th><th>Transition</th><th>Block time</th><th>Transaction</th><th>Evidence</th><th>Latest check</th></tr></thead>
                <tbody>{expanded.process.transitions.map((t) => <tr key={t.txHash}>
                  <td>{t.step}</td>
                  <td>{taskLabel(t.taskId)}</td>
                  <td className="role-cell">{(t.signers ?? [t.role ?? "—"]).join(" and ")}</td>
                  <td>{t.taskId === "close_process" || t.taskId === CANCEL.taskId ? "token burned, deposit returned" : <>{t.fromState ? stateLabel(t.fromState) : "—"} → {t.toState ? stateLabel(t.toState) : "—"}</>}</td>
                  <td>{when(t.blockTime)}</td>
                  <td>{explorer ? <a href={`${explorer}${t.txHash}`} target="_blank" rel="noreferrer"><code>{t.txHash.slice(0, 12)}…</code></a> : <code>{t.txHash.slice(0, 12)}…</code>}{t.confirmation ? <small> {t.confirmation}</small> : null}</td>
                  <td>{!t.evidenceHash ? "—" : t.evidence?.files.length ? `${t.evidence.files.map((file) => file.fileName).join(", ")} (${t.evidence.status})` : "not received"}</td>
                  <td className={t.lastCheck && t.lastCheck.result !== "verified" ? "failed" : ""}>{t.lastCheck ? `${t.lastCheck.result.replace(/_/g, " ")}, ${when(t.lastCheck.checkedAt)}` : t.evidenceHash ? "not checked" : "—"}</td>
                </tr>)}</tbody>
              </table>}
          </td></tr>}
        </Fragment>)}</tbody>
      </table> : <p className="dashboard-note">{rows.length ? "No process matches the filter." : "No process in the database for this network yet. Add one by its id below, or open a process in the process view."}</p>}

      <form className="track-form dashboard-add" onSubmit={(event) => { event.preventDefault(); void addProcess(); }}>
        <input className="mono" placeholder="Add a process by its id (policy id)" value={addId} onChange={(event) => setAddId(event.target.value)} />
        <button className="ghost" disabled={Boolean(busy) || !addId.trim()}>{busy === "add" ? "Reading chain…" : "Add from chain"}</button>
      </form>
    </>}
    {note && <p className="dashboard-note">{note}</p>}
  </section>;
}
