import type { ChosenFile } from "@shared/attachments";
import { TURN_IMAGES_MAX } from "@shared/cards";
import { COMPOSER_NOTICE_WORDS } from "@shared/composer";
import { CREWMATE_WORDS } from "@shared/crewTranscript";
import * as m from "@shared/i18n/messages.generated";
import { expect, test } from "vitest";
import { page, userEvent } from "vitest/browser";
import { CREWMATE_FILES_TASK as TASK_ID } from "../fixtures/crewmateTabFiles";
import { fakeBridge } from "./bridge";
import { seededHome, subscribed } from "./freshHome";
import { stageAtRest } from "./stack";
import { openSize, openWindow } from "./window";

/**
 * INF-7874's approved plan, part 2: the Crewmate tab's box takes chosen pictures and files the
 * way a card's reply does, and sends a line of pictures or files with no words. What the window
 * sends is read where the core would get it, `inf:task:steer`.
 */

/** A real PNG: a small window drawn on a canvas, as a screenshot the captain would hand over. */
async function screenshotPng(): Promise<Uint8Array<ArrayBuffer>> {
  const canvas = new OffscreenCanvas(320, 200);
  const draw = canvas.getContext("2d");
  if (!draw) throw new Error("No canvas to draw the picture on");
  draw.fillStyle = "#14161c";
  draw.fillRect(0, 0, 320, 200);
  draw.fillStyle = "#3b82f6";
  draw.fillRect(24, 24, 120, 28);
  draw.fillStyle = "#e5e7eb";
  draw.fillRect(24, 72, 272, 12);
  draw.fillRect(24, 96, 200, 12);
  return new Uint8Array(await (await canvas.convertToBlob({ type: "image/png" })).arrayBuffer());
}

const NOTES = [
  "# Settings, Appearance",
  "",
  "- The Theme row sits under Layout.",
  "- Light and Dark switch at once; nothing restarts.",
  "",
].join("\n");

const base64Of = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));

test("chosen pictures and files wait in the Crewmate tab's box and leave as a line with no words; a refused line keeps them", async () => {
  const bridge = fakeBridge(subscribed(await seededHome()));
  const png = await screenshotPng();
  let chosen: ChosenFile[] = [
    { kind: "image", name: "settings-dark.png", mimeType: "image/png", data: png },
    { kind: "text", name: "notes.md", data: new TextEncoder().encode(NOTES) },
  ];
  bridge.answer("inf:files:choose", () => chosen);
  let answer: { ok: true } | { ok: false; text: string } = { ok: true };
  bridge.answer("inf:task:steer", () => answer);
  await openSize();
  await openWindow(bridge);
  const { useShellStore } = await import("../../src/renderer/src/app/store");
  useShellStore.getState().openCrewmateView(TASK_ID);
  const field = page.getByRole("textbox", { name: CREWMATE_WORDS.field });
  await expect.element(field).toBeVisible();
  await stageAtRest();
  const box = () => document.querySelector<HTMLElement>("[data-task-crewmate] .fm-crew-box");
  const pictures = () => box()?.querySelectorAll("[data-card-reply-picture]").length ?? 0;
  const fileChips = () =>
    box()?.querySelectorAll("[data-crew-files] > :not([data-card-reply-picture])").length ?? 0;
  const addFiles = page.getByRole("button", { name: m.cardCrewmateAddFiles() });

  // A picture and a text file, chosen with Add files, wait as chips; Enter sends them alone.
  await userEvent.click(addFiles);
  await expect.poll(pictures).toBe(1);
  await expect.poll(fileChips).toBe(1);
  // The captain's ask on this change: pictures and files sit side by side, not stacked.
  const [picture, file] = [
    "[data-card-reply-picture]",
    "[data-crew-files] > :not([data-card-reply-picture])",
  ].map((chip) => box()?.querySelector(chip)?.getBoundingClientRect());
  expect(picture && file && picture.top < file.bottom && file.top < picture.bottom).toBe(true);
  await userEvent.click(field);
  await userEvent.keyboard("{Enter}");
  await expect.poll(() => bridge.requests("inf:task:steer").length).toBe(1);
  expect(bridge.requests("inf:task:steer")[0]).toEqual([
    TASK_ID,
    "",
    {
      images: [{ mimeType: "image/png", data: base64Of(png), name: "settings-dark.png" }],
      files: [{ name: "notes.md", text: NOTES }],
    },
  ]);
  await expect.poll(pictures).toBe(0);
  await expect.poll(fileChips).toBe(0);

  // A line the core refuses keeps its words and its picture, and says why under the box.
  answer = { ok: false, text: "This task's crewmate has not started yet." };
  chosen = [{ kind: "image", name: "settings-dark.png", mimeType: "image/png", data: png }];
  await userEvent.click(addFiles);
  await expect.poll(pictures).toBe(1);
  await userEvent.fill(field, "Match this picture");
  await userEvent.keyboard("{Enter}");
  await expect.poll(() => bridge.requests("inf:task:steer").length).toBe(2);
  expect(bridge.requests("inf:task:steer")[1]?.[1]).toBe("Match this picture");
  await expect
    .element(page.getByRole("alert"))
    .toHaveTextContent("This task's crewmate has not started yet.");
  expect(pictures()).toBe(1);
  await expect.element(field).toHaveValue("Match this picture");

  // Past one message's pictures the box takes no more, and says so.
  chosen = Array.from({ length: TURN_IMAGES_MAX }, (_, index) => ({
    kind: "image" as const,
    name: `step-${index + 1}.png`,
    mimeType: "image/png" as const,
    data: png,
  }));
  await userEvent.click(addFiles);
  await expect.poll(pictures).toBe(TURN_IMAGES_MAX);
  await expect.element(page.getByText(COMPOSER_NOTICE_WORDS["pictures-max"])).toBeVisible();
});
