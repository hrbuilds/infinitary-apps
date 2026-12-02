import { invokeArgs } from "@shared/connection";

/**
 * An order longer than one frame of the link (`CONNECTION_MAX_FRAME_BYTES`) was refused before it
 * was sent: the computer would cut the link on it, losing every order on it. `channel` is the
 * order's channel in the app's own spelling, and `room` the bytes its frame's request id and the
 * link's spelling of that channel added past the frame `orderFrameBytes` gives it under
 * `FIRST_REQUEST_ID` in the own spelling, so a sender can weigh the same order on that link again.
 */
export class OrderTooLongError extends Error {
  readonly bytes: number;
  readonly channel?: string;
  readonly room: number;
  constructor(bytes: number, frame?: { channel: string; id: number; spelled: string }) {
    // i18n-exempt: an internal refusal its sender catches; no person reads it.
    super(
      `An order of ${bytes} bytes is longer than any frame the connection takes; it was not sent.`,
    );
    this.name = "OrderTooLongError";
    this.bytes = bytes;
    this.channel = frame?.channel;
    this.room = frame
      ? Buffer.byteLength(JSON.stringify(frame.id)) -
        Buffer.byteLength(JSON.stringify(FIRST_REQUEST_ID)) +
        Buffer.byteLength(JSON.stringify(frame.spelled)) -
        Buffer.byteLength(JSON.stringify(frame.channel))
      : 0;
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

/** The first request id `Connection.ask` gives, and so the shortest. */
export const FIRST_REQUEST_ID = 1;
