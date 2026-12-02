/**
 * How much one delivery from a task's lane carries (`CrewFacts.deliverableRows`; docs/inbox.md):
 * the lane's selection limit, and for a computer that runs work the count of pictures and the
 * frame of its link one prompt or steer takes, with the rest in the next; and the first mate's
 * message that put set-aside rows back, which waits behind every one of them through such a
 * split, a refused steer and a second set-aside. Each drives a public door of `CrewSteer` and
 * `CrewWatch` and reads the session's orders, the lane and the record.
 */

import { createHash } from "node:crypto";
import { crc32, deflateSync } from "node:zlib";
import { CARD_REPLY_MAX_CHARS, TURN_IMAGE_MAX_BYTES } from "@shared/cards";
import { CONNECTION_MAX_FRAME_BYTES, invokeArgs } from "@shared/connection";
import type { SummaryPoint } from "@shared/summaryPoint";
import { SESSION_ORDER_ROOM } from "@shared/work";
import { describe, expect, it, vi } from "vitest";
import {
  type FakeCrewmate,
  fakeCrewmate,
  fakeCrewTimersEachTest,
  fakeQueuedSteerCrewmate,
  intentOf,
  queuedGuidanceLines,
  reboot,
  type SetupExtras,
  setup,
  tick,
  workComputer,
} from "../../../tests/helpers/crewHarness";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import { standingApproval } from "../../../tests/helpers/settleHarness";
import { seedDelivery } from "../../../tests/helpers/taskDelivery";
import { CLAUDE_CONTROL_PROFILE } from "../claude/claudeQueryCore";
import { OrderTooLongError } from "../connection/orderFrame";
import { initOverflowDir } from "../overflow";
import { PlacedSession, type PlacedSessionLink } from "../placed/placedSession";
import { SESSION_COMPACTION, summaryCompaction } from "../session/compaction";
import type { SessionCompaction } from "../session/session";
import { FIRSTMATE_RECIPIENT, INBOX_ATTEMPT_MAX, type InboxRow } from "../storage/inboxStore";
import { entryNote } from "../tasks/crewTranscript";
import { declareMergeGuidance, keptNote, outstandingGuidance } from "./mergeAuthorization";
import { conversationRestartWake } from "./turnWakes";
import {
  guidanceMarkOf,
  guidanceOf,
  laneTurnText,
  renderWake,
  rowAttachments,
  withGuidanceMark,
} from "./wakes";

const PIXEL =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HJ3AAAAAC0lEQVR42mNkAAIAAAoAAv/lxKUAAAAASUVORK5CYII=";

/**
 * A PNG of seeded noise, base64, which no compression shrinks: at 1260 by 1260 a photograph of
 * about 4.8 MB, near the 5 MiB a message's picture may be.
 */
function noisePng(seed: number, width = 1260, height = width): string {
  const raw = Buffer.alloc((width * 3 + 1) * height);
  let state = seed >>> 0 || 1;
  for (let at = 0; at < raw.length; at += 1) {
    state = (Math.imul(state, 1_103_515_245) + 12_345) >>> 0;
    raw[at] = at % (width * 3 + 1) === 0 ? 0 : state >>> 24;
  }
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body));
    return Buffer.concat([length, body, crc]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 2, 0, 0, 0], 8);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(raw, { level: 0 })),
    chunk("IEND", Buffer.alloc(0)),
  ]).toString("base64");
}

/**
 * A Crewmate tab line, as its box takes one, that takes `room` bytes of one order besides the
 * `template` bytes a one-picture line of its own already spends: one picture of noise, and the
 * few words its picture leaves room for.
 */
function fillerLine(room: number, template: number, seed: number) {
  const width = 300;
  const rowBytes = width * 3 + 1;
  const height = Math.floor(((room - template - 4096) * 3) / 4 / rowBytes);
  const data = noisePng(seed, width, height);
  const words = room - template - (data.length + 64) - 1;
  return { data, words };
}

/** One order a placed session sent, as the connection frames it. */
type Frame = { channel: string; bytes: number; text: string; images: number; orderId: string };

/**
 * A placed session over a link that frames each order as the connection does (`Connection.ask`),
 * keeping the frame's size, words and picture count, and refuses one longer than a frame as the
 * connection does (`OrderTooLongError`), though it keeps that frame's facts too. Its first
 * `refuseSteers` steers are refused once framed, as a turn that did not take them, and its first
 * `refusePrompts` prompts as the connection refuses an order past its frame; the rest are
 * delivered, and each prompt starts a turn there, answered once `answer` resolves. Each prompt
 * carries the summary rule `compaction` answers, the crew's own unless a test changes it, as the
 * placed sessions' link does (`PlacedSessions`).
 */
function framedPlaced(
  taskId: string,
  frames: Frame[],
  {
    refuseSteers = 0,
    refusePrompts = 0,
    answer = async () => {},
    compaction = () => SESSION_COMPACTION,
  }: {
    refuseSteers?: number;
    refusePrompts?: number;
    answer?: () => Promise<void>;
    compaction?: () => SessionCompaction;
  } = {},
) {
  let refusing = refuseSteers;
  let refusingPrompts = refusePrompts;
  let turn = 0;
  const link: PlacedSessionLink = {
    task: taskId,
    backend: "claude",
    recordDir: "/tmp/placed-record",
    callbacks: undefined,
    compaction,
    order: async (channel, args) => {
      const text = JSON.stringify({
        t: "invoke",
        id: frames.length + 1,
        channel,
        args: invokeArgs(args),
      });
      const [order] = args as [{ text: string; images?: unknown[]; orderId: string }];
      const bytes = Buffer.byteLength(text, "utf8");
      frames.push({
        channel,
        bytes,
        text: order.text,
        images: order.images?.length ?? 0,
        orderId: order.orderId,
      });
      if (bytes > CONNECTION_MAX_FRAME_BYTES) throw new OrderTooLongError(bytes);
      if (channel === "inf:session:prompt" && refusingPrompts > 0) {
        refusingPrompts -= 1;
        throw new OrderTooLongError(bytes);
      }
      if (channel === "inf:session:prompt") {
        turn += 1;
        await answer();
        return { turn } as never;
      }
      if (refusing > 0) {
        refusing -= 1;
        throw new Error("The turn did not take the steer.");
      }
      return { delivered: true } as never;
    },
    inReach: () => true,
    takesIdleLetGo: () => false,
    copy: async () => {},
    interrupted: () => "",
    unheard: () => "",
    released: () => {},
  };
  return new PlacedSession(link, CLAUDE_CONTROL_PROFILE, {
    sessionId: "1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d",
    backend: "claude",
    controlProfile: CLAUDE_CONTROL_PROFILE,
    streaming: false,
  });
}

/**
 * Sends the fake crewmate's steers and prompts through `placed`, which also sizes each prompt and
 * passes on what its computer says: a prompt the link refuses, or one stopped there before its
 * model, fails the turn as the placed session's would.
 */
function through(crewmate: FakeCrewmate, placed: PlacedSession) {
  crewmate.steer.mockReset();
  crewmate.steer.mockImplementation((text, images, order) => placed.steer(text, images, order));
  const prompt = crewmate.prompt;
  Object.assign(crewmate, { answersPrompts: true });
  crewmate.prompt = (text, images, order) =>
    Promise.race([placed.prompt(text, images, order), prompt(text, images, order)]);
  crewmate.promptOverflow = (text, images, order) => placed.promptOverflow(text, images, order);
  placed.subscribe((event) => crewmate.emit(event));
}

fakeCrewTimersEachTest();

const MINI = "mini-device";

/** A crewmate in its first turn, on a supervisor whose computer that runs work answers `fields`. */
async function running(
  fields: Parameters<typeof workComputer>[2] = {},
  crewmate = fakeCrewmate(),
  extras: SetupExtras = {},
) {
  const h = setup(crewmate, { ...extras, machines: workComputer(MINI, "Studio Mac mini", fields) });
  const { taskId } = await h.supervisor.intake.commission({
    title: "Count presses",
    intent: intentOf("make the meter count every press"),
  });
  await tick();
  return { ...h, crewmate, taskId };
}

function steers(h: Pick<ReturnType<typeof setup>, "tasks">, taskId: string) {
  return h.tasks
    .timeline(taskId)
    .filter((event) => event.kind === "steered")
    .map((event) => event.data?.outcome);
}

function _prompts(h: Pick<ReturnType<typeof setup>, "tasks">, taskId: string) {
  return h.tasks
    .timeline(taskId)
    .filter((event) => event.kind === "steered")
    .map((event) => event.data?.prompts as string[] | undefined);
}

describe("one delivery from a crewmate's lane", () => {
  it("steers a due lower mark past the lane's selection limit first, and the mark it leaves next", async () => {
    const h = await running();
    for (let mark = 2; mark <= 51; mark += 1)
      h.inbox.enqueue(h.taskId, withGuidanceMark(`Line ${mark}.`, mark));
    h.inbox.enqueue(h.taskId, withGuidanceMark("Line 1.", 1));
    await h.supervisor.watch.sweepTaskLane(h.taskId, Date.now());
    expect(h.crewmate.steer).toHaveBeenCalledTimes(1);
    const [told, , order] = h.crewmate.steer.mock.calls[0] ?? [];
    const places = Array.from({ length: 50 }, (_, index) =>
      String(told).indexOf(`Line ${index + 1}.`),
    );
    expect(places.every((place) => place >= 0)).toBe(true);
    expect(places).toEqual([...places].sort((a, b) => a - b));
    expect(String(told)).not.toContain("Line 51.");

    h.crewmate.emit({
      type: "input_read",
      textSha256: sha256(String(told)),
      entry: "id:u7",
      order,
    });
    await h.supervisor.watch.sweepTaskLane(h.taskId, Date.now());
    expect(h.crewmate.steer).toHaveBeenCalledTimes(2);
    expect(String(h.crewmate.steer.mock.calls[1]?.[0])).toContain("Line 51.");
  });

  // A computer that runs work takes 16 pictures in one steer: lines past that wait for the next.
  it("steers no more pictures at once than a computer that runs work takes, and the rest after", async () => {
    const h = await running();
    h.tasks.placement.setDevice(h.taskId, MINI);
    h.crewmate.steer.mockRejectedValue(new Error("The turn did not take the steer."));
    for (let shot = 1; shot <= 17; shot += 1)
      await h.supervisor.steer.steerFromCrewmateTab(h.taskId, `Shot ${shot}.`, {
        images: [{ mimeType: "image/png" as const, data: PIXEL, name: `shot-${shot}.png` }],
      });
    await vi.waitFor(() => expect(steers(h, h.taskId)).toHaveLength(17));
    h.crewmate.steer.mockReset();

    await h.supervisor.watch.sweepTaskLane(h.taskId, Date.now() + 3_600_000);
    expect(h.crewmate.steer).toHaveBeenCalledTimes(1);
    expect(h.crewmate.steer.mock.calls[0]?.[1]).toHaveLength(16);
    expect(String(h.crewmate.steer.mock.calls[0]?.[0])).not.toContain("Shot 17.");
    await h.supervisor.watch.sweepTaskLane(h.taskId, Date.now() + 3_600_000);
    expect(h.crewmate.steer).toHaveBeenCalledTimes(2);
    expect(h.crewmate.steer.mock.calls[1]?.[1]).toHaveLength(1);
    expect(String(h.crewmate.steer.mock.calls[1]?.[0])).toContain("Shot 17.");
  });

  // The work link's limits are a computer that runs work's own: a session on this Mac takes the
  // lane's batch whole, as before.
  it("steers a session on this Mac every due picture line at once", async () => {
    const h = await running();
    h.crewmate.steer.mockRejectedValue(new Error("The turn did not take the steer."));
    for (let shot = 1; shot <= 17; shot += 1)
      await h.supervisor.steer.steerFromCrewmateTab(h.taskId, `Shot ${shot}.`, {
        images: [{ mimeType: "image/png" as const, data: PIXEL, name: `shot-${shot}.png` }],
      });
    await vi.waitFor(() => expect(steers(h, h.taskId)).toHaveLength(17));
    h.crewmate.steer.mockReset();

    await h.supervisor.watch.sweepTaskLane(h.taskId, Date.now() + 3_600_000);
    expect(h.crewmate.steer).toHaveBeenCalledTimes(1);
    expect(h.crewmate.steer.mock.calls[0]?.[1]).toHaveLength(17);
  });

  // A computer that runs work reads one frame of 64 MiB, its invoke envelope included. Eleven
  // photograph-sized pictures make an order past it; each steer and prompt the placed session sends
  // fits a frame, and every line arrives.
  it("sends a computer that runs work no steer or prompt longer than one frame of its link, and the rest after", async () => {
    const h = await running({ folders: () => undefined });
    h.tasks.placement.setDevice(h.taskId, MINI);
    h.crewmate.steer.mockRejectedValue(new Error("The turn did not take the steer."));
    const shots = Array.from({ length: 11 }, (_, at) => at + 1);
    for (const shot of shots)
      await h.supervisor.steer.steerFromCrewmateTab(h.taskId, `Shot ${shot}.`, {
        images: [
          { mimeType: "image/png" as const, data: noisePng(shot), name: `shot-${shot}.png` },
        ],
      });
    await vi.waitFor(() => expect(steers(h, h.taskId)).toHaveLength(11));
    const unsplit = h.inbox
      .allFor(h.taskId)
      .flatMap((row) => rowAttachments([row]))
      .reduce((sum, ref) => sum + Math.ceil(ref.bytes / 3) * 4, 0);
    expect(unsplit).toBeGreaterThan(CONNECTION_MAX_FRAME_BYTES);

    const frames: Frame[] = [];
    through(h.crewmate, framedPlaced(h.taskId, frames, { refuseSteers: 1 }));

    // The sweep's steer, refused there, carries the lines that fit and leaves the rest due.
    await h.supervisor.watch.sweepTaskLane(h.taskId, Date.now() + 3_600_000);
    expect(frames).toHaveLength(1);
    expect(frames[0]?.channel).toBe("inf:session:steer");
    expect(frames[0]?.images).toBeGreaterThan(1);
    expect(frames[0]?.text).not.toContain("Shot 11.");

    // The turn ends; once the lines fall due, prompts carry them, each in one frame.
    h.crewmate.finishPrompt();
    await tick();
    vi.setSystemTime(Date.now() + 3_600_000);
    await h.supervisor.watch.sweepTaskLane(h.taskId, Date.now());
    await vi.waitFor(() => expect(frames).toHaveLength(2));
    expect(frames[1]?.channel).toBe("inf:session:prompt");
    expect(frames[1]?.text).not.toContain("Shot 11.");
    h.crewmate.finishPrompt();
    await vi.waitFor(() => expect(frames).toHaveLength(3));
    expect(frames[2]?.channel).toBe("inf:session:prompt");
    for (const frame of frames) expect(frame.bytes).toBeLessThanOrEqual(CONNECTION_MAX_FRAME_BYTES);
    const prompted = frames.slice(1).map((frame) => frame.text);
    for (const shot of shots)
      expect(prompted.filter((text) => text.includes(`Shot ${shot}.`))).toHaveLength(1);
    expect((frames[1]?.images ?? 0) + (frames[2]?.images ?? 0)).toBe(11);
  });

  // A prompt also carries the turn's context after the rows chosen for it: here a first mate's
  // question of about 9,000 characters, still pending, listed beside them. Ten photograph-sized
  // pictures and an eleventh line with a picture sized to the room left fit one frame on the
  // lane's words and pictures alone, and pass it with that list and the invoke envelope; the
  // eleventh line waits for the next prompt.
  it("sends a computer that runs work no prompt longer than one frame once the turn's context is added", async () => {
    const h = await running({ folders: () => undefined, takesResponses: () => true });
    h.tasks.placement.setDevice(h.taskId, MINI);
    const frames: Frame[] = [];
    const placed = framedPlaced(h.taskId, frames);
    through(h.crewmate, placed);
    const question = Array.from(
      { length: 105 },
      (_, at) => `${at + 1}. Did the meter count press ${at + 1}, and which reading showed it?`,
    ).join("\n");
    await h.supervisor.steer.steerCrewmate(h.taskId, question, "firstmate", {
      response: { mode: "expected" },
    });
    await tick();
    const [told, , order] = h.crewmate.steer.mock.calls[0] ?? [];
    h.crewmate.emit({
      type: "input_read",
      textSha256: sha256(String(told)),
      entry: "id:u1",
      order,
    });
    await tick();

    h.crewmate.steer.mockRejectedValue(new Error("The turn did not take the steer."));
    const shots = Array.from({ length: 10 }, (_, at) => at + 1);
    for (const shot of shots)
      await h.supervisor.steer.steerFromCrewmateTab(h.taskId, `Shot ${shot}.`, {
        images: [
          { mimeType: "image/png" as const, data: noisePng(shot), name: `shot-${shot}.png` },
        ],
      });
    const shotOf = (row: InboxRow) => /Shot (\d+)\./.exec(laneTurnText([row]))?.[1];
    const lane = () => h.inbox.allFor(h.taskId).filter((row) => shotOf(row) !== undefined);
    await vi.waitFor(() => expect(lane()).toHaveLength(10));
    // The eleventh line takes the frame's room the pictures leave, less the room an order keeps
    // beside its rows and 2 KiB.
    const used = lane().reduce(
      (sum, row) =>
        sum +
        Buffer.byteLength(JSON.stringify(laneTurnText([row]))) +
        4 +
        rowAttachments([row]).reduce((all, ref) => all + Math.ceil(ref.bytes / 3) * 4 + 64, 0),
      0,
    );
    const tenth = lane().at(-1) as InboxRow;
    const filler = fillerLine(
      CONNECTION_MAX_FRAME_BYTES - SESSION_ORDER_ROOM - used - 2048,
      Buffer.byteLength(JSON.stringify(laneTurnText([tenth]))) + 4,
      11,
    );
    expect(filler.words).toBeGreaterThanOrEqual(0);
    expect(filler.words).toBeLessThan(CARD_REPLY_MAX_CHARS);
    expect(Buffer.from(filler.data, "base64").length).toBeLessThan(TURN_IMAGE_MAX_BYTES);
    await h.supervisor.steer.steerFromCrewmateTab(
      h.taskId,
      `Shot 11. ${"a".repeat(filler.words)}`,
      {
        images: [{ mimeType: "image/png" as const, data: filler.data, name: "shot-11.png" }],
      },
    );
    await vi.waitFor(() => expect(lane()).toHaveLength(11));

    h.crewmate.finishPrompt();
    await tick();
    vi.setSystemTime(Date.now() + 3_600_000);
    const chosen = h.supervisor.facts.deliverableRows(h.taskId, Date.now());
    expect(chosen.map(shotOf)).toEqual([...shots, 11].map(String));
    const pictures = h.supervisor.facts.rowPictures(h.taskId, chosen).images;
    expect(placed.promptOverflow(laneTurnText(chosen), pictures)).toBeLessThanOrEqual(0);

    const before = frames.length;
    await h.supervisor.watch.sweepTaskLane(h.taskId, Date.now());
    await vi.waitFor(() => expect(frames).toHaveLength(before + 1));
    const first = frames[before];
    expect(first?.channel).toBe("inf:session:prompt");
    expect(first?.text).toContain("1. Did the meter count press 1,");
    expect(first?.text).toContain("Shot 10.");
    expect(first?.text).not.toContain("Shot 11.");
    h.crewmate.finishPrompt();
    await vi.waitFor(() => expect(frames).toHaveLength(before + 2));
    const prompted = frames.slice(before);
    for (const frame of prompted) {
      expect(frame.channel).toBe("inf:session:prompt");
      expect(frame.bytes).toBeLessThanOrEqual(CONNECTION_MAX_FRAME_BYTES);
    }
    for (const shot of [...shots, 11])
      expect(prompted.filter((frame) => frame.text.includes(`Shot ${shot}.`))).toHaveLength(1);
    expect(prompted.reduce((sum, frame) => sum + frame.images, 0)).toBe(11);
    expect(h.tasks.get(h.taskId)?.status).toBe("active");
  });

  // The connection refuses an order longer than one frame before sending it. No model took that
  // prompt: the task stays open, and its line arrives on a later prompt.
  it("keeps a task open when its computer's link refuses a prompt as longer than one frame", async () => {
    const h = await running({ folders: () => undefined });
    h.tasks.placement.setDevice(h.taskId, MINI);
    h.crewmate.finishPrompt();
    await tick();
    const frames: Frame[] = [];
    through(h.crewmate, framedPlaced(h.taskId, frames, { refusePrompts: 1 }));

    await h.supervisor.steer.steerFromCrewmateTab(h.taskId, "Count the second screen too.", {
      images: [{ mimeType: "image/png" as const, data: PIXEL, name: "screen.png" }],
    });
    await vi.waitFor(() => expect(frames).toHaveLength(1));
    await tick();
    expect(frames[0]?.text).toContain("Count the second screen too.");
    expect(h.tasks.get(h.taskId)?.status).toBe("active");

    vi.setSystemTime(Date.now() + 3_600_000);
    await h.supervisor.watch.sweepTaskLane(h.taskId, Date.now());
    await vi.waitFor(() => expect(frames).toHaveLength(2));
    expect(frames[1]?.channel).toBe("inf:session:prompt");
    expect(frames[1]?.text).toContain("Count the second screen too.");
    expect(frames[1]?.images).toBe(1);
    expect(h.tasks.get(h.taskId)?.status).toBe("active");
  });

  // A task the last launch left with lines queued has no runtime at the next one: the sweep resumes
  // it, and the first prompt the resumed conversation takes is split as any other prompt is. Here,
  // as above, eleven picture lines fit one frame on the lane's own words and pictures, and pass it
  // with the first mate's pending question listed beside them.
  it("splits the first prompt a task resumed with no runtime takes once its context is added", async () => {
    const h = await running({ folders: () => undefined, takesResponses: () => true });
    h.tasks.placement.setDevice(h.taskId, MINI);
    const question = Array.from(
      { length: 105 },
      (_, at) => `${at + 1}. Did the meter count press ${at + 1}, and which reading showed it?`,
    ).join("\n");
    await h.supervisor.steer.steerCrewmate(h.taskId, question, "firstmate", {
      response: { mode: "expected" },
    });
    await tick();
    const [told, , order] = h.crewmate.steer.mock.calls[0] ?? [];
    h.crewmate.emit({
      type: "input_read",
      textSha256: sha256(String(told)),
      entry: "id:u1",
      order,
    });
    await tick();
    h.crewmate.steer.mockRejectedValue(new Error("The turn did not take the steer."));
    const shots = Array.from({ length: 10 }, (_, at) => at + 1);
    for (const shot of shots)
      await h.supervisor.steer.steerFromCrewmateTab(h.taskId, `Shot ${shot}.`, {
        images: [
          { mimeType: "image/png" as const, data: noisePng(shot), name: `shot-${shot}.png` },
        ],
      });
    const shotOf = (row: InboxRow) => /Shot (\d+)\./.exec(laneTurnText([row]))?.[1];
    const lane = () => h.inbox.allFor(h.taskId).filter((row) => shotOf(row) !== undefined);
    await vi.waitFor(() => expect(lane()).toHaveLength(10));
    const used = lane().reduce(
      (sum, row) =>
        sum +
        Buffer.byteLength(JSON.stringify(laneTurnText([row]))) +
        4 +
        rowAttachments([row]).reduce((all, ref) => all + Math.ceil(ref.bytes / 3) * 4 + 64, 0),
      0,
    );
    const tenth = lane().at(-1) as InboxRow;
    const filler = fillerLine(
      CONNECTION_MAX_FRAME_BYTES - SESSION_ORDER_ROOM - used - 2048,
      Buffer.byteLength(JSON.stringify(laneTurnText([tenth]))) + 4,
      11,
    );
    expect(filler.words).toBeGreaterThanOrEqual(0);
    expect(filler.words).toBeLessThan(CARD_REPLY_MAX_CHARS);
    expect(Buffer.from(filler.data, "base64").length).toBeLessThan(TURN_IMAGE_MAX_BYTES);
    await h.supervisor.steer.steerFromCrewmateTab(
      h.taskId,
      `Shot 11. ${"a".repeat(filler.words)}`,
      {
        images: [{ mimeType: "image/png" as const, data: filler.data, name: "shot-11.png" }],
      },
    );
    await vi.waitFor(() => expect(lane()).toHaveLength(11));
    await h.supervisor.disposeAll();

    const boot = fakeCrewmate();
    const frames: Frame[] = [];
    through(boot, framedPlaced(h.taskId, frames));
    // That computer holds its working copy, where the resume opens its conversation.
    const factory = {
      backend: "claude" as const,
      controlProfile: CLAUDE_CONTROL_PROFILE,
      open: async () => boot,
    };
    const fresh = reboot(
      h,
      vi.fn(async () => boot),
      {
        machines: workComputer(MINI, "Studio Mac mini", {
          folders: () => ({ work: "/tmp/wt", sessions: "/tmp/sessions" }),
          factories: () => ({ claude: factory, pi: { ...factory, backend: "pi" as const } }),
          takesResponses: () => true,
        }),
      },
    );
    vi.setSystemTime(Date.now() + 3_600_000);
    expect(fresh.facts.deliverableRows(h.taskId, Date.now()).map(shotOf)).toEqual(
      [...shots, 11].map(String),
    );
    await fresh.watch.sweepTaskLane(h.taskId, Date.now());
    await vi.waitFor(() => expect(frames).toHaveLength(1));
    expect(frames[0]?.channel).toBe("inf:session:prompt");
    expect(frames[0]?.text).toContain("1. Did the meter count press 1,");
    expect(frames[0]?.text).toContain("Shot 10.");
    expect(frames[0]?.text).not.toContain("Shot 11.");
    boot.finishPrompt();
    await vi.waitFor(() => expect(frames).toHaveLength(2));
    for (const frame of frames) {
      expect(frame.channel).toBe("inf:session:prompt");
      expect(frame.bytes).toBeLessThanOrEqual(CONNECTION_MAX_FRAME_BYTES);
    }
    for (const shot of [...shots, 11])
      expect(frames.filter((frame) => frame.text.includes(`Shot ${shot}.`))).toHaveLength(1);
    expect(frames.reduce((sum, frame) => sum + frame.images, 0)).toBe(11);
    await fresh.disposeAll();
  });

  // A Crewmate tab line carries at most four pictures and 4,000 characters, which always fit one
  // frame; the first mate's message has no such bound. Here it relays the captain's words, so it
  // holds the kept merge, in more words than one frame carries. Each try is refused before it is
  // sent and spends one of its attempts; after the last the lane sets it aside, whole, holding the
  // merge, while the first mate's own message and a later captain's line go. The first mate's next message leaves it set aside while
  // the task still runs on that computer, and its own words go; once the task runs on this Mac,
  // where no frame bounds a prompt, the message after puts it back and it arrives.
  it("keeps a message no frame of a work computer's link can carry set aside, and holding, until the task runs on this Mac", async () => {
    // Its words past a wake's excerpt spill to a file, as the app's own folder keeps them.
    initOverflowDir(scratchDir("infinitary-crew-delivery-overflow-"));
    const h = await running({ folders: () => undefined, takesResponses: () => true });
    h.tasks.placement.setDevice(h.taskId, MINI);
    seedDelivery(h.tasks, h.taskId, { mergeAuthorization: standingApproval() });
    // The harness keeps no pull request, whose identity check would end the approval at a turn's
    // end; a real one's preflight answers this wait while the guidance is outstanding.
    vi.spyOn(h.supervisor.settling.approvals, "preflight").mockReturnValue({ wait: "guidance" });
    h.supervisor.setFirstmateHooks({
      notifyOp: (wake, origin, ref) => {
        h.inbox.enqueueWake(FIRSTMATE_RECIPIENT, wake, origin, ref);
      },
      notifyCaptainChoice: vi.fn(),
      retryConverse: vi.fn(),
    });
    h.crewmate.finishPrompt();
    await tick();
    const frames: Frame[] = [];
    const prompt = h.crewmate.prompt;
    through(h.crewmate, framedPlaced(h.taskId, frames));
    const authorization = () => {
      const kept = h.tasks.get(h.taskId)?.delivery?.mergeAuthorization;
      if (!kept) throw new Error("the kept merge approval ended");
      return kept;
    };
    const held = () =>
      h.supervisor.settling.approvals.guardOf(h.taskId, authorization(), true).held?.();

    await h.supervisor.steer.steerCrewmate(
      h.taskId,
      `Big message. ${"a".repeat(CONNECTION_MAX_FRAME_BYTES)}`,
      "firstmate",
      { captainWords: true, response: { mode: "expected" } },
    );
    await vi.waitFor(() => expect(frames).toHaveLength(1));
    await tick();
    expect(frames[0]?.bytes).toBeGreaterThan(CONNECTION_MAX_FRAME_BYTES);
    const big = h.inbox
      .allFor(h.taskId)
      .find((row) => laneTurnText([row]).includes("Big message."));
    if (!big) throw new Error("the big message left the lane");
    expect(guidanceMarkOf(big.facts)).toBeDefined();
    const request = h.inbox.pendingResponses(h.taskId).find((asked) => asked.inboxId === big.id);
    if (!request) throw new Error("the big message asked for no answer");
    // Neither its words nor their excerpt ride a prompt it is not in.
    const without = (frame: Frame | undefined) => {
      expect(frame?.text).not.toContain("Big message.");
      expect(frame?.text).not.toContain(request.id);
    };
    expect(h.tasks.get(h.taskId)?.status).toBe("active");

    // A message of the first mate's own, which holds no merge, goes meanwhile.
    await h.supervisor.steer.steerCrewmate(h.taskId, "Message beside it.", "firstmate");
    await vi.waitFor(() => expect(frames).toHaveLength(2));
    expect(frames[1]?.text).toContain("Message beside it.");
    without(frames[1]);
    h.crewmate.finishPrompt();
    await tick();

    const sweep = async () => {
      for (let hour = 1; hour <= 16; hour += 1) {
        vi.setSystemTime(Date.now() + 3_600_000);
        await h.supervisor.watch.sweepTaskLane(h.taskId, Date.now());
        await tick();
      }
    };
    await sweep();
    const tries = () => frames.filter((frame) => frame.text.includes("Big message.")).length;
    expect(tries()).toBe(INBOX_ATTEMPT_MAX);
    expect(h.inbox.get(big.id)?.escalatedAt).not.toBeNull();
    expect(guidanceOf(h.inbox.get(big.id)?.facts)?.refused).toEqual({
      bytes: frames.filter((frame) => frame.text.includes("Big message.")).at(-1)?.bytes,
    });
    expect(held()).toContain("longer than one order to a computer that runs work can carry");
    const wakes = h.inbox
      .allFor(FIRSTMATE_RECIPIENT)
      .filter((row) => row.facts?.kind === "guidance-set-aside")
      .map(renderWake);
    expect(wakes).toHaveLength(1);
    // Its line alone passes the frame: the wake says no shorter context makes it fit.
    expect(wakes[0]).toContain("alone, are longer than one order to a computer that runs work");
    expect(wakes[0]).not.toContain("once that context is shorter");
    expect(wakes[0]).not.toContain("a".repeat(100_000));

    // Set aside, it holds no captain's line back, and declaring that line leaves the merge held.
    await h.supervisor.steer.steerFromCrewmateTab(h.taskId, "Line after it.");
    await vi.waitFor(() =>
      expect(frames.some((frame) => frame.text.includes("Line after it."))).toBe(true),
    );
    without(frames.find((frame) => frame.text.includes("Line after it.")));
    h.crewmate.finishPrompt();
    await tick();
    const afterMark = authorization().guidance?.latest;
    if (afterMark === undefined) throw new Error("the captain's line carried no mark");
    expect(afterMark).toBeGreaterThan(guidanceMarkOf(big.facts) ?? Number.POSITIVE_INFINITY);
    expect(
      declareMergeGuidance(
        h.tasks,
        h.taskId,
        { mark: afterMark, impact: "none", evidence: "It asks for nothing new." },
        Date.now(),
      ).read,
    ).toBe(true);
    expect(held()).toContain("set aside");

    // Still on that computer: the first mate's next message goes, the big one stays set aside.
    await h.supervisor.steer.steerCrewmate(h.taskId, "Any news?", "firstmate");
    expect(h.inbox.get(big.id)?.escalatedAt).not.toBeNull();
    await vi.waitFor(() =>
      expect(frames.some((frame) => frame.text.includes("Any news?"))).toBe(true),
    );
    without(frames.find((frame) => frame.text.includes("Any news?")));
    h.crewmate.finishPrompt();
    await sweep();
    expect(tries()).toBe(INBOX_ATTEMPT_MAX);
    expect(h.inbox.get(big.id)?.escalatedAt).not.toBeNull();
    expect(held()).toContain("set aside");

    // Another computer that runs work frames orders alike: the message after leaves it set aside.
    h.tasks.placement.setDevice(h.taskId, "studio-device");
    await h.supervisor.steer.steerCrewmate(h.taskId, "Still there?", "firstmate");
    await vi.waitFor(() =>
      expect(frames.some((frame) => frame.text.includes("Still there?"))).toBe(true),
    );
    without(frames.find((frame) => frame.text.includes("Still there?")));
    expect(h.inbox.get(big.id)?.escalatedAt).not.toBeNull();
    h.crewmate.finishPrompt();
    await tick();

    // On this Mac, the message after puts it back, and the next prompt carries it.
    h.tasks.placement.setDevice(h.taskId, null);
    Object.assign(h.crewmate, { answersPrompts: undefined, promptOverflow: undefined });
    h.crewmate.prompt = prompt;
    const handed = h.crewmate.promptCalls.length;
    await h.supervisor.steer.steerCrewmate(h.taskId, "Over to you.", "firstmate");
    await vi.waitFor(() => expect(h.crewmate.promptCalls.length).toBeGreaterThan(handed));
    const carried = h.crewmate.promptCalls.slice(handed).map(String);
    const back = carried.find((text) => text.includes("Big message."));
    expect(back).toContain(request.id);
    expect(held()).toContain(`mark ${guidanceMarkOf(h.inbox.get(big.id)?.facts)})`);
  });

  // The first mate relays the captain's words in a message that fits one frame on its own and passes
  // it once the prompt lists the pending questions beside it. Its computer's link refuses that
  // prompt, so the lane keeps the refusal on the row with the refused frame's length. The app
  // quits after the third refusal and the sweep at the next launch, with no runtime, sets the row
  // aside: it still holds the kept merge, and the wake and the hold say it waits until it fits.
  // The first mate's next message leaves it set aside, its attempts unspent, while nothing changed.
  // The link refused it by less than the whole pending-requests block, heading and end included,
  // so once the requests beside it are cancelled the message after puts it back on the same computer.
  it("keeps a message its computer refused with the prompt's context set aside across a restart until it fits", async () => {
    initOverflowDir(scratchDir("infinitary-crew-delivery-overflow-"));
    const h = await running({ folders: () => undefined, takesResponses: () => true });
    h.tasks.placement.setDevice(h.taskId, MINI);
    seedDelivery(h.tasks, h.taskId, { mergeAuthorization: standingApproval() });
    vi.spyOn(h.supervisor.settling.approvals, "preflight").mockReturnValue({ wait: "guidance" });
    const question = Array.from(
      { length: 105 },
      (_, at) => `${at + 1}. Did the meter count press ${at + 1}, and which reading showed it?`,
    ).join("\n");
    await h.supervisor.steer.steerCrewmate(h.taskId, question, "firstmate", {
      response: { mode: "expected" },
    });
    await tick();
    const [told, , order] = h.crewmate.steer.mock.calls[0] ?? [];
    h.crewmate.emit({
      type: "input_read",
      textSha256: sha256(String(told)),
      entry: "id:u1",
      order,
    });
    await tick();
    h.crewmate.finishPrompt();
    await tick();
    const frames: Frame[] = [];
    const placed = framedPlaced(h.taskId, frames);
    through(h.crewmate, placed);
    const relay = (words: string) =>
      h.supervisor.steer.steerCrewmate(h.taskId, words, "firstmate", {
        captainWords: true,
        response: { mode: "expected" },
      });
    const rowOf = (words: string) => {
      const row = [...h.inbox.allFor(h.taskId), ...h.inbox.inFlight(h.taskId)].find((each) =>
        laneTurnText([each]).includes(words),
      );
      if (!row) throw new Error(`no lane row carries ${words}`);
      return row;
    };
    const bare = (row: InboxRow) =>
      placed.promptOverflow(laneTurnText([row])) - 4096 + CONNECTION_MAX_FRAME_BYTES;

    // A short relay of the same kind measures what the row and the prompt's context add.
    await relay("Probe.");
    await vi.waitFor(() => expect(frames).toHaveLength(1));
    const probe = rowOf("Probe.");
    const probeBare = bare(probe);
    const context = (frames[0] as Frame).bytes - probeBare;
    expect(context).toBeGreaterThan(4096);
    h.crewmate.finishPrompt();
    await tick();
    const probeMark = guidanceMarkOf(probe.facts) ?? 0;
    declareMergeGuidance(
      h.tasks,
      h.taskId,
      { mark: probeMark, impact: "none", evidence: "It asks for nothing new." },
      Date.now(),
    );

    const fill = CONNECTION_MAX_FRAME_BYTES - 16 - probeBare + "Probe.".length;
    await relay(`Big message. ${"a".repeat(fill - "Big message. ".length)}`);
    await vi.waitFor(() => expect(frames).toHaveLength(2));
    await tick();
    const big = rowOf("Big message.");
    expect(bare(big)).toBeLessThanOrEqual(CONNECTION_MAX_FRAME_BYTES);
    expect(frames[1]?.bytes).toBeGreaterThan(CONNECTION_MAX_FRAME_BYTES);
    const tries = () => frames.filter((frame) => frame.text.includes("Big message.")).length;
    for (let hour = 1; hour <= 16 && tries() < INBOX_ATTEMPT_MAX; hour += 1) {
      vi.setSystemTime(Date.now() + 3_600_000);
      await h.supervisor.watch.sweepTaskLane(h.taskId, Date.now());
      await tick();
    }
    expect(tries()).toBe(INBOX_ATTEMPT_MAX);
    expect(h.inbox.get(big.id)?.escalatedAt).toBeNull();
    expect(guidanceOf(h.inbox.get(big.id)?.facts)?.refused).toEqual({
      bytes: frames.filter((frame) => frame.text.includes("Big message.")).at(-1)?.bytes,
    });
    await h.supervisor.disposeAll();

    const boot = fakeCrewmate();
    const after: Frame[] = [];
    through(boot, framedPlaced(h.taskId, after));
    const factory = {
      backend: "claude" as const,
      controlProfile: CLAUDE_CONTROL_PROFILE,
      open: async () => boot,
    };
    const fresh = reboot(
      h,
      vi.fn(async () => boot),
      {
        machines: workComputer(MINI, "Studio Mac mini", {
          folders: () => ({ work: "/tmp/wt", sessions: "/tmp/sessions" }),
          factories: () => ({ claude: factory, pi: { ...factory, backend: "pi" as const } }),
          takesResponses: () => true,
        }),
      },
    );
    vi.spyOn(fresh.settling.approvals, "preflight").mockReturnValue({ wait: "guidance" });
    fresh.setFirstmateHooks({
      notifyOp: (wake, origin, ref) => {
        h.inbox.enqueueWake(FIRSTMATE_RECIPIENT, wake, origin, ref);
      },
      notifyCaptainChoice: vi.fn(),
      retryConverse: vi.fn(),
    });
    vi.setSystemTime(Date.now() + 3_600_000);
    await fresh.watch.sweepTaskLane(h.taskId, Date.now());
    await tick();
    expect(h.inbox.get(big.id)?.escalatedAt).not.toBeNull();
    const wakes = h.inbox
      .allFor(FIRSTMATE_RECIPIENT)
      .filter((row) => row.facts?.kind === "guidance-set-aside")
      .map(renderWake);
    expect(wakes).toHaveLength(1);
    expect(wakes[0]).toContain("puts back only those that fit by the time it goes");
    expect(wakes[0]).not.toContain("alone, are longer than one order");
    const authorization = () => {
      const kept = h.tasks.get(h.taskId)?.delivery?.mergeAuthorization;
      if (!kept) throw new Error("the kept merge approval ended");
      return kept;
    };
    const held = () => fresh.settling.approvals.guardOf(h.taskId, authorization(), true).held?.();
    expect(held()).toContain("too long for one order with the context");
    // The first mate's line on the kept merge's wait names the same way on.
    expect(
      keptNote(
        "guidance",
        "a".repeat(40),
        "GitHub",
        undefined,
        undefined,
        undefined,
        fresh.settling.approvals.guidanceHoldOf(h.taskId, authorization()),
      ),
    ).toContain("move_task it to this computer");

    // Unchanged, the next message leaves it set aside, its attempts unspent.
    await fresh.steer.steerCrewmate(h.taskId, "Any news?", "firstmate");
    await vi.waitFor(() =>
      expect(after.some((frame) => frame.text.includes("Any news?"))).toBe(true),
    );
    expect(after.some((frame) => frame.text.includes("Big message."))).toBe(false);
    expect(h.inbox.get(big.id)?.escalatedAt).not.toBeNull();
    expect(h.inbox.get(big.id)?.attempts).toBe(INBOX_ATTEMPT_MAX);
    boot.finishPrompt();
    await tick();

    // Once the requests beside it are cancelled it fits that computer: the next message puts it
    // back there, and its prompt carries it whole, within one frame. With one of them still
    // pending, its block's heading and end alone keep the row past the frame.
    const besideBig = h.inbox
      .pendingResponses(h.taskId)
      .filter((request) => !request.body.includes("Big message."));
    expect(besideBig).toHaveLength(2);
    h.inbox.cancelResponse(besideBig[0]?.id ?? "");
    expect(held()).toContain("too long for one order with the context");
    // The wake queued before stays true read now: it names no move as needed.
    expect(
      h.inbox
        .allFor(FIRSTMATE_RECIPIENT)
        .filter((row) => row.facts?.kind === "guidance-set-aside")
        .map(renderWake)[0],
    ).toContain("puts back only those that fit by the time it goes");
    // The message that cancels the last of them weighs the row without that request's block, so
    // it puts the row back in the same send.
    const sent = after.length;
    await fresh.steer.steerCrewmate(h.taskId, "Over to you.", "firstmate", {
      response: { mode: "guidance-only", cancel: [besideBig[1]?.id ?? ""] },
    });
    await vi.waitFor(() =>
      expect(after.slice(sent).some((frame) => frame.text.includes("Big message."))).toBe(true),
    );
    expect(h.inbox.pendingResponses(h.taskId).map((request) => request.id)).not.toContain(
      besideBig[1]?.id,
    );
    const back = after.slice(sent).find((frame) => frame.text.includes("Big message."));
    expect(back?.bytes).toBeLessThanOrEqual(CONNECTION_MAX_FRAME_BYTES);
    const newMark = guidanceMarkOf(h.inbox.get(big.id)?.facts) ?? 0;
    expect(newMark).toBeGreaterThan(probeMark);
    expect(held()).toContain(`mark ${newMark})`);
    const declare = () =>
      declareMergeGuidance(
        h.tasks,
        h.taskId,
        { mark: newMark, impact: "none", evidence: "It asks for nothing new." },
        Date.now(),
      ).read;
    // Its mark is declared only after the session reads the prompt that carried it back: the
    // record places that read by the entry the read named.
    const reads = () =>
      h.tasks
        .timeline(h.taskId)
        .find((event) => event.kind === "steered" && event.data?.inboxId === big.id)?.data
        ?.prompts as string[] | undefined;
    const readAt = (entry: string) => (reads() ?? []).some((note) => note.endsWith(`@${entry}`));
    expect(readAt("id:u9")).toBe(false);
    boot.emit({
      type: "input_read",
      textSha256: sha256(back?.text ?? ""),
      entry: "id:u9",
      order: back?.orderId,
    });
    await tick();
    expect(readAt("id:u9")).toBe(true);
    expect(declare()).toBe(true);
    expect(outstandingGuidance(authorization())).toBeUndefined();
    await fresh.disposeAll();
  });

  // The summary rule every prompt carries rides the same frame as the relay's words: Automatic
  // names its token ceiling and price step, while "Each model's limit" names nothing. Two relays its
  // computer's link refused under Automatic, with nothing else beside them, go back on that same
  // computer under "Each model's limit" only if the order they would ride then fits one frame
  // (`candidateFrameBytes`): one that would fit to the byte goes back, one a byte longer stays set
  // aside. The later one's wake is queued while it would fit and read after the setting turned
  // back, so it names the condition, and the first mate's message then leaves it set aside.
  it("weighs a refused relay by the summary rule its prompt would carry now, to the byte", async () => {
    initOverflowDir(scratchDir("infinitary-crew-delivery-overflow-"));
    let point: SummaryPoint = "automatic";
    const h = await running({ folders: () => undefined }, fakeCrewmate(), {
      summaryPoint: () => point,
    });
    h.tasks.placement.setDevice(h.taskId, MINI);
    seedDelivery(h.tasks, h.taskId, { mergeAuthorization: standingApproval() });
    vi.spyOn(h.supervisor.settling.approvals, "preflight").mockReturnValue({ wait: "guidance" });
    h.supervisor.setFirstmateHooks({
      notifyOp: (wake, origin, ref) => {
        h.inbox.enqueueWake(FIRSTMATE_RECIPIENT, wake, origin, ref);
      },
      notifyCaptainChoice: vi.fn(),
      retryConverse: vi.fn(),
    });
    h.crewmate.finishPrompt();
    await tick();
    const frames: Frame[] = [];
    through(
      h.crewmate,
      framedPlaced(h.taskId, frames, { compaction: () => summaryCompaction(point) }),
    );
    const relay = (words: string) =>
      h.supervisor.steer.steerCrewmate(h.taskId, words, "firstmate", { captainWords: true });
    const authorization = () => {
      const kept = h.tasks.get(h.taskId)?.delivery?.mergeAuthorization;
      if (!kept) throw new Error("the kept merge approval ended");
      return kept;
    };
    const held = () =>
      h.supervisor.settling.approvals.guardOf(h.taskId, authorization(), true).held?.();
    const tries = (words: string) => frames.filter((frame) => frame.text.includes(words)).length;
    const rowOf = (words: string) => {
      const row = h.inbox.allFor(h.taskId).find((each) => laneTurnText([each]).includes(words));
      if (!row) throw new Error(`no lane row carries ${words}`);
      return row;
    };
    const wakes = () =>
      h.inbox
        .allFor(FIRSTMATE_RECIPIENT)
        .filter((row) => row.facts?.kind === "guidance-set-aside")
        .map(renderWake);
    const refuseUntilSpent = async (words: string) => {
      for (let hour = 1; hour <= 16 && tries(words) < INBOX_ATTEMPT_MAX; hour += 1) {
        vi.setSystemTime(Date.now() + 3_600_000);
        await h.supervisor.watch.sweepTaskLane(h.taskId, Date.now());
        await tick();
      }
      expect(tries(words)).toBe(INBOX_ATTEMPT_MAX);
    };
    const sweepOnce = async () => {
      vi.setSystemTime(Date.now() + 3_600_000);
      await h.supervisor.watch.sweepTaskLane(h.taskId, Date.now());
      await tick();
    };

    // A short relay of the same kind measures the frame around a relay's words.
    await relay("Probe.");
    await vi.waitFor(() => expect(frames).toHaveLength(1));
    const probe = (frames[0] as Frame).bytes;
    h.crewmate.finishPrompt();
    await tick();
    declareMergeGuidance(
      h.tasks,
      h.taskId,
      {
        mark: authorization().guidance?.latest ?? 0,
        impact: "none",
        evidence: "It asks for nothing new.",
      },
      Date.now(),
    );
    // What "Each model's limit" takes off the frame, and what the weighing adds for the request id
    // it counts at its longest where this link's ids here have one digit.
    const shrink =
      Buffer.byteLength(JSON.stringify(SESSION_COMPACTION)) -
      Buffer.byteLength(JSON.stringify(summaryCompaction("model")));
    const idRoom = String(Number.MAX_SAFE_INTEGER).length - 1;
    const sized = (opening: string, bytes: number) =>
      `${opening}${"a".repeat(bytes - probe + "Probe.".length - opening.length)}`;
    const fitsTo = CONNECTION_MAX_FRAME_BYTES + shrink - idRoom;

    // One a byte longer than would fit under "Each model's limit": refused and set aside.
    await relay(sized("Far message. ", fitsTo + 1));
    await vi.waitFor(() => expect(tries("Far message.")).toBe(1));
    expect(frames.find((frame) => frame.text.includes("Far message."))?.bytes).toBe(fitsTo + 1);
    await tick();
    await refuseUntilSpent("Far message.");
    await sweepOnce();
    const far = rowOf("Far message.");
    expect(far.escalatedAt).not.toBeNull();

    // One that would fit to the byte: refused under Automatic, its wake queued once the setting
    // changed and it would fit.
    await relay(sized("Near message. ", fitsTo));
    await vi.waitFor(() => expect(tries("Near message.")).toBe(1));
    expect(frames.find((frame) => frame.text.includes("Near message."))?.bytes).toBe(fitsTo);
    await tick();
    await refuseUntilSpent("Near message.");
    point = "model";
    await sweepOnce();
    const near = rowOf("Near message.");
    expect(near.escalatedAt).not.toBeNull();
    expect(guidanceOf(near.facts)?.refused).toEqual({
      bytes: frames.filter((frame) => frame.text.includes("Near message.")).at(-1)?.bytes,
    });
    expect(wakes()).toHaveLength(2);

    // Read after the setting turned back, the wake promises only what its computer can take then.
    point = "automatic";
    const nearWake = wakes()[1];
    expect(nearWake).toContain("those its computer can take by the time it goes");
    expect(nearWake).toContain("puts back only those that fit by the time it goes");
    // The one a byte longer is too long alone even under the shortest rule, which the hold names.
    expect(wakes()[0]).toContain("alone, are longer than one order");
    expect(held()).toContain("longer than one order to a computer that runs work can carry");
    const sent = frames.length;
    await h.supervisor.steer.steerCrewmate(h.taskId, "Any news?", "firstmate");
    await vi.waitFor(() =>
      expect(frames.slice(sent).some((frame) => frame.text.includes("Any news?"))).toBe(true),
    );
    expect(frames.slice(sent).some((frame) => frame.text.includes("message. aaa"))).toBe(false);
    expect(h.inbox.get(near.id)?.escalatedAt).not.toBeNull();
    expect(h.inbox.get(near.id)?.attempts).toBe(INBOX_ATTEMPT_MAX);
    h.crewmate.finishPrompt();
    await tick();

    // Under "Each model's limit" the next message puts back the one that fits, whole in one
    // frame, and leaves the one a byte longer set aside.
    point = "model";
    const before = frames.length;
    await h.supervisor.steer.steerCrewmate(h.taskId, "Over to you.", "firstmate");
    await vi.waitFor(() =>
      expect(frames.slice(before).some((frame) => frame.text.includes("Near message."))).toBe(true),
    );
    const back = frames.slice(before).find((frame) => frame.text.includes("Near message."));
    expect(back?.bytes).toBeLessThanOrEqual(CONNECTION_MAX_FRAME_BYTES);
    expect(frames.slice(before).some((frame) => frame.text.includes("Far message."))).toBe(false);
    expect(h.inbox.get(far.id)?.escalatedAt).not.toBeNull();
    expect(authorization().guidance?.stranded?.map((entry) => entry.row)).toEqual([far.id]);
    expect(held()).toContain(`mark ${guidanceMarkOf(h.inbox.get(near.id)?.facts)})`);
  });

  // A relay whose line alone passes one frame rides its last attempt behind a renewed
  // conversation's reason. The link's refusal of that order stays on the relay, since the reason
  // leads the prompt and is no row beside it, so the sweep at the next launch, with no runtime,
  // sets it aside holding, and the first mate's next message leaves it set aside on that computer.
  it("keeps a relay's refusal when a renewed conversation's reason rode with it", async () => {
    initOverflowDir(scratchDir("infinitary-crew-delivery-overflow-"));
    const h = await running({ folders: () => undefined });
    h.tasks.placement.setDevice(h.taskId, MINI);
    seedDelivery(h.tasks, h.taskId, { mergeAuthorization: standingApproval() });
    vi.spyOn(h.supervisor.settling.approvals, "preflight").mockReturnValue({ wait: "guidance" });
    h.crewmate.finishPrompt();
    await tick();
    const frames: Frame[] = [];
    through(h.crewmate, framedPlaced(h.taskId, frames));
    await h.supervisor.steer.steerCrewmate(
      h.taskId,
      `Big message. ${"a".repeat(CONNECTION_MAX_FRAME_BYTES)}`,
      "firstmate",
      { captainWords: true },
    );
    await vi.waitFor(() => expect(frames).toHaveLength(1));
    await tick();
    const tries = () => frames.filter((frame) => frame.text.includes("Big message.")).length;
    const sweep = async () => {
      vi.setSystemTime(Date.now() + 3_600_000);
      await h.supervisor.watch.sweepTaskLane(h.taskId, Date.now());
      await tick();
    };
    for (let hour = 1; hour <= 16 && tries() < INBOX_ATTEMPT_MAX - 1; hour += 1) await sweep();
    expect(tries()).toBe(INBOX_ATTEMPT_MAX - 1);
    h.inbox.enqueueWake(
      h.taskId,
      conversationRestartWake({
        restart: { from: "earlier-conversation", changed: "unopenable" },
        taskKey: "INF-1",
      }),
      "agent",
      h.taskId,
    );
    await sweep();
    expect(tries()).toBe(INBOX_ATTEMPT_MAX);
    const last = frames.at(-1);
    expect(last?.text).toContain("Big message.");
    expect(last?.text).toContain(
      laneTurnText(
        h.inbox.allFor(h.taskId).filter((row) => row.facts?.kind === "conversation-restart"),
      ),
    );
    const big = h.inbox
      .allFor(h.taskId)
      .find((row) => laneTurnText([row]).includes("Big message."));
    if (!big) throw new Error("the big message left the lane");
    expect(guidanceOf(big.facts)?.refused).toEqual({ bytes: last?.bytes });
    await h.supervisor.disposeAll();

    const boot = fakeCrewmate();
    const after: Frame[] = [];
    through(boot, framedPlaced(h.taskId, after));
    const factory = {
      backend: "claude" as const,
      controlProfile: CLAUDE_CONTROL_PROFILE,
      open: async () => boot,
    };
    const fresh = reboot(
      h,
      vi.fn(async () => boot),
      {
        machines: workComputer(MINI, "Studio Mac mini", {
          folders: () => ({ work: "/tmp/wt", sessions: "/tmp/sessions" }),
          factories: () => ({ claude: factory, pi: { ...factory, backend: "pi" as const } }),
        }),
      },
    );
    vi.spyOn(fresh.settling.approvals, "preflight").mockReturnValue({ wait: "guidance" });
    fresh.setFirstmateHooks({
      notifyOp: (wake, origin, ref) => {
        h.inbox.enqueueWake(FIRSTMATE_RECIPIENT, wake, origin, ref);
      },
      notifyCaptainChoice: vi.fn(),
      retryConverse: vi.fn(),
    });
    vi.setSystemTime(Date.now() + 3_600_000);
    await fresh.watch.sweepTaskLane(h.taskId, Date.now());
    await tick();
    expect(h.inbox.get(big.id)?.escalatedAt).not.toBeNull();
    const wakes = h.inbox
      .allFor(FIRSTMATE_RECIPIENT)
      .filter((row) => row.facts?.kind === "guidance-set-aside")
      .map(renderWake);
    expect(wakes).toHaveLength(1);
    expect(wakes[0]).toContain("alone, are longer than one order");
    const authorization = () => {
      const kept = h.tasks.get(h.taskId)?.delivery?.mergeAuthorization;
      if (!kept) throw new Error("the kept merge approval ended");
      return kept;
    };
    expect(fresh.settling.approvals.guardOf(h.taskId, authorization(), true).held?.()).toContain(
      "longer than one order to a computer that runs work can carry",
    );

    await fresh.steer.steerCrewmate(h.taskId, "Any news?", "firstmate");
    await vi.waitFor(() =>
      expect(after.some((frame) => frame.text.includes("Any news?"))).toBe(true),
    );
    expect(after.some((frame) => frame.text.includes("Big message."))).toBe(false);
    expect(h.inbox.get(big.id)?.escalatedAt).not.toBeNull();
    expect(h.inbox.get(big.id)?.attempts).toBe(INBOX_ATTEMPT_MAX);
    await fresh.disposeAll();
  });

  // Two attempts fail for other reasons and the last is the link's refusal of the row alone as
  // longer than one frame. A stop between putting the row back and keeping the refusal commits
  // neither, so the next launch gives the attempt back rather than finding a spent row without its
  // refusal.
  it("keeps a message's last attempt and its link's refusal together, or neither", async () => {
    const h = await running({ folders: () => undefined, takesResponses: () => true });
    h.tasks.placement.setDevice(h.taskId, MINI);
    seedDelivery(h.tasks, h.taskId, { mergeAuthorization: standingApproval() });
    vi.spyOn(h.supervisor.settling.approvals, "preflight").mockReturnValue({ wait: "guidance" });
    h.crewmate.steer
      .mockRejectedValueOnce(new Error("The turn did not take the steer."))
      .mockRejectedValueOnce(new Error("The turn did not take the steer."));
    await h.supervisor.steer.steerCrewmate(h.taskId, "Keep the old meter too.", "firstmate", {
      captainWords: true,
      response: { mode: "expected" },
    });
    await tick();
    const row = h.inbox.allFor(h.taskId).find((each) => guidanceMarkOf(each.facts) !== undefined);
    if (!row) throw new Error("no marked message on the lane");
    const sweep = async () => {
      vi.setSystemTime(Date.now() + 3_600_000);
      await h.supervisor.watch.sweepTaskLane(h.taskId, Date.now());
      await tick();
    };
    await sweep();
    expect(h.inbox.get(row.id)?.attempts).toBe(2);
    const refusal = new OrderTooLongError(CONNECTION_MAX_FRAME_BYTES + 900);
    h.crewmate.steer.mockRejectedValueOnce(refusal);
    const stop = vi.spyOn(h.inbox, "revise").mockImplementationOnce(() => {
      throw new Error("The app stopped.");
    });
    await sweep().catch(() => undefined);
    stop.mockRestore();
    // Neither committed: the row is still out, as the stop left it, with no refusal on it.
    expect(h.inbox.inFlight(h.taskId).map((each) => each.id)).toContain(row.id);
    expect(guidanceOf(h.inbox.get(row.id)?.facts)?.refused).toBeUndefined();
    // The next launch gives back the attempt of a delivery it never heard the end of.
    h.inbox.resetInFlight();
    expect(h.inbox.get(row.id)?.attempts).toBe(2);
    expect(h.inbox.get(row.id)?.escalatedAt).toBeNull();
  });

  // The first mate relays the captain's words with an answer tracked, and the lane sets them aside
  // unread. A new approval replaces the one they held, so they hold nothing of it. Their request
  // still rides only with their own row: the next prompt lists the question the crewmate read,
  // never the unread relay or its words.
  it("lists no unread relay's request beside a prompt once a new approval replaces the one it held", async () => {
    const h = await running({ folders: () => undefined, takesResponses: () => true });
    seedDelivery(h.tasks, h.taskId, { mergeAuthorization: standingApproval() });
    vi.spyOn(h.supervisor.settling.approvals, "preflight").mockReturnValue({ wait: "guidance" });
    await h.supervisor.steer.steerCrewmate(h.taskId, "Which reading showed it?", "firstmate", {
      response: { mode: "expected" },
    });
    await tick();
    const [told, , order] = h.crewmate.steer.mock.calls[0] ?? [];
    h.crewmate.emit({
      type: "input_read",
      textSha256: sha256(String(told)),
      entry: "id:u1",
      order,
    });
    await tick();
    const question = h.inbox
      .pendingResponses(h.taskId)
      .find((request) => request.body.includes("Which reading showed it?"));
    if (!question) throw new Error("the question asked for no answer");

    h.crewmate.steer.mockRejectedValue(new Error("The turn did not take the steer."));
    await h.supervisor.steer.steerCrewmate(h.taskId, "Keep the old meter too.", "firstmate", {
      captainWords: true,
      response: { mode: "expected" },
    });
    await tick();
    const relay = h.inbox
      .allFor(h.taskId)
      .find((row) => laneTurnText([row]).includes("Keep the old meter too."));
    if (!relay) throw new Error("the relay left the lane");
    const request = h.inbox.pendingResponses(h.taskId).find((asked) => asked.inboxId === relay.id);
    if (!request) throw new Error("the relay asked for no answer");
    for (let hour = 1; hour <= 16; hour += 1)
      await h.supervisor.watch.sweepTaskLane(h.taskId, Date.now() + hour * 3_600_000);
    expect(h.inbox.get(relay.id)?.escalatedAt).not.toBeNull();
    expect(h.tasks.get(h.taskId)?.delivery?.mergeAuthorization?.guidance?.stranded).toEqual([
      { row: relay.id, mark: guidanceMarkOf(relay.facts) },
    ]);

    seedDelivery(h.tasks, h.taskId, {
      mergeAuthorization: standingApproval({ id: "approval-2" }),
    });
    h.crewmate.finishPrompt();
    await tick();
    const handed = h.crewmate.promptCalls.length;
    vi.setSystemTime(Date.now() + 3_600_000);
    await h.supervisor.steer.steerFromCrewmateTab(h.taskId, "Any news?");
    await vi.waitFor(() => expect(h.crewmate.promptCalls).toHaveLength(handed + 1));
    const next = String(h.crewmate.promptCalls.at(-1));
    expect(next).toContain("Any news?");
    expect(next).toContain(question.id);
    expect(next).not.toContain(request.id);
    expect(next).not.toContain("Keep the old meter too.");
    expect(h.tasks.get(h.taskId)?.delivery?.mergeAuthorization).toMatchObject({
      id: "approval-2",
      status: "standing",
    });
    expect(h.tasks.get(h.taskId)?.delivery?.mergeAuthorization?.guidance?.stranded).toBeUndefined();
  });

  // A line kept for the next turn reads as waiting in Activity until the session takes it. A prompt
  // its computer's link refused took nothing. The prompt it read names the line delivered once,
  // though the read comes before the computer's answer. A prompt that computer answered and then
  // stopped before its model, as an update there does, took nothing either.
  it("keeps a queued line waiting until its computer reads the prompt, and names it delivered once", async () => {
    const h = await running({ folders: () => undefined }, fakeQueuedSteerCrewmate());
    h.tasks.placement.setDevice(h.taskId, MINI);
    const frames: Frame[] = [];
    const answers: Array<() => void> = [];
    let holding = false;
    const placed = framedPlaced(h.taskId, frames, {
      refusePrompts: 1,
      answer: () =>
        holding ? new Promise<void>((resolve) => answers.push(resolve)) : Promise.resolve(),
    });
    through(h.crewmate, placed);
    const queue = async (line: string) => {
      await h.supervisor.steer.steerFromCrewmateTab(h.taskId, line, {
        images: [{ mimeType: "image/png" as const, data: PIXEL, name: "screen.png" }],
      });
      const row = h.inbox.allFor(h.taskId).at(-1)?.id;
      if (row === undefined) throw new Error("no queued line on the lane");
      return row;
    };
    const named = (row: number) =>
      queuedGuidanceLines(h.tasks, h.taskId).filter((event) =>
        (event.data?.delivered as number[] | undefined)?.includes(row),
      );
    const waiting = (row: number) => h.tasks.turns.queuedSteersAmong(h.taskId, [row]);

    const first = await queue("Count the second screen too.");
    expect(steers(h, h.taskId)).toEqual(["queued-next-turn"]);

    // Refused by the link.
    h.crewmate.finishPrompt();
    await vi.waitFor(() => expect(frames).toHaveLength(1));
    await tick();
    expect(frames[0]?.text).toContain("Count the second screen too.");
    expect(named(first)).toEqual([]);
    expect(waiting(first)).toEqual([first]);

    // Read there before the computer's answer comes.
    holding = true;
    vi.setSystemTime(Date.now() + 3_600_000);
    await h.supervisor.watch.sweepTaskLane(h.taskId, Date.now());
    await vi.waitFor(() => expect(frames).toHaveLength(2));
    await tick();
    const read = frames[1];
    expect(read?.text).toContain("Count the second screen too.");
    expect(named(first)).toEqual([]);
    await placed.take({
      type: "input_read",
      textSha256: sha256(read?.text ?? ""),
      entry: "id:u9",
      order: read?.orderId,
    });
    await tick();
    expect(named(first)).toHaveLength(1);
    expect(waiting(first)).toEqual([]);
    holding = false;
    for (const resolve of answers.splice(0)) resolve();
    await tick();
    expect(named(first)).toHaveLength(1);

    // Answered, then stopped there before its model took it.
    const second = await queue("Count the third screen too.");
    expect(waiting(second)).toEqual([second]);
    h.crewmate.finishPrompt();
    await vi.waitFor(() => expect(frames).toHaveLength(3));
    await tick();
    const stopped = frames[2];
    expect(stopped?.text).toContain("Count the third screen too.");
    await placed.take({ type: "turn_started", turn: 2, orderId: stopped?.orderId ?? "" });
    await placed.take({
      type: "turn_ended",
      turn: 2,
      outcome: "failed",
      error: "Stopped before it started.",
      unstarted: true,
      undelivered: [],
    });
    await tick();
    expect(named(second)).toEqual([]);
    expect(named(first)).toHaveLength(1);
  });

  // The app quits while its prompt carrying a queued line runs on the computer that runs work, before
  // that computer said it read the prompt. The next launch follows the turn there: once its read
  // names the prompt's order, the line reads as delivered once, with no report needed. A prompt
  // that computer stopped before its model took it names nothing.
  it.each([
    ["read after the restart", true],
    ["stopped there before its model", false],
  ])(
    "names a line an adopted prompt carried delivered only once that prompt is %s",
    async (_case, read) => {
      const h = await running({ folders: () => undefined }, fakeQueuedSteerCrewmate());
      h.tasks.placement.setDevice(h.taskId, MINI);
      const frames: Frame[] = [];
      through(
        h.crewmate,
        framedPlaced(h.taskId, frames, { answer: () => new Promise<void>(() => {}) }),
      );
      await h.supervisor.steer.steerFromCrewmateTab(h.taskId, "Count the second screen too.", {
        images: [{ mimeType: "image/png" as const, data: PIXEL, name: "screen.png" }],
      });
      const row = h.inbox.allFor(h.taskId).at(-1)?.id;
      if (row === undefined) throw new Error("no queued line on the lane");
      h.crewmate.finishPrompt();
      await vi.waitFor(() => expect(frames).toHaveLength(1));
      const handed = frames[0] as Frame;
      expect(handed.text).toContain("Count the second screen too.");
      await h.supervisor.disposeAll();

      const boot = fakeCrewmate();
      const placed = framedPlaced(h.taskId, []);
      through(boot, placed);
      const factory = {
        backend: "claude" as const,
        controlProfile: CLAUDE_CONTROL_PROFILE,
        open: async () => boot,
      };
      const fresh = reboot(
        h,
        vi.fn(async () => boot),
        {
          machines: workComputer(MINI, "Studio Mac mini", {
            folders: () => ({ work: "/tmp/wt", sessions: "/tmp/sessions" }),
            factories: () => ({ claude: factory, pi: { ...factory, backend: "pi" as const } }),
          }),
        },
      );
      await fresh.adoptPlaced(h.taskId);
      const named = () =>
        queuedGuidanceLines(h.tasks, h.taskId).filter((event) =>
          (event.data?.delivered as number[] | undefined)?.includes(row),
        );
      placed.adopt(
        {
          task: h.taskId,
          open: true,
          closed: false,
          running: { turn: 1, orderId: handed.orderId },
          seq: 1,
        },
        true,
      );
      await tick();
      expect(named()).toEqual([]);
      if (read)
        await placed.take({
          type: "input_read",
          textSha256: sha256(handed.text),
          entry: "id:u7",
          order: handed.orderId,
        });
      await placed.take({
        type: "turn_ended",
        turn: 1,
        ...(read
          ? { outcome: "done" as const }
          : { outcome: "failed" as const, error: "Stopped before it started.", unstarted: true }),
        undelivered: [],
      });
      await tick();
      expect(named()).toHaveLength(read ? 1 : 0);
      // The transcript places the line by the entry the read named, its words unknown here.
      const reads = h.tasks
        .timeline(h.taskId)
        .find((event) => event.kind === "steered" && event.data?.inboxId === row)?.data?.prompts;
      expect(reads).toEqual(read ? [entryNote("id:u7")] : []);
      await fresh.disposeAll();
    },
  );

  // Five set-aside lines of four pictures each go back as more than one steer to a computer that
  // runs work carries. The first mate's message waits behind all five, also while the first four
  // wait out a refused steer.
  it("keeps the first mate's message behind every row it puts back when they go in more than one steer", async () => {
    const h = await running({ folders: () => undefined, takesResponses: () => true });
    h.tasks.placement.setDevice(h.taskId, MINI);
    seedDelivery(h.tasks, h.taskId, { mergeAuthorization: standingApproval() });
    h.crewmate.steer.mockRejectedValue(new Error("The turn did not take the steer."));
    const four = [1, 2, 3, 4].map((shot) => ({
      mimeType: "image/png" as const,
      data: PIXEL,
      name: `shot-${shot}.png`,
    }));
    for (let line = 1; line <= 5; line += 1)
      await h.supervisor.steer.steerFromCrewmateTab(h.taskId, `Line ${line}.`, { images: four });
    await vi.waitFor(() => expect(steers(h, h.taskId)).toHaveLength(5));
    for (let hour = 1; hour <= 16; hour += 1)
      await h.supervisor.watch.sweepTaskLane(h.taskId, Date.now() + hour * 3_600_000);
    expect(h.inbox.allFor(h.taskId).map((row) => row.escalatedAt !== null)).toEqual(
      Array(5).fill(true),
    );

    h.crewmate.steer.mockReset();
    h.crewmate.steer.mockRejectedValueOnce(new Error("The turn did not take the steer."));
    await h.supervisor.steer.steerCrewmate(h.taskId, "How is it going?", "firstmate", {
      response: { mode: "expected" },
    });
    await tick();
    expect(h.crewmate.steer).toHaveBeenCalledTimes(1);
    const first = String(h.crewmate.steer.mock.calls[0]?.[0]);
    expect(first).toContain("Line 4.");
    expect(first).not.toContain("Line 5.");
    expect(first).not.toContain("How is it going?");
    const message = h.inbox.allFor(h.taskId).at(-1);
    if (!message) throw new Error("no first mate message on the lane");
    expect(h.supervisor.facts.markedBehind(h.taskId, message.id)).toBe(true);

    // Lines 1 to 4 wait out their retry; line 5 alone is due, and the message stays behind it.
    await h.supervisor.watch.sweepTaskLane(h.taskId, Date.now());
    expect(h.crewmate.steer).toHaveBeenCalledTimes(1);
    expect(h.supervisor.facts.deliverableRows(h.taskId, Date.now())).toEqual([]);

    // The turn ends with nothing due. Once lines 1 to 4 fall due, the next prompt carries them, and
    // neither the message nor its request, which the prompt would otherwise list as pending.
    h.crewmate.finishPrompt();
    await tick();
    const handed = h.crewmate.promptCalls.length;
    vi.setSystemTime(Date.now() + 20 * 3_600_000);
    await h.supervisor.watch.sweepTaskLane(h.taskId, Date.now());
    await vi.waitFor(() => expect(h.crewmate.promptCalls).toHaveLength(handed + 1));
    const next = String(h.crewmate.promptCalls.at(-1));
    expect(next).toContain("Line 4.");
    expect(next).not.toContain("Line 5.");
    expect(next).not.toContain("How is it going?");
    h.crewmate.finishPrompt();
    await vi.waitFor(() => expect(h.crewmate.promptCalls).toHaveLength(handed + 2));
    const last = String(h.crewmate.promptCalls.at(-1));
    expect(last).toContain("Line 5.");
    expect(last).toContain("How is it going?");
    expect(last.indexOf("Line 5.")).toBeLessThan(last.indexOf("How is it going?"));
  });

  // Lines the first mate's message put back can be set aside again: here five lines of four
  // pictures, more than one steer to a computer that runs work carries. That message and its
  // request still wait for them, through a later message that puts them back once more, while a
  // line of the captain's unrelated to them goes at once.
  it("keeps the first mate's message behind the lines it put back when the lane sets them aside again", async () => {
    const h = await running({ folders: () => undefined, takesResponses: () => true });
    h.tasks.placement.setDevice(h.taskId, MINI);
    seedDelivery(h.tasks, h.taskId, { mergeAuthorization: standingApproval() });
    // The harness keeps no pull request, whose identity check would end the approval at a turn's
    // end; a real one's preflight answers this wait while the guidance is outstanding.
    vi.spyOn(h.supervisor.settling.approvals, "preflight").mockReturnValue({ wait: "guidance" });
    h.crewmate.steer.mockRejectedValue(new Error("The turn did not take the steer."));
    const setAside = async () => {
      for (let hour = 1; hour <= 16; hour += 1)
        await h.supervisor.watch.sweepTaskLane(h.taskId, Date.now() + hour * 3_600_000);
    };
    const four = [1, 2, 3, 4].map((shot) => ({
      mimeType: "image/png" as const,
      data: PIXEL,
      name: `shot-${shot}.png`,
    }));
    for (let line = 1; line <= 5; line += 1)
      await h.supervisor.steer.steerFromCrewmateTab(h.taskId, `Line ${line}.`, { images: four });
    await vi.waitFor(() => expect(steers(h, h.taskId)).toHaveLength(5));
    await setAside();
    const lines = h.inbox.allFor(h.taskId).map((row) => row.id);
    expect(lines.map((id) => h.inbox.get(id)?.escalatedAt !== null)).toEqual(Array(5).fill(true));

    await h.supervisor.steer.steerCrewmate(h.taskId, "How is it going?", "firstmate", {
      response: { mode: "expected" },
    });
    await tick();
    const message = h.inbox.allFor(h.taskId).at(-1);
    if (!message) throw new Error("no first mate message on the lane");
    await setAside();
    expect(lines.map((id) => h.inbox.get(id)?.escalatedAt !== null)).toEqual(Array(5).fill(true));
    expect(h.inbox.get(message.id)?.attempts).toBe(0);
    expect(h.supervisor.facts.markedBehind(h.taskId, message.id)).toBe(true);
    expect(h.supervisor.facts.deliverableRows(h.taskId, Date.now() + 3_600_000)).toEqual([]);
    expect(
      h.crewmate.steer.mock.calls.some(([text]) => String(text).includes("How is it going?")),
    ).toBe(false);

    // The turn ends; a captain's line unrelated to them goes as the next prompt, which neither
    // carries the first mate's message nor lists its request as pending.
    h.crewmate.finishPrompt();
    await tick();
    const handed = h.crewmate.promptCalls.length;
    await h.supervisor.steer.steerFromCrewmateTab(h.taskId, "Unrelated line.");
    await vi.waitFor(() => expect(h.crewmate.promptCalls).toHaveLength(handed + 1));
    const unrelated = String(h.crewmate.promptCalls.at(-1));
    expect(unrelated).toContain("Unrelated line.");
    expect(unrelated).not.toContain("Line 1.");
    expect(unrelated).not.toContain("How is it going?");

    // A newer captain line, marked, waits out a refused steer while the message is held, and falls
    // due beside the lines the next message puts back under marks above its own.
    h.crewmate.steer.mockClear();
    await h.supervisor.steer.steerFromCrewmateTab(h.taskId, "Newer line.");
    await vi.waitFor(() => expect(h.crewmate.steer).toHaveBeenCalledTimes(1));
    expect(String(h.crewmate.steer.mock.calls[0]?.[0])).not.toContain("How is it going?");
    const newer = h.inbox.allFor(h.taskId).at(-1);
    const newerMark = guidanceMarkOf(newer?.facts);
    if (!newer || newerMark === undefined) throw new Error("no marked captain line on the lane");
    h.crewmate.finishPrompt();
    await tick();
    vi.setSystemTime(Date.now() + 3_600_000);
    const due = h.supervisor.facts.deliverableRows(h.taskId, Date.now()).map((row) => row.id);
    expect(due).toContain(newer.id);
    expect(due).not.toContain(message.id);

    // The first mate's next message puts the lines back. The newer line and lines 1 to 4 go
    // first; then line 5, and both messages after it in turn. The first message's request is
    // listed only once line 5 has gone, and the guidance holds the kept merge throughout.
    await h.supervisor.steer.steerCrewmate(h.taskId, "Any news?", "firstmate");
    await vi.waitFor(() => expect(h.crewmate.promptCalls).toHaveLength(handed + 2));
    for (const id of lines)
      expect(guidanceMarkOf(h.inbox.get(id)?.facts)).toBeGreaterThan(newerMark);
    const first = String(h.crewmate.promptCalls.at(-1));
    expect(first).toContain("Newer line.");
    expect(first).toContain("Line 4.");
    expect(first.indexOf("Newer line.")).toBeLessThan(first.indexOf("Line 1."));
    expect(first).not.toContain("Line 5.");
    expect(first).not.toContain("How is it going?");
    expect(first).not.toContain("Any news?");
    const authorization = () => {
      const kept = h.tasks.get(h.taskId)?.delivery?.mergeAuthorization;
      if (!kept) throw new Error("the kept merge approval ended");
      return kept;
    };
    expect(authorization().status).toBe("standing");
    expect(outstandingGuidance(authorization())).toBeDefined();
    h.crewmate.finishPrompt();
    await vi.waitFor(() => expect(h.crewmate.promptCalls).toHaveLength(handed + 3));
    const last = String(h.crewmate.promptCalls.at(-1));
    const places = ["Line 5.", "How is it going?", "Any news?"].map((words) => last.indexOf(words));
    expect(places.every((place) => place >= 0)).toBe(true);
    expect(places).toEqual([...places].sort((a, b) => a - b));
    expect(authorization().status).toBe("standing");
    expect(outstandingGuidance(authorization())).toBeDefined();
  });

  // The first mate's message relays the captain's words, so it takes a mark, and waits behind the
  // five lines it put back, more than one prompt to a computer that runs work carries. The lane
  // sets the lines aside again, and a later message puts them back under newer marks: the waiting
  // message's mark goes after theirs, so declaring through their newest mark leaves the kept merge
  // held until it is read.
  it("keeps the kept merge held for the first mate's marked message when its lines go back again", async () => {
    const h = await running({ folders: () => undefined, takesResponses: () => true });
    h.tasks.placement.setDevice(h.taskId, MINI);
    seedDelivery(h.tasks, h.taskId, { mergeAuthorization: standingApproval() });
    // The harness keeps no pull request, whose identity check would end the approval at a turn's
    // end; a real one's preflight answers this wait while the guidance is outstanding.
    vi.spyOn(h.supervisor.settling.approvals, "preflight").mockReturnValue({ wait: "guidance" });
    h.crewmate.steer.mockRejectedValue(new Error("The turn did not take the steer."));
    // As on a computer that runs work, a prompt's guidance is taken only once its read names it.
    Object.assign(h.crewmate, { answersPrompts: true });
    const readPrompt = async (at: string) => {
      const text = String(h.crewmate.promptCalls.at(-1));
      h.crewmate.emit({
        type: "input_read",
        textSha256: sha256(text),
        entry: at,
        order: h.crewmate.promptOrders.at(-1),
      });
      await tick();
      return text;
    };
    const readRows = (note: string) =>
      h.tasks
        .timeline(h.taskId)
        .filter(
          (event) =>
            event.kind === "steered" &&
            (event.data?.prompts as string[] | undefined)?.some((each) => each.endsWith(note)),
        )
        .map((event) => event.data?.inboxId as number);
    const setAside = async () => {
      for (let hour = 1; hour <= 16; hour += 1)
        await h.supervisor.watch.sweepTaskLane(h.taskId, Date.now() + hour * 3_600_000);
    };
    const four = [1, 2, 3, 4].map((shot) => ({
      mimeType: "image/png" as const,
      data: PIXEL,
      name: `shot-${shot}.png`,
    }));
    for (let line = 1; line <= 5; line += 1)
      await h.supervisor.steer.steerFromCrewmateTab(h.taskId, `Line ${line}.`, { images: four });
    await vi.waitFor(() => expect(steers(h, h.taskId)).toHaveLength(5));
    await setAside();
    const lines = h.inbox.allFor(h.taskId).map((row) => row.id);

    await h.supervisor.steer.steerCrewmate(h.taskId, "Keep the old meter too.", "firstmate", {
      captainWords: true,
      response: { mode: "expected" },
    });
    await tick();
    const message = h.inbox.allFor(h.taskId).at(-1);
    if (!message || guidanceMarkOf(message.facts) === undefined)
      throw new Error("no marked first mate message on the lane");
    await setAside();
    expect(lines.map((id) => h.inbox.get(id)?.escalatedAt !== null)).toEqual(Array(5).fill(true));
    expect(h.inbox.get(message.id)?.escalatedAt).toBeNull();

    h.crewmate.finishPrompt();
    await tick();
    const handed = h.crewmate.promptCalls.length;
    vi.setSystemTime(Date.now() + 3_600_000);
    await h.supervisor.steer.steerCrewmate(h.taskId, "Any news?", "firstmate");
    await vi.waitFor(() => expect(h.crewmate.promptCalls).toHaveLength(handed + 1));
    const first = await readPrompt("id:u61");
    expect(first).toContain("Line 4.");
    expect(first).not.toContain("Line 5.");
    expect(first).not.toContain("Keep the old meter too.");

    const authorization = () => {
      const kept = h.tasks.get(h.taskId)?.delivery?.mergeAuthorization;
      if (!kept) throw new Error("the kept merge approval ended");
      return kept;
    };
    // The guard a kept merge runs right before it sends anything.
    const held = () =>
      h.supervisor.settling.approvals.guardOf(h.taskId, authorization(), true).held?.();
    const declare = (mark: number) =>
      declareMergeGuidance(
        h.tasks,
        h.taskId,
        { mark, impact: "none", evidence: "The lines ask for nothing the approved work lacks." },
        Date.now(),
      );
    const markOf = (id: number) => guidanceMarkOf(h.inbox.get(id)?.facts) ?? 0;
    const prompted = lines.filter((id) =>
      first.includes(laneTurnText([h.inbox.get(id) as InboxRow])),
    );
    expect(prompted).toHaveLength(4);
    // The read names exactly the lines that prompt carried, and only their marks are declared.
    expect(readRows("@id:u61").sort((a, b) => a - b)).toEqual(prompted.sort((a, b) => a - b));
    expect(held()).toContain(`mark ${markOf(message.id)})`);
    const newestRead = Math.max(...prompted.map(markOf));
    const asked = markOf(message.id);
    expect(declare(newestRead).read).toBe(true);
    expect(authorization().status).toBe("standing");
    expect(held()).toContain(`mark ${asked})`);

    h.crewmate.finishPrompt();
    await vi.waitFor(() => expect(h.crewmate.promptCalls).toHaveLength(handed + 2));
    expect(held()).toContain(`mark ${asked})`);
    const last = await readPrompt("id:u71");
    const places = ["Line 5.", "Keep the old meter too.", "Any news?"].map((words) =>
      last.indexOf(words),
    );
    expect(places.every((place) => place >= 0)).toBe(true);
    expect(places).toEqual([...places].sort((a, b) => a - b));
    expect(readRows("@id:u71")).toEqual(expect.arrayContaining([lines[4], message.id]));
    expect(held()).toContain(`mark ${asked})`);
    expect(declare(asked).read).toBe(true);
    expect(held()).toBeUndefined();
  });
});

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}
