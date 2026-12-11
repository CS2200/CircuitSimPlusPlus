import { useMemo } from "react";
import type { CircuitDocument } from "../model/document";
import type { CsxComponent } from "../model/csx";
import { safeTunnelWidthTarget, tunnelProblems } from "../editor/tunnels";

/**
 * The Inspector's tunnel diagnostics: the group's messages, a jump to each
 * mismatched local pin, and the one-click width fix. Split out so the scan runs
 * in `useMemo` (InspectorPanel returns early for "nothing selected", which makes
 * a hook there illegal) and only when the document revision or selection moves.
 */
export default function TunnelDiagnostics({
  doc,
  circuitIdx,
  comp,
  onEdit,
  onLocatePin,
}: {
  doc: CircuitDocument;
  circuitIdx: number;
  comp: CsxComponent;
  onEdit: () => void;
  onLocatePin?: (compId: string, pin: string) => void;
}) {
  const issues = useMemo(
    () =>
      comp.type === "wiring.tunnel"
        ? tunnelProblems(doc.circuit(circuitIdx), doc.circuits).filter((p) =>
            p.compIds.includes(comp.id),
          )
        : [],
    // `doc` mutates in place; the revision is what makes an edit observable.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [doc, doc.revision, circuitIdx, comp.id, comp.type],
  );

  const widthIssue = issues.find((p) => p.expected !== undefined && p.widths !== undefined);
  // If every connected local pin agrees (e.g. all 32-bit), the useful fix is to
  // move the tunnel group to THAT width. With mixed local widths, fall back to
  // the group's declared majority and let the student fix the odd part.
  const target = widthIssue !== undefined ? safeTunnelWidthTarget(widthIssue) : null;
  const selectedPortWidths = widthIssue?.widths?.find((w) => w.compId === comp.id);
  const mismatchedLocalPins = (selectedPortWidths?.localPins ?? []).filter(
    (p) => widthIssue?.expected !== undefined && p.bits !== widthIssue.expected,
  );

  return (
    <>
      {issues.map((problem) => (
        <p
          key={problem.message}
          className="inspector-note"
          data-note={problem.expected !== undefined ? "tunnel-width" : "tunnel-invalid"}
        >
          ⚠ {problem.message}
        </p>
      ))}
      {mismatchedLocalPins.length > 0 && onLocatePin !== undefined && (
        <div className="inspector-buttons inspector-buttons-full">
          {mismatchedLocalPins.map((pin) => (
            <button
              key={`${pin.compId}:${pin.pin}`}
              className="secondary"
              title="Highlight the pin at the other end of this connection"
              onClick={() => onLocatePin(pin.compId, pin.pin)}
            >
              Show {pin.compId}.{pin.pin} ({pin.bits}-bit)
            </button>
          ))}
        </div>
      )}
      {widthIssue?.expected !== undefined && widthIssue.widths !== undefined && (
        <button
          className="secondary"
          title="Set every port in this tunnel group to one width (one undo step)"
          onClick={() => {
            const chosen = target ?? widthIssue.expected!;
            const key = `tunnel-width:${circuitIdx}:${widthIssue.label}`;
            for (const w of widthIssue.widths!) {
              const port = doc.circuit(circuitIdx).components.find((c) => c.id === w.compId);
              if (port === undefined || port.attrs?.bitsize === chosen) continue;
              doc.updateComponent(
                circuitIdx,
                port.id,
                { attrs: { ...(port.attrs ?? {}), bitsize: chosen } },
                key,
              );
            }
            onEdit();
          }}
        >
          Make every tunnel port {target ?? widthIssue.expected}-bit
        </button>
      )}
    </>
  );
}
