import type Stripe from "stripe";
import { inArray } from "drizzle-orm";
import { db, schema } from "@/db/client";
import { INTERVALS, type Interval } from "./pricing";
import { stripe } from "./stripe";
import { upsertSubscription } from "./stripe-sync";

type SubWithItems = { stripeSubscriptionId: string; items: { variantId: number | null }[] };

export async function isColdBrewSub(sub: SubWithItems): Promise<boolean> {
  const ids = sub.items.map((i) => i.variantId).filter((x): x is number => !!x);
  if (!ids.length) return false;
  const vs = await db().query.variants.findMany({ where: inArray(schema.variants.id, ids), with: { product: true } });
  return vs.some((v) => v.product?.kind === "cold_brew");
}

/**
 * Moves the next order to `at`. Stripe has no "next charge date" field, so this sets a free
 * period ending then, with no proration: nothing is charged or credited now.
 */
export async function moveNextOrder(stripeSubscriptionId: string, at: Date): Promise<void> {
  await stripe().subscriptions.update(stripeSubscriptionId, {
    trial_end: Math.floor(at.getTime() / 1000),
    proration_behavior: "none",
  });
  await upsertSubscription(stripeSubscriptionId);
}

/**
 * Switches every line (coffee and any delivery fee) to a new schedule at the same per-order
 * price. The next order date stays where it was; the new schedule runs from that date.
 * Without the free period Stripe would restart the cycle and charge right away.
 */
export async function changeInterval(stripeSubscriptionId: string, interval: Interval): Promise<void> {
  const sub = await stripe().subscriptions.retrieve(stripeSubscriptionId);
  const nextCharge = sub.current_period_end;
  const items: Stripe.SubscriptionUpdateParams.Item[] = sub.items.data.map((i) => {
    const productId = typeof i.price.product === "string" ? i.price.product : i.price.product.id;
    return {
      id: i.id,
      quantity: i.quantity ?? 1,
      price_data: {
        currency: i.price.currency,
        product: productId,
        unit_amount: i.price.unit_amount ?? 0,
        recurring: INTERVALS[interval].stripe,
        ...(i.price.tax_behavior && i.price.tax_behavior !== "unspecified" ? { tax_behavior: i.price.tax_behavior } : {}),
      },
    };
  });
  await stripe().subscriptions.update(stripeSubscriptionId, {
    items,
    proration_behavior: "none",
    ...(nextCharge > Math.floor(Date.now() / 1000) + 3600 ? { trial_end: nextCharge } : {}),
  });
  await upsertSubscription(stripeSubscriptionId);
}

/** Pauses billing until the customer resumes. Stripe voids any invoice that comes due meanwhile. */
export async function pauseSubscription(stripeSubscriptionId: string): Promise<void> {
  await stripe().subscriptions.update(stripeSubscriptionId, { pause_collection: { behavior: "void" } });
  await upsertSubscription(stripeSubscriptionId);
}

export async function resumeSubscription(stripeSubscriptionId: string): Promise<void> {
  await stripe().subscriptions.update(stripeSubscriptionId, { pause_collection: "" });
  await upsertSubscription(stripeSubscriptionId);
}
