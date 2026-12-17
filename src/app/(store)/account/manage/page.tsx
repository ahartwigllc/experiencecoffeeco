import type { Metadata } from "next";
import { openManageLink } from "../actions";

export const metadata: Metadata = { title: "Manage your subscription", robots: { index: false } };

export default async function ManagePage({ searchParams }: { searchParams: Promise<{ t?: string }> }) {
  const { t } = await searchParams;
  return (
    <div className="wrap narrow">
      <div className="page-head">
        <h1>Your subscription</h1>
      </div>
      {t ? (
        <form action={openManageLink}>
          <input type="hidden" name="t" value={t} />
          <button className="btn btn-cherry" type="submit">
            Review or change my subscription
          </button>
        </form>
      ) : (
        <p>This link is missing its code. Request a sign-in link from the account page.</p>
      )}
    </div>
  );
}
