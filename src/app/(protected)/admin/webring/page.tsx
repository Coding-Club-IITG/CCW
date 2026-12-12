import { headers } from "next/headers";
import { redirect } from "next/navigation";

import { isHead } from "@/lib/access/roles";
import { auth } from "@/lib/auth/server";
import { connectMongoDB } from "@/lib/db/mongodb";
import { formatDateTime } from "@/lib/shared/dates";
import { parsePagination } from "@/lib/shared/pagination";
import { profilesFor } from "@/lib/webring/queries";

import WebringRequest from "@/models/WebringRequest";

import BackLink from "@/components/shared/BackLink";
import EmptyState from "@/components/shared/EmptyState";
import Pagination from "@/components/shared/Pagination";
import styles from "@/components/webring/Workspace.module.scss";

import Review from "./Review";

export default async function WebringQueue({
  searchParams,
}: {
  searchParams: Promise<{ page?: string }>;
}) {
  const session = await auth.api.getSession({ headers: await headers() });
  if (!session || !isHead(session.user.access)) redirect("/internal/dashboard");
  await connectMongoDB();
  const { page, limit, skip } = parsePagination(
    new URLSearchParams({ page: (await searchParams).page ?? "1" }),
    { limit: 10 },
  );
  const filter = { status: "pending" } as const;
  const [requests, total] = await Promise.all([
    WebringRequest.find(filter)
      .sort({ createdAt: 1, _id: 1 })
      .skip(skip)
      .limit(limit)
      .lean(),
    WebringRequest.countDocuments(filter),
  ]);
  const profiles = await profilesFor(
    requests.map((item) => String(item.ownerId)),
  );
  const totalPages = Math.ceil(total / limit);
  if (page > Math.max(1, totalPages)) redirect("/admin/webring");
  return (
    <>
      <BackLink href="/admin" label="Administration" />
      <header className={styles.header}>
        <h1>Webring requests</h1>
        <p>Open each homepage and verify the required links before approval.</p>
      </header>
      {!total && <EmptyState title="No pending requests" />}
      <div className={styles.columns}>
        {requests.map((request) => (
          <Review
            key={String(request._id)}
            id={String(request._id)}
            handle={request.handle}
            url={request.url}
            submitted={formatDateTime(request.createdAt)}
            member={profiles.get(String(request.ownerId))}
          />
        ))}
      </div>
      <Pagination
        page={page}
        totalPages={totalPages}
        hrefBase="/admin/webring"
      />
    </>
  );
}
