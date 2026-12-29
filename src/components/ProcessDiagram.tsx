import { useMemo } from "react";
import modelV2 from "../../models/document-approval-choreography-v2.bpmn?raw";
import modelV1 from "../../models/document-approval-choreography-v1.bpmn?raw";
import { isEndState, stateLabels, transitionsOf, type ContractVersion } from "../domain/process";
import type { ExecutionRecord, ProcessState } from "../domain/types";

const BPMN = "http://www.omg.org/spec/BPMN/20100524/MODEL";
const DI = "http://www.omg.org/spec/BPMN/20100524/DI";
const DC = "http://www.omg.org/spec/DD/20100524/DC";
const DD = "http://www.omg.org/spec/DD/20100524/DI";
const EXT = "https://process-ledger.example/bpmn/1";

interface Box { x: number; y: number; width: number; height: number }
interface Task { id: string; taskId: string; name: string; box: Box; bands: Array<{ id: string; role: string; name: string; box: Box; initiating: boolean }> }
interface Node { id: string; name: string; state: string | null; box: Box; label: Box | null }
interface Edge { id: string; source: string; target: string; name: string; points: Array<[number, number]>; label: Box | null }
interface Diagram { tasks: Task[]; events: Array<Node & { end: boolean }>; gateways: Node[]; edges: Edge[]; view: Box }

const boxOf = (element: Element): Box => {
  const bounds = element.getElementsByTagNameNS(DC, "Bounds")[0];
  const number = (name: string) => Number(bounds.getAttribute(name));
  return { x: number("x"), y: number("y"), width: number("width"), height: number("height") };
};

/** Reads the shapes and lines the BPMN file itself contains, so the page shows the model and not a copy of it. */
function readDiagram(xml: string): Diagram {
  const root = new DOMParser().parseFromString(xml, "application/xml");
  const all = (ns: string, name: string) => [...root.getElementsByTagNameNS(ns, name)];
  const shapes = all(DI, "BPMNShape");
  const shapeOf = (id: string) => shapes.find((shape) => shape.getAttribute("bpmnElement") === id && !shape.hasAttribute("participantBandKind"))!;
  const labelOf = (shape: Element) => { const label = shape.getElementsByTagNameNS(DI, "BPMNLabel")[0]; return label ? boxOf(label) : null; };
  const participants = new Map(all(BPMN, "participant").map((item) => [item.id, { role: item.getAttributeNS(EXT, "role") ?? "", name: item.getAttribute("name") ?? "" }]));

  const tasks = all(BPMN, "choreographyTask").map((item): Task => {
    const shape = shapeOf(item.id);
    return {
      id: item.id, taskId: item.getAttributeNS(EXT, "taskId") ?? "", name: item.getAttribute("name") ?? "", box: boxOf(shape),
      bands: shapes.filter((band) => band.getAttribute("choreographyActivityShape") === shape.id).map((band) => ({
        id: band.id, ...participants.get(band.getAttribute("bpmnElement")!)!, box: boxOf(band),
        initiating: band.getAttribute("participantBandKind")!.endsWith("_initiating") && !band.getAttribute("participantBandKind")!.includes("non_"),
      })),
    };
  });
  const node = (item: Element): Node => ({
    id: item.id, name: item.getAttribute("name") ?? "", state: item.getAttributeNS(EXT, "state"), box: boxOf(shapeOf(item.id)), label: labelOf(shapeOf(item.id)),
  });
  const events = [...all(BPMN, "startEvent").map((item) => ({ ...node(item), end: false })), ...all(BPMN, "endEvent").map((item) => ({ ...node(item), end: true }))];
  const edges = all(BPMN, "sequenceFlow").map((flow): Edge => {
    const line = all(DI, "BPMNEdge").find((edge) => edge.getAttribute("bpmnElement") === flow.id)!;
    return {
      id: flow.id, source: flow.getAttribute("sourceRef")!, target: flow.getAttribute("targetRef")!, name: flow.getAttribute("name") ?? "",
      points: [...line.getElementsByTagNameNS(DD, "waypoint")].map((point) => [Number(point.getAttribute("x")), Number(point.getAttribute("y"))]), label: labelOf(line),
    };
  });
  const gateways = all(BPMN, "exclusiveGateway").map(node);
  const boxes = [...tasks, ...events, ...gateways].map((item) => item.box);
  const points = edges.flatMap((edge) => edge.points);
  const left = Math.min(...boxes.map((box) => box.x), ...points.map(([x]) => x)) - 30;
  const top = Math.min(...boxes.map((box) => box.y), ...points.map(([, y]) => y)) - 20;
  const right = Math.max(...boxes.map((box) => box.x + box.width)) + 40;
  const bottom = Math.max(...boxes.map((box) => box.y + box.height)) + 40;
  return { tasks, events, gateways, edges, view: { x: left, y: top, width: right - left, height: bottom - top } };
}

/**
 * The BPMN choreography with the position of this process: finished tasks, the tasks that can run
 * now, and the roles that must sign them.
 */
export function ProcessDiagram({ current, history, closed, version }: {
  current: ProcessState; history: ExecutionRecord[]; closed: boolean; version: ContractVersion;
}) {
  const diagram = useMemo(() => readDiagram(version === 1 ? modelV1 : modelV2), [version]);
  const transitions = transitionsOf(version);
  const done = new Set<string>(history.map((record) => record.taskId));
  const enabled = closed ? [] : transitions.filter((item) => item.from === current);
  const next = new Set<string>(enabled.map((item) => item.taskId));
  const signers = new Map<string, string[]>(enabled.map((item) => [item.taskId, item.signers]));
  const status = (taskId: string) => (next.has(taskId) ? "next" : done.has(taskId) ? "done" : "");
  const count = (taskId: string) => history.filter((record) => record.taskId === taskId).length;
  const { view } = diagram;

  return <div className="process-diagram">
    <svg viewBox={`${view.x} ${view.y} ${view.width} ${view.height}`} role="img" aria-label={`BPMN choreography, current state ${stateLabels[current]}`}>
      <defs><marker id="flow-arrow" viewBox="0 0 10 10" refX="10" refY="5" markerWidth="8" markerHeight="8" orient="auto"><path d="M0 0 L10 5 L0 10 z" /></marker></defs>
      {diagram.edges.map((edge) => <g key={edge.id}>
        <polyline className="flow" points={edge.points.map((point) => point.join(",")).join(" ")} markerEnd="url(#flow-arrow)" />
        {edge.label && <text className="flow-label" x={edge.label.x} y={edge.label.y + 11}>{edge.name}</text>}
      </g>)}
      {diagram.gateways.map(({ id, name, box, label }) => {
        const [cx, cy] = [box.x + box.width / 2, box.y + box.height / 2];
        return <g key={id}>
          <path className="shape" d={`M${cx} ${box.y} L${box.x + box.width} ${cy} L${cx} ${box.y + box.height} L${box.x} ${cy} z`} />
          <path className="gateway-mark" d={`M${cx - 7} ${cy - 7} L${cx + 7} ${cy + 7} M${cx + 7} ${cy - 7} L${cx - 7} ${cy + 7}`} />
          {label && <text className="flow-label" x={label.x + label.width / 2} y={label.y + 11} textAnchor="middle">{name}</text>}
        </g>;
      })}
      {diagram.events.map(({ id, name, state, box, end }) => {
        const reached = end ? current === state : history.length > 0;
        const [cx, cy] = [box.x + box.width / 2, box.y + box.height / 2];
        return <g key={id} className={reached ? "done" : ""}>
          <circle className={end ? "shape end" : "shape"} cx={cx} cy={cy} r={box.width / 2} />
          <text className="flow-label" x={cx} y={box.y + box.height + 14} textAnchor="middle">{end ? name : "Created"}</text>
        </g>;
      })}
      {diagram.tasks.map((task) => <g key={task.id} className={status(task.taskId)}>
        <rect className="shape" x={task.box.x} y={task.box.y} width={task.box.width} height={task.box.height} rx="8" />
        {task.bands.map((band) => {
          const signs = signers.get(task.taskId)?.includes(band.role);
          return <g key={band.id}>
            <rect className={`band ${band.initiating ? "" : "receiving"} ${signs ? "signs" : ""}`} x={band.box.x} y={band.box.y} width={band.box.width} height={band.box.height} rx="3" />
            <text className="band-label" x={band.box.x + band.box.width / 2} y={band.box.y + 14} textAnchor="middle">{band.name}{signs ? " signs" : ""}</text>
          </g>;
        })}
        {/* The name sits between the first band and the bands at the bottom. */}
        <text className="task-label" x={task.box.x + task.box.width / 2} textAnchor="middle"
          y={task.box.y + (20 + task.box.height - 20 * (task.bands.length - 1)) / 2 + 5}>{task.name}{count(task.taskId) > 1 ? ` (${count(task.taskId)}×)` : ""}</text>
      </g>)}
    </svg>
    <p className="diagram-legend"><span className="key done" /> finished <span className="key next" /> can run now <b>Current state: {stateLabels[current]}{closed ? isEndState(current) ? ", closed" : ", cancelled" : ""}</b></p>
  </div>;
}
