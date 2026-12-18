import type { Metadata } from "next";
import Link from "next/link";
import { desc, eq, inArray } from "drizzle-orm";
import { AjaxForm } from "@/components/AjaxForm";
import { db, schema } from "@/db/client";
import { getCustomerEmail } from "@/lib/customer-auth";
import { formatDate } from "@/lib/dates";
import { formatCents } from "@/lib/money";
import { INTERVALS, isInterval } from "@/lib/pricing";
import { formatBillingDay, nextBillingDay, skipDate, ymdIn } from "@/lib/billing-day";
import { getSettings } from "@/lib/settings";
import { signOutCustomer } from "./actions";
import { customerChangeFrequency, customerMoveNextOrder, customerPause, customerResume, customerSkipNext } from "./subscription-actions";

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
        with: { items: { with: { variant: true } } },
        orderBy: [desc(schema.orders.createdAt)],
        limit: 100,
      })
    : [];
  const subs = customer
    ? await db().query.subscriptions.findMany({ where: eq(schema.subscriptions.customerId, customer.id), with: { items: true } })
    : [];
  const activeSubs = subs.filter((s) => !["canceled", "incomplete_expired", "incomplete"].includes(s.status));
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
  const productOfVariant = new Map(subVariants.map((v) => [v.id, v.productId]));

  /** How long they've had this coffee on repeat, counting orders here and on our old Shopify store. */
  const historyOf = (s: (typeof activeSubs)[number]) => {
    const productIds = new Set(s.items.map((i) => (i.variantId ? productOfVariant.get(i.variantId) : undefined)).filter((x): x is number => !!x));
    const matching = orders.filter(
      (o) => o.status !== "cancelled" && o.status !== "refunded" && o.items.some((i) => i.variant && productIds.has(i.variant.productId)),
    );
    const since = matching.reduce<Date>((min, o) => (o.createdAt < min ? o.createdAt : min), s.createdAt);
    return { since, count: matching.length };
  };

  return (
    <div className="wrap">
      <div className="page-head">
        <h1>Hi{customer?.firstName ? `, ${customer.firstName}` : ""}</h1>
        <p className="muted">Signed in as {email}.</p>
      </div>
      {ok && <div className="notice ok">{ok}</div>}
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
              <div key={s.id} className="panel sub-card">
                <div className="sub-card-head">
                  <strong>{isInterval(s.interval) ? INTERVALS[s.interval].label : s.interval}</strong>
                  <span className={`pill ${["past_due", "unpaid"].includes(s.status) ? "pill-warn" : s.paused || s.cancelAtPeriodEnd ? "pill-muted" : "pill-ok"}`}>
                    {["past_due", "unpaid"].includes(s.status) ? "Payment failed" : s.paused ? "Paused" : s.cancelAtPeriodEnd ? "Ending" : "Active"}
                  </span>
                </div>
                <ul>
                  {s.items.map((i) => (
                    <li key={i.id}>
                      {i.quantity} × {i.title}, {formatCents(i.unitPriceCents)}
                    </li>
                  ))}
                </ul>
                {(() => {
                  const { since, count } = historyOf(s);
                  const total = s.items.reduce((a, i) => a + i.unitPriceCents * i.quantity, 0);
                  return (
                    <dl className="sub-facts">
                      <div>
                        <dt>Subscriber since</dt>
                        <dd>
                          {formatDate(since, { month: "long", year: "numeric" })}
                          {count > 0 ? ` · ${count} order${count === 1 ? "" : "s"} so far` : ""}
                        </dd>
                      </div>
                      <div>
                        <dt>{s.cancelAtPeriodEnd ? "Ends" : "Next order"}</dt>
                        <dd>
                          {s.paused ? "Paused until you resume" : s.currentPeriodEnd ? <strong>{formatBillingDay(s.currentPeriodEnd)}</strong> : "—"}
                          {!s.paused && !s.cancelAtPeriodEnd && s.currentPeriodEnd ? ` · ${formatCents(total)}` : ""}
                        </dd>
                      </div>
                      <div>
                        <dt>How you get it</dt>
                        <dd>{s.fulfillmentMethod === "pickup" ? "Pickup" : s.fulfillmentMethod === "delivery" ? "Local delivery" : "Shipping"}</dd>
                      </div>
                    </dl>
                  );
                })()}
                {["past_due", "unpaid"].includes(s.status) ? (
                  <div className="notice error">Your last payment didn't go through. Update your card below and we'll try again.</div>
                ) : null}
                {s.paused && ["active", "trialing"].includes(s.status) && !s.cancelAtPeriodEnd ? (
                  <form action={customerResume} className="sub-actions">
                    <input type="hidden" name="id" value={s.id} />
                    <button className="btn" type="submit">
                      Resume subscription
                    </button>
                  </form>
                ) : null}
                {["active", "trialing"].includes(s.status) && !s.paused && !s.cancelAtPeriodEnd && (() => {
                  const coldBrew = s.items.some((i) => i.variantId && coldBrewVariant.has(i.variantId));
                  return (
                    <>
                      <div className="sub-actions">
                        <form action={customerSkipNext}>
                          <input type="hidden" name="id" value={s.id} />
                          <button className="btn" type="submit">
                            Skip next order
                          </button>
                        </form>
                        <form action={customerPause}>
                          <input type="hidden" name="id" value={s.id} />
                          <button className="btn btn-ghost" type="submit">
                            Pause
                          </button>
                        </form>
                      </div>
                      {s.currentPeriodEnd ? (
                        <p className="small muted" style={{ marginTop: "0.25rem" }}>
                          Skipping moves your next order to {formatBillingDay(skipDate(s.currentPeriodEnd, s.interval, coldBrew))}. Pausing stops all
                          charges until you resume.
                        </p>
                      ) : null}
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
                        <label htmlFor={`date-${s.id}`} className="small"><strong>Move your next order to another date</strong></label>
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
                          {coldBrew ? "Cold brew is billed on Wednesdays and delivered that Saturday. " : ""}Your schedule continues from the new date. Nothing is charged until that day.
                        </p>
                      </form>
                    </>
                  );
                })()}
                <div className="sub-actions sub-actions-quiet">
                  <form action="/api/account/portal" method="post">
                    <input type="hidden" name="flow" value="card" />
                    <button className="link-button" type="submit">
                      Update card
                    </button>
                  </form>
                  {!s.cancelAtPeriodEnd ? (
                    <form action="/api/account/portal" method="post">
                      <input type="hidden" name="flow" value="cancel" />
                      <input type="hidden" name="sub" value={s.id} />
                      <button className="link-button" type="submit">
                        Cancel subscription
                      </button>
                    </form>
                  ) : null}
                </div>
              </div>
            ))
          )}
          <form action="/api/account/portal" method="post">
            <button className="btn btn-ghost btn-small" type="submit">
              Billing history and receipts
            </button>
          </form>
          <p className="small muted">Cards and receipts are handled on Stripe's secure page.</p>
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
