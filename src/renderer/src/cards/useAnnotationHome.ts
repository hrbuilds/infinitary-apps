import { homeTakesChoiceAttachments } from "@shared/choiceCarried";
import { hasSince16 } from "@shared/contractFeatures";
import { useEffect, useState } from "react";
import { useShellStore } from "../app/store";

/** Notes need their home's additive reply field; do not silently drop them on an older home. */
export function useAnnotationHome(): boolean {
  const view = useShellStore((s) => s.thisMac?.role === "view");
  const [available, setAvailable] = useState(false);
  useEffect(() => {
    if (!view) return;
    let live = true;
    void window.infinitary.app
      .healthcheck()
      .then((home) => {
        // Major 16 folded typed notes in; a home on major 15 has them by their name.
        if (live) setAvailable(hasSince16(home.protocolVersion, home.changes, "card-annotations"));
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [view]);
  return !view || available;
}

/**
 * A note's place and a note on a running page need a home that reads them (`card-note-places.md`):
 * a view of an older home offers neither, since that home would drop the place and send the rest.
 */
export function usePlacesHome(): boolean {
  const view = useShellStore((s) => s.thisMac?.role === "view");
  const [available, setAvailable] = useState(false);
  useEffect(() => {
    if (!view) return;
    let live = true;
    void window.infinitary.app
      .healthcheck()
      .then((home) => {
        if (live) setAvailable(home.changes?.includes("card-note-places") ?? false);
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [view]);
  return !view || available;
}

/**
 * A button's press carries the field's pictures, files and notes only to a home that reads them
 * (`choice-attachments.md`); against an older home the buttons wait until they went as a reply.
 */
export function useChoiceAttachmentsHome(): boolean {
  const view = useShellStore((s) => s.thisMac?.role === "view");
  const [changes, setChanges] = useState<readonly string[] | null>(null);
  useEffect(() => {
    if (!view) return;
    let live = true;
    void window.infinitary.app
      .healthcheck()
      .then((home) => {
        if (live) setChanges(home.changes ?? []);
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [view]);
  return homeTakesChoiceAttachments(view, changes);
}

/**
 * The Crewmate tab's box takes pictures and files only where its home reads them
 * (`crewmate-tab-files.md`): an older home would drop the files and refuse a line of pictures alone.
 */
export function useCrewmateFilesHome(): boolean {
  const view = useShellStore((s) => s.thisMac?.role === "view");
  // Read again each time the link to the home comes back: it may be another version now.
  const linkBack = useShellStore((s) => s.thisMac?.linkBack ?? 0);
  const [available, setAvailable] = useState(false);
  // biome-ignore lint/correctness/useExhaustiveDependencies: linkBack is the trigger to read again, not a value read.
  useEffect(() => {
    if (!view) return;
    let live = true;
    void window.infinitary.app
      .healthcheck()
      .then((home) => {
        if (live) setAvailable(home.changes?.includes("crewmate-tab-files") ?? false);
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [view, linkBack]);
  return !view || available;
}
