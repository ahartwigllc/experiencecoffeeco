"use server";

import { and, eq, gt, isNull } from "drizzle-orm";
import { redirect } from "next/navigation";
import { db, schema } from "@/db/client";
import { sha256Hex } from "@/lib/crypto";
import { createCustomerSession, destroyCustomerSession } from "@/lib/customer-auth";
import { readManageToken } from "@/lib/manage-link";

/** Sign-in happens on a button press (POST), so email link scanners can't burn the token. */
export async function verifyMagicLink(formData: FormData) {
  const token = String(formData.get("token") ?? "");
  if (!token) redirect("/account?error=link");
  const hash = await sha256Hex(token);
  const [row] = await db()
    .update(schema.magicLinks)
    .set({ usedAt: new Date() })
    .where(and(eq(schema.magicLinks.tokenHash, hash), isNull(schema.magicLinks.usedAt), gt(schema.magicLinks.expiresAt, new Date())))
    .returning({ email: schema.magicLinks.email });
  if (!row) redirect("/account?error=link");
  await createCustomerSession(row.email);
  redirect("/account");
}

/** The "Review or change your subscription" button in subscriber emails. */
export async function openManageLink(formData: FormData) {
  const email = await readManageToken(String(formData.get("t") ?? ""));
  if (!email) redirect("/account?error=link");
  const customer = await db().query.customers.findFirst({ where: eq(schema.customers.email, email) });
  if (!customer) redirect("/account?error=link");
  await createCustomerSession(email);
  redirect("/account#subscriptions");
}

export async function signOutCustomer() {
  await destroyCustomerSession();
  redirect("/account");
}
