"use server";

import { eq, inArray } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { db, schema } from "@/db/client";
import { requireOwner } from "@/lib/auth";
import { button, emailLayout, sendEmail } from "@/lib/email";
import { flash } from "@/lib/flash";
import { escapeHtml } from "@/lib/markdown";
import { formatBillingDay, nextBillingDay, rescheduleTime } from "@/lib/billing-day";
import { legacyInterval, listLegacySubscribers, restartUrl, type LegacySubscriber } from "@/lib/legacy-subscribers";
import { formatCents } from "@/lib/money";
import { INTERVALS, resolveSubscriptionDiscount, subscriberPrice } from "@/lib/pricing";
import { getSettings, saveSettings } from "@/lib/settings";
import { stripe } from "@/lib/stripe";
import { upsertSubscription } from "@/lib/stripe-sync";

const PAGE = "/admin/subscriptions";

export async function changeSubscription(formData: FormData) {
  await requireOwner();
  const id = String(formData.get("stripeId"));
  const action = String(formData.get("action"));
  try {
    if (action === "pause") await stripe().subscriptions.update(id, { pause_collection: { behavior: "void" } });
    else if (action === "resume") await stripe().subscriptions.update(id, { pause_collection: "" });
    else if (action === "cancel_end") await stripe().subscriptions.update(id, { cancel_at_period_end: true });
    else if (action === "keep") await stripe().subscriptions.update(id, { cancel_at_period_end: false });
    else if (action === "cancel_now") await stripe().subscriptions.cancel(id);
    else flash(PAGE, "error", "Unknown action.");
    await upsertSubscription(id);
  } catch (err) {
    flash(PAGE, "error", `Stripe error: ${err instanceof Error ? err.message : "unknown"}`);
  }
  revalidatePath(PAGE);
  const labels: Record<string, string> = {
    pause: "Paused. No renewals until you resume.",
    resume: "Resumed.",
    cancel_end: "Will cancel at the end of the current period.",
    keep: "Cancellation withdrawn.",
    cancel_now: "Cancelled.",
  };
  flash(PAGE, "ok", labels[action] ?? "Updated.");
}

/**
 * Moves a subscription's next order to a new date. Stripe has no "next charge date" field, so we
 * set a free period (trial_end) that ends on the chosen day with no proration: nothing is charged
 * or credited now, the next order goes through on that date, and the schedule repeats from there.
 */
export async function rescheduleSubscription(formData: FormData) {
  await requireOwner();
  const id = Number(formData.get("id"));
  const back = String(formData.get("returnTo") || PAGE);
  const page = back.startsWith("/admin/") ? back : PAGE;
  const notify = formData.get("notify") === "on";
  const sub = await db().query.subscriptions.findFirst({ where: eq(schema.subscriptions.id, id), with: { items: true, customer: true } });
  if (!sub) flash(page, "error", "Subscription not found.");
  if (!["active", "trialing"].includes(sub.status)) flash(page, "error", `Can't move a ${sub.status} subscription.`);
  if (sub.paused) flash(page, "error", "This subscription is paused. Resume it first, then pick the date.");

  const variantIds = sub.items.map((i) => i.variantId).filter((x): x is number => !!x);
  const variants = variantIds.length ? await db().query.variants.findMany({ where: inArray(schema.variants.id, variantIds), with: { product: true } }) : [];
  const coldBrew = variants.some((v) => v.product?.kind === "cold_brew");

  const picked = rescheduleTime(String(formData.get("date") ?? ""), coldBrew);
  if ("error" in picked) flash(page, "error", picked.error);

  let failed: string | null = null;
  try {
    await stripe().subscriptions.update(sub.stripeSubscriptionId, {
      trial_end: Math.floor(picked.at.getTime() / 1000),
      proration_behavior: "none",
    });
    await upsertSubscription(sub.stripeSubscriptionId);
  } catch (err) {
    failed = err instanceof Error ? err.message : "unknown";
  }
  if (failed) flash(page, "error", `Stripe error: ${failed}`);

  const when = formatBillingDay(picked.at);
  let note = "";
  if (notify && sub.customer?.email) {
    const settings = await getSettings();
    const first = sub.customer.firstName;
    const r = await sendEmail({
      to: sub.customer.email,
      replyTo: settings.supportEmail,
      subject: `Your next Experience Coffee order is now ${when}`,
      html: emailLayout({
        title: `${first ? `${escapeHtml(first)}, your` : "Your"} next order has moved`,
        preview: `New date: ${when}`,
        bodyHtml: `<p>Your subscription (${escapeHtml(sub.items.map((i) => `${i.quantity} × ${i.title}`).join(", "))}) will now go through on <strong>${escapeHtml(when)}</strong>. Your card is charged that morning, and your usual schedule continues from there.</p>
<p>Nothing is charged before then. Questions or want a different date? Just reply.</p>`,
      }),
    });
    note = r.ok ? " Customer emailed." : ` Email not sent: ${r.error}.`;
  }
  revalidatePath(page);
  revalidatePath(PAGE);
  flash(page, "ok", `Next order moved to ${when}.${note}`);
}

export async function syncAllSubscriptions() {
  await requireOwner();
  const all = await db().select({ id: schema.subscriptions.stripeSubscriptionId }).from(schema.subscriptions);
  let n = 0;
  for (const s of all) {
    try {
      await upsertSubscription(s.id);
      n++;
    } catch (err) {
      console.error("sync failed", s.id, err);
    }
  }
  revalidatePath(PAGE);
  flash(PAGE, "ok", `Refreshed ${n} subscription${n === 1 ? "" : "s"} from Stripe.`);
}

/** Former Shopify subscribers, inferred from imported order history. */
export async function getLegacySubscribers() {
  return listLegacySubscribers();
}

async function sendInvite(l: LegacySubscriber, supportEmail: string) {
  const settings = await getSettings();
  const interval = legacyInterval(l);
  const product = l.productId ? await db().query.products.findFirst({ where: eq(schema.products.id, l.productId), with: { variants: true } }) : null;
  const variant = product?.variants.find((v) => v.id === l.variantId);
  const price = product && variant ? subscriberPrice(variant.priceCents, resolveSubscriptionDiscount(product, settings.subscriptionDiscountPercent), variant.noSubscriptionDiscount) : null;
  const first = l.name?.split(" ")[0];
  const coldBrew = product?.kind === "cold_brew";
  const next = coldBrew ? formatBillingDay(nextBillingDay(new Date(Math.max(Date.now(), l.nextDue.getTime() - 12 * 3600_000)))) : formatBillingDay(l.nextDue);
  const url = await restartUrl(l.email);
  return sendEmail({
    to: l.email,
    replyTo: supportEmail,
    subject: "Please approve your Experience Coffee subscription",
    html: emailLayout({
      title: `${first ? `${escapeHtml(first)}, one` : "One"} quick tap to keep your coffee coming`,
      preview: "We've moved to our own website. Approve your subscription in one step.",
      bodyHtml: `<p>We've moved Experience Coffee off Shopify and onto our own website. Your subscription can't move by itself because your card stayed with Shopify, so we just need your OK.</p>
<p><strong>${escapeHtml(l.quantity > 1 ? `${l.quantity} × ` : "")}${escapeHtml(l.title)}</strong>, ${escapeHtml(INTERVALS[interval].short)}${price !== null ? `, ${formatCents(price)} each time (your subscriber price)` : ""}.</p>
${button("Approve my subscription", url)}
<p>Tap the button, confirm your card once on our secure Stripe checkout, and you're done. <strong>Nothing is charged today.</strong> Your next order goes through on <strong>${escapeHtml(next)}</strong>, right on your usual schedule${coldBrew ? " (cold brew is billed Wednesdays, brewed Thursday into Friday, and delivered Saturday)" : ""}.</p>
<p style="font-size:14px;color:#76614A;">We'll cancel your old Shopify subscription as soon as you approve, so you'll never be charged twice. You can skip, pause, or cancel any time from your account. Questions? Just reply.</p>`,
    }),
  });
}

export async function inviteLegacySubscriber(formData: FormData) {
  await requireOwner();
  const email = String(formData.get("email") ?? "").toLowerCase();
  const legacy = (await listLegacySubscribers()).find((l) => l.email === email);
  if (!legacy) flash(PAGE, "error", "That customer isn't in the Shopify subscriber list.");
  const settings = await getSettings();
  const r = await sendInvite(legacy, settings.supportEmail);
  if (!r.ok) flash(PAGE, "error", `Invite not sent: ${r.error}`);
  await saveSettings({ legacyInvitesSent: { ...settings.legacyInvitesSent, [email]: new Date().toISOString() } });
  revalidatePath(PAGE);
  flash(PAGE, "ok", `Approval email sent to ${email}.`);
}

export async function inviteAllActiveLegacy() {
  await requireOwner();
  const settings = await getSettings();
  const active = (await listLegacySubscribers()).filter((l) => l.active);
  const sent: Record<string, string> = { ...settings.legacyInvitesSent };
  const failed: string[] = [];
  for (const l of active) {
    const r = await sendInvite(l, settings.supportEmail);
    if (r.ok) sent[l.email] = new Date().toISOString();
    else failed.push(l.email);
  }
  await saveSettings({ legacyInvitesSent: sent });
  revalidatePath(PAGE);
  if (failed.length) flash(PAGE, "error", `Sent ${active.length - failed.length}; failed for ${failed.join(", ")}.`);
  flash(PAGE, "ok", `Approval emails sent to ${active.length} current Shopify subscriber${active.length === 1 ? "" : "s"}.`);
}
