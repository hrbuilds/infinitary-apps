import { describe, expect, it } from "vitest";
import { CREWMATE_TAB_FILES, crewmateFilesUnheard } from "./crewmateTabFiles";

/**
 * Intent: INF-8057's review of INF-7874 part 2 - a view refuses a Crewmate tab line its home
 * would lose (files dropped, a line of pictures alone refused), so the box keeps it, and lets
 * every line an older home reads as before go.
 */
const PICTURE = { mimeType: "image/png", data: "iVBORw0KGgo=", name: "settings-dark.png" };
const FILE = { name: "notes.md", text: "# Settings\n" };
const NOTE = { kind: "text", text: "This row" };
const steer = (words: string, more?: object) => ["task-1", words, more];

describe("a Crewmate tab line from a view, against its home", () => {
  it("refuses files, and pictures with nothing else, for a home without the change", () => {
    expect(crewmateFilesUnheard("inf:task:steer", steer("Match this", { files: [FILE] }), [])).toBe(
      true,
    );
    expect(crewmateFilesUnheard("inf:task:steer", steer("  ", { images: [PICTURE] }), [])).toBe(
      true,
    );
  });

  it("lets an older home's lines go: words, words with pictures, and notes with pictures", () => {
    expect(crewmateFilesUnheard("inf:task:steer", steer("Match this"), [])).toBe(false);
    expect(
      crewmateFilesUnheard("inf:task:steer", steer("Match this", { images: [PICTURE] }), []),
    ).toBe(false);
    expect(
      crewmateFilesUnheard("inf:task:steer", steer("", { notes: [NOTE], images: [PICTURE] }), []),
    ).toBe(false);
  });

  it("lets every line go to a home that lists the change", () => {
    expect(
      crewmateFilesUnheard("inf:task:steer", steer("", { images: [PICTURE], files: [FILE] }), [
        CREWMATE_TAB_FILES,
      ]),
    ).toBe(false);
  });
});
