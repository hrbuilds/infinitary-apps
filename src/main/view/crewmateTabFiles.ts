import { contractChange, listsChange } from "@core/connection/contractChanges";
import { CONNECTION_MAX_FRAME_BYTES } from "@shared/connection";

/** Pictures and files from a task's Crewmate tab box (`crewmate-tab-files.md`). */
export const CREWMATE_TAB_FILES = contractChange("crewmate-tab-files");

/**
 * Whether a Crewmate tab line carries what a home without the change loses: it drops the files
 * and refuses a line of pictures alone. The line is refused here instead, so the box keeps it.
 */
export function crewmateFilesUnheard(
  channel: string,
  rawArgs: unknown[],
  homeChanges: readonly string[] | null,
): boolean {
  if (channel !== "inf:task:steer" || listsChange(homeChanges, CREWMATE_TAB_FILES)) return false;
  const words = typeof rawArgs[1] === "string" ? rawArgs[1].trim() : "";
  const more = (rawArgs[2] ?? {}) as { notes?: unknown[]; images?: unknown[]; files?: unknown[] };
  if (more.files?.length) return true;
  return !words && !more.notes?.length && Boolean(more.images?.length);
}

/** Room the link's request envelope takes around a line's arguments in one frame. */
const ENVELOPE_BYTES = 64 * 1024;

/**
 * Whether a Crewmate tab line is longer than one frame of the link to the home: sent, it would
 * close the link and lose the line. It is refused here instead, so the box keeps it.
 */
export function crewmateLineTooLong(channel: string, rawArgs: unknown[]): boolean {
  if (channel !== "inf:task:steer") return false;
  return (
    Buffer.byteLength(JSON.stringify(rawArgs), "utf8") > CONNECTION_MAX_FRAME_BYTES - ENVELOPE_BYTES
  );
}
