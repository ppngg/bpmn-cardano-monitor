import { Fragment, useEffect, useMemo, useRef, useState } from "react";
import { CANCEL, enabledTransitions, isEndState, stateLabels } from "./domain/process";
import type { ExecutionRecord, ProcessInstance, Role, RoleAssignments, TaskId } from "./domain/types";
import { SimulationGateway } from "./chain/simulation";
import type { ProcessGateway } from "./chain/gateway";
import type { CardanoGateway, PreparedTransaction, WrongWalletResult, WrongWalletVariant } from "./chain/cardano";
import { ProcessDiagram } from "./components/ProcessDiagram";
import { Evidence, EvidenceFiles } from "./components/Evidence";
import { checkCommitment } from "./evidence/check-record";
import type { EvidenceCheck } from "./evidence/verify";
import { History } from "./components/History";
import type { PendingSignature } from "./evidence/coordination";
import { Dashboard } from "./components/Dashboard";
import type { devkitNetwork as DevkitNetworkFactory } from "./cardano/network";
import "./styles.css";
import "./mode.css";

const roles: Role[] = ["applicant", "reviewer", "manager", "archivist"];
const DEVKIT_PREFIX = "devkit:";
const EXPLORER = "https://preview.cardanoscan.io/transaction/";
const NEGATIVE_KEY = "bpmn-cardano-monitor.negative-tests";
/**
 * Experiment mode (`?experiments` in the URL, or VITE_EXPERIMENTS=1) shows the researcher's tools:
 * the dry-run switch, the "switch account" hints and the wrong-wallet negative tests. Without it the
 * app is in demonstration mode: each connected wallet sees only the tasks of its own role.
 */
const EXPERIMENTS = new URLSearchParams(window.location.search).has("experiments") || import.meta.env.VITE_EXPERIMENTS === "1";

function detectedWallets(): { id: string; name: string }[] {
  const cardano = (window as Window & { cardano?: Record<string, { name?: string; apiVersion?: string }> }).cardano;
  return Object.entries(cardano ?? {})
    .filter(([, value]) => typeof value?.apiVersion === "string")
    .map(([id, value]) => ({ id, name: value.name ?? id }));
}

/** Shows the second signer what they are about to sign for, before they press the button. */
function PendingEvidence({ hash, gateway, step, taskId, instanceId, history }: {
  hash: string | null; gateway: ProcessGateway; step: number; taskId: PendingSignature["taskId"]; instanceId: string; history: ExecutionRecord[];
}) {
  const [check, setCheck] = useState<EvidenceCheck | null>(null);
  useEffect(() => {
    setCheck(null);
    if (hash) void checkCommitment({ store: gateway.evidenceStore, onChainHash: hash, onChainSource: "the transaction to sign", record: { instanceId, step, taskId }, history }).then(setCheck);
  }, [hash, gateway, step, taskId, instanceId, history]);
  if (!hash) return null;
  return check ? <EvidenceFiles check={check} /> : <p>Checking the evidence…</p>;
}

export default function App() {
  const [gateway, setGateway] = useState<ProcessGateway>(() => new SimulationGateway());
  const [mode, setMode] = useState<"simulation" | "cardano">("simulation");
  const [walletId, setWalletId] = useState<string | null>(null);
  /** "dashboard" lists every process in the database; "process" and "evidence" show the open one. */
  const [view, setView] = useState<"process" | "evidence" | "dashboard">(() => new URLSearchParams(window.location.search).has("dashboard") ? "dashboard" : "process");
  const wallets = useMemo(() => detectedWallets(), []);
  const [instance, setInstance] = useState<ProcessInstance | null>(null);
  const [history, setHistory] = useState<ExecutionRecord[]>([]);
  const [role, setRole] = useState<Role>("applicant");
  const [taskId, setTaskId] = useState<TaskId | "">("");
  const [files, setFiles] = useState<File[]>([]);
  const [depositor, setDepositor] = useState<string | null>(null);
  /** False for processes of the first contract version, which can only be read. */
  const [canContinue, setCanContinue] = useState(true);
  /** Half-signed transaction of a two-person task, if one is waiting. */
  const [halfSigned, setHalfSigned] = useState<PendingSignature | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("Ready to create a process instance.");
  const [cardano, setCardano] = useState<CardanoGateway | null>(null);
  const [assignments, setAssignments] = useState<RoleAssignments>({});
  const [trackId, setTrackId] = useState("");
  const [processId, setProcessId] = useState<string | null>(null);
  const [roleKeys, setRoleKeys] = useState<Record<Role, string> | null>(null);
  const [warnings, setWarnings] = useState<string[]>([]);
  const [prepared, setPrepared] = useState<PreparedTransaction | null>(null);
  const [dryRunOnly, setDryRunOnly] = useState(EXPERIMENTS);
  const [negativeTests, setNegativeTests] = useState<WrongWalletResult[]>(() => JSON.parse(localStorage.getItem(NEGATIVE_KEY) ?? "[]") as WrongWalletResult[]);
  const available = useMemo(() => instance && !instance.closedTxHash ? enabledTransitions(instance.currentState) : [], [instance]);
  /** One DevKit network object per page, so cached parameters and known UTxOs survive role switches. */
  const devkit = useRef<ReturnType<typeof DevkitNetworkFactory> | null>(null);
  const networkLabel = cardano?.network.label ?? "Preview";
  const isDevkit = cardano?.network.id === "devkit";

  async function refresh() {
    try {
      setInstance(await gateway.getInstance());
      setHistory(await gateway.getHistory());
      if (cardano && gateway === cardano) {
        setProcessId(await cardano.getProcessId());
        setRoleKeys(await cardano.getRoles());
        setWarnings(await cardano.getWarnings());
        setDepositor(await cardano.getDepositor());
        setCanContinue(await cardano.canContinue());
        setHalfSigned(await cardano.getPendingSignature());
      } else {
        setProcessId(null); setRoleKeys(null); setWarnings([]); setDepositor(null); setCanContinue(true); setHalfSigned(null);
      }
    } catch (error) {
      setInstance(null); setHistory([]);
      // Keep the tracked id visible so the user can stop tracking a process that cannot be rebuilt.
      setProcessId(cardano && gateway === cardano ? await cardano.getProcessId().catch(() => null) : null);
      setMessage(error instanceof Error ? `Could not rebuild the process from the chain: ${error.message}` : "Could not read the chain.");
    }
  }

  useEffect(() => { void refresh(); }, [gateway]);
  const visibleKey = useMemo(() => {
    const key = cardano?.connectedKeyHash;
    const mine = mode === "cardano" && !EXPERIMENTS && roleKeys && key ? available.filter((item) => roleKeys[item.role] === key) : available;
    return mine.map((item) => `${item.taskId}:${item.role}`).join(",");
  }, [available, cardano, mode, roleKeys]);
  useEffect(() => {
    const [first] = visibleKey ? visibleKey.split(",") : [];
    const [firstTask, firstRole] = first ? first.split(":") : [];
    setTaskId((firstTask ?? "") as TaskId | ""); setRole((firstRole ?? "applicant") as Role); setFiles([]);
  }, [instance?.currentState, visibleKey]);

  async function run(action: () => Promise<unknown>, success: string | (() => string)) {
    setBusy(true);
    try { await action(); await refresh(); setMessage(typeof success === "string" ? success : success()); }
    catch (error) { setMessage(error instanceof Error ? error.message : "The operation failed."); }
    finally { setBusy(false); }
  }

  async function connect(walletId: string) {
    setBusy(true);
    const devkitRole = walletId.startsWith(DEVKIT_PREFIX) ? walletId.slice(DEVKIT_PREFIX.length) as Role : null;
    setMessage(devkitRole ? "Opening the DevKit devnet wallet…" : "Requesting Preview wallet access…");
    try {
      const [{ connectPreviewWallet }, { CardanoGateway }] = await Promise.all([
        import("./cardano/wallet"),
        import("./chain/cardano"),
      ]);
      let next: CardanoGateway;
      if (devkitRole) {
        const [{ devkitNetwork }, { connectDevkitWallet }] = await Promise.all([import("./cardano/network"), import("./cardano/devkit-wallet")]);
        devkit.current ??= devkitNetwork();
        const connected = await connectDevkitWallet(devkitRole, devkit.current.fetcher);
        next = new CardanoGateway(connected, setMessage, undefined, devkit.current);
        const funds = await connected.wallet.getUtxos().catch(() => null);
        setMessage(funds === null
          ? "Opened the DevKit wallet, but Yaci Store did not answer. Is the devnet running with Yaci Store?"
          : `DevKit ${devkitRole} account ${connected.address.slice(0, 20)}… (key ${connected.paymentKeyHash.slice(0, 10)}…): ${funds.length} UTxO(s).${funds.length < 2 ? " Press \"Fund from DevKit\" first." : ""}`);
      } else {
        const connected = await connectPreviewWallet(walletId);
        next = new CardanoGateway(connected, setMessage);
        setMessage(`Connected ${walletId} (key ${connected.paymentKeyHash.slice(0, 10)}…) to Cardano Preview.`);
      }
      setWalletId(walletId);
      setMode("cardano");
      setCardano(next);
      setPrepared(null);
      setGateway(next);
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Wallet connection failed.");
    } finally {
      setBusy(false);
    }
  }

  /** Opens a process without a wallet: everything can be read and checked, nothing signed. */
  async function openProcess(policyId: string, network: string) {
    setView("process");
    if (cardano && cardano.network.id === network) { await run(() => cardano.trackProcessOrCreationTx(policyId), "Process rebuilt from the chain."); return; }
    setBusy(true);
    try {
      const [{ CardanoGateway }, networks, { readOnlyWallet }] = await Promise.all([import("./chain/cardano"), import("./cardano/network"), import("./cardano/wallet")]);
      if (network === "devkit") devkit.current ??= networks.devkitNetwork();
      const next = new CardanoGateway(readOnlyWallet, setMessage, undefined, network === "devkit" ? devkit.current! : networks.previewNetwork());
      await next.trackProcessOrCreationTx(policyId);
      setWalletId(null); setMode("cardano"); setCardano(next); setPrepared(null); setGateway(next);
      setMessage("Opened for reading. Connect a wallet to act on this process.");
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "The process could not be opened.");
    } finally {
      setBusy(false);
    }
  }

  /** Dry run: build and evaluate only. Nothing reaches the wallet, the evidence server or the chain. */
  async function prepare(action: () => Promise<PreparedTransaction>) {
    setBusy(true);
    try {
      const next = await action();
      setPrepared(next);
      setMessage(`Dry run OK: ${next.label} built and evaluated. Not signed, not submitted.`);
    } catch (error) {
      setPrepared(null);
      setMessage(error instanceof Error ? `Dry run failed: ${error.message}` : "Dry run failed.");
    } finally {
      setBusy(false);
    }
  }

  async function signAndSubmit() {
    if (!cardano || !prepared) return;
    const current = prepared;
    let waitsFor: Role[] = [];
    await run(async () => {
      try {
        const result = await cardano.signAndSubmit(current);
        if ("awaiting" in result) waitsFor = result.awaiting;
      }
      finally { if (!cardano.isPending(current)) setPrepared(null); } // submitted: never offer it again
    }, () => waitsFor.length ? `Signed. ${current.label} is sent to the chain when the ${waitsFor.join(" and ")} has signed too.`
      : `${current.label} signed, submitted and confirmed: ${current.txHash}`);
  }

  /** DevKit only: faucet top-up of the connected account (spendable funds + a collateral UTxO). */
  async function fundDevkit() {
    if (!devkit.current || !cardano) return;
    const { fundDevkitAccount } = await import("./cardano/devkit-wallet");
    await run(() => fundDevkitAccount(cardano.connectedAddress, devkit.current!.fetcher), "Funded from the DevKit faucet: 1,000 ADA plus a 10 ADA collateral UTxO.");
  }

  /** DevKit only: one account per role, so every role signs with its own key. */
  async function useDevkitRoleAccounts() {
    if (!devkit.current) return;
    const { devkitRoleAddresses } = await import("./cardano/devkit-wallet");
    setAssignments(await devkitRoleAddresses(devkit.current.fetcher));
    setMessage("Role keys set to the four DevKit accounts. Fund each account (switch role in the wallet menu) before it signs.");
  }

  /** Separation-of-duties negative test: try the enabled step with the wrong wallet and record what rejects it. */
  async function tryWrongWallet(variant: WrongWalletVariant) {
    if (!cardano || !instance || !taskId) return;
    setBusy(true);
    try {
      const result = await cardano.attemptWrongWallet({ instanceId: instance.instanceId, taskId, role }, variant);
      const all = [...negativeTests, result];
      setNegativeTests(all);
      localStorage.setItem(NEGATIVE_KEY, JSON.stringify(all));
      setMessage(`Negative test ${result.id}: ${result.outcome}. ${result.node}`);
      await refresh();
    } catch (error) {
      setMessage(error instanceof Error ? `Negative test could not run: ${error.message}` : "Negative test could not run.");
    } finally {
      setBusy(false);
    }
  }

  function downloadNegativeTests() {
    const url = URL.createObjectURL(new Blob([JSON.stringify(negativeTests, null, 2)], { type: "application/json" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = `wrong-wallet-tests-${new Date().toISOString().replace(/[:.]/g, "-")}.json`;
    link.click();
    URL.revokeObjectURL(url);
  }

  function discardPrepared() {
    if (cardano && prepared) cardano.discard(prepared);
    setPrepared(null);
  }

  function useSimulation() {
    setWalletId(null);
    setMode("simulation");
    setCardano(null);
    setPrepared(null);
    setGateway(new SimulationGateway());
    setMessage("Simulation mode enabled.");
  }

  const myKey = cardano?.connectedKeyHash;
  /** The roles the connected wallet holds in this process (demonstration mode shows only their tasks). */
  const myRoles = mode === "cardano" && roleKeys && myKey ? roles.filter((item) => roleKeys[item] === myKey) : [];
  const roleView = mode === "cardano" && !EXPERIMENTS && Boolean(roleKeys);
  const closed = Boolean(instance?.closedTxHash);
  const canCancel = Boolean(mode === "cardano" && instance && !closed && !isEndState(instance.currentState) && canContinue && !halfSigned && depositor && depositor === myKey);
  const finished = Boolean(instance && isEndState(instance.currentState));
  const readOnly = mode === "cardano" && (!canContinue || !cardano?.connectedKeyHash);
  const tasks = readOnly || halfSigned ? [] : roleView ? available.filter((item) => myRoles.includes(item.role)) : available;
  const halfSignedTask = !halfSigned ? undefined : halfSigned.taskId === CANCEL.taskId ? CANCEL : available.find((item) => item.taskId === halfSigned.taskId);
  const firstSigner = halfSignedTask?.signers[0];
  const iSignSecond = Boolean(halfSignedTask?.signers.slice(1).some((item) => roleKeys?.[item as Role] === myKey));
  const iSignedFirst = Boolean(halfSigned && halfSigned.firstSigner === myKey);
  const selected = tasks.find((item) => item.taskId === taskId);
  const signerMismatch = EXPERIMENTS && mode === "cardano" && selected && roleKeys && myKey && (roleKeys[selected.role] !== myKey);
  const waitingFor = available.map((item) => `${item.role} (${item.label})`).join(" or ");

  return <div className="app-shell">
    <header className="topbar">
      <strong>BPMN Process Monitor</strong>
      <nav className="view-tabs">
        <button className={view === "dashboard" ? "current" : ""} onClick={() => setView("dashboard")}>All processes</button>
        <button className={view === "process" ? "current" : ""} onClick={() => setView("process")}>Process</button>
        {instance && <button className={view === "evidence" ? "current" : ""} onClick={() => setView("evidence")}>Evidence</button>}
      </nav>
      <span className="network">Network: {mode === "cardano" ? (isDevkit ? "Yaci DevKit (local devnet)" : "Cardano Preview") : "simulation"}</span>
    </header>

    <main id="top">
      {view === "dashboard" ? <>
        <Dashboard network={cardano?.network.id ?? "preview"} onOpen={(policyId, network) => void openProcess(policyId, network)} />
        <p className="dashboard-note">{message}</p>
      </> : view === "evidence" && instance ? <Evidence records={history} gateway={gateway} explorer={mode === "cardano" && !isDevkit ? EXPLORER : undefined} /> : <>
      <section className="controls">
        <div className="hero-actions">
          <div className="mode-controls">
            <select aria-label="Connect a Cardano wallet" disabled={busy} value={walletId ?? ""} onChange={(event) => { if (event.target.value) void connect(event.target.value); }}>
              <option value="">Connect a wallet</option>
              <optgroup label="Cardano Preview (browser wallet)">
                {wallets.length ? wallets.map((wallet) => <option key={wallet.id} value={wallet.id}>{wallet.name}</option>) : <option disabled>No CIP-30 wallet detected</option>}
              </optgroup>
              <optgroup label="Yaci DevKit (local devnet)">
                {roles.map((item) => <option key={item} value={`${DEVKIT_PREFIX}${item}`}>DevKit wallet · {item}</option>)}
              </optgroup>
            </select>
            {isDevkit && <button className="text-button" disabled={busy} title="Top up this DevKit account from the devnet faucet" onClick={() => void fundDevkit()}>Fund from DevKit</button>}
            {mode === "cardano" && EXPERIMENTS && <label className="dry-run-toggle" title="When on, transactions are only built and evaluated; signing is disabled."><input type="checkbox" checked={dryRunOnly} onChange={(event) => setDryRunOnly(event.target.checked)} /> Dry-run mode</label>}
            {mode === "cardano" && walletId && !isDevkit && <button className="text-button" disabled={busy} title="After switching account in the wallet extension" onClick={() => void connect(walletId)}>Reconnect</button>}
            {mode === "cardano" && <button className="text-button" disabled={busy} onClick={useSimulation}>Use simulator</button>}
          </div>
          {!instance ? <>
            {mode === "cardano" && processId && <div className="mode-controls">
              <span className="wallet-note" title={processId}>Tracking {processId.slice(0, 12)}…</span>
              <button className="ghost" disabled={busy} onClick={() => run(() => gateway.reset(), "Stopped tracking locally; the process is still on-chain.")}>Stop tracking</button>
            </div>}
            {mode === "cardano" && <div className="role-setup">
              <p className="eyebrow">Role keys (blank = connected wallet)</p>
              {isDevkit && <button className="text-button" type="button" disabled={busy} onClick={() => void useDevkitRoleAccounts()}>Use the four DevKit role accounts</button>}
              {roles.map((item) => <label key={item}>{item}<input className="mono" placeholder="addr_test1… or key hash" value={assignments[item] ?? ""} onChange={(event) => setAssignments({ ...assignments, [item]: event.target.value })} /></label>)}
              {(() => { const filled = roles.map((item) => assignments[item]?.trim() || cardano?.connectedAddress).filter(Boolean);
                return new Set(filled).size < filled.length && <p className="signer-hint">Every role needs its own address, because some tasks need two signatures.</p>; })()}
              <p className="wallet-note">The connected wallet pays a deposit of exactly 3 tADA. It gets the deposit back when the process is closed or cancelled. It cannot be the manager's wallet, because cancelling needs both.</p>
            </div>}
            {mode === "cardano" && cardano && !cardano.connectedKeyHash ? null : mode === "cardano" && cardano
              ? <button className="primary" disabled={busy || Boolean(prepared)} onClick={() => prepare(() => cardano.prepareCreateProcess(assignments))}>{EXPERIMENTS ? <>Build &amp; evaluate creation (dry run)</> : "Prepare process creation"} <span>→</span></button>
              : <button className="primary" disabled={busy} onClick={() => run(() => gateway.createProcess("applicant", assignments), "Process created and confirmed.")}>Create process instance <span>→</span></button>}
            {mode === "cardano" && cardano && <form className="track-form" onSubmit={(event) => { event.preventDefault(); void run(() => cardano.trackProcessOrCreationTx(trackId), "Process rebuilt from the chain."); }}>
              <input className="mono" placeholder="Process id (policy id) or creation tx hash" value={trackId} onChange={(event) => setTrackId(event.target.value)} />
              <button className="ghost" disabled={busy || !trackId.trim()}>Load from chain</button>
            </form>}
          </>
          : <div className="mode-controls">
            {mode === "cardano" && <button className="ghost" disabled={busy} onClick={() => run(async () => { await cardano?.snapshot(true); }, "Rebuilt from the chain.")}>Refresh from chain</button>}
            <button className="ghost" disabled={busy} onClick={() => run(() => gateway.reset(), mode === "cardano" ? "Stopped tracking locally; the process is still on-chain." : "Demonstration reset.")}>{mode === "cardano" ? "Stop tracking" : "Reset demonstration"}</button>
          </div>}
          <p>{message}</p>
        </div>
      </section>

      {mode === "cardano" && prepared && <section className="panel prepared-panel">
        <div className="panel-heading"><div><p className="eyebrow">{EXPERIMENTS ? "Dry run · build and evaluate only" : "Review before signing"}</p><h2>{prepared.label}</h2></div><span className="prepared-status">{EXPERIMENTS ? "Built ✓ Evaluated ✓ · Not signed · Not submitted" : "Checked against the contract ✓ · Not signed yet"}</span></div>
        <dl className="prepared-facts">
          {prepared.kind === "close_process" || prepared.label === CANCEL.label ? <><dt>Effect</dt><dd>{prepared.label === CANCEL.label ? "Ends the process here for good, burns" : "Burns"} the process token and returns the 3 tADA deposit to {prepared.kind === "co_sign" ? "the account that paid it" : "this wallet"}</dd></>
            : <><dt>Transition</dt><dd>{prepared.fromState ? stateLabels[prepared.fromState] : "—"} → {stateLabels[prepared.toState]}</dd></>}
          {prepared.waitsFor.length > 0 && <><dt>Second signature</dt><dd>The {prepared.waitsFor.join(" and ")} must sign too. Until then nothing reaches the chain, so do not spend from this wallet.</dd></>}
          {prepared.kind === "co_sign" && <><dt>First signature</dt><dd>Valid. {prepared.label === CANCEL.label ? "The transaction only cancels this process and returns the deposit." : "The transaction does only this task, and its evidence matches."}</dd></>}
          <dt>Tx hash (after signing)</dt><dd><code>{prepared.txHash}</code></dd>
          <dt>Fee</dt><dd>{(Number(prepared.feeLovelace) / 1_000_000).toFixed(6)} tADA ({prepared.feeLovelace} lovelace)</dd>
          <dt>Size</dt><dd>{prepared.sizeBytes.toLocaleString()} bytes</dd>
          {prepared.scripts.map((script) => <Fragment key={`${script.purpose}${script.index}`}><dt>Script {script.purpose} #{script.index}</dt><dd>mem {Number(script.mem).toLocaleString()} · cpu {Number(script.steps).toLocaleString()}</dd></Fragment>)}
          {prepared.evidenceManifestHash && <><dt>Evidence commitment</dt><dd><code>{prepared.evidenceManifestHash}</code><br /><small>{prepared.kind === "co_sign" ? "Already stored by the first signer." : <>Uploaded to {gateway.evidenceStore.label ?? "the evidence store"} only when you sign.</>}</small></dd></>}
          <dt>Built at</dt><dd>{new Date(prepared.builtAt).toLocaleString()}</dd>
        </dl>
        <div className="mode-controls">
          <button className="primary" disabled={busy || dryRunOnly} onClick={() => void signAndSubmit()}>{prepared.waitsFor.length ? "Sign and pass on" : `Sign and submit to ${networkLabel}`} <span>→</span></button>
          <button className="ghost" disabled={busy} onClick={discardPrepared}>Discard</button>
        </div>
        {dryRunOnly && <p className="signer-hint">Dry-run mode is on, so signing is disabled. Turn it off to sign and submit this transaction.</p>}
      </section>}

      {instance ? <>
        <section className="metrics">
          <div><span>Current state</span><strong>{stateLabels[instance.currentState]}</strong></div>
          <div><span>Completed steps</span><strong>{instance.step}</strong></div>
          <div><span>Process instance</span><strong className="mono">{instance.instanceId}</strong></div>
          <div><span>Ledger status</span><strong className="confirmed">{closed ? `${finished ? "Closed" : "Cancelled"}, deposit returned` : finished && canContinue && mode === "cardano" ? "Confirmed, deposit locked" : "Confirmed"}</strong></div>
        </section>

        {mode === "cardano" && processId && <section className="panel chain-panel">
          <div className="panel-heading"><div><p className="eyebrow">Rebuilt from {networkLabel} via {cardano?.network.indexLabel ?? "Koios"}</p><h2>Process id and roles</h2></div><code title="Thread token policy id; paste it on another device to load this process">{processId}</code></div>
          {roleKeys && <ul className="role-keys">{roles.map((item) => <li key={item}><span>{item}</span><code>{roleKeys[item]}</code>{roleKeys[item] === myKey && <b>{EXPERIMENTS ? "connected" : "you"}</b>}</li>)}</ul>}
          {depositor && <p className="deposit-line">Deposit {closed ? "of 3 tADA returned to" : "3 tADA, paid by"} <code>{depositor}</code>{depositor === myKey ? <b> you</b> : null}</p>}
          {warnings.length > 0 && <ul className="chain-warnings">{warnings.map((warning) => <li key={warning}>⚠ {warning}</li>)}</ul>}
        </section>}

        <section className="panel process-panel"><div className="panel-heading"><div><p className="eyebrow">Document approval{canContinue ? "" : ", first contract version"}</p><h2>Process diagram</h2></div><code>{instance.modelHash.slice(0, 13)}…</code></div><ProcessDiagram current={instance.currentState} history={history} closed={closed} version={canContinue ? 2 : 1} /></section>

        <div className="workspace">
          <section className="panel action-panel">
            <div className="panel-heading"><div><p className="eyebrow">Next transition</p><h2>Execute a task</h2></div>{!finished && !closed && <span className="step-chip">Step {instance.step + 1}</span>}</div>
            {roleView && myKey && <p className="you-are">{myRoles.length ? <>You are signed in as <b>{myRoles.join(" and ")}</b>.</> : "Your wallet holds no role in this process: read-only view."}</p>}
            {halfSigned && halfSignedTask && <div className="complete-state waiting-state">
              <h3>{halfSignedTask.label}: one signature of two</h3>
              <p>The {firstSigner} signed at {new Date(halfSigned.signedAt).toLocaleString()}. The {halfSignedTask.signers.slice(1).join(" and ")} must sign next.</p>
              <div className="mode-controls">
                {iSignSecond && <button className="primary" disabled={busy || Boolean(prepared)} onClick={() => cardano && void prepare(() => cardano.prepareCoSign(halfSigned))}>Check and sign</button>}
                {(iSignSecond || iSignedFirst) && <button className="ghost" disabled={busy || Boolean(prepared)} onClick={() => cardano && void run(() => cardano.discardPendingSignature(), "Discarded. Nothing reached the chain.")}>{iSignSecond ? "Decline" : "Withdraw my signature"}</button>}
              </div>
              {iSignSecond && <PendingEvidence hash={halfSigned.evidenceManifestHash} gateway={gateway} step={halfSigned.step} taskId={halfSigned.taskId} instanceId={instance.instanceId} history={history} />}
            </div>}
            {tasks.length ? <form onSubmit={(event) => { event.preventDefault(); if (!taskId) return; const command = { instanceId: instance.instanceId, taskId, role, files }; if (mode === "cardano" && cardano) void prepare(() => cardano.prepareTask(command)); else void run(() => gateway.executeTask(command), "Task transaction confirmed."); }}>
              <label>{roleView ? "Your task" : "Enabled task"}<select value={taskId} onChange={(event) => { const value = event.target.value as TaskId; setTaskId(value); const transition = tasks.find((item) => item.taskId === value); if (transition) setRole(transition.role); }}>{tasks.map((item) => <option key={item.taskId} value={item.taskId}>{item.label}</option>)}</select></label>
              {!roleView && <label>Acting role<select value={role} disabled={mode === "cardano"} onChange={(event) => setRole(event.target.value as Role)}>{roles.map((item) => <option key={item}>{item}</option>)}</select></label>}
              {signerMismatch && <p className="signer-hint">This step needs the {selected.role} key {roleKeys![selected.role].slice(0, 10)}…. {isDevkit ? `Pick "DevKit wallet · ${selected.role}" in the wallet menu.` : "Switch to that account in your wallet, then press Reconnect."}</p>}
              {signerMismatch && <div className="negative-test">
                <p className="eyebrow">Separation-of-duties negative test</p>
                <p className="signer-hint">Skip the app&apos;s check and send this step signed by the connected (wrong) wallet. The node is expected to refuse it; nothing is uploaded and no state changes.{dryRunOnly ? " Turn Dry-run mode off to run it." : ""}</p>
                <div className="mode-controls">
                  <button type="button" className="ghost" disabled={busy || dryRunOnly} title="Required signer = connected key; the validator must fail" onClick={() => void tryWrongWallet("own-signer")}>W1 · sign with my key</button>
                  <button type="button" className="ghost" disabled={busy || dryRunOnly} title={`Required signer = the ${selected.role} key, which this wallet cannot sign for; the ledger must reject it`} onClick={() => void tryWrongWallet("role-signer")}>W2 · claim the {selected.role} key</button>
                </div>
              </div>}
              {selected && selected.signers.length > 1 && <p className="signer-hint">Two signatures: the {selected.signers.join(", then the ")}.</p>}
              {selected?.evidenceRequired && <label className="file-input">{selected.taskId === "archive_document" ? "More evidence files (optional)" : "Evidence files"}
                <input type="file" multiple onChange={(event) => { const chosen = [...event.target.files ?? []]; event.target.value = ""; setFiles((all) => [...all, ...chosen]); }} />
                <span>{selected.taskId === "archive_document" ? "The archive record is added by itself: it lists all evidence of the process and is written only if every file passes the check." : files.length ? "One hash on the chain covers all of them." : "Choose one or more files."}</span></label>}
              {selected?.evidenceRequired && files.length > 0 && <ul className="file-list">{files.map((item, index) => <li key={`${item.name}${index}`}>{item.name} <small>{Math.ceil(item.size / 1024)} KB</small> <button type="button" className="text-button" onClick={() => setFiles(files.filter((_, other) => other !== index))}>Remove</button></li>)}</ul>}
              <div className="transition-preview"><span>{stateLabels[instance.currentState]}</span><b>→</b><span>{selected ? stateLabels[selected.to] : "—"}</span></div>
              <button className="primary full" disabled={busy || (selected?.evidenceRequired && selected.taskId !== "archive_document" && !files.length) || Boolean(signerMismatch) || (mode === "cardano" && Boolean(prepared))}>{busy ? "Constructing transaction…" : mode === "cardano" ? (EXPERIMENTS ? "Build & evaluate (dry run)" : "Prepare transaction") : "Execute and commit evidence"}<span>→</span></button>
            </form> : halfSigned ? null : closed ? <div className="complete-state"><span>✓</span><h3>{finished ? "Process closed" : "Process cancelled"}</h3><p>{finished ? "" : "The depositor and the manager ended it early. "}The process token was burned and the 3 tADA deposit went back to the account that paid it. The history stays on the chain.</p></div>
            : available.length ? readOnly ? <div className="complete-state"><h3>Read only</h3><p>{canContinue ? "Connect a wallet to act on this process." : "This process was created by the first version of the contract. Its history and evidence can be checked here, but it cannot be continued."}</p></div> : <div className="complete-state waiting-state"><span>…</span><h3>Nothing to do for you right now</h3><p>The process is waiting for the {waitingFor}. This page updates when you press Refresh from chain.</p></div>
            : <div className="complete-state"><span>✓</span><h3>{stateLabels[instance.currentState]}</h3>{mode === "cardano" && canContinue ? <>
              <p>The process has ended. Closing it burns the process token and returns the 3 tADA deposit in one transaction.</p>
              {depositor === myKey ? <button className="primary" disabled={busy || Boolean(prepared)} onClick={() => cardano && void prepare(() => cardano.prepareClose())}>{EXPERIMENTS ? "Build & evaluate closing (dry run)" : "Close process"}</button>
                : <p>Only the account that paid the deposit can close it.</p>}</> : <p>No further tasks are possible.</p>}</div>}
            {canCancel && <div className="cancel-process">
              <p>If this process is stuck, you and the manager can cancel it together. You get the 3 tADA deposit back.</p>
              <button className="ghost" disabled={busy || Boolean(prepared)} onClick={() => cardano && void prepare(() => cardano.prepareCancel())}>Cancel process</button>
            </div>}
          </section>
          <History records={history} gateway={gateway} />
        </div>
        {EXPERIMENTS && negativeTests.length > 0 && <section className="panel negative-panel">
          <div className="panel-heading"><div><p className="eyebrow">Separation of duties</p><h2>Wrong-wallet attempts</h2></div>
            <div className="mode-controls"><button className="ghost" onClick={downloadNegativeTests}>Download JSON</button><button className="text-button" onClick={() => { setNegativeTests([]); localStorage.removeItem(NEGATIVE_KEY); }}>Clear</button></div></div>
          <table className="negative-table"><thead><tr><th>Test</th><th>Step tried</th><th>Role key</th><th>Signed by</th><th>Outcome</th><th>Node / evaluator</th></tr></thead>
            <tbody>{negativeTests.map((item) => <tr key={item.attemptedAt}><td>{item.id}</td><td>{item.task} (from {item.state})</td><td><code>{item.roleKey.slice(0, 10)}…</code></td><td><code>{item.connectedKey.slice(0, 10)}…</code></td><td><b>{item.outcome}</b></td><td><small>{item.node}<br />evaluator {item.evaluator}</small></td></tr>)}</tbody></table>
        </section>}
      </> : <section className="empty"><h2>No process loaded</h2><p>{mode === "cardano" ? `A real ${networkLabel} transaction will mint the process thread token and lock the initial inline datum.` : "Connect a Preview wallet or the local Yaci DevKit wallet for real transactions, or explore the workflow in the simulator."}</p></section>}
      </>}
    </main>
  </div>;
}
