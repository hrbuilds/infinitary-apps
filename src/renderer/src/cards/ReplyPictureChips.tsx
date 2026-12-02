import { fileSizeWords } from "@shared/attachments";
import * as m from "@shared/i18n/messages.generated";
import { IconButton, type ImageAttachment } from "../design";

/**
 * The pictures waiting in a reply's field, one chip each with its thumbnail, name and size and a
 * control that takes it out: a card's reply and the Crewmate tab's box draw the same row.
 */
export function ReplyPictureChips({
  images,
  sending,
  onRemove,
  inRow = false,
}: {
  images: readonly ImageAttachment[];
  /** Drawn inside a row that already holds file chips, so pictures and files share one line. */
  inRow?: boolean;
  /** While the line leaves, nothing comes out of it. */
  sending: boolean;
  onRemove: (id: string) => void;
}) {
  if (images.length === 0) return null;
  const chips = images.map((image) => (
    <div
      key={image.id}
      data-card-reply-picture=""
      style={{
        display: "flex",
        flex: "0 0 auto",
        alignItems: "center",
        gap: "var(--space-1)",
        padding: "var(--space-1)",
        borderRadius: "var(--radius-s)",
        background: "var(--bg-2)",
        border: "1px solid var(--line-1)",
        // Beside file chips, at their size: the row's own text size would draw this chip taller.
        ...(inRow ? { fontSize: "var(--text-xs)" } : {}),
      }}
    >
      <img
        src={image.preview}
        alt=""
        style={{
          width: "var(--space-6)",
          height: "var(--space-6)",
          objectFit: "cover",
          borderRadius: "var(--radius-xs)",
        }}
      />
      {image.name && (
        <span style={{ display: "flex", flexDirection: "column", minWidth: 0 }}>
          <span
            style={{
              maxWidth: "calc(2 * var(--space-9))",
              overflow: "hidden",
              textOverflow: "ellipsis",
              whiteSpace: "nowrap",
              color: "var(--fg-1)",
            }}
          >
            {image.name}
          </span>
          <span style={{ color: "var(--fg-3)", whiteSpace: "nowrap" }}>
            {fileSizeWords(Math.floor((image.data.length * 3) / 4))}
          </span>
        </span>
      )}
      <IconButton
        label={
          image.name ? m.cardThreadRemoveNamed({ name: image.name }) : m.cardThreadRemovePicture()
        }
        size={20}
        disabled={sending}
        onClick={() => onRemove(image.id)}
      >
        ×
      </IconButton>
    </div>
  ));
  if (inRow) return <>{chips}</>;
  return <div style={{ display: "flex", gap: "var(--space-2)", overflowX: "auto" }}>{chips}</div>;
}
