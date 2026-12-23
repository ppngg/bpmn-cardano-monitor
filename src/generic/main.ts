/**
 * Page for running the generic validator on Cardano Preview (generic.html).
 * Plain DOM, no React: one compiled BPMN model, CIP-30 wallet accounts as participants,
 * state and history read back from Koios. Add `?experiments` to the URL for the wrong-wallet test.
 */
import "../styles.css";
import "./generic.css";
import { previewNetwork } from "../cardano/network";
import { connectPreviewWallet, installedWallets, type ConnectedWallet } from "../cardano/wallet";
import { createEvidenceManifest } from "../evidence/hash";
import { parseRoleKey } from "../chain/cardano";
import { GenericRunner, type HistoryRow, type InstancePointer, type InstanceView, type ModelEntry, type PreparedTx, type WrongWalletResult } from "./runner";
import purchaseRequest from "./models/purchase-request-v1.json";
import choreography from "./models/document-approval-choreography-v1.json";

const MODELS: ModelEntry[] = [
  { ...purchaseRequest, label: "Purchase request (models/examples/purchase-request-v1.bpmn)" },
  { ...choreography, label: "Document approval choreography (models/document-approval-choreography-v1.bpmn)" },
];
const EXPERIMENTS = new URLSearchParams(location.search).has("experiments");
const KEY = "bpmn-cardano-monitor.generic.";

interface LogEntry {
  kind: "create" | "task" | "wrong-wallet";
  at: string;
  modelId: string;
  policyId: string;
  txHash?: string;
  label?: string;
  taskId?: string | null;
  fromState?: string | null;
  toState?: string;
  step?: number;
  signer?: string;
  feeLovelace?: string;
  sizeBytes?: number;
  scripts?: PreparedTx["scripts"];
  evidence?: { manifestHash: string; manifest: unknown } | null;
  wrongWallet?: WrongWalletResult;
}

const load = <T>(key: string, fallback: T): T => {
  try { const raw = localStorage.getItem(KEY + key); return raw ? JSON.parse(raw) as T : fallback; } catch { return fallback; }
};
const save = (key: string, value: unknown) => localStorage.setItem(KEY + key, JSON.stringify(value));

const network = previewNetwork();
let model: ModelEntry = MODELS.find((m) => m.modelId === load("model", "")) ?? MODELS[0];
let connection: ConnectedWallet | null = null;
let view: InstanceView | null = null;
let history: HistoryRow[] = [];
let prepared: PreparedTx | null = null;
let pendingEvidence: LogEntry["evidence"] = null;
let busy = false;

const pointer = () => load<InstancePointer | null>(`instance.${model.modelId}`, null);
const participants = () => load<Record<string, string>>(`participants.${model.modelId}`, {});
const runLog = () => load<LogEntry[]>("log", []);
const appendLog = (entry: LogEntry) => save("log", [...runLog(), entry]);
const runner = () => {
  if (!connection) throw new Error("Connect a wallet first.");
  return new GenericRunner(network, connection);
};
const short = (hex: string, n = 10) => (hex.length > 2 * n ? `${hex.slice(0, n)}…${hex.slice(-6)}` : hex);
const ada = (lovelace: string | number) => `${(Number(lovelace) / 1e6).toFixed(6)} tADA`;
const roleOf = (key: string, keys: string[]) => model.roles.filter((_, i) => keys[i] === key);
const cardanoscan = (tx: string) => `https://preview.cardanoscan.io/transaction/${tx}`;

function h<K extends keyof HTMLElementTagNameMap>(tag: K, props: Partial<HTMLElementTagNameMap[K]> & Record<string, unknown> = {}, ...children: Array<Node | string | null | false>) {
  const element = document.createElement(tag);
  Object.assign(element, props);
  for (const child of children) if (child !== null && child !== false) element.append(child);
  return element;
}
const link = (tx: string) => h("a", { href: cardanoscan(tx), target: "_blank", rel: "noreferrer", className: "mono" }, short(tx, 12));

const status = h("p", { className: "g-status" });
function setStatus(text: string, error = false) {
  status.textContent = text;
  status.classList.toggle("g-error", error);
}

async function run(label: string, action: () => Promise<void>) {
  if (busy) return;
  busy = true;
  setStatus(`${label}…`);
  render();
  try { await action(); } catch (error) {
    setStatus(error instanceof Error ? error.message : String(error), true);
  } finally {
    busy = false;
    render();
  }
}

async function refresh() {
  const p = pointer();
  if (!p || !connection) { view = null; history = []; return; }
  const r = runner();
  view = await r.read(model, p);
  history = await r.history(model, p);
}

// ---------- sections ----------

function walletSection() {
  const wallets = installedWallets();
  const select = h("select", {}, ...wallets.map((w) => h("option", { value: w.id }, w.name)));
  const stored = load("wallet", "");
  if (stored) select.value = stored;
  const connect = h("button", { className: "primary", disabled: busy || !wallets.length, textContent: connection ? "Reconnect (after switching account)" : "Connect" });
  connect.addEventListener("click", () => run("Connecting the wallet", async () => {
    save("wallet", select.value);
    connection = await connectPreviewWallet(select.value);
    prepared = null;
    await refresh();
    setStatus(`Connected ${short(connection.address, 14)}.`);
  }));
  const keys = view?.datum.participants ?? model.roles.map((r) => participants()[r] ?? "");
  const roles = connection ? roleOf(connection.paymentKeyHash, keys) : [];
  return h("section", { className: "panel" },
    h("div", { className: "panel-heading" }, h("h2", {}, "1. Wallet account")),
    h("div", { className: "g-body" },
      wallets.length ? h("div", { className: "g-row" }, select, connect) : h("p", {}, "No CIP-30 wallet found in this browser."),
      connection
        ? h("p", {}, "Address ", h("code", {}, connection.address), h("br"), "Payment key hash ", h("code", {}, connection.paymentKeyHash), h("br"),
          roles.length ? `This account is the ${roles.join(" and ")} of this instance.` : "This account has no role in this instance.")
        : h("p", {}, "Switch the wallet to Preview. In Eternl, each role uses its own account; switch accounts in Eternl, then press Reconnect."),
    ));
}

function modelSection() {
  const select = h("select", { disabled: busy }, ...MODELS.map((m) => h("option", { value: m.modelId }, m.label ?? m.modelId)));
  select.value = model.modelId;
  select.addEventListener("change", () => run("Loading the model", async () => {
    model = MODELS.find((m) => m.modelId === select.value)!;
    save("model", model.modelId);
    prepared = null;
    await refresh();
    setStatus(`Model ${model.modelId} loaded.`);
  }));
  return h("section", { className: "panel" },
    h("div", { className: "panel-heading" }, h("h2", {}, "2. Process model")),
    h("div", { className: "g-body" }, select,
      h("p", {}, "Model hash ", h("code", {}, model.modelHash), h("br"),
        `Roles: ${model.roles.join(", ")}. The compiled transition table is applied to the generic validator as a script parameter, so the policy ID commits to it.`),
      h("table", { className: "g-table" },
        h("tr", {}, h("th", {}, "Task"), h("th", {}, "From"), h("th", {}, "To"), h("th", {}, "Role"), h("th", {}, "Evidence")),
        ...model.transitions.map((t) => h("tr", {}, h("td", {}, t.label ?? t.taskId), h("td", {}, t.from), h("td", {}, t.to), h("td", {}, t.role), h("td", {}, t.evidenceRequired ? "yes" : "no")))),
    ));
}

function instanceSection() {
  const p = pointer();
  const body = h("div", { className: "g-body" });
  if (!p) {
    const stored = participants();
    const inputs = model.roles.map((role) => {
      const input = h("input", { value: stored[role] ?? "", placeholder: "addr_test1… address or payment key hash (56 hex)", className: "mono", size: 62 });
      input.addEventListener("change", () => {
        // An addr_test1… address is turned into its payment key hash, which is what the datum stores.
        if (!input.value.trim()) { save(`participants.${model.modelId}`, { ...participants(), [role]: "" }); render(); return; }
        try {
          const key = parseRoleKey(input.value);
          save(`participants.${model.modelId}`, { ...participants(), [role]: key });
          setStatus(`${role}: payment key hash ${key}.`);
          render();
        } catch (error) {
          setStatus(error instanceof Error ? error.message : String(error), true);
        }
      });
      const use = h("button", { className: "ghost", disabled: !connection || busy, textContent: "Use connected account" });
      use.addEventListener("click", () => { save(`participants.${model.modelId}`, { ...participants(), [role]: connection!.paymentKeyHash }); render(); });
      return h("div", { className: "g-row" }, h("label", { className: "g-role" }, role), input, use);
    });
    const keys = model.roles.map((r) => (participants()[r] ?? "").trim());
    const distinct = new Set(keys.filter(Boolean)).size;
    const create = h("button", { className: "primary", disabled: !connection || busy || keys.some((k) => !k), textContent: "Prepare start transaction" });
    create.addEventListener("click", () => run("Building and evaluating the start transaction", async () => {
      prepared = await runner().prepareCreate(model, keys);
      setStatus(`Start transaction built and evaluated (dry run): fee ${ada(prepared.feeLovelace)}. Nothing signed yet.`);
    }));
    const policyInput = h("input", { placeholder: "policy ID of an existing instance", className: "mono", size: 62 });
    const open = h("button", { className: "ghost", disabled: !connection || busy, textContent: "Open" });
    open.addEventListener("click", () => run("Looking up the instance", async () => {
      const found = await runner().locate(model, policyInput.value.trim());
      save(`instance.${model.modelId}`, found);
      await refresh();
      setStatus(`Opened instance ${short(found.policyId)}.`);
    }));
    body.append(
      h("p", {}, "Connect each role's account in turn and press \"Use connected account\", or paste each role's addr_test1… address (or key hash). Each step must still be signed by the account that holds the role."),
      ...inputs,
      h("p", {}, keys.every(Boolean) ? (distinct === keys.length ? `${distinct} different keys: one per role.` : `Only ${distinct} different keys for ${keys.length} roles.`) : "Every role needs a key."),
      h("div", { className: "g-row" }, create), preparedBox("create") ?? "",
      h("p", {}, "Or open an existing instance:"), h("div", { className: "g-row" }, policyInput, open));
  } else {
    const forget = h("button", { className: "ghost", disabled: busy, textContent: "Stop tracking" });
    forget.addEventListener("click", () => { localStorage.removeItem(`${KEY}instance.${model.modelId}`); view = null; history = []; prepared = null; render(); });
    const reload = h("button", { className: "ghost", disabled: busy || !connection, textContent: "Refresh from chain" });
    reload.addEventListener("click", () => run("Reading the chain", async () => { await refresh(); setStatus("State and history re-read from Koios."); }));
    body.append(
      h("p", {}, "Policy ID (process ID) ", h("code", {}, p.policyId), h("br"), "Seed UTxO ", h("code", {}, `${p.seed.txHash}#${p.seed.outputIndex}`)),
      h("div", { className: "g-row" }, reload, forget));
    if (view) {
      const d = view.datum;
      body.append(
        h("p", {}, `State: `, h("strong", {}, d.state), ` · step ${d.step}`, (model.terminalStates ?? []).includes(d.state) ? " · finished" : "", h("br"),
          "Instance ID ", h("code", {}, d.instanceId), h("br"),
          "Latest evidence hash ", h("code", {}, d.latestEvidenceHash || "(none)")),
        h("table", { className: "g-table" }, h("tr", {}, h("th", {}, "Role"), h("th", {}, "Participant key hash"), h("th", {}, "")),
          ...model.roles.map((role, i) => h("tr", {}, h("td", {}, role), h("td", { className: "mono" }, d.participants[i]), h("td", {}, connection?.paymentKeyHash === d.participants[i] ? "connected" : "")))));
    } else if (connection) {
      body.append(h("p", {}, "The state UTxO is not visible on Koios yet. Press Refresh in a few seconds."));
    }
  }
  return h("section", { className: "panel" }, h("div", { className: "panel-heading" }, h("h2", {}, "3. Process instance")), body);
}

function preparedBox(kind: PreparedTx["kind"]) {
  if (!prepared || prepared.kind !== kind) return null;
  const tx = prepared;
  const sign = h("button", { className: "primary", disabled: busy, textContent: "Sign and submit" });
  sign.addEventListener("click", () => run("Waiting for the wallet signature and confirmation", async () => {
    const r = runner();
    const evidence = pendingEvidence;
    const hash = await r.signAndSubmit(tx, (submitted) => {
      if (tx.kind === "create") save(`instance.${model.modelId}`, tx.pointer);
      appendLog({
        kind: tx.kind, at: new Date().toISOString(), modelId: model.modelId, policyId: tx.pointer.policyId, txHash: submitted,
        label: tx.label, taskId: tx.taskId, fromState: tx.fromState, toState: tx.toState, step: tx.step, signer: tx.signer,
        feeLovelace: tx.feeLovelace, sizeBytes: tx.sizeBytes, scripts: tx.scripts, evidence,
      });
      setStatus(`Submitted ${submitted}; waiting for confirmation (usually under a minute).`);
    });
    prepared = null;
    pendingEvidence = null;
    await new Promise((resolve) => setTimeout(resolve, 4000));
    await refresh();
    setStatus(`Confirmed ${hash}.`);
  }));
  const discard = h("button", { className: "ghost", disabled: busy, textContent: "Discard" });
  discard.addEventListener("click", () => { prepared = null; pendingEvidence = null; render(); });
  return h("div", { className: "g-prepared" },
    h("p", {}, `${tx.label}: ${tx.fromState ?? "(new)"} → ${tx.toState}`, h("br"),
      "Tx ", h("code", {}, tx.txHash), h("br"),
      `Fee ${ada(tx.feeLovelace)} · ${tx.sizeBytes} bytes · `, ...tx.scripts.map((s) => `${s.purpose} script: ${Number(s.mem).toLocaleString("en")} mem, ${Number(s.steps).toLocaleString("en")} steps `), h("br"),
      tx.evidenceHash ? h("span", {}, "Evidence manifest hash ", h("code", {}, tx.evidenceHash)) : ""),
    h("div", { className: "g-row" }, sign, discard));
}

function taskSection() {
  if (!view) return null;
  const d = view.datum;
  const enabled = model.transitions.filter((t) => t.from === d.state);
  const body = h("div", { className: "g-body" });
  if (!enabled.length) body.append(h("p", {}, "No task is enabled: the process has finished."));
  for (const t of enabled) {
    const roleKey = d.participants[model.roles.indexOf(t.role)];
    const mine = connection?.paymentKeyHash === roleKey;
    const row = h("div", { className: "g-task" }, h("h3", {}, `${t.label ?? t.taskId} (${t.role})`));
    if (mine) {
      const file = h("input", { type: "file" });
      const prepare = h("button", { className: "primary", disabled: busy, textContent: "Prepare transaction" });
      prepare.addEventListener("click", () => run(`Building and evaluating "${t.label ?? t.taskId}"`, async () => {
        let evidenceHash = "";
        pendingEvidence = null;
        if (t.evidenceRequired) {
          const chosen = file.files?.[0];
          if (!chosen) throw new Error("This task needs an evidence file.");
          const { manifest, manifestHash } = await createEvidenceManifest({
            file: chosen, processInstanceId: d.instanceId, stepNumber: d.step + 1, taskId: t.taskId as never, submittedBy: t.role as never,
          });
          evidenceHash = manifestHash;
          pendingEvidence = { manifestHash, manifest };
        }
        prepared = await runner().prepareTask(model, view!, t.taskId, evidenceHash);
        setStatus(`Built and evaluated (dry run): fee ${ada(prepared.feeLovelace)}. Nothing signed yet.`);
      }));
      row.append(t.evidenceRequired ? h("label", {}, "Evidence file ", file) : "", h("div", { className: "g-row" }, prepare));
      if (prepared?.kind === "task" && prepared.taskId === t.taskId) row.append(preparedBox("task") ?? "");
    } else {
      row.append(h("p", {}, `Waiting for the ${t.role} (key ${short(roleKey)}).`));
      if (EXPERIMENTS && connection) {
        const attempt = h("button", { className: "ghost", disabled: busy, textContent: "Negative test: try it with this account" });
        attempt.addEventListener("click", () => run("Negative test: build, evaluate, sign and submit with the wrong account", async () => {
          const result = await runner().attemptWrongWallet(model, view!, t.taskId);
          appendLog({ kind: "wrong-wallet", at: result.attemptedAt, modelId: model.modelId, policyId: result.policyId, taskId: t.taskId, wrongWallet: result });
          setStatus(`Negative test: ${result.outcome}. Evaluator ${result.evaluator}; node ${result.node}.`, result.outcome === "MISSED");
        }));
        row.append(h("div", { className: "g-row" }, attempt));
      }
    }
    body.append(row);
  }
  return h("section", { className: "panel" }, h("div", { className: "panel-heading" }, h("h2", {}, "4. Tasks")), body);
}

function historySection() {
  if (!pointer()) return null;
  return h("section", { className: "panel" },
    h("div", { className: "panel-heading" }, h("h2", {}, "5. History (from the chain)")),
    h("div", { className: "g-body" }, history.length
      ? h("table", { className: "g-table" }, h("tr", {}, h("th", {}, "Step"), h("th", {}, "State"), h("th", {}, "Transaction"), h("th", {}, "Evidence hash"), h("th", {}, "Time (local)")),
        ...history.map((row) => h("tr", {}, h("td", {}, String(row.step)), h("td", {}, row.state), h("td", {}, link(row.txHash)),
          h("td", { className: "mono" }, row.evidenceHash ? short(row.evidenceHash) : ""), h("td", {}, row.blockTime ? new Date(row.blockTime * 1000).toLocaleString() : ""))))
      : h("p", {}, "Nothing on chain yet.")));
}

function logSection() {
  const log = runLog();
  const download = h("button", { className: "ghost", disabled: !log.length, textContent: "Download run log (JSON)" });
  download.addEventListener("click", () => {
    const blob = new Blob([JSON.stringify({ network: "preview", validator: "generic_process", savedAt: new Date().toISOString(), entries: log }, null, 2)], { type: "application/json" });
    const a = h("a", { href: URL.createObjectURL(blob), download: "generic-preview-run.json" });
    a.click();
    URL.revokeObjectURL(a.href);
  });
  const clear = h("button", { className: "ghost", disabled: !log.length || busy, textContent: "Clear log" });
  clear.addEventListener("click", () => { if (confirm("Clear the run log in this browser?")) { save("log", []); render(); } });
  return h("section", { className: "panel" },
    h("div", { className: "panel-heading" }, h("h2", {}, `6. Run log (${log.length})`), h("div", { className: "g-row" }, download, clear)),
    h("div", { className: "g-body" }, log.length
      ? h("table", { className: "g-table" }, h("tr", {}, h("th", {}, "Time (local)"), h("th", {}, "What"), h("th", {}, "Signer"), h("th", {}, "Result")),
        ...log.map((e) => h("tr", {}, h("td", {}, new Date(e.at).toLocaleString()),
          h("td", {}, e.kind === "wrong-wallet" ? `Wrong account tried ${e.taskId}` : `${e.label}: ${e.fromState ?? "(new)"} → ${e.toState}`),
          h("td", { className: "mono" }, short(e.wrongWallet?.connectedKey ?? e.signer ?? "")),
          h("td", {}, e.txHash ? link(e.txHash) : `${e.wrongWallet?.outcome}: ${e.wrongWallet?.node}`))))
      : h("p", {}, "Every submitted transaction and negative test is listed here. Download the log when the run is done.")));
}

const root = document.getElementById("root")!;
function render() {
  root.replaceChildren(h("div", { className: "app-shell" },
    h("div", { className: "topbar" }, h("strong", {}, "Generic validator run"), h("span", { className: "network" }, EXPERIMENTS ? "Cardano Preview · experiment mode" : "Cardano Preview")),
    status, walletSection(), modelSection(), instanceSection(), taskSection(), historySection(), logSection()));
}

setStatus("Connect a wallet account to start.");
render();
