import { renderDirections } from "../knowledge/directions";
import { capWithOverflow } from "../overflow";
import { LOCAL_MACHINE_ID } from "../session/session";
import { INBOX_ATTEMPT_MAX } from "../storage/inboxStore";
import type { CrewCore } from "./crewCore";
import { servesDirections } from "./crewDirections";
import type { TaskRuntime } from "./crewRuntime";
import { PENDING_RESPONSES_END, PENDING_RESPONSES_OPENING } from "./reportWakes";
import { keptReportNote, laneTurnText } from "./wakes";

/** What a crewmate prompt carries around the lane's lines (`CrewTurns.runTurn`). */
export type PromptParts = {
  /** The task's key, or its id, naming it in the pending-requests block. */
  label: string;
  /** A renewed conversation's reason, then a report the last turn kept, ahead of the lines. */
  leading?: string;
  kept?: string;
  lane: string;
  /** The rows whose lines `lane` holds, and every row the prompt carries. */
  laneIds: readonly number[];
  ids: readonly number[];
  directions?: string;
  assignment?: string;
};

/**
 * The prompt's whole text and where its lines end. One writer for a prompt sent and for one
 * weighed again after its computer's link refused it (`addedContextBytes`), so both measure the
 * same words; `measure` writes no overflow file.
 */
export function composePrompt(
  core: CrewCore,
  taskId: string,
  parts: PromptParts,
  measure = false,
): { served: string; lane: number } {
  let served = [parts.leading, parts.kept, parts.lane]
    .filter((part) => part !== undefined)
    .join("\n\n");
  const lane = served.length;
  // A captain question someone else answered while this steer waited is
  // told now, so its answerer does not answer it twice ("Shared cards").
  for (const answered of answeredWhileQueued(core, parts.laneIds)) served += `\n\n${answered}`;
  if (parts.directions) served += `\n\n${parts.directions}`;
  // A request already in this prompt's guidance is served there once.
  // Only other pending requests need the recovery-context snapshot.
  const pending = core.facts.pendingRequestsBeside(taskId, parts.ids);
  // i18n-exempt: the recovery-context snapshot is served to the crewmate's model
  if (pending.length)
    served += `${PENDING_RESPONSES_OPENING}${parts.label} after context loss):\n${capWithOverflow(pending.map((request) => `${request.id}: ${request.body}`).join("\n\n"), "pending-responses", { measure })}${PENDING_RESPONSES_END}`;
  // i18n-exempt: the review assignment is served to the crewmate's model
  if (parts.assignment)
    served += `\n\nCurrent review assignment (supersedes earlier heads):\n${parts.assignment}`;
  return { served, lane };
}

/**
 * The frame bytes a prompt's context adds to its lane text `lane`: JSON escapes each character on
 * its own, so the encoded prompt is the encoded lines plus exactly these bytes.
 */
export function contextBytes(served: string, lane: string): number {
  return Buffer.byteLength(JSON.stringify(served)) - Buffer.byteLength(JSON.stringify(lane));
}

/**
 * The bytes the context of a prompt carrying lane row `id` alone would add now, read without
 * claiming a renewed conversation's reason or telling a kept report. A task with no runtime opens
 * a new conversation, which hears the directions; a review assignment counts as last served.
 */
export function addedContextBytes(core: CrewCore, taskId: string, id: number): number {
  const task = core.tasks.get(taskId);
  const leading = core.options.inbox
    .pending(taskId, core.now(), { maxAttempts: INBOX_ATTEMPT_MAX })
    .filter((row) => row.facts?.kind === "conversation-restart" && row.id !== id);
  const report = core.options.tasks.turns.keptReport(taskId);
  const row = core.options.inbox.get(id);
  const lane = row ? laneTurnText([row]) : "";
  const { served } = composePrompt(
    core,
    taskId,
    {
      label: task?.key || core.options.tasks.get(taskId)?.key || taskId,
      ...(leading.length > 0 ? { leading: laneTurnText(leading) } : {}),
      ...(report && task?.keptReportTold !== report.eventId
        ? { kept: keptReportNote(report.summary) }
        : {}),
      lane,
      laneIds: [id],
      ids: [...leading.map((row) => row.id), id],
      directions: directionsFor(core, taskId, task),
      assignment: task?.servedAssignment,
    },
    true,
  );
  return contextBytes(served, lane);
}

/** What another writer already answered of the thread replies these rows carry. */
function answeredWhileQueued(core: CrewCore, inboxIds: readonly number[]): string[] {
  return inboxIds.flatMap((id) => {
    const facts = core.options.inbox.get(id)?.facts;
    if (facts?.kind !== "thread-reply" || facts.card.messageId === undefined) return [];
    const line = core.cards.answeredByContributor(facts.card.id, facts.card.messageId);
    if (!line?.contributor) return [];
    return [
      // i18n-exempt: a line of a crewmate's prompt, served to its model
      `On card "${facts.card.title}" (${facts.card.id}), ${line.contributor.label} already answered the captain's message ${facts.card.messageId} (message ${line.id}): "${line.text}" Do not answer it again; write on its thread only with something new, as a comment.`,
    ];
  });
}

/**
 * The project's directions a turn carries, or undefined when its
 * conversation already holds the current set or the task has no project.
 * A conversation on a computer that cannot say it folded is served them
 * on every turn (`CrewMachines.reportsFolds`).
 */
export function directionsFor(
  core: CrewCore,
  taskId: string,
  task: TaskRuntime | undefined,
): string | undefined {
  const repoId = core.options.tasks.get(taskId)?.repoId;
  if (!core.options.knowledge || !repoId) return undefined;
  const block = renderDirections(
    core.options.knowledge.directions.standing({ kind: "crewmate", taskId, repoId }),
  );
  if (!block) return undefined;
  const machine = core.facts.machineOf(taskId);
  const foldsHeard =
    machine === LOCAL_MACHINE_ID || core.options.machines?.reportsFolds?.(machine) === true;
  return servesDirections(task?.directions, task?.session?.sessionId, block, foldsHeard)
    ? block
    : undefined;
}
