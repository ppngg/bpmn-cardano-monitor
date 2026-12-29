// Reads a BPMN 2.0 model file, computes its model hash and checks it against the state machine
// that the validator and the app implement (src/domain/process.ts).
//
// Model hash = SHA-256 of the exact file bytes (THESIS_IMPLEMENTATION_GUIDE.md §6.1). Any edit,
// including re-saving in a modeller or changing line endings, gives a new model hash, which is
// intended: a process instance commits to the exact model it was created from.

import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import definition from "../src/domain/transitions.json" with { type: "json" };
import previous from "../src/domain/transitions-v1.json" with { type: "json" };

export const MODELS_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "models");

/** Placeholder hash that processes created before the BPMN file existed carry on-chain. */
export const PLACEHOLDER_MODEL_HASH = "f7a3b98c3dc899742e8da258b368f830e7f6bcaadf98de92760a1635e9a0708b";

function attributes(tag) {
  const result = {};
  for (const match of tag.matchAll(/([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) result[match[1]] = decodeEntities(match[2] ?? match[3]);
  return result;
}

function decodeEntities(text) {
  return text.replace(/&(lt|gt|quot|apos|amp|#\d+|#x[0-9a-f]+);/gi, (_, e) => ({ lt: "<", gt: ">", quot: '"', apos: "'", amp: "&" })[e.toLowerCase()]
    ?? String.fromCodePoint(e[1].toLowerCase() === "x" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10)));
}

export const BPMN_NAMESPACE = "http://www.omg.org/spec/BPMN/20100524/MODEL";
export const EXTENSION_NAMESPACE = "https://process-ledger.example/bpmn/1";

/**
 * Reader for the supported BPMN subset (md-files/supported-bpmn.md). It reads either a process model
 * (a process whose lanes are the roles) or a choreography model (choreography tasks between
 * participants; the initiating participant is the role that signs the task's transaction). It
 * works for any model in the subset, whatever prefixes the modeller chose: the BPMN and extension prefixes are resolved
 * from their xmlns declarations (a default namespace without prefix works too). Comments and
 * the diagram (BPMNDI) part are ignored. It is not a general XML parser.
 */
export function parseBpmn(xml) {
  xml = xml.replace(/<!--[\s\S]*?-->/g, "");
  const prefixOf = (uri) => {
    for (const match of xml.matchAll(/xmlns(?::([\w.-]+))?\s*=\s*["']([^"']+)["']/g)) if (match[2] === uri) return match[1] ?? "";
    return null;
  };
  const b = prefixOf(BPMN_NAMESPACE);
  if (b === null) throw new Error("Not a BPMN 2.0 file: the BPMN model namespace is not declared.");
  const bp = b ? `${b}:` : "";
  const ext = prefixOf(EXTENSION_NAMESPACE) ?? "pl";
  const tagRe = (names, flags = "g") => new RegExp(`<${bp}(?:${names})\\b([^>]*?)\\/?>`, flags);
  const pl = (a, key) => a[`${ext}:${key}`];

  const process = xml.match(tagRe("process", ""));
  const choreography = process ? null : xml.match(tagRe("choreography", ""));
  if (!process && !choreography) throw new Error("No BPMN process or choreography element.");
  const kind = process ? "process" : "choreography";
  const body = xml.match(new RegExp(`<${bp}${kind}\\b[\\s\\S]*?<\\/${bp}${kind}>`))?.[0] ?? "";
  const lanes = [...body.matchAll(new RegExp(`<${bp}lane\\b([^>]*)>([\\s\\S]*?)<\\/${bp}lane>`, "g"))].map((match) => {
    const a = attributes(match[1]);
    return {
      ...a, "pl:role": pl(a, "role"),
      nodes: [...match[2].matchAll(new RegExp(`<${bp}flowNodeRef>([^<]+)<\\/${bp}flowNodeRef>`, "g"))].map((ref) => ref[1].trim()),
    };
  });
  const laneOf = (id) => lanes.find((lane) => lane.nodes.includes(id));
  const taskFields = (a) => {
    const evidence = pl(a, "evidenceRequired");
    return {
      elementId: a.id,
      name: a.name,
      taskId: pl(a, "taskId"),
      from: pl(a, "fromState"),
      to: pl(a, "toState"),
      coSigners: (pl(a, "coSigners") ?? "").split(/\s+/).filter(Boolean),
      evidenceRequired: evidence === "true",
      evidenceAttribute: evidence,
    };
  };
  const childRefs = (inner, name) => [...inner.matchAll(new RegExp(`<${bp}${name}>([^<]+)<\\/${bp}${name}>`, "g"))].map((ref) => ref[1].trim());
  // Choreography: participants are the roles, and each choreography task is an interaction
  // between participants that one of them initiates.
  const participants = kind === "choreography"
    ? [...body.matchAll(tagRe("participant"))].map((m) => { const a = attributes(m[1]); return { id: a.id, name: a.name, "pl:role": pl(a, "role") }; })
    : [];
  const messageFlows = kind === "choreography"
    ? [...body.matchAll(tagRe("messageFlow"))].map((m) => { const a = attributes(m[1]); return { id: a.id, source: a.sourceRef, target: a.targetRef, message: a.messageRef }; })
    : [];
  const tasks = kind === "process"
    ? [...body.matchAll(tagRe("userTask|task|serviceTask|manualTask|scriptTask|sendTask|receiveTask|businessRuleTask"))].map((match) => {
      const a = attributes(match[1]);
      return { ...taskFields(a), role: laneOf(a.id)?.["pl:role"] };
    })
    : [...body.matchAll(new RegExp(`<${bp}choreographyTask\\b([^>]*?)(?:\\/>|>([\\s\\S]*?)<\\/${bp}choreographyTask>)`, "g"))].map((match) => {
      const a = attributes(match[1]);
      const inner = match[2] ?? "";
      const initiator = a.initiatingParticipantRef;
      return {
        ...taskFields(a),
        role: participants.find((p) => p.id === initiator)?.["pl:role"],
        initiator,
        participantRefs: childRefs(inner, "participantRef"),
        messageFlowRefs: childRefs(inner, "messageFlowRef"),
      };
    });
  const flows = [...body.matchAll(tagRe("sequenceFlow"))].map((match) => attributes(match[1]))
    .map((a) => ({ id: a.id, source: a.sourceRef, target: a.targetRef, name: a.name }));
  const gateways = [...body.matchAll(tagRe("exclusiveGateway|parallelGateway|inclusiveGateway|eventBasedGateway|complexGateway"))].map((m) => attributes(m[1]).id);
  const withState = (a) => ({ ...a, "pl:state": pl(a, "state") });
  const starts = [...body.matchAll(tagRe("startEvent"))].map((m) => withState(attributes(m[1])));
  const ends = [...body.matchAll(tagRe("endEvent"))].map((m) => withState(attributes(m[1])));
  const elements = [...new Set([...body.matchAll(new RegExp(`<${bp}(\\w+)\\b`, "g"))].map((m) => m[1]))];
  const p = attributes((process ?? choreography)[1]);
  return { kind, modelId: pl(p, "modelId"), processId: p.id, name: p.name, lanes, participants, messageFlows, tasks, flows, gateways, starts, ends, elements };
}

/**
 * The BPMN subset this prototype supports (md-files/supported-bpmn.md). Anything else inside the
 * process is reported, because the validator could not enforce it.
 */
export const SUPPORTED_ELEMENTS = new Set([
  "process", "laneSet", "lane", "flowNodeRef", "startEvent", "endEvent", "userTask", "exclusiveGateway",
  "sequenceFlow", "incoming", "outgoing", "documentation", "conditionExpression",
]);

/** The same subset written as a BPMN choreography: choreography tasks between participants. */
export const SUPPORTED_CHOREOGRAPHY_ELEMENTS = new Set([
  "choreography", "participant", "messageFlow", "choreographyTask", "participantRef", "messageFlowRef",
  "startEvent", "endEvent", "exclusiveGateway", "sequenceFlow", "incoming", "outgoing", "documentation", "conditionExpression",
]);

function subsetProblems(model) {
  const supported = model.kind === "choreography" ? SUPPORTED_CHOREOGRAPHY_ELEMENTS : SUPPORTED_ELEMENTS;
  return (model.elements ?? []).filter((element) => !supported.has(element))
    .map((element) => `BPMN element ${element} is outside the supported subset.`);
}

/** Every role that must sign the task: the initiating role first, then the co-signers. */
export const signersOf = (task) => [task.role, ...(task.coSigners ?? [])];

/**
 * Rules for tasks that need more than one signature (`pl:coSigners`, role names separated by
 * spaces): each co-signer is another role of the model. In a choreography it must also take part
 * in the task and receive a message from the initiator, or it could not know what to sign.
 */
function coSignerProblems(model) {
  const problems = [];
  const roles = new Map((model.kind === "choreography" ? model.participants : model.lanes).map((x) => [x["pl:role"], x.id]));
  for (const task of model.tasks) {
    const where = `Task ${task.elementId}`;
    const signers = signersOf(task);
    if (new Set(signers).size !== signers.length) problems.push(`${where} names a signer twice.`);
    for (const role of task.coSigners ?? []) {
      if (!roles.has(role)) { problems.push(`${where}: co-signer ${role} is not a role of the model.`); continue; }
      if (model.kind !== "choreography" || role === task.role) continue;
      const participant = roles.get(role);
      if (!task.participantRefs.includes(participant)) problems.push(`${where}: co-signer ${role} does not take part in the task.`);
      else if (!task.messageFlowRefs.some((id) => model.messageFlows.some((flow) => flow.id === id && flow.source === task.initiator && flow.target === participant))) {
        problems.push(`${where}: co-signer ${role} receives no message from the initiator.`);
      }
    }
  }
  return problems;
}

/**
 * Rules that only apply to a choreography model:
 * - every choreography task names an initiating participant that takes part in it, at least one
 *   other participant, and an initiating message flow from the initiator to another participant
 *   (the message that carries the task's evidence manifest);
 * - the sequencing rule of BPMN 2.0 choreographies: the initiator of a task
 *   must have taken part in every task that directly precedes it, looking through gateways.
 *   Otherwise the initiator could not know that it is its turn.
 */
export function choreographyProblems(model) {
  if (model.kind !== "choreography") return [];
  const problems = [];
  const participantIds = new Set(model.participants.map((p) => p.id));
  for (const p of model.participants) if (!p["pl:role"]) problems.push(`Participant ${p.id} has no pl:role.`);
  for (const task of model.tasks) {
    const where = `Choreography task ${task.elementId}`;
    if (!task.initiator) { problems.push(`${where} has no initiatingParticipantRef.`); continue; }
    for (const ref of task.participantRefs) if (!participantIds.has(ref)) problems.push(`${where} refers to unknown participant ${ref}.`);
    if (!task.participantRefs.includes(task.initiator)) problems.push(`${where}: the initiator ${task.initiator} is not one of its participants.`);
    if (new Set(task.participantRefs).size < 2) problems.push(`${where} needs at least two participants.`);
    const flows = task.messageFlowRefs.map((id) => model.messageFlows.find((flow) => flow.id === id));
    if (flows.some((flow) => !flow)) problems.push(`${where} refers to an unknown message flow.`);
    if (!flows.some((flow) => flow && flow.source === task.initiator && flow.target !== task.initiator && task.participantRefs.includes(flow.target))) {
      problems.push(`${where} has no initiating message from ${task.initiator} to another participant.`);
    }
  }
  // Sequencing rule: walk backwards from each task through gateways to the preceding tasks.
  const byElement = new Map(model.tasks.map((task) => [task.elementId, task]));
  for (const task of model.tasks) {
    const preceding = new Set();
    const queue = [task.elementId];
    const visited = new Set();
    while (queue.length) {
      const target = queue.shift();
      for (const flow of model.flows.filter((f) => f.target === target)) {
        if (byElement.has(flow.source)) preceding.add(flow.source);
        else if (model.gateways.includes(flow.source) && !visited.has(flow.source)) { visited.add(flow.source); queue.push(flow.source); }
      }
    }
    for (const id of preceding) {
      if (!byElement.get(id).participantRefs.includes(task.initiator)) {
        problems.push(`Choreography task ${task.elementId}: initiator ${task.initiator} does not take part in the preceding task ${id}.`);
      }
    }
  }
  return problems;
}

/**
 * Checks the BPMN model against the implemented transitions. Returns a list of problems
 * (empty = consistent): every task maps to exactly one transition with the same states, role
 * and evidence rule, and every path task → (gateway →) task chains the states correctly.
 */
export function checkModel(model, transitions) {
  const problems = [...subsetProblems(model), ...choreographyProblems(model), ...coSignerProblems(model)];
  if ((model.starts ?? []).length !== 1) problems.push(`The process needs exactly one start event; it has ${(model.starts ?? []).length}.`);
  const byTask = new Map(model.tasks.map((task) => [task.taskId, task]));
  for (const t of transitions) {
    const task = byTask.get(t.taskId);
    if (!task) { problems.push(`Transition ${t.taskId} has no BPMN task.`); continue; }
    for (const key of ["from", "to", "role", "evidenceRequired"]) {
      if (task[key] !== t[key]) problems.push(`Task ${t.taskId}: BPMN ${key} is ${task[key]}, the implementation says ${t[key]}.`);
    }
    if (signersOf(task).join() !== t.signers.join()) problems.push(`Task ${t.taskId}: BPMN signers are ${signersOf(task).join(", ")}, the implementation says ${t.signers.join(", ")}.`);
  }
  for (const task of model.tasks) {
    if (!transitions.some((t) => t.taskId === task.taskId)) problems.push(`BPMN task ${task.elementId} (${task.taskId}) is not implemented.`);
  }
  problems.push(...flowProblems(model));
  return problems;
}

/** Every sequence flow must leave an element in the state the next element starts from. */
function flowProblems(model) {
  const problems = [];
  const state = new Map();
  for (const start of model.starts) state.set(start.id, { out: start["pl:state"] });
  for (const end of model.ends) state.set(end.id, { in: end["pl:state"] });
  for (const task of model.tasks) state.set(task.elementId, { in: task.from, out: task.to });
  // A gateway passes the state through; resolve it from its incoming flows.
  for (const gateway of model.gateways) {
    const incoming = model.flows.filter((flow) => flow.target === gateway).map((flow) => state.get(flow.source)?.out);
    if (new Set(incoming).size !== 1) problems.push(`Gateway ${gateway} is reached from different states.`);
    state.set(gateway, { in: incoming[0], out: incoming[0] });
  }
  for (const flow of model.flows) {
    const out = state.get(flow.source)?.out;
    const into = state.get(flow.target)?.in;
    if (out === undefined || into === undefined) { problems.push(`Flow ${flow.id} connects an unknown element.`); continue; }
    if (out !== into) problems.push(`Flow ${flow.id}: ${flow.source} ends in ${out}, but ${flow.target} starts from ${into}.`);
  }
  return problems;
}

const SNAKE = /^[a-z][a-z0-9_]*$/;

/**
 * Compiles any model in the supported subset into its state machine: the transition table the
 * validator, the app and the indexer need, plus the initial and terminal states and the roles.
 * `problems` lists everything that makes the model unusable (empty = compiles cleanly):
 * elements outside the subset, missing extension attributes, flows that do not chain states,
 * duplicate tasks, unreachable states or tasks, and states from which no end can be reached.
 */
export function compileModel(model) {
  const problems = [...subsetProblems(model), ...choreographyProblems(model), ...coSignerProblems(model)];
  if (!model.modelId) problems.push("The process has no pl:modelId.");
  if (model.starts.length !== 1) problems.push(`The process needs exactly one start event; it has ${model.starts.length}.`);
  if (!model.ends.length) problems.push("The process needs at least one end event.");
  const initialState = model.starts[0]?.["pl:state"];
  if (model.starts.length === 1 && !initialState) problems.push(`Start event ${model.starts[0].id} has no pl:state.`);
  for (const end of model.ends) if (!end["pl:state"]) problems.push(`End event ${end.id} has no pl:state.`);
  const terminalStates = [...new Set(model.ends.map((end) => end["pl:state"]).filter(Boolean))];

  const seen = new Set();
  for (const task of model.tasks) {
    const where = `Task ${task.elementId ?? "(no id)"}`;
    if (!task.taskId) problems.push(`${where} has no pl:taskId.`);
    else if (!SNAKE.test(task.taskId)) problems.push(`${where}: pl:taskId ${task.taskId} must be snake_case.`);
    else if (seen.has(task.taskId)) problems.push(`${where}: pl:taskId ${task.taskId} is used twice.`);
    seen.add(task.taskId);
    for (const key of ["from", "to"]) {
      if (!task[key]) problems.push(`${where} has no pl:${key}State.`);
      else if (!SNAKE.test(task[key])) problems.push(`${where}: state ${task[key]} must be snake_case.`);
    }
    if (task.evidenceAttribute !== "true" && task.evidenceAttribute !== "false") problems.push(`${where}: pl:evidenceRequired must be "true" or "false".`);
    if (!task.role) problems.push(model.kind === "choreography" ? `${where} has no initiating participant with a pl:role.` : `${where} is not in a lane with a pl:role.`);
    if (task.from && task.from === task.to) problems.push(`${where} does not change the state.`);
  }
  for (const lane of model.lanes) if (!lane["pl:role"]) problems.push(`Lane ${lane.id} has no pl:role.`);
  problems.push(...flowProblems(model));

  const transitions = model.tasks.filter((task) => task.taskId && task.from && task.to).map((task) => ({
    taskId: task.taskId, label: task.name ?? task.taskId, from: task.from, to: task.to,
    role: task.role, signers: signersOf(task), evidenceRequired: task.evidenceRequired,
  }));
  const states = [...new Set([initialState, ...transitions.flatMap((t) => [t.from, t.to]), ...terminalStates].filter(Boolean))];

  // State-machine checks: every state reachable from the start, an end reachable from every
  // state, and nothing leaving an end state.
  if (initialState) {
    const reach = (from, edges) => {
      const found = new Set([from]);
      for (let grew = true; grew;) {
        grew = false;
        for (const [a, b] of edges) if (found.has(a) && !found.has(b)) { found.add(b); grew = true; }
      }
      return found;
    };
    const edges = transitions.map((t) => [t.from, t.to]);
    const reachable = reach(initialState, edges);
    for (const state of states) if (!reachable.has(state)) problems.push(`State ${state} cannot be reached from ${initialState}.`);
    for (const state of states) {
      if (terminalStates.includes(state)) continue;
      if (![...reach(state, edges)].some((s) => terminalStates.includes(s))) problems.push(`No end state can be reached from ${state}.`);
    }
    for (const t of transitions) if (terminalStates.includes(t.from)) problems.push(`Task ${t.taskId} leaves end state ${t.from}.`);
    // Every task must be on a path of sequence flows from the start event.
    const flowEdges = model.flows.map((flow) => [flow.source, flow.target]);
    const onPath = model.starts[0] ? reach(model.starts[0].id, flowEdges) : new Set();
    for (const task of model.tasks) if (!onPath.has(task.elementId)) problems.push(`Task ${task.elementId} is not on any path from the start event.`);
  }
  const roles = [...new Set((model.kind === "choreography" ? model.participants : model.lanes).map((x) => x["pl:role"]).filter(Boolean))];
  return { modelId: model.modelId, processId: model.processId, name: model.name, initialState, terminalStates, states, roles, transitions, problems };
}

/**
 * The implemented table a model file is checked against. Files of the first contract version
 * stay in models/ because older processes on the chain carry their hashes.
 */
export const implementedTransitions = (entry) => (entry.current ? definition : previous).transitions;

export async function loadModels(dir = MODELS_DIR) {
  const names = (await readdir(dir).catch(() => [])).filter((name) => name.endsWith(".bpmn")).sort();
  return Promise.all(names.map(async (name) => {
    const bytes = await readFile(join(dir, name));
    const model = parseBpmn(bytes.toString("utf8"));
    const file = `models/${name}`;
    return { file, current: file === definition.modelFile, bytes, hash: createHash("sha256").update(bytes).digest("hex"), model };
  }));
}

// CLI: node evidence-server/bpmn-model.mjs  → prints each model's hash and consistency.
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1] && process.argv[2] === "compile") {
  // node evidence-server/bpmn-model.mjs compile <file.bpmn> [--out table.json]
  const file = process.argv[3];
  if (!file) { console.error("Usage: npm run model:compile -- <file.bpmn> [--out table.json]"); process.exit(2); }
  const bytes = await readFile(file);
  const compiled = compileModel(parseBpmn(bytes.toString("utf8")));
  const out = { modelId: compiled.modelId, modelFile: file.replace(/\\/g, "/"), modelHash: createHash("sha256").update(bytes).digest("hex"),
    initialState: compiled.initialState, terminalStates: compiled.terminalStates, states: compiled.states, roles: compiled.roles,
    transitions: compiled.transitions };
  const outIndex = process.argv.indexOf("--out");
  const json = JSON.stringify(out, null, 2) + "\n";
  if (outIndex > 0) (await import("node:fs/promises")).writeFile(process.argv[outIndex + 1], json); else process.stdout.write(json);
  if (compiled.problems.length) { console.error(`${compiled.problems.length} problem(s):\n  ${compiled.problems.join("\n  ")}`); process.exit(1); }
  console.error(`${file}: ${compiled.transitions.length} tasks, ${compiled.states.length} states, ${compiled.roles.length} roles, no problems.`);
} else if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  for (const entry of await loadModels()) {
    const problems = checkModel(entry.model, implementedTransitions(entry));
    console.log(`${entry.file}\n  model id:   ${entry.model.modelId}\n  model hash: ${entry.hash}\n  check:      ${problems.length ? problems.join("\n              ") : entry.current ? "consistent with the implemented transitions" : "consistent with the first contract version (older processes)"}`);
  }
}
