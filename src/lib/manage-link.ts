import { createSignedToken, readSignedToken } from "./crypto";
import { sessionSecret, siteUrl } from "./env";

/** How long the "Manage your subscription" button in an email keeps signing people in. */
const MANAGE_LINK_SECONDS = 60 * 60 * 24 * 21;

/**
 * A sign-in link for subscriber emails, so people can change their subscription without
 * requesting a separate one-time link. Reusable until it expires; the page behind it still
 * needs a button press, so email link scanners can't sign anyone in.
 */
export async function manageUrl(email: string): Promise<string> {
  const t = await createSignedToken({ email: email.toLowerCase(), typ: "manage" }, sessionSecret(), MANAGE_LINK_SECONDS);
  return `${siteUrl()}/account/manage?t=${encodeURIComponent(t)}`;
}

export async function readManageToken(t: string | null | undefined): Promise<string | null> {
  const p = await readSignedToken<{ email: string; typ: string }>(t, sessionSecret());
  return p && p.typ === "manage" && typeof p.email === "string" ? p.email : null;
}

/** Wording and button used in every subscriber email. */
export const MANAGE_BUTTON_LABEL = "Review or change your subscription";
export const MANAGE_BLURB =
  "Want it more often or less often, a different date, or to skip, pause, or cancel? Tap below to review and change your subscription.";
