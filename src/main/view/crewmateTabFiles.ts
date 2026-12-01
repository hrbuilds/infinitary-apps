import { contractChange, listsChange } from "@core/connection/contractChanges";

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
