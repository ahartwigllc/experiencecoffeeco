import { and, eq } from "drizzle-orm";
import type Stripe from "stripe";
import { db, schema } from "@/db/client";
import { getCustomerEmail } from "@/lib/customer-auth";
import { siteUrl } from "@/lib/env";
import { isSameOrigin } from "@/lib/http";
import { stripe } from "@/lib/stripe";

/**
 * Sends a signed-in customer to Stripe's secure pages. `flow=card` opens straight to updating
 * the card, `flow=cancel&sub=<id>` straight to cancelling that subscription; otherwise the
 * full portal (billing history, receipts).
 */
export async function POST(req: Request) {
  if (!isSameOrigin(req)) return new Response("Forbidden", { status: 403 });
  const email = await getCustomerEmail();
  if (!email) return Response.redirect(`${siteUrl()}/account`, 303);
  const c = await db().query.customers.findFirst({ where: eq(schema.customers.email, email) });
  if (!c?.stripeCustomerId) return Response.redirect(`${siteUrl()}/account?portal=none`, 303);

  const form = await req.formData().catch(() => null);
  const flow = String(form?.get("flow") ?? "");
  const back = `${siteUrl()}/account#subscriptions`;
  let flowData: Stripe.BillingPortal.SessionCreateParams.FlowData | undefined;

  if (flow === "card") {
    flowData = {
      type: "payment_method_update",
      after_completion: {
        type: "redirect",
        redirect: { return_url: `${siteUrl()}/account?ok=${encodeURIComponent("Your card is updated.")}#subscriptions` },
      },
    };
  } else if (flow === "cancel") {
    const id = Number(form?.get("sub"));
    const sub = Number.isInteger(id)
      ? await db().query.subscriptions.findFirst({
          where: and(eq(schema.subscriptions.id, id), eq(schema.subscriptions.customerId, c.id)),
        })
      : null;
    if (sub) {
      flowData = {
        type: "subscription_cancel",
        subscription_cancel: { subscription: sub.stripeSubscriptionId },
        after_completion: { type: "redirect", redirect: { return_url: back } },
      };
    }
  }

  let url: string;
  try {
    url = (await stripe().billingPortal.sessions.create({ customer: c.stripeCustomerId, return_url: back, ...(flowData ? { flow_data: flowData } : {}) })).url;
  } catch (err) {
    console.error("portal flow failed, opening the full portal", flow, err);
    url = (await stripe().billingPortal.sessions.create({ customer: c.stripeCustomerId, return_url: back })).url;
  }
  return Response.redirect(url, 303);
}
