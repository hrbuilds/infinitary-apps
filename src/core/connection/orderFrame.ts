import { channelIn, SPELLINGS } from "@shared/codeNames";
import { invokeArgs } from "@shared/connection";

/**
 * An order longer than one frame of the link (`CONNECTION_MAX_FRAME_BYTES`) was refused before it
 * was sent: the computer would cut the link on it, losing every order on it.
 */
export class OrderTooLongError extends Error {
  readonly bytes: number;
  constructor(bytes: number) {
    // i18n-exempt: an internal refusal its sender catches; no person reads it.
    super(
      `An order of ${bytes} bytes is longer than any frame the connection takes; it was not sent.`,
    );
    this.name = "OrderTooLongError";
    this.bytes = bytes;
  }
}

/**
 * The bytes an order takes on the link as `Connection.ask` frames it under request id `id`, at its
 * longest unless given. The id is the connection's next count when the order goes, unknown before.
 */
export function orderFrameBytes(
  channel: string,
  args: unknown,
  id: number = Number.MAX_SAFE_INTEGER,
): number {
  return Buffer.byteLength(
    JSON.stringify({ t: "invoke", id, channel, args: invokeArgs(args) }),
    "utf8",
  );
}

/**
 * `channel` in the shortest spelling a link may negotiate for it (`SPELLINGS`), so an order framed
 * in it under `FIRST_REQUEST_ID` is no longer on any link.
 */
export function shortestChannel(channel: string): string {
  return SPELLINGS.map((spelling) => channelIn(channel, spelling)).reduce((shortest, each) =>
    Buffer.byteLength(each) < Buffer.byteLength(shortest) ? each : shortest,
  );
}

/**
 * The bytes a link's framing adds to an order on `channel` past the frame `orderFrameBytes` gives
 * it under `FIRST_REQUEST_ID` in its shortest spelling (`shortestChannel`): its next request id `id`
 * and its spelling of the channel, `spelled` (`HomeConnection.framing`).
 */
export function frameRoom(channel: string, framing: { id: number; spelled: string }): number {
  return (
    Buffer.byteLength(JSON.stringify(framing.id)) -
    Buffer.byteLength(JSON.stringify(FIRST_REQUEST_ID)) +
    Buffer.byteLength(JSON.stringify(framing.spelled)) -
    Buffer.byteLength(JSON.stringify(shortestChannel(channel)))
  );
}

/** The first request id `Connection.ask` gives, and so the shortest. */
export const FIRST_REQUEST_ID = 1;
