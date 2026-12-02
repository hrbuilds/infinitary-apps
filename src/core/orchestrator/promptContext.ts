import { CONNECTION_MAX_FRAME_BYTES } from "@shared/connection";
import { FIRST_REQUEST_ID, orderFrameBytes } from "../connection/orderFrame";
import { renderDirections } from "../knowledge/directions";
import { capWithOverflow } from "../overflow";
import { promptOrderArgs } from "../placed/placedSession";
import { SESSION_COMPACTION, summaryCompaction } from "../session/compaction";
import { LOCAL_MACHINE_ID, type SessionCompaction } from "../session/session";
import { INBOX_ATTEMPT_MAX } from "../storage/inboxStore";
import type { CrewCore } from "./crewCore";
import { servesDirections } from "./crewDirections";
import type { TaskRuntime } from "./crewRuntime";
import { PENDING_RESPONSES_END, PENDING_RESPONSES_OPENING } from "./reportWakes";
import {
  type FrameRoute,
  type GuidanceRefusal,
  type GuidanceUnfit,
  guidanceOf,
  keptReportNote,
  laneTurnText,
  remarkGuidance,
  rowAttachments,
} from "./wakes";

/**
 * What a started task in the backlog hears with words sent to it (INF-2062):
 * it answers them and stays there, since only a Start picks it up again.
 */
// i18n-exempt: served to the crewmate's model
export const BACKLOG_STEER_LINE =
  "This task waits in the backlog: answer what follows, then stop and wait. Do not carry on with the work until it is started again.";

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
 * weighed again after its computer's link refused it (`candidateFrameBytes`), so both measure the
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

/** The mark a row would go back under, with its approval scope (`KeptApproval.resendStranded`). */
export type Remark = { mark: number; scope?: string };

/**
 * The frame bytes on its computer's link of the order that would carry lane row `id` alone now, as
 * it goes back on the lane (`InboxStore.putBack`): its line under `remark` when given, with no
 * replay note for a cut turn, framed as `Connection.ask` frames it under the shortest request id,
 * so an order it weighs past the frame passes it under any id, and one it lets through that the
 * connection's own count makes longer is refused there unsent. A running turn that takes steers
 * takes the row as a native steer, its line alone (`CrewWatch.sweepTaskLane`); otherwise the next
 * prompt carries it, with a started task in the backlog's lead, a renewed conversation's reason, a
 * report the last turn kept, the directions, the other pending requests, the review assignment and
 * the home's summary rule. Read without claiming, telling or writing anything. A task with no
 * runtime opens a new conversation, which hears the directions; a review assignment counts as
 * last served. `bare` weighs the shortest order any route makes of the line: a steer. Answers the
 * route with the bytes, since a link's refusal of one route says nothing of the other's frame.
 */
export function candidateFrameBytes(
  core: CrewCore,
  taskId: string,
  id: number,
  { remark, bare = false }: { remark?: Remark; bare?: boolean } = {},
): { bytes: number; route: FrameRoute } {
  const row = core.options.inbox.get(id);
  if (!row) return { bytes: 0, route: "steer" };
  const facts =
    remark && row.facts ? remarkGuidance(row.facts, remark.mark, remark.scope) : row.facts;
  const lines = laneTurnText([{ ...row, facts, cuts: 0 }]);
  const refs = rowAttachments([row]);
  // Base64 data is written into JSON as it is, so each picture adds its encoded length to an
  // order whose own pictures carry no data.
  const pictures = refs.reduce((sum, ref) => sum + Math.ceil(ref.bytes / 3) * 4, 0);
  const images = refs.map((ref) => ({ mimeType: ref.mimeType, data: "" }));
  const frame = (
    channel: "inf:session:prompt" | "inf:session:steer",
    text: string,
    order: readonly number[],
    rule: SessionCompaction | undefined,
  ) =>
    orderFrameBytes(
      channel,
      promptOrderArgs(
        // The order's name as `laneOrder` writes it, its random part as long.
        `rows:${order.join(",")}:00000000`,
        taskId,
        text,
        images,
        rule,
      ),
      FIRST_REQUEST_ID,
    ) + pictures;
  if (bare || steersNow(core, taskId))
    return { bytes: frame("inf:session:steer", lines, [id], undefined), route: "steer" };
  const task = core.tasks.get(taskId);
  const leading = core.options.inbox
    .pending(taskId, core.now(), { maxAttempts: INBOX_ATTEMPT_MAX })
    .filter((other) => other.facts?.kind === "conversation-restart" && other.id !== id);
  const report = core.options.tasks.turns.keptReport(taskId);
  const lane = core.facts.inBacklog(taskId) ? `${BACKLOG_STEER_LINE}\n\n${lines}` : lines;
  const ids = [...leading.map((other) => other.id), id];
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
      ids,
      directions: directionsFor(core, taskId, task),
      assignment: task?.servedAssignment,
    },
    true,
  );
  return { bytes: frame("inf:session:prompt", served, ids, summaryRule(core)), route: "prompt" };
}

/**
 * Whether a row put back on the lane now goes into the running turn as a native steer, as
 * `CrewSteer.steerInternal` and `CrewWatch.sweepTaskLane` route the first mate's message and the
 * rows it puts back: a turn running there that takes steers, its lane neither held nor waiting in
 * the backlog.
 */
function steersNow(core: CrewCore, taskId: string): boolean {
  const task = core.tasks.get(taskId);
  if (!task?.session || task.turn.closing || !task.turn.busy || !task.turn.running) return false;
  if (core.facts.inBacklog(taskId) || core.facts.laneHeld(taskId)) return false;
  if (core.facts.outOfReach(taskId) || core.updates.heldForUpdate(taskId)) return false;
  return core.watch.takesSteersMidTurn(task);
}

/** The summary rule a crewmate's prompt carries now, as its session's spec reads it (`CrewSessions`). */
function summaryRule(core: CrewCore): SessionCompaction {
  const point = core.options.summaryPoint;
  return point ? summaryCompaction(point()) : SESSION_COMPACTION;
}

/**
 * What a link's refusal of lane row `id` says for good (`refused`): `bare` when its line alone, in
 * the shortest order any route makes of it, cannot pass its link (`overFrame`), `context` when it
 * could not only with what its order carried beside it, undefined when no link refused it since
 * it last went on the lane.
 */
export function refusedKind(core: CrewCore, taskId: string, id: number): GuidanceUnfit | undefined {
  const refused = guidanceOf(core.options.inbox.get(id)?.facts)?.refused;
  // Put back on a weight its link has not refused since, the row was not refused again.
  if (refused === undefined || refused.tried) return undefined;
  return overFrame(candidateFrameBytes(core, taskId, id, { bare: true }), refused)
    ? "bare"
    : "context";
}

/**
 * Whether an order `candidateFrameBytes` weighs cannot pass its link: past one frame as the link
 * that refused the same route framed it, its request id and spelling included (`refused.rooms`).
 * A route no link refused is weighed under the shortest id, so the connection's own count can
 * still find it longer and refuse it unsent (`CrewWatch.releaseTooLong`).
 */
export function overFrame(
  candidate: { bytes: number; route: FrameRoute },
  refused: GuidanceRefusal,
): boolean {
  return candidate.bytes + (refused.rooms?.[candidate.route] ?? 0) > CONNECTION_MAX_FRAME_BYTES;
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
