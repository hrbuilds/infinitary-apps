/**
 * A captain's marked line its computer's link refused as longer than one frame, weighed for its way
 * back by the envelope the task's computer's link gives an order now (`CrewMachines.frameRoom`):
 * its next request id and its spelling of the channel, read whether or not a conversation is open,
 * and the shortest envelope any link may give for a line longer than every frame
 * (`shortestChannel`; docs/inbox.md). Each drives `CrewSteer` and `CrewWatch` over a link framed as
 * the connection frames it, and reads the session's orders, the lane, the wakes and the kept
 * merge's hold.
 */

import { CONNECTION_MAX_FRAME_BYTES } from "@shared/connection";
import { describe, expect, it, vi } from "vitest";
import {
  fakeCrewmate,
  fakeCrewTimersEachTest,
  reboot,
  tick,
  workComputer,
} from "../../../tests/helpers/crewHarness";
import {
  type Frame,
  framedPlaced,
  homeCount,
  linkRoom,
  MINI,
  readFrame,
  running,
  through,
} from "../../../tests/helpers/framedLink";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import { standingApproval } from "../../../tests/helpers/settleHarness";
import { seedDelivery } from "../../../tests/helpers/taskDelivery";
import { CLAUDE_CONTROL_PROFILE } from "../claude/claudeQueryCore";
import { initOverflowDir } from "../overflow";
import { FIRSTMATE_RECIPIENT, INBOX_ATTEMPT_MAX, type InboxRow } from "../storage/inboxStore";
import { declareMergeGuidance, outstandingGuidance } from "./mergeAuthorization";
import { guidanceMarkOf, laneTurnText, renderWake } from "./wakes";

fakeCrewTimersEachTest();

describe("a refused line weighed by the envelope its computer's link gives an order now", () => {
  /**
   * A running placed task whose home's connection has asked nine orders for other work, a
   * standing approval, and a captain's relay its link refused three times a byte past the frame
   * at that two-digit id, set aside and holding; then the home stops, so the task has no runtime.
   */
  async function setAsideCold() {
    initOverflowDir(scratchDir("infinitary-crew-delivery-overflow-"));
    const h = await running({ folders: () => undefined });
    h.tasks.placement.setDevice(h.taskId, MINI);
    seedDelivery(h.tasks, h.taskId, { mergeAuthorization: standingApproval() });
    vi.spyOn(h.supervisor.settling.approvals, "preflight").mockReturnValue({ wait: "guidance" });
    h.crewmate.finishPrompt();
    await tick();
    const frames: Frame[] = [];
    through(h.crewmate, framedPlaced(h.taskId, frames, { home: homeCount(10) }));
    const relay = (words: string) =>
      h.supervisor.steer.steerCrewmate(h.taskId, words, "firstmate", { captainWords: true });
    const tries = (words: string) => frames.filter((frame) => frame.text.includes(words)).length;
    const rowOf = (words: string) => {
      const row = [...h.inbox.allFor(h.taskId), ...h.inbox.inFlight(h.taskId)].find((each) =>
        laneTurnText([each]).includes(words),
      );
      if (!row) throw new Error(`no lane row carries ${words}`);
      return row;
    };

    await relay("Probe.");
    await vi.waitFor(() => expect(frames).toHaveLength(1));
    const probe = rowOf("Probe.");
    await readFrame(h, h.taskId, h.crewmate, frames[0], probe.id, "id:u2");
    h.crewmate.finishPrompt();
    await tick();
    declareMergeGuidance(
      h.tasks,
      h.taskId,
      {
        mark: guidanceMarkOf(probe.facts) ?? 0,
        impact: "none",
        evidence: "It asks for nothing new.",
      },
      Date.now(),
    );
    const opening = "Cold message. ";
    await relay(
      `${opening}${"a".repeat(CONNECTION_MAX_FRAME_BYTES + 1 - (frames[0] as Frame).bytes + "Probe.".length - opening.length)}`,
    );
    await vi.waitFor(() => expect(tries("Cold message.")).toBe(1));
    expect(frames.at(-1)?.bytes).toBe(CONNECTION_MAX_FRAME_BYTES + 1);
    await tick();
    for (let hour = 1; hour <= 16 && tries("Cold message.") < INBOX_ATTEMPT_MAX; hour += 1) {
      vi.setSystemTime(Date.now() + 3_600_000);
      await h.supervisor.watch.sweepTaskLane(h.taskId, Date.now());
      await tick();
    }
    expect(tries("Cold message.")).toBe(INBOX_ATTEMPT_MAX);
    const cold = rowOf("Cold message.");
    await h.supervisor.disposeAll();
    const authorization = () => {
      const kept = h.tasks.get(h.taskId)?.delivery?.mergeAuthorization;
      if (!kept) throw new Error("the kept merge approval ended");
      return kept;
    };
    return { h, cold, authorization };
  }

  /**
   * The home starting again over the same record: its crew opens `boot` for the task and reads
   * how the task's computer's link would frame an order from the link `through` last gave `boot`
   * (`CrewMachines.frameRoom`), none until one is given; the computer is in reach while `ready`
   * says so. The first sweep sets the spent row aside.
   */
  async function restart(
    h: Awaited<ReturnType<typeof setAsideCold>>["h"],
    boot: ReturnType<typeof fakeCrewmate>,
    ready: () => boolean = () => true,
  ) {
    const opened = vi.fn(async () => boot);
    const factory = {
      backend: "claude" as const,
      controlProfile: CLAUDE_CONTROL_PROFILE,
      open: opened,
    };
    const fresh = reboot(h, opened, {
      machines: workComputer(MINI, "Studio Mac mini", {
        ready,
        frameRoom: linkRoom(boot),
        folders: () => ({ work: "/tmp/wt", sessions: "/tmp/sessions" }),
        factories: () => ({ claude: factory, pi: { ...factory, backend: "pi" as const } }),
      }),
    });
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
    return { fresh, opened };
  }

  // The home starts again with no runtime for the task, and its new connection has asked nine
  // orders for other work before the first mate's next message, so nothing but that computer's
  // link says how the order would be framed (`CrewMachines.frameRoom`). Weighed as that link
  // frames it, the row is no shorter than what it refused, so the message goes alone and leaves it
  // set aside, untried; the computer reconnecting keeps the home's count, so the next message
  // leaves it too. Once the home starts again and its connection counts from one, the same row,
  // unchanged, goes back and the same computer takes it at exactly the frame, read before its
  // mark is declared.
  it("weighs a set-aside relay by its computer's live link while the task has no runtime", async () => {
    const { h, cold, authorization } = await setAsideCold();
    const boot = fakeCrewmate();
    const after: Frame[] = [];
    const restarted = homeCount(10);
    through(boot, framedPlaced(h.taskId, after, { home: restarted }));
    const { fresh, opened } = await restart(h, boot);
    expect(h.inbox.get(cold.id)?.escalatedAt).not.toBeNull();
    expect(opened).not.toHaveBeenCalled();
    const held = () => fresh.settling.approvals.guardOf(h.taskId, authorization(), true).held?.();
    const tries = (words: string, among = after) =>
      among.filter((frame) => frame.text.includes(words)).length;
    // Weighed by the live link while no conversation is open, the order that would carry it is
    // past the frame, so the hold names that order rather than any work computer.
    expect(held()).toContain("too long for the order that would carry them now");

    await fresh.steer.steerCrewmate(h.taskId, "Any news?", "firstmate");
    await vi.waitFor(() => expect(tries("Any news?")).toBe(1));
    expect(tries("Cold message.")).toBe(0);
    boot.finishPrompt();
    await tick();

    // The computer reconnects under the same home: its count goes on, so nothing is shorter.
    through(boot, framedPlaced(h.taskId, after, { home: restarted }));
    expect(held()).toContain("too long for the order that would carry them now");
    await fresh.steer.steerCrewmate(h.taskId, "Are you there?", "firstmate");
    await vi.waitFor(() => expect(tries("Are you there?")).toBe(1));
    expect(tries("Cold message.")).toBe(0);
    expect(h.inbox.get(cold.id)?.escalatedAt).not.toBeNull();
    expect(h.inbox.get(cold.id)?.attempts).toBe(INBOX_ATTEMPT_MAX);
    expect(authorization().guidance?.stranded?.map((entry) => entry.row)).toEqual([cold.id]);
    boot.finishPrompt();
    await tick();
    await fresh.disposeAll();

    // The home starts again: its new connection counts from one, and the same row fits it.
    const again = fakeCrewmate();
    const last: Frame[] = [];
    through(again, framedPlaced(h.taskId, last, { home: homeCount() }));
    const second = await restart(h, again);
    const heldNow = () =>
      second.fresh.settling.approvals.guardOf(h.taskId, authorization(), true).held?.();
    expect(heldNow()).not.toContain("too long for the order that would carry them now");
    await second.fresh.steer.steerCrewmate(h.taskId, "Over to you.", "firstmate");
    await vi.waitFor(() => expect(tries("Cold message.", last)).toBe(1));
    const back = last.find((frame) => frame.text.includes("Cold message."));
    expect(back?.bytes).toBe(CONNECTION_MAX_FRAME_BYTES);
    const mark = guidanceMarkOf(h.inbox.get(cold.id)?.facts) ?? 0;
    expect(heldNow()).toContain(`mark ${mark})`);
    await readFrame(h, h.taskId, again, back, cold.id, "id:u9");
    expect(
      declareMergeGuidance(
        h.tasks,
        h.taskId,
        { mark, impact: "none", evidence: "It asks for nothing new." },
        Date.now(),
      ).read,
    ).toBe(true);
    expect(outstandingGuidance(authorization())).toBeUndefined();
    await second.fresh.disposeAll();
  });

  // While no link reaches the task's computer, it is out of reach and nothing measured says the
  // order that would carry the row is too long: it is weighed in the shortest envelope a link
  // gives, so the refusal its old link made bars nothing. The first mate's next message puts the
  // row back under a higher mark and waits with it on the held lane, with no conversation opened,
  // no attempt spent and nothing read, and the merge stays held. Once the computer's link comes
  // back, the sweep opens the conversation and carries the row at exactly the frame; its read
  // alone does not clear the hold, only the declaration of its new mark does.
  it("puts a set-aside relay back while no link reaches its computer, holding until read", async () => {
    const { h, cold, authorization } = await setAsideCold();
    const boot = fakeCrewmate();
    const after: Frame[] = [];
    let reachable = false;
    const { fresh, opened } = await restart(h, boot, () => reachable);
    expect(h.inbox.get(cold.id)?.escalatedAt).not.toBeNull();
    const held = () => fresh.settling.approvals.guardOf(h.taskId, authorization(), true).held?.();
    expect(held()).not.toContain("too long");
    expect(held()).toContain(`mark ${guidanceMarkOf(cold.facts)})`);
    const steered = () =>
      h.tasks
        .timeline(h.taskId)
        .find((event) => event.kind === "steered" && event.data?.inboxId === cold.id);

    expect(await fresh.steer.steerCrewmate(h.taskId, "Over to you.", "firstmate")).toBe(
      "recorded-held",
    );
    await tick();
    const mark = guidanceMarkOf(h.inbox.get(cold.id)?.facts) ?? 0;
    expect(mark).toBeGreaterThan(guidanceMarkOf(cold.facts) ?? 0);
    expect(h.inbox.get(cold.id)?.escalatedAt).toBeNull();
    expect(h.inbox.get(cold.id)?.attempts).toBe(0);
    expect(opened).not.toHaveBeenCalled();
    expect(after).toHaveLength(0);
    expect((steered()?.data?.prompts as string[] | undefined) ?? []).toEqual([]);
    expect(outstandingGuidance(authorization())).toBeDefined();
    expect(held()).toContain(`mark ${mark})`);

    // The computer's link comes back before any conversation opens on it.
    through(boot, framedPlaced(h.taskId, after, { home: homeCount() }));
    reachable = true;
    expect(opened).not.toHaveBeenCalled();
    vi.setSystemTime(Date.now() + 3_600_000);
    await fresh.watch.sweepTaskLane(h.taskId, Date.now());
    await vi.waitFor(() =>
      expect(after.filter((frame) => frame.text.includes("Cold message."))).toHaveLength(1),
    );
    expect(opened).toHaveBeenCalled();
    const back = after.find((frame) => frame.text.includes("Cold message."));
    expect(back?.bytes).toBe(CONNECTION_MAX_FRAME_BYTES);
    expect(held()).toContain(`mark ${mark})`);
    await readFrame(h, h.taskId, boot, back, cold.id, "id:u9");
    expect(held()).toContain(`mark ${mark})`);
    expect(
      declareMergeGuidance(
        h.tasks,
        h.taskId,
        { mark, impact: "none", evidence: "It asks for nothing new." },
        Date.now(),
      ).read,
    ).toBe(true);
    expect(outstandingGuidance(authorization())).toBeUndefined();
    expect(held()).toBeUndefined();
    await fresh.disposeAll();
  });

  // A link may spell the channel in either spelling, and the older one is a byte shorter. A relay
  // whose steer is a byte past the frame in this app's spelling fits exactly in the older one, so
  // it is no row longer than any frame: its wake and hold name the order that would carry it, and
  // while the task's link speaks this app's spelling a steer into a running turn leaves it set
  // aside. A relay past the frame even in the older spelling at a one-digit id, the shortest
  // envelope any link gives, is longer than any frame. Once
  // the computer reconnects speaking the older spelling, a steer into a running turn puts the first
  // back, the computer takes it at exactly the frame, and the second stays set aside. The home's
  // count runs at two digits throughout and the reconnect keeps it, so only the spelling changes.
  it("weighs a relay no frame carries by the shortest spelling a link may speak", async () => {
    initOverflowDir(scratchDir("infinitary-crew-delivery-overflow-"));
    const h = await running({ folders: () => undefined });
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
    const home = homeCount(10);
    through(h.crewmate, framedPlaced(h.taskId, frames, { home }));
    // A steer the turn takes leaves the lane at once, so each row is kept as it was written.
    const written: InboxRow[] = [];
    h.inbox.onEnqueue((row) => written.push(row));
    const writtenRow = (words: string) => {
      const row = written.find((each) => laneTurnText([each]).includes(words));
      if (!row) throw new Error(`no row was written with ${words}`);
      return row;
    };
    const relay = (words: string) =>
      h.supervisor.steer.steerCrewmate(h.taskId, words, "firstmate", { captainWords: true });
    const authorization = () => {
      const kept = h.tasks.get(h.taskId)?.delivery?.mergeAuthorization;
      if (!kept) throw new Error("the kept merge approval ended");
      return kept;
    };
    const held = () =>
      h.supervisor.settling.approvals.guardOf(h.taskId, authorization(), true).held?.();
    const rowOf = (words: string) => {
      const row = [...h.inbox.allFor(h.taskId), ...h.inbox.inFlight(h.taskId)].find((each) =>
        laneTurnText([each]).includes(words),
      );
      if (!row) throw new Error(`no lane row carries ${words}`);
      return row;
    };
    const tries = (words: string) => frames.filter((frame) => frame.text.includes(words)).length;
    const sweep = async () => {
      vi.setSystemTime(Date.now() + 3_600_000);
      await h.supervisor.watch.sweepTaskLane(h.taskId, Date.now());
      await tick();
    };
    const wakes = () =>
      h.inbox
        .allFor(FIRSTMATE_RECIPIENT)
        .filter((row) => row.facts?.kind === "guidance-set-aside")
        .map(renderWake);

    // The first probe opens a turn; the second goes into it as a steer, measuring a steer's frame.
    await relay("Probe.");
    await vi.waitFor(() => expect(frames).toHaveLength(1));
    await relay("Probe 2.");
    await vi.waitFor(() => expect(frames).toHaveLength(2));
    const steerProbe = frames[1] as Frame;
    expect(steerProbe.channel).toBe("inf:session:steer");
    await readFrame(h, h.taskId, h.crewmate, frames[0], writtenRow("Probe.").id, "id:u2");
    await readFrame(h, h.taskId, h.crewmate, steerProbe, writtenRow("Probe 2.").id, "id:u3");
    h.crewmate.finishPrompt();
    await tick();
    declareMergeGuidance(
      h.tasks,
      h.taskId,
      {
        mark: guidanceMarkOf(writtenRow("Probe 2.").facts) ?? 0,
        impact: "none",
        evidence: "It asks for nothing new.",
      },
      Date.now(),
    );
    // Each relay's steer past the frame by `over` bytes in this app's spelling, at the probe's id.
    const sized = (opening: string, over: number) =>
      `${opening}${"a".repeat(CONNECTION_MAX_FRAME_BYTES + over - steerProbe.bytes + "Probe 2.".length - opening.length)}`;
    const setAside = async (words: string) => {
      await vi.waitFor(() => expect(tries(words)).toBe(1));
      await tick();
      for (let hour = 1; hour <= 16 && tries(words) < INBOX_ATTEMPT_MAX; hour += 1) await sweep();
      await sweep();
      expect(rowOf(words).escalatedAt).not.toBeNull();
    };
    // Each relay's row number stays one digit here, as the probe's did, so its order's name is
    // as long as the probe's.
    await relay(sized("Spelled message. ", 1));
    await setAside("Spelled message.");
    expect(wakes()).toHaveLength(1);
    expect(wakes()[0]).not.toContain("alone, are longer than one order");
    expect(held()).toContain("too long for the order that would carry them now");
    expect(held()).not.toContain("longer than one order to a computer that runs work can carry");
    // Two bytes past here is a byte past this app's spelling at a one-digit id but fits the older
    // spelling there, so it too is no row longer than any frame.
    await relay(sized("Edge message. ", 2));
    await setAside("Edge message.");
    expect(wakes()).toHaveLength(2);
    expect(wakes()[1]).not.toContain("alone, are longer than one order");
    expect(held()).not.toContain("longer than one order to a computer that runs work can carry");
    // Three bytes past here is a byte past the shortest envelope: a byte off the spelling, a
    // digit off the id.
    await relay(sized("Longest message. ", 3));
    await setAside("Longest message.");
    expect(wakes()).toHaveLength(3);
    expect(wakes()[2]).toContain("alone, are longer than one order");
    expect(held()).toContain("longer than one order to a computer that runs work can carry");
    const spelled = rowOf("Spelled message.");
    const longest = rowOf("Longest message.");
    const edge = rowOf("Edge message.");
    expect(
      [spelled.id, edge.id].every(
        (id) => String(id).length === String(writtenRow("Probe 2.").id).length,
      ),
    ).toBe(true);

    // Idle, the next message rides a prompt; into the turn it opens, a steer in this app's
    // spelling is still a byte past the frame, so both stay set aside.
    await h.supervisor.steer.steerCrewmate(h.taskId, "Any news?", "firstmate");
    await vi.waitFor(() => expect(tries("Any news?")).toBe(1));
    await h.supervisor.steer.steerCrewmate(h.taskId, "Still there?", "firstmate");
    await vi.waitFor(() => expect(tries("Still there?")).toBe(1));
    expect(tries("Spelled message.")).toBe(INBOX_ATTEMPT_MAX);
    expect(h.inbox.get(spelled.id)?.escalatedAt).not.toBeNull();

    // The computer reconnects under the same home speaking the older spelling: the count goes on
    // at the same width, and the next steer into that turn puts the first relay back, at exactly
    // the frame, and leaves the second set aside.
    expect(home.next).toBeGreaterThan(10);
    through(h.crewmate, framedPlaced(h.taskId, frames, { home, spelling: "fm" }));
    const before = frames.length;
    await h.supervisor.steer.steerCrewmate(h.taskId, "Over to you.", "firstmate");
    await vi.waitFor(() =>
      expect(frames.slice(before).some((frame) => frame.text.includes("Spelled message."))).toBe(
        true,
      ),
    );
    const back = frames.slice(before).find((frame) => frame.text.includes("Spelled message."));
    expect(back?.channel).toBe("inf:session:steer");
    expect(back?.bytes).toBe(CONNECTION_MAX_FRAME_BYTES);
    expect(home.next).toBeLessThan(100);
    expect(tries("Longest message.")).toBe(INBOX_ATTEMPT_MAX);
    expect(h.inbox.get(longest.id)?.escalatedAt).not.toBeNull();
    expect(tries("Edge message.")).toBe(INBOX_ATTEMPT_MAX);
    expect(h.inbox.get(edge.id)?.escalatedAt).not.toBeNull();
    const mark = guidanceMarkOf(h.inbox.get(spelled.id)?.facts) ?? 0;
    expect(held()).toContain(`mark ${mark})`);
    await readFrame(h, h.taskId, h.crewmate, back, spelled.id, "id:u8");
    expect(
      declareMergeGuidance(
        h.tasks,
        h.taskId,
        { mark, impact: "none", evidence: "It asks for nothing new." },
        Date.now(),
      ).read,
    ).toBe(true);
    expect(held()).toContain("longer than one order to a computer that runs work can carry");
  });
});
