import { TURN_IMAGE_MAX_BYTES, TURN_IMAGES_MAX } from "@shared/cards";
import { PASTE_FILE_MAX_BYTES, PASTE_FILES_MAX } from "@shared/composer";
import { describe, expect, it } from "vitest";
import { CREWMATE_TAB_FILES, crewmateFilesUnheard, crewmateLineTooLong } from "./crewmateTabFiles";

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

// INF-8057's review of INF-7874 part 2: a line within each picture and file cap can still be
// longer than one frame of the link once encoded, which would close the link and lose the line.
describe("a Crewmate tab line from a view, against the link's frame", () => {
  const picture = (name: string) => ({
    mimeType: "image/png",
    data: Buffer.alloc(TURN_IMAGE_MAX_BYTES, 7).toString("base64"),
    name,
  });
  // A sparse sheet saved as tab-separated text: every tab and line end doubles once encoded.
  const sheet = (name: string) => ({
    name,
    text: "\t\t\t\t\t\t\t\t\t\n".repeat(PASTE_FILE_MAX_BYTES / 10),
  });

  it("refuses the largest pictures and files one line takes together", () => {
    const pictures = Array.from({ length: TURN_IMAGES_MAX }, (_, at) => picture(`shot-${at}.png`));
    const files = Array.from({ length: PASTE_FILES_MAX }, (_, at) => sheet(`q${at + 1}.tsv`));
    expect(crewmateLineTooLong("inf:task:steer", steer("", { images: pictures, files }))).toBe(
      true,
    );
  });

  it("lets a line of full-size pictures alone go", () => {
    const pictures = Array.from({ length: TURN_IMAGES_MAX }, (_, at) => picture(`shot-${at}.png`));
    expect(crewmateLineTooLong("inf:task:steer", steer("Match these", { images: pictures }))).toBe(
      false,
    );
  });
});
