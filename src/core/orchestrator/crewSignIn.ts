import { type CutOff, isAuthFailureMessage } from "@shared/authFailure";
import { isCustomApiProvider } from "@shared/customApi";
import { PROVIDER_CATALOG } from "@shared/providers";
import type { ControlProfile } from "../session/session";

/**
 * Whether a failed turn needs the captain's sign-in. A backend that reports
 * typed failures is read by its class alone - a failure without one is never
 * a sign-in, whatever its words say (a session that exits is a session
 * failure); a prose backend goes through the one prose classifier.
 */
export function isSignInFailure(
  profile: ControlProfile | undefined,
  error: string,
  cutOff?: CutOff,
): boolean {
  if (cutOff) return cutOff.class === "signed_out";
  if (profile?.failureSignals === "typed") return false;
  return isAuthFailureMessage(error);
}

/**
 * The provider a sign-in card names: the session's own while it knows one
 * the app offers, else the one the task's record keeps (`provider/id`). A Pi
 * session whose custom connection has no runtime no longer knows its
 * provider (it reads "unknown").
 */
export function signInProvider(
  session: string | undefined,
  recorded: string | null | undefined,
): string | undefined {
  const known = (provider: string | undefined) =>
    provider &&
    (isCustomApiProvider(provider) || PROVIDER_CATALOG.some((entry) => entry.id === provider))
      ? provider
      : undefined;
  return known(session) ?? known(recorded?.split("/")[0]);
}
