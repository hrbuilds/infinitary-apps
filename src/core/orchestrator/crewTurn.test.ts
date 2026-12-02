import { expect, it } from "vitest";
import { CrewTurn } from "./crewTurn";

// The session audit requires resending the unread prompt, not a steer the model consumed.
it("keeps prompt rows separate from steers carried in the same turn", () => {
  const turn = new CrewTurn("idle");
  turn.begin([28]);
  turn.carrySteer([29], "Check the navigation too.");
  expect(turn.promptRows()).toEqual([28]);
  expect(turn.takeUnheard([])).toEqual([]);
  expect(turn.takeRows()).toEqual([28, 29]);
});

// A prompt that sheds rows to fit one work frame never sent them; an unread prompt hands back only
// the rows it carried, or a shed row a later steer delivered would be read twice.
it("drops shed rows from the unread prompt's rows", () => {
  const turn = new CrewTurn("idle");
  turn.begin([28, 29, 30]);
  turn.leave([30]);
  expect(turn.promptRows()).toEqual([28, 29]);
  expect(turn.takeRows()).toEqual([28, 29]);
});
