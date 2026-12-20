import { stateLabels } from "../domain/process";
import type { ProcessState } from "../domain/types";

const mainPath: ProcessState[] = ["draft", "submitted", "under_review", "approved", "archived"];

export function ProcessMap({ current }: { current: ProcessState }) {
  return (
    <div className="process-map" aria-label="Document approval process">
      {mainPath.map((state, index) => (
        <div className="map-segment" key={state}>
          <div className={`state-node ${current === state ? "active" : ""}`}>
            <span>{String(index + 1).padStart(2, "0")}</span>
            <strong>{stateLabels[state]}</strong>
          </div>
          {index < mainPath.length - 1 && <div className="connector" />}
        </div>
      ))}
      <div className={`revision-node ${current === "revision_requested" ? "active" : ""}`}>
        <span>↺</span><strong>Revision requested</strong>
      </div>
    </div>
  );
}
