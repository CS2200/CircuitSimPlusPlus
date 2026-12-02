/**
 * TEMPORARY field diagnostics: mirror a structured frontend trace to the
 * Tauri process's terminal (stderr) so a release build can be observed without
 * devtools. Remove together with the `debug_trace` command once the tunnel-drop
 * investigation is over.
 */
import { invoke } from "@tauri-apps/api/core";

let seq = 0;

export function traceToTerminal(event: string, data?: unknown): void {
  seq += 1;
  let text: string;
  try {
    text = `${event} ${JSON.stringify(data ?? null)}`;
  } catch {
    text = `${event} [unserializable]`;
  }
  // eslint-disable-next-line no-console
  console.info("[csim-trace]", text);
  try {
    void invoke("debug_trace", { message: `${seq} ${text}` }).catch(() => {});
  } catch {
    // Not running under Tauri (plain browser tests): console is enough.
  }
}
