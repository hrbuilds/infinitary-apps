import { join } from "node:path";
import { openDatabase } from "../../../src/core/storage/db";
import { seedTask } from "../../../src/core/tasks/seedTask";
import { TaskService } from "../../../src/core/tasks/taskService";
import { seedCrewTranscript } from "../../e2e/transcriptFixtures";
import { CREWMATE_FILES_TASK } from "../../fixtures/crewmateTabFiles";
import type { HomeRead } from "../browserFreshHome";

const TASK_ID = CREWMATE_FILES_TASK;
const SESSION = "5b0d8c2e-1f3a-4c6b-9e7d-2a4f6c8e0b1d";

/** The task's record and its crewmate's transcript, which the Crewmate tab reads when it opens. */
export const asked: HomeRead[] = [
  ["inf:tasks:detail", [TASK_ID]],
  ["inf:tasks:crewmate", [TASK_ID]],
  ["inf:tasks:crewmate:live", [TASK_ID]],
];

/** One idle task whose crewmate has a session, so its Crewmate tab takes a line. */
export default function seed(userDataDir: string): void {
  const db = openDatabase(userDataDir);
  try {
    const tasks = new TaskService({ db, strict: true });
    seedTask(tasks, {
      id: TASK_ID,
      title: "Add a Theme toggle to Settings",
      status: "idle",
      worktreeDir: join(userDataDir, "crew", TASK_ID),
      sessionFile: `${SESSION}.jsonl`,
    });
  } finally {
    db.close();
  }
  const at = (minutes: number) => new Date(Date.UTC(2026, 10, 30, 17, minutes)).toISOString();
  seedCrewTranscript(userDataDir, TASK_ID, `${SESSION}.jsonl`, [
    {
      type: "user",
      sessionId: SESSION,
      isSidechain: false,
      uuid: "u0",
      timestamp: at(1),
      message: {
        role: "user",
        content:
          "Goal: add a Theme toggle to Settings, Appearance, so a person can switch Light and Dark.",
      },
    },
    {
      type: "assistant",
      sessionId: SESSION,
      isSidechain: false,
      uuid: "u1",
      timestamp: at(2),
      message: {
        id: "m1",
        role: "assistant",
        content: [
          {
            type: "text",
            text: "The toggle is in. Tell me if the Settings page needs anything else.",
          },
        ],
      },
    },
  ]);
}
