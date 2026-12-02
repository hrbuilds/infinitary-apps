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
import { CONNECTION_MAX_FRAME_BYTES, invokeArgs } from "@shared/connection";
import { describe, expect, it, vi } from "vitest";
import {
  fakeCrewmate,
  fakeCrewTimersEachTest,
  intentOf,
  setup,
  tick,
  workComputer,
} from "../../../tests/helpers/crewHarness";
import { standingApproval } from "../../../tests/helpers/settleHarness";
import { seedDelivery } from "../../../tests/helpers/taskDelivery";
import { CLAUDE_CONTROL_PROFILE } from "../claude/claudeQueryCore";
import { PlacedSession, type PlacedSessionLink } from "../placed/placedSession";
import { rowAttachments, withGuidanceMark } from "./wakes";

const PIXEL =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HJ3AAAAAC0lEQVR42mNkAAIAAAoAAv/lxKUAAAAASUVORK5CYII=";

/**
 * A 1260 by 1260 photograph-sized PNG of seeded noise, base64: about 4.8 MB, near the 5 MiB a
 * message's picture may be, which no compression shrinks.
 */
function noisePng(seed: number): string {
  const side = 1260;
  const raw = Buffer.alloc((side * 3 + 1) * side);
  let state = seed >>> 0 || 1;
  for (let at = 0; at < raw.length; at += 1) {
    state = (Math.imul(state, 1_103_515_245) + 12_345) >>> 0;
    raw[at] = at % (side * 3 + 1) === 0 ? 0 : state >>> 24;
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
  header.writeUInt32BE(side, 0);
  header.writeUInt32BE(side, 4);
  header.set([8, 2, 0, 0, 0], 8);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(raw, { level: 0 })),
    chunk("IEND", Buffer.alloc(0)),
  ]).toString("base64");
}

/** One order a placed session sent, as the connection frames it. */
type Frame = { channel: string; bytes: number; text: string; images: number };

/**
 * A placed session over a link that frames each order as the connection does (`Connection.ask`),
 * keeping the frame's size, words and picture count, and refuses one longer than a frame as the
 * connection does. Its first `refuseSteers` steers are refused once framed, as a turn that did not
 * take them; the rest are delivered, and each prompt starts a turn there.
 */
function framedPlaced(taskId: string, frames: Frame[], { refuseSteers = 0 } = {}) {
  let refusing = refuseSteers;
  let turn = 0;
  const link: PlacedSessionLink = {
    task: taskId,
    backend: "claude",
    recordDir: "/tmp/placed-record",
    callbacks: undefined,
    order: async (channel, args) => {
      const text = JSON.stringify({
        t: "invoke",
        id: frames.length + 1,
        channel,
        args: invokeArgs(args),
      });
      const [order] = args as [{ text: string; images?: unknown[] }];
      const bytes = Buffer.byteLength(text, "utf8");
      frames.push({ channel, bytes, text: order.text, images: order.images?.length ?? 0 });
      if (bytes > CONNECTION_MAX_FRAME_BYTES) throw new Error("longer than any frame");
      if (channel === "inf:session:prompt") return { turn: ++turn } as never;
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

fakeCrewTimersEachTest();

const MINI = "mini-device";

/** A crewmate in its first turn, on a supervisor whose computer that runs work answers `fields`. */
async function running(fields: Parameters<typeof workComputer>[2] = {}) {
  const crewmate = fakeCrewmate();
  const h = setup(crewmate, { machines: workComputer(MINI, "Studio Mac mini", fields) });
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
    const placed = framedPlaced(h.taskId, frames, { refuseSteers: 1 });
    h.crewmate.steer.mockReset();
    h.crewmate.steer.mockImplementation((text, images, order) => placed.steer(text, images, order));
    const prompt = h.crewmate.prompt;
    h.crewmate.prompt = (text, images, order) => {
      void placed.prompt(text, images, order).catch(() => undefined);
      return prompt(text, images, order);
    };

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

    // The first mate's next message puts the lines back. Lines 1 to 4 go first; then line 5, and
    // both messages after it in turn.
    h.crewmate.finishPrompt();
    await tick();
    await h.supervisor.steer.steerCrewmate(h.taskId, "Any news?", "firstmate");
    await vi.waitFor(() => expect(h.crewmate.promptCalls).toHaveLength(handed + 2));
    const first = String(h.crewmate.promptCalls.at(-1));
    expect(first).toContain("Line 4.");
    expect(first).not.toContain("Line 5.");
    expect(first).not.toContain("How is it going?");
    expect(first).not.toContain("Any news?");
    h.crewmate.finishPrompt();
    await vi.waitFor(() => expect(h.crewmate.promptCalls).toHaveLength(handed + 3));
    const last = String(h.crewmate.promptCalls.at(-1));
    const places = ["Line 5.", "How is it going?", "Any news?"].map((words) => last.indexOf(words));
    expect(places.every((place) => place >= 0)).toBe(true);
    expect(places).toEqual([...places].sort((a, b) => a - b));
  });
});

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}
