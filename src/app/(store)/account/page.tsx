import type { Metadata } from "next";
import Link from "next/link";
import { desc, eq, inArray } from "drizzle-orm";
import { AjaxForm } from "@/components/AjaxForm";
import { db, schema } from "@/db/client";
import { getCustomerEmail } from "@/lib/customer-auth";
import { formatDate } from "@/lib/dates";
import { formatCents } from "@/lib/money";
import { INTERVALS, isInterval } from "@/lib/pricing";
import { formatBillingDay, nextBillingDay, ymdIn } from "@/lib/billing-day";
import { getSettings } from "@/lib/settings";
import { signOutCustomer } from "./actions";
import { customerChangeFrequency, customerMoveNextOrder } from "./subscription-actions";

export const metadata: Metadata = { title: "Your account", robots: { index: false } };

const STATUS: Record<string, string> = {
  unfulfilled: "Being prepared",
  ready: "Ready",
  fulfilled: "Delivered",
};

export default async function AccountPage({ searchParams }: { searchParams: Promise<{ error?: string; portal?: string; ok?: string }> }) {
  const { error, portal, ok } = await searchParams;
  const email = await getCustomerEmail();

  if (!email) {
    return (
      <div className="wrap narrow">
        <div className="page-head">
          <h1>Your account</h1>
          <p className="lede">Enter the email you order with. We'll send a one-time link to see your orders and manage subscriptions.</p>
        </div>
        {error === "link" && <div className="notice error">That sign-in link has expired or was already used. Request a new one.</div>}
        <AjaxForm action="/api/account/link" submitLabel="Email me a sign-in link" inline>
          <label htmlFor="acct-email" className="sr-only">
            Email
          </label>
          <input id="acct-email" type="email" name="email" autoComplete="email" required placeholder="you@example.com" />
        </AjaxForm>
        <p className="small muted">
          Ordered on our old site? Your order history came with us. Use the same email address.
        </p>
      </div>
    );
  }

  const customer = await db().query.customers.findFirst({ where: eq(schema.customers.email, email) });
  const orders = customer
    ? await db().query.orders.findMany({
        where: eq(schema.orders.customerId, customer.id),
        with: { items: true },
        orderBy: [desc(schema.orders.createdAt)],
        limit: 50,
      })
    : [];
  const subs = customer
    ? await db().query.subscriptions.findMany({ where: eq(schema.subscriptions.customerId, customer.id), with: { items: true } })
    : [];
  const activeSubs = subs.filter((s) => s.status !== "canceled" && s.status !== "incomplete_expired");
  const settings = await getSettings();
  const variantIds = activeSubs.flatMap((s) => s.items.map((i) => i.variantId)).filter((x): x is number => !!x);
  const subVariants = variantIds.length
    ? await db().query.variants.findMany({ where: inArray(schema.variants.id, variantIds), with: { product: true } })
    : [];
  const coldBrewVariant = new Set(subVariants.filter((v) => v.product?.kind === "cold_brew").map((v) => v.id));
  const now = new Date();
  const tomorrow = ymdIn(new Date(now.getTime() + 86400_000));
  const nextWed = ymdIn(nextBillingDay(new Date(now.getTime() + 3600_000)));
  const yearOut = ymdIn(new Date(now.getTime() + 364 * 86400_000));

  return (
    <div className="wrap">
      <div className="page-head">
        <h1>Hi{customer?.firstName ? `, ${customer.firstName}` : ""}</h1>
        <p className="muted">Signed in as {email}.</p>
      </div>
      {ok && <div className="notice">{ok}</div>}
      {error && error !== "link" && <div className="notice error">{error}</div>}
      {portal === "none" && (
        <div className="notice">We couldn't find saved payment details for you yet. They appear after your first order on this site.</div>
      )}

      <div className="grid-2" style={{ alignItems: "start", gap: "2.5rem" }}>
        <section id="subscriptions">
          <h2>Subscriptions</h2>
          {activeSubs.length === 0 ? (
            <p>
              No active subscriptions. <Link href="/shop">Subscribe to a coffee</Link> and save on every order.
            </p>
          ) : (
            activeSubs.map((s) => (
              <div key={s.id} className="panel" style={{ marginBottom: "1rem" }}>
                <p style={{ margin: 0 }}>
                  <strong>{isInterval(s.interval) ? INTERVALS[s.interval].label : s.interval}</strong>
                  {s.paused ? " (paused)" : s.cancelAtPeriodEnd ? " (ends after this period)" : ""}
                </p>
                <ul>
                  {s.items.map((i) => (
                    <li key={i.id}>
                      {i.quantity} × {i.title}, {formatCents(i.unitPriceCents)}
                    </li>
                  ))}
                </ul>
                {s.currentPeriodEnd && !s.cancelAtPeriodEnd && !s.paused ? (
                  <p className="small">
                    Next order: <strong>{formatBillingDay(s.currentPeriodEnd)}</strong>
                  </p>
                ) : null}
                {["active", "trialing"].includes(s.status) && !s.paused && !s.cancelAtPeriodEnd && (() => {
                  const coldBrew = s.items.some((i) => i.variantId && coldBrewVariant.has(i.variantId));
                  return (
                    <>
                      <form action={customerChangeFrequency} style={{ marginTop: "0.75rem" }}>
                        <input type="hidden" name="id" value={s.id} />
                        <label htmlFor={`interval-${s.id}`} className="small"><strong>How often</strong></label>
                        <div style={{ display: "flex", gap: "0.5rem", flexWrap: "wrap", alignItems: "center" }}>
                          <select id={`interval-${s.id}`} name="interval" defaultValue={s.interval}>
                            {settings.subscriptionIntervals.filter(isInterval).map((iv) => (
                              <option key={iv} value={iv}>{INTERVALS[iv].label}</option>
                            ))}
                          </select>
                          <button className="btn btn-small" type="submit">Save</button>
                        </div>
                        <p className="small muted" style={{ marginTop: "0.25rem" }}>
                          Same price per order. Your next order date stays the same; the new schedule starts from it.
                        </p>
                      </form>
                      <form action={customerMoveNextOrder} style={{ marginTop: "0.75rem" }}>
                        <input type="hidden" name="id" value={s.id} />
                        <label htmlFor={`date-${s.id}`} className="small"><strong>Move or skip your next order</strong></label>
                        <div style={{ display: "flex", gap: "0.5rem", flexWrap: "wrap", alignItems: "center" }}>
                          <input
                            id={`date-${s.id}`}
                            type="date"
                            name="date"
                            required
                            min={coldBrew ? nextWed : tomorrow}
                            max={yearOut}
                            step={coldBrew ? 7 : undefined}
                            defaultValue={s.currentPeriodEnd ? ymdIn(s.currentPeriodEnd) : undefined}
                          />
                          <button className="btn btn-small" type="submit">Move</button>
                        </div>
                        <p className="small muted" style={{ marginTop: "0.25rem" }}>
                          {coldBrew ? "Cold brew goes out on Wednesdays. " : ""}Pick a later date to skip one. Nothing is charged until that day.
                        </p>
                      </form>
                    </>
                  );
                })()}
              </div>
            ))
          )}
          <form action="/api/account/portal" method="post">
            <button className="btn" type="submit">
              Manage payment, pausing, and cancelling
            </button>
          </form>
          <p className="small muted">Update your card, pause, or cancel on Stripe's secure page.</p>
        </section>

        <section>
          <h2>Orders</h2>
          {orders.length === 0 ? (
            <p>No orders yet.</p>
          ) : (
            <div className="menu">
              {orders.map((o) => (
                <div key={o.id} className="cart-line" style={{ gridTemplateColumns: "1fr auto" }}>
                  <div>
                    <h3>
                      #{o.number} on {formatDate(o.createdAt)}
                    </h3>
                    <div className="sub">
                      {o.items.map((i) => `${i.quantity} × ${i.title}`).join(", ")}
                    </div>
                    <div className="sub">
                      {o.status === "refunded"
                        ? "Refunded"
                        : o.status === "cancelled"
                          ? "Cancelled"
                          : STATUS[o.fulfillmentStatus] ?? o.fulfillmentStatus}
                      {o.fulfillmentMethod === "pickup" ? ", pickup" : o.fulfillmentMethod === "delivery" ? ", delivery" : ", shipping"}
                    </div>
                  </div>
                  <div className="menu-price">{formatCents(o.totalCents)}</div>
                </div>
              ))}
            </div>
          )}
        </section>
      </div>

      <form action={signOutCustomer} style={{ marginTop: "2rem" }}>
        <button className="link-button" type="submit">
          Sign out
        </button>
      </form>
    </div>
  );
}
