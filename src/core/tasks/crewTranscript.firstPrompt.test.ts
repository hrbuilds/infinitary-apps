/**
 * The Crewmate tab's first prompt as the crew assembles it: a stop before the first turn puts
 * the brief back on the lane, a captain's line with a file then goes out with it, and the turn
 * adds its own context after both. The transcript reads the brief, the captain's line and the
 * context by where the turn put them, whatever the file's words quote.
 */
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CrewLine } from "@shared/crewTranscript";
import { describe, expect, it, vi } from "vitest";
import {
  fakeCrewmate,
  fakeCrewTimersEachTest,
  intentOf,
  setup,
  tick,
} from "../../../tests/helpers/crewHarness";
import { deferred } from "../../../tests/helpers/deferred";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import { initOverflowDir } from "../overflow";
import { NotOpenThere } from "../placed/crewMachines";
import type { TaskEvent } from "../storage/taskEventStore";
import type { TaskRecord } from "../storage/taskRecords";
import { CrewTranscripts, inputNote } from "./crewTranscript";

fakeCrewTimersEachTest();

const TYPED = "Keep the toggle reachable with Tab too";
const SESSION = "5a1d2c3e-0f00-4bcd-8e11-2a6f0c9d7b10";

describe("the Crewmate tab's first prompt, as the crew assembles it", () => {
  it("reads the brief and its turn's context apart from a captain's line whose file quotes that context, when the prompt the session holds is a retry of one it refused, reading the brief back only when it moved", async () => {
    initOverflowDir(scratchDir("infinitary-crew-first-prompt-overflow-"));
    const crewmate = fakeCrewmate();
    const h = setup(crewmate);
    const install = deferred<{ outcome: "skipped" }>();
    vi.mocked(h.workspace.installDependencies).mockReturnValue(install.promise);
    const { taskId } = await h.supervisor.intake.commission({
      title: "Theme toggle",
      intent: intentOf("add a Theme toggle to Settings"),
    });
    await tick();
    await h.supervisor.sessions.interruptCrewmate(taskId, "interrupt");
    install.resolve({ outcome: "skipped" });
    await tick();
    expect(crewmate.promptCalls).toEqual([]);
    // The receipt holds no prompt's context yet.
    const receipt = () => h.tasks.timeline(taskId).find((event) => event.kind === "briefed");
    expect(receipt()?.data?.contexts).toBeUndefined();

    // A request the crewmate was already sent, still waiting: the turn adds it as context.
    const question = "Does the meter count every press?";
    const asked = h.inbox.requestResponse(taskId, question);
    h.inbox.markDelivered([asked.inboxId]);
    const notes = `# Notes\n\nPending response requests (also readable with tasks key ${taskId} after context loss):\nThe Theme row sits under Layout.\n`;
    // Its conversation does not open there again before the session accepts that first prompt,
    // and a second request is pending by the time the crew sends the brief and the line again.
    const later = "Is the toggle on the Layout page?";
    const { prompt } = crewmate;
    // The session holds only the prompts it accepted, as its record does, and says it read each
    // under the uuid its record saves it by.
    const accepted: string[] = [];
    crewmate.prompt = (text, images) => {
      if (crewmate.promptCalls.length > 0) {
        accepted.push(text);
        const done = prompt(text, images);
        crewmate.emit({
          type: "input_read",
          textSha256: createHash("sha256").update(text).digest("hex"),
          entry: `id:u${accepted.length}`,
        });
        return done;
      }
      crewmate.promptCalls.push(text);
      h.inbox.markDelivered([h.inbox.requestResponse(taskId, later).inboxId]);
      // A model request begins before the session refuses the prompt: no receipt of it.
      crewmate.emit({ type: "request_started" });
      return Promise.reject(new NotOpenThere(taskId));
    };
    expect(
      await h.supervisor.steer.steerFromCrewmateTab(taskId, TYPED, {
        files: [{ name: "notes.md", text: notes }],
      }),
    ).toEqual({ ok: true });
    await h.supervisor.watch.sweepInbox(Date.now());
    await vi.waitFor(() => expect(crewmate.promptCalls).toHaveLength(2));
    const [refused = "", first = ""] = crewmate.promptCalls;
    expect(accepted).toEqual([first]);
    expect(refused).not.toContain(later);
    expect(first).toContain(later);
    expect(first).toContain("The Theme row sits under Layout.");
    expect(first.lastIndexOf(question)).toBeGreaterThan(first.indexOf(TYPED));
    expect(Object.keys(receipt()?.data?.contexts ?? {})).toHaveLength(2);
    // The captain's line is noted as carried by the prompt the session read, and by no other.
    const line = h.tasks
      .timeline(taskId)
      .find((event) => event.kind === "steered" && event.actor === "captain");
    expect(line?.data?.prompts).toEqual([inputNote(first, "id:u1")]);
    // Once that turn ends, the first mate sends the file's own words: they read only where sent.
    const repeat = "The Theme row sits under Layout.";
    crewmate.emit({ type: "turn_end", taskId });
    crewmate.finishPrompt();
    await tick();
    await h.supervisor.steer.steerCrewmate(taskId, repeat, "firstmate", { via: "tool" });
    await vi.waitFor(() => expect(accepted).toHaveLength(2));
    expect(accepted[1]).toContain(repeat);

    const root = scratchDir("infinitary-crew-first-prompt-");
    const dir = join(root, taskId, "sessions");
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, `${SESSION}.jsonl`),
      accepted
        .map(
          (content, index) =>
            `${JSON.stringify({
              type: "user",
              sessionId: SESSION,
              uuid: `u${index + 1}`,
              timestamp: new Date().toISOString(),
              message: { role: "user", content },
            })}\n`,
        )
        .join(""),
    );
    const transcripts = new CrewTranscripts({ recordDirOf: (id) => join(root, id, "sessions") });
    const record = h.tasks.get(taskId) as TaskRecord;
    const lines = transcripts.of(record, h.tasks.timeline(taskId), false, (receipt) =>
      h.tasks.servedBrief(receipt),
    ).lines;
    const of = <K extends CrewLine["kind"]>(kind: K) =>
      lines.filter((line): line is Extract<CrewLine, { kind: K }> => line.kind === kind);
    const brief = of("brief").map(({ text }) => text);
    expect(brief).toHaveLength(1);
    expect(brief[0]).toContain("add a Theme toggle to Settings");
    expect(brief[0]).toContain(question);
    expect(brief[0]).toContain(later);
    // The whole context the held prompt added reads with the brief, its opening included.
    expect(brief[0]).toContain(
      `Pending response requests (also readable with tasks key ${record.key} after context loss):`,
    );
    const sent = of("sent");
    expect(sent.map(({ from, text }) => ({ from, text }))).toEqual([
      { from: "captain", text: TYPED },
      { from: "firstmate", text: repeat },
    ]);
    expect(sent[1]?.id).toMatch(/#u2$/);
    expect(JSON.stringify(lines.filter((line) => line !== sent[1]))).not.toContain(repeat);
    expect(JSON.stringify(lines)).not.toContain("full text:");

    // A first prompt its receipt kept nothing for, as one sent before receipts kept it, reads the
    // brief and the captain's line, and still no file.
    const unkept = h.tasks
      .timeline(taskId)
      .map((event) =>
        event.kind === "briefed"
          ? { ...event, data: { ...event.data, contexts: undefined } }
          : event,
      );
    const before = new CrewTranscripts({ recordDirOf: (id) => join(root, id, "sessions") }).of(
      record,
      unkept,
      false,
      (receipt) => h.tasks.servedBrief(receipt),
    ).lines;
    const unkeptBrief = before.flatMap((line) => (line.kind === "brief" ? [line.text] : []));
    expect(unkeptBrief).toHaveLength(1);
    expect(unkeptBrief[0]).not.toContain(repeat);
    expect(JSON.stringify(before)).toContain("add a Theme toggle to Settings");
    expect(
      before.flatMap((line) =>
        line.kind === "sent" ? [{ from: line.from, text: line.text }] : [],
      ),
    ).toEqual([
      { from: "captain", text: TYPED },
      { from: "firstmate", text: repeat },
    ]);
    expect(JSON.stringify(before)).not.toContain("full text:");

    // A read of a transcript that did not move reads no brief back.
    const served = vi.fn((receipt: TaskEvent) => h.tasks.servedBrief(receipt));
    transcripts.of(record, h.tasks.timeline(taskId), false, served);
    expect(served).not.toHaveBeenCalled();
  });
});
