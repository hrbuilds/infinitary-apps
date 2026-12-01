import { pathInsertion } from "@shared/attachments";
import { offerDroppedFolder } from "../app/projectFolder";
import { useShellStore } from "../app/store";
import { typePathsInto } from "../design/core/ComposerField";
import { isView } from "../devices/viewWords";
import { type FileDestination, MAIN_FILES_KEY } from "./intake";

/**
 * The three kinds of input a file can be given to, bound to the store at the
 * moment a result lands - never to whatever input is on screen then.
 */

/**
 * Every input's words go to the Firstmate this app shows: on an app
 * controlling another Mac, a path on this Mac would mean nothing there.
 */
const takesPaths = () => !isView(useShellStore.getState().thisMac);

/** The main input: Firstmate's. Refused while it is held (`mainInputHeld`). */
export function mainDestination(
  field: () => HTMLTextAreaElement | null,
  gated: () => boolean,
): FileDestination {
  const store = () => useShellStore.getState();
  return {
    key: MAIN_FILES_KEY,
    accepts: () => !gated(),
    takesPaths,
    applyImages: (items) => store().attachImages(items),
    applyText: (text, name) => store().attachPastedText(text, name),
    notice: (notice) => store().showComposerNotice(notice),
    insertPaths: (paths) => {
      if (typePathsInto(field(), paths)) return;
      const draft = store().inputText;
      store().setInputText(draft + pathInsertion(draft, draft.length, draft.length, paths));
    },
    addFolder: (path) =>
      void offerDroppedFolder(path).then((notice) => {
        if (notice) store().showComposerNotice(notice);
      }),
  };
}

/** One card's reply: its recorded author's. Refuses once the card is gone or its reply is leaving. */
export function replyDestination(
  cardId: string,
  field: () => HTMLTextAreaElement | null,
): FileDestination {
  const store = () => useShellStore.getState();
  return {
    key: cardId,
    accepts: () =>
      store().cards.some((card) => card.id === cardId) && !store().sendingReplies[cardId],
    takesPaths,
    applyImages: (items) => store().attachReplyImages(cardId, items),
    applyText: (text, name) => store().attachReplyPaste(cardId, text, name),
    notice: (notice) => store().showReplyNotice(cardId, notice),
    insertPaths: (paths) => {
      if (typePathsInto(field(), paths)) return;
      const draft = store().replyDrafts[cardId] ?? "";
      store().setReplyDraft(
        cardId,
        draft + pathInsertion(draft, draft.length, draft.length, paths),
      );
    },
  };
}

/**
 * A task's Crewmate tab box: its crewmate's. Its pictures and files wait where the notes on the
 * task's running page wait (`key`, the page's own queue), so the box's chosen pictures and the
 * pictures those notes mark share one message's pictures. Refuses while its line is leaving.
 */
export function crewmateDestination(
  key: string,
  field: () => HTMLTextAreaElement | null,
  draft: { read: () => string; write: (text: string) => void },
): FileDestination {
  const store = () => useShellStore.getState();
  return {
    key,
    accepts: () => !store().sendingReplies[key],
    takesPaths,
    applyImages: (items) => store().attachReplyImages(key, items),
    applyText: (text, name) => store().attachReplyPaste(key, text, name),
    notice: (notice) => store().showReplyNotice(key, notice),
    insertPaths: (paths) => {
      if (typePathsInto(field(), paths)) return;
      const now = draft.read();
      draft.write(now + pathInsertion(now, now.length, now.length, paths));
    },
  };
}
