import { headers } from "next/headers";
import Link from "next/link";
import { redirect } from "next/navigation";

import { auth } from "@/lib/auth/server";
import { connectMongoDB } from "@/lib/db/mongodb";
import { formatDateTime } from "@/lib/shared/dates";
import { siteStatus } from "@/lib/webring/ring";

import WebringEntry from "@/models/WebringEntry";
import WebringRequest from "@/models/WebringRequest";

import BackLink from "@/components/shared/BackLink";
import InlineNotice from "@/components/shared/InlineNotice";
import SiteStatus from "@/components/webring/SiteStatus";
import styles from "@/components/webring/Workspace.module.scss";

import RequestForm, { LeaveButton } from "./RequestForm";

export default async function MemberWebring() {
  const session = await auth.api.getSession({ headers: await headers() });
  if (!session) redirect("/");
  await connectMongoDB();
  const ownerId = session.user.id;
  const [entry, history] = await Promise.all([
    WebringEntry.findById(ownerId).lean(),
    WebringRequest.find({ ownerId }).sort({ createdAt: -1, _id: -1 }).lean(),
  ]);
  const latest = history[0];
  const pending = latest?.status === "pending";
  const rejected = latest?.status === "rejected";
  return (
    <>
      <BackLink href="/internal/dashboard" label="Dashboard" />
      <header className={styles.header}>
        <h1>Webring</h1>
        <p>
          Members can join with a personal website.{" "}
          <Link href="/webring">Browse the ring →</Link>
        </p>
      </header>
      {entry?.active && (
        <section className={styles.panel}>
          <h2>
            {siteStatus(entry) === "unreachable"
              ? "Temporarily skipped"
              : "Live site"}{" "}
            · <code>@{entry.handle}</code>
          </h2>
          <p>
            <a href={entry.url!} target="_blank" rel="noreferrer">
              {entry.url}
            </a>
          </p>
          <SiteStatus
            status={siteStatus(entry)}
            checkedAt={entry.checkedAt?.toISOString()}
          />
          <p>
            Your homepage is checked daily. After 3 failed checks, your site is
            hidden until it responds again.
          </p>
          <LeaveButton />
        </section>
      )}
      {entry?.position && !entry.active && (
        <InlineNotice>
          You left the ring. Your handle @{entry.handle} and position are
          reserved for you.
        </InlineNotice>
      )}
      {(pending || rejected) && (
        <InlineNotice tone={pending ? "info" : "warning"}>
          <strong>
            {pending ? "Pending review" : "Request rejected"} · @{latest.handle}
          </strong>{" "}
          · {latest.url}
          {rejected && <p>{latest.reason}</p>}
          {entry?.active && <p>Your published URL stays in place.</p>}
        </InlineNotice>
      )}
      <RequestForm
        key={String(latest?._id ?? "new")}
        reserved={entry?.position ? entry.handle : undefined}
        current={entry?.active ?? false}
        pending={pending}
        initialHandle={latest?.handle ?? ""}
        initialUrl={rejected || !entry?.active ? (latest?.url ?? "") : ""}
      />
      {history.length > 0 && (
        <section className={styles.history}>
          <h2>Request history</h2>
          <ol>
            {history.map((item) => (
              <li key={String(item._id)}>
                <time dateTime={item.createdAt.toISOString()}>
                  {formatDateTime(item.createdAt)} IST
                </time>
                <strong>
                  {item.status} · @{item.handle}
                </strong>
                <span>{item.url}</span>
                {item.reason && <p>{item.reason}</p>}
              </li>
            ))}
          </ol>
        </section>
      )}
    </>
  );
}
