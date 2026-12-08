/**
 * The toast text for a save (P2 "save with warnings").
 *
 * A save that WROTE the file but found validation problems is still a success:
 * refusing the write would lose a student's mid-edit draft. The save path now
 * repairs or drops component/wire-level problems, so these are warnings about
 * what changed (or what could not be fixed), not a refusal. This phrasing says
 * the file was written and points at the previous good state.
 */

/** `Saved alu.csx`, or a warning with the problem count. */
export function saveToastText(name: string, issues: number): string {
  if (issues === 0) return `Saved ${name}`;
  return (
    `Saved ${name} with ${issues} warning${issues === 1 ? "" : "s"} — ` +
    "the file was written; the previous clean version is in Version history"
  );
}
