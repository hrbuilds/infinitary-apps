/**
 * How much one delivery from a task's lane carries (`CrewFacts.deliverableRows`; docs/inbox.md):
 * the lane's selection limit, and for a computer that runs work the count of pictures and the
 * frame of its link one prompt or steer takes, with the rest in the next; and the first mate's
 * message that put set-aside rows back, which waits behind every one of them through such a
 * split, a refused steer and a second set-aside. A row its link refused for good is in
 * `crewSteer.frameRefusal.test.ts`. Each drives a public door of `CrewSteer` and
 * `CrewWatch` and reads the session's orders, the lane and the record.
 */

import { crc32, deflateSync } from "node:zlib";
import { CARD_REPLY_MAX_CHARS, TURN_IMAGE_MAX_BYTES } from "@shared/cards";
import { CONNECTION_MAX_FRAME_BYTES } from "@shared/connection";
import { SESSION_ORDER_ROOM } from "@shared/work";
import { describe, expect, it, vi } from "vitest";
import {
  fakeCrewmate,
  fakeCrewTimersEachTest,
  fakeQueuedSteerCrewmate,
  queuedGuidanceLines,
  reboot,
  type setup,
  tick,
  workComputer,
} from "../../../tests/helpers/crewHarness";
import {
  type Frame,
  framedPlaced,
  MINI,
  running,
  sha256,
  through,
} from "../../../tests/helpers/framedLink";
import { standingApproval } from "../../../tests/helpers/settleHarness";
import { seedDelivery } from "../../../tests/helpers/taskDelivery";
import { CLAUDE_CONTROL_PROFILE } from "../claude/claudeQueryCore";
import type { InboxRow } from "../storage/inboxStore";
import { entryNote } from "../tasks/crewTranscript";
import { declareMergeGuidance, outstandingGuidance } from "./mergeAuthorization";
import { guidanceMarkOf, laneTurnText, rowAttachments, withGuidanceMark } from "./wakes";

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

fakeCrewTimersEachTest();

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
