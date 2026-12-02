import { z } from "zod";

/** The most pictures one prompt or steer carries to a computer that runs work. */
export const SESSION_IMAGES_MAX = 16;

/**
 * Room one prompt or steer's frame on the work link keeps beside the lane rows chosen for it: the
 * invoke envelope, the order's own fields and a steer's opening line. The rows' words and base64
 * pictures go up to the connection's frame (`CONNECTION_MAX_FRAME_BYTES`) less this; the rest go in
 * the next prompt or steer. A prompt's own context is measured as it is sent, not reserved here
 * (`ModelSession.promptOverflow`).
 */
export const SESSION_ORDER_ROOM = 8 * 1024;

/**
 * A session on a computer that runs work read an input. `entry` names the record entry that holds
 * it and `order` the order id the home gave the prompt or steer, so the read goes to that send and
 * never another with the same words; a home before them reads neither.
 */
export const inputReadEventSchema = z.object({
  type: z.literal("input_read"),
  textSha256: z.string(),
  entry: z.string().optional(),
  order: z.string().optional(),
});
