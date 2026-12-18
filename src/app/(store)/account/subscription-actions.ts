"use server";

import { eq } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { db, schema } from "@/db/client";
import { formatBillingDay, rescheduleTime, skipDate } from "@/lib/billing-day";
import { getCustomerEmail } from "@/lib/customer-auth";
import { emailLayout, sendEmail } from "@/lib/email";
import { escapeHtml } from "@/lib/markdown";
import { INTERVALS, isInterval } from "@/lib/pricing";
import { getSettings } from "@/lib/settings";
import { changeInterval, isColdBrewSub, moveNextOrder, pauseSubscription, resumeSubscription } from "@/lib/subscription-changes";

const PAGE = "/account";

function back(kind: "ok" | "error", message: string): never {
  redirect(`${PAGE}?${kind}=${encodeURIComponent(message)}#subscriptions`);
}

/** The signed-in customer's own subscription, still running and not paused or ending. */
async function ownSub(formData: FormData, opts: { allowPaused?: boolean } = {}) {
  const email = await getCustomerEmail();
  if (!email) redirect(PAGE);
  const customer = await db().query.customers.findFirst({ where: eq(schema.customers.email, email) });
  const sub = await db().query.subscriptions.findFirst({
    where: eq(schema.subscriptions.id, Number(formData.get("id"))),
    with: { items: true },
  });
  if (!customer || !sub || sub.customerId !== customer.id) back("error", "We couldn't find that subscription.");
  if (sub.status === "past_due" || sub.status === "unpaid") back("error", "Your last payment didn't go through. Update your card first.");
  if (!["active", "trialing"].includes(sub.status)) back("error", "This subscription isn't active.");
  if (sub.paused && !opts.allowPaused) back("error", "This subscription is paused. Resume it first, then make changes.");
  if (sub.cancelAtPeriodEnd) back("error", "This subscription is set to end. Undo the cancellation first, then make changes.");
  return { sub, customer };
}

async function tellOwner(who: string, what: string) {
  const s = await getSettings();
  if (!s.ownerNotifyEmail) return;
  await sendEmail({
    to: s.ownerNotifyEmail,
    subject: `Subscription changed: ${who}`,
    html: emailLayout({ title: "A subscriber changed their subscription", bodyHtml: `<p>${escapeHtml(who)}: ${escapeHtml(what)}</p>` }),
  });
}

export async function customerChangeFrequency(formData: FormData) {
  const { sub, customer } = await ownSub(formData);
  const interval = String(formData.get("interval"));
  const settings = await getSettings();
  if (!isInterval(interval) || !settings.subscriptionIntervals.includes(interval)) back("error", "Pick one of the schedules shown.");
  if (interval === sub.interval) back("ok", "That's already your schedule.");
  let failed = false;
  try {
    await changeInterval(sub.stripeSubscriptionId, interval);
  } catch (err) {
    console.error("change interval failed", sub.stripeSubscriptionId, err);
    failed = true;
  }
  if (failed) back("error", "Something went wrong saving that. Nothing changed. Try again or reply to any of our emails.");
  const next = sub.currentPeriodEnd ? formatBillingDay(sub.currentPeriodEnd) : "your next order date";
  await tellOwner(customer.email ?? "A customer", `now ${INTERVALS[interval].short} (was ${isInterval(sub.interval) ? INTERVALS[sub.interval].short : sub.interval}). Next order ${next}.`);
  revalidatePath(PAGE);
  back("ok", `Done. You'll now get it ${INTERVALS[interval].short}, starting with your next order on ${next}.`);
}

export async function customerMoveNextOrder(formData: FormData) {
  const { sub, customer } = await ownSub(formData);
  const picked = rescheduleTime(String(formData.get("date") ?? ""), await isColdBrewSub(sub));
  if ("error" in picked) back("error", picked.error);
  let failed = false;
  try {
    await moveNextOrder(sub.stripeSubscriptionId, picked.at);
  } catch (err) {
    console.error("move next order failed", sub.stripeSubscriptionId, err);
    failed = true;
  }
  if (failed) back("error", "Something went wrong saving that. Nothing changed. Try again or reply to any of our emails.");
  const when = formatBillingDay(picked.at);
  await tellOwner(customer.email ?? "A customer", `moved their next order to ${when}.`);
  revalidatePath(PAGE);
  back("ok", `Done. Your next order is now ${when}, and your schedule continues from there.`);
}

export async function customerSkipNext(formData: FormData) {
  const { sub, customer } = await ownSub(formData);
  if (!sub.currentPeriodEnd) back("error", "We couldn't find your next order date. Reply to any of our emails and we'll sort it out.");
  const at = skipDate(sub.currentPeriodEnd, sub.interval, await isColdBrewSub(sub));
  let failed = false;
  try {
    await moveNextOrder(sub.stripeSubscriptionId, at);
  } catch (err) {
    console.error("skip failed", sub.stripeSubscriptionId, err);
    failed = true;
  }
  if (failed) back("error", "Something went wrong saving that. Nothing changed. Try again or reply to any of our emails.");
  const was = formatBillingDay(sub.currentPeriodEnd);
  const when = formatBillingDay(at);
  await tellOwner(customer.email ?? "A customer", `skipped their ${was} order. Next order ${when}.`);
  revalidatePath(PAGE);
  back("ok", `Skipped. You won't be charged on ${was}. Your next order is ${when}.`);
}

export async function customerPause(formData: FormData) {
  const { sub, customer } = await ownSub(formData);
  let failed = false;
  try {
    await pauseSubscription(sub.stripeSubscriptionId);
  } catch (err) {
    console.error("pause failed", sub.stripeSubscriptionId, err);
    failed = true;
  }
  if (failed) back("error", "Something went wrong saving that. Nothing changed. Try again or reply to any of our emails.");
  await tellOwner(customer.email ?? "A customer", "paused their subscription.");
  revalidatePath(PAGE);
  back("ok", "Paused. You won't be charged until you resume, which you can do here any time.");
}

export async function customerResume(formData: FormData) {
  const { sub, customer } = await ownSub(formData, { allowPaused: true });
  if (!sub.paused) back("ok", "Your subscription is already active.");
  let failed = false;
  try {
    await resumeSubscription(sub.stripeSubscriptionId);
  } catch (err) {
    console.error("resume failed", sub.stripeSubscriptionId, err);
    failed = true;
  }
  if (failed) back("error", "Something went wrong saving that. Nothing changed. Try again or reply to any of our emails.");
  const fresh = await db().query.subscriptions.findFirst({ where: eq(schema.subscriptions.id, sub.id) });
  const when = fresh?.currentPeriodEnd ? formatBillingDay(fresh.currentPeriodEnd) : null;
  await tellOwner(customer.email ?? "A customer", `resumed their subscription.${when ? ` Next order ${when}.` : ""}`);
  revalidatePath(PAGE);
  back("ok", `Welcome back! Your subscription is active again.${when ? ` Your next order is ${when}.` : ""}`);
}
