import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import {
  fakeCrewmate,
  fakeCrewTimersEachTest,
  intentOf,
  reportTurn,
  reviewTurn,
  setup,
  tick,
} from "../../../tests/helpers/crewHarness";
import { gitRepo } from "../../../tests/helpers/crewHarnessGit";
import { seedDelivery } from "../../../tests/helpers/taskDelivery";
import { transcriptLines } from "../tasks/crewTranscript";
import { condenseActivity } from "../tasks/recordActivity";
import { REVIEW_HANDOFF_NEXT } from "./reportWakes";

// This file chains real git and is not about the utility-QoS clamp, so what
// the product spawns runs at this run's own priority (tests/helpers/unclampedQos.ts).
vi.mock("../utilityQos", async (importOriginal) =>
  (await import("../../../tests/helpers/unclampedQos")).unclampedQos(importOriginal),
);

fakeCrewTimersEachTest();

const HEAD = "0123456789abcdef0123456789abcdef01234567";
const FIXED = "fedcba9876543210fedcba9876543210fedcba98";
const RACY = {
  id: "F1",
  severity: "error" as const,
  file: "src/meter.test.ts",
  line: 12,
  text: "racy",
  action: "auto-fix" as const,
};
const MIN = 60_000;
const STATUS =
  "Status check: what are you waiting on, and when will the verdict on the repairs come?";

// INF-7440: a review quiet after its builder's repairs, whose model request
// sends nothing back, whose status requests and Crewmate tab lines wait behind
// interrupts, and whose next turns go quiet too until it is cancelled. A quiet
// review says what it waits for (A), queued messages read apart from delivered
// ones (B), and a follow-up turn that stops too gets a way on (C). Guidance to
// a busy review waits for its next turn (docs/delivery-rigor.md).
describe("a review quiet after its builder's repairs", () => {
  it("names what it waits for, tells queued messages from delivered ones, and gives a way on", async () => {
    const repo = gitRepo();
    try {
      const builder = fakeCrewmate();
      const reviewer = fakeCrewmate();
      // When each prompt reached the reviewer's conversation, as its session file stamps it, and
      // the session's word that it read it, naming the entry it saved it as within its session and
      // the order it was handed with, as a Pi session does.
      const promptAt: number[] = [];
      const prompt = reviewer.prompt;
      reviewer.prompt = (text, images, order) => {
        const index = promptAt.push(Date.now()) - 1;
        const done = prompt(text, images, order);
        reviewer.emit({
          type: "input_read",
          textSha256: createHash("sha256").update(text).digest("hex"),
          entry: `id:review-session/u${index}`,
          ...(order ? { order } : {}),
        });
        return done;
      };
      const { supervisor, tasks, repos, ops, workspace, specs } = setup(builder, {
        routedModel: { provider: "openai-codex", id: "gpt-5.5" },
        crewmates: [reviewer],
      });
      const { repo: view } = await repos.setup({ kind: "adopt", path: repo.dir, name: repo.name });
      repos.configure(view.id, { delivery: "direct-pr" });
      const { taskId: builderId } = await supervisor.intake.commission({
        title: "Fix the meter test",
        intent: intentOf("fix it"),
        repoId: view.id,
        shape: { rigor_ask: "reviewed" },
      });
      await tick();
      await reportTurn(builder, builderId, "The meter fix is committed.");
      vi.mocked(workspace.branchHead).mockResolvedValue(HEAD);
      const { taskId: reviewId } = await supervisor.intake.commission({
        title: "Review",
        intent: intentOf("fix it"),
        shape: { review_of: builderId },
      });
      await tick();
      await reviewTurn({ tasks, specs }, reviewer, 1, reviewId, "The test is racy.", {
        code: "findings",
        findings: [RACY],
        risk: { level: "medium", why: "one line moves." },
      });

      // The builder's last checks read the version the review gave findings on.
      seedDelivery(tasks, builderId, { headSha: HEAD });

      // The builder's repairs reach the review, whose model request sends nothing back.
      vi.mocked(workspace.branchHead).mockResolvedValue(FIXED);
      await reportTurn(builder, builderId, "Fixed F1: the test awaits the queue flush. Committed.");
      expect(reviewer.promptCalls.at(-1)).toContain(REVIEW_HANDOFF_NEXT.reread);
      reviewer.emit({ type: "request_started" });
      const t0 = Date.now();
      const opsAtRepair = ops.length;
      const waiting = () => supervisor.facts.crewStatus(reviewId)[0]?.waiting;
      const at = async (minutes: number) => {
        vi.setSystemTime(t0 + minutes * MIN);
        supervisor.watch.checkQuietTasks(t0 + minutes * MIN);
        await tick();
      };
      const since = () => (Date.now() - t0) / MIN;

      // A: the twenty-minute check names the open model request.
      await at(11);
      await at(21);
      expect(waiting()).toBe("model request open 21m");
      expect(ops.at(-1)).toContain(
        `It has no tool call open: it waits on the model's reply to a request sent at ${new Date(t0).toISOString()}.`,
      );

      // B: the status request waits for the review's next turn, as it did, and says so.
      expect(await supervisor.steer.steerCrewmate(reviewId, STATUS)).toBe("queued-next-turn");
      await tick();
      const statusRow = () =>
        condenseActivity(tasks.timeline(reviewId), (model) => model).find((row) =>
          row.text.includes("Status check"),
        );
      expect(statusRow()?.text).toBe(`Waiting to be delivered: ${STATUS}`);
      expect(statusRow()?.said).toEqual({ m: "recordWaitingDelivery", a: { words: STATUS } });
      await at(41);
      // The inbox sweep leaves it on the lane while the review's turn runs.
      await supervisor.watch.sweepInbox(Date.now());
      await tick();
      expect(reviewer.steer.mock.calls.some(([text]) => text.includes("Status check"))).toBe(false);
      expect(statusRow()?.text).toBe(`Waiting to be delivered: ${STATUS}`);
      await at(46);
      expect(waiting()).toBe("model request open 46m; 1 message queued for its next turn 25m");
      const queued = ops
        .slice(opsAtRepair)
        .filter((line) => line.includes("is still queued for its next turn"));
      expect(queued).toHaveLength(1);
      expect(queued[0]).toContain("a review reads guidance only between turns");
      expect(queued[0]).toContain("its current turn has produced no events for 41 minutes");

      // An interrupt lets it in as the next turn, and its Activity line no longer waits.
      await supervisor.sessions.interruptCrewmate(reviewId, "interrupt");
      reviewer.emit({ type: "turn_end", taskId: reviewId });
      reviewer.finishPrompt();
      await tick();
      expect(reviewer.promptCalls.at(-1)).toContain(STATUS);
      expect(statusRow()?.text).toBe(STATUS);
      expect(statusRow()?.said).toBeUndefined();

      // C: that turn goes quiet too, and so does the one after a second interrupt.
      reviewer.emit({ type: "request_started" });
      const t1 = since();
      await at(t1 + 11);
      await at(t1 + 17);
      await supervisor.steer.steerCrewmate(reviewId, "Second status check: reply in one line.");
      await supervisor.steer.steerFromCrewmateTab(reviewId, "Are you still there?");
      await supervisor.sessions.interruptCrewmate(reviewId, "interrupt");
      reviewer.emit({ type: "turn_end", taskId: reviewId });
      reviewer.finishPrompt();
      await tick();
      expect(reviewer.promptCalls.at(-1)).toContain("Second status check");
      expect(reviewer.promptCalls.at(-1)).toContain("Are you still there?");
      reviewer.emit({ type: "request_started" });
      const t2 = since();
      await at(t2 + 11);
      // Queued before this stretch's quiet wake, which names it: no wake of its own.
      const third = Date.now();
      await supervisor.steer.steerCrewmate(reviewId, "Third status check.");
      await at(t2 + 21);
      const stuck = ops.slice(opsAtRepair).filter((line) => line.includes("may be stuck"));
      expect(stuck).toHaveLength(2);
      expect(stuck[0]).toContain(
        "A steer waits for its next turn, so only an interrupt reaches this one.",
      );
      expect(stuck[0]).not.toContain("turns before this one");
      expect(stuck[1]).toContain(
        "Its 2 turns before this one also went quiet and were interrupted. Besides another interrupt, you can cancel it and start the work again, or tell the captain.",
      );
      expect(stuck[1]).not.toContain("You can steer");
      expect(stuck[1]).toContain(
        `1 message sent since ${new Date(third).toISOString()} is queued for its next turn.`,
      );
      expect(
        ops.slice(opsAtRepair).filter((line) => line.includes("is still queued for its next turn")),
      ).toHaveLength(1);

      // The cancel leaves a Crewmate tab line undelivered, and the builder's repairs without a verdict.
      await supervisor.steer.steerFromCrewmateTab(reviewId, "Please answer.");
      await supervisor.sessions.interruptCrewmate(reviewId, "cancel");
      reviewer.emit({ type: "turn_end", taskId: reviewId });
      reviewer.finishPrompt();
      await tick();
      expect(tasks.get(reviewId)?.status).toBe("dropped");
      expect(
        tasks
          .timeline(reviewId)
          .some((event) =>
            event.text.startsWith("guidance never delivered - the task cancelled first"),
          ),
      ).toBe(true);
      expect(supervisor.facts.crewStatus(builderId)[0]?.review).toBe(
        "review: findings at 0123456; fedcba9 has no verdict",
      );
      // The Crewmate tab's read of the conversation: every prompt the session took, as Pi writes it.
      const entries = reviewer.promptCalls.map((text, index) => ({
        type: "message",
        id: `u${index}`,
        parentId: index > 0 ? `u${index - 1}` : null,
        timestamp: new Date(promptAt[index] ?? 0).toISOString(),
        message: { role: "user", content: [{ type: "text", text }] },
      }));
      const timeline = tasks.timeline(reviewId);
      const line = (closed: boolean, words: string) =>
        transcriptLines(
          [
            {
              file: "review.jsonl",
              entries: [{ type: "session", id: "review-session" }, ...entries],
            },
          ],
          repo.dir,
          timeline.filter((event) => event.kind === "steered"),
          timeline.filter(
            (event) => event.kind === "interrupted" && event.data?.effect === "aborted-turn",
          ),
          closed,
        ).find((sent) => sent.kind === "sent" && sent.text.includes(words));
      expect(line(false, "Please answer.")).toMatchObject({ queued: true });
      expect(line(false, "Please answer.")).not.toHaveProperty("undelivered");
      expect(line(true, "Please answer.")).toMatchObject({ queued: true, undelivered: true });
      expect(line(true, "Are you still there?")).toMatchObject({ queued: false });
      expect(line(true, "Are you still there?")).not.toHaveProperty("undelivered");
    } finally {
      repo.dispose();
    }
  });
});
