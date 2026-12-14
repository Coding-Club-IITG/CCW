import mongoose from "mongoose";
import { headers } from "next/headers";
import Link from "next/link";
import {
  CalendarDays,
  Orbit,
  Code2,
  FileText,
  Flame,
  PencilLine as IconEdit,
  ShieldCheck,
  Swords,
  UserRound,
  UsersRound,
} from "lucide-react";

import { auth } from "@/lib/auth/server";
import { getSiteAnnouncement } from "@/lib/announcements";
import { connectMongoDB } from "@/lib/db/mongodb";
import { interviewOrganizer } from "@/lib/access/interviews";
import { isHead } from "@/lib/access/roles";
import { getDisplayName } from "@/lib/users/identity";

import BlogPost from "@/models/BlogPost";
import WebringRequest from "@/models/WebringRequest";

import LinkCard from "@/components/shared/LinkCard";
import AnnouncementBanner from "@/components/shared/AnnouncementBanner";

import styles from "./Dashboard.module.scss";

export default async function DashboardPage() {
  const announcement = getSiteAnnouncement();
  const session = await auth.api.getSession({
    headers: await headers(),
  });

  // session is guaranteed by proxy
  const user = session!.user;
  const userIsAdmin = isHead(user.access);

  await connectMongoDB();
  const authorQuery = mongoose.Types.ObjectId.isValid(user.id)
    ? [
        { "authors.userId": new mongoose.Types.ObjectId(String(user.id)) },
        { "authors.userId": String(user.id) },
      ]
    : [{ "authors.userId": String(user.id) }];

  const [submitted, myBlogs] = await Promise.all([
    WebringRequest.exists({ ownerId: user.id }),
    BlogPost.find({ $or: authorQuery })
      .select(
        "title slug excerpt status updatedAt pendingRevision.submittedAt pendingRevision.updatedAt",
      )
      .sort({ updatedAt: -1 })
      .lean(),
  ]);

  return (
    <div>
      <header className={styles.header}>
        <h1>Member Dashboard</h1>
        <p>Welcome back, {getDisplayName(user.name, user.pizza_count)}!</p>
      </header>

      {announcement && (
        <div className={styles.announcement}>
          <AnnouncementBanner announcement={announcement} />
        </div>
      )}

      <h2 className={styles.sectionTitle}>Quick Links</h2>
      <div className={styles.grid}>
        {userIsAdmin && (
          <LinkCard
            href="/admin"
            title="Website Administration"
            description="Manage website settings."
            icon={<ShieldCheck size={18} />}
          />
        )}
        <LinkCard
          href="/internal/profile"
          title="Update Profile"
          description="Edit your display name, bio, and linked platform handles."
          icon={<UserRound size={18} />}
        />
        <LinkCard
          href="/internal/calendar"
          title="Club Calendar"
          description="See general and module events, agendas, and meeting minutes."
          icon={<CalendarDays size={18} />}
        />
        {interviewOrganizer(user)?.isSeniorCoordinator && (
          <LinkCard
            href="/admin/interviews"
            title="Interview Scheduler"
            description="Plan interview times and manage candidate rosters for your module."
            icon={<CalendarDays size={18} />}
          />
        )}
        <LinkCard
          href="/internal/files"
          title="File Sharing"
          description="Access shared resources, notes, and module materials."
          icon={<FileText size={18} />}
        />
        <LinkCard
          href="/internal/cp"
          title="Competitive Programming"
          description="Leaderboards, contests, and your CP performance tracker."
          icon={<Code2 size={18} />}
        />
        <LinkCard
          href="/internal/contests"
          title="Contests & Arena"
          description="Compete in live coding contests and 1v1 arenas."
          icon={<Swords size={18} />}
        />
        <LinkCard
          href="/internal/potd"
          title="Problem of the Day"
          description="Daily coding challenges, streaks, and submissions."
          icon={<Flame size={18} />}
        />
        <LinkCard
          href="/internal/hackathons"
          title="Hackathon Finder"
          description="Find active hackathons and build your team."
          icon={<UsersRound size={18} />}
        />
        <LinkCard
          href="/internal/webring"
          title={submitted ? "Webring" : "Join Webring"}
          description="Connect your personal website to club webring."
          icon={<Orbit size={18} />}
        />
      </div>

      {myBlogs.length > 0 && (
        <>
          <h2 className={styles.myBlogsTitle}>My Blogs</h2>
          <div className={styles.grid}>
            {myBlogs.map((post) => {
              const isDraft = post.status === "draft";
              const editHref = userIsAdmin
                ? `/admin/blog/${post.slug}/edit`
                : `/internal/blog/${post.slug}/edit`;

              const isSubmitted = Boolean(post.pendingRevision?.submittedAt);
              const hasDraftRevision = Boolean(
                post.pendingRevision && !post.pendingRevision.submittedAt,
              );

              return (
                <article key={String(post._id)} className={styles.blogCard}>
                  <div className={styles.blogCardHeader}>
                    {isDraft ? (
                      <h3 className={styles.blogTitle}>{post.title}</h3>
                    ) : (
                      <Link
                        href={`/blog/${post.slug}`}
                        className={styles.blogTitleLink}
                      >
                        {post.title}
                      </Link>
                    )}
                    <Link
                      href={editHref}
                      className={styles.editBlogLink}
                      aria-label={`Edit ${post.title}`}
                      title="Edit blog"
                    >
                      <IconEdit width={16} height={16} />
                    </Link>
                  </div>
                  <p className={styles.blogDescription}>
                    {post.excerpt ||
                      (isDraft
                        ? "Blog draft"
                        : "Read this published blog post.")}
                  </p>
                  <div className={styles.blogStatuses}>
                    <span
                      className={`${styles.blogStatus} ${isDraft ? styles.blogDraft : styles.blogPublished}`}
                    >
                      {isDraft ? "draft" : "published"}
                    </span>
                    {isSubmitted ? (
                      <span
                        className={`${styles.blogRevisionStatus} ${styles.blogReviewStatus}`}
                      >
                        Review requested
                      </span>
                    ) : hasDraftRevision ? (
                      <span className={styles.blogRevisionStatus}>
                        Draft changes saved
                      </span>
                    ) : null}
                  </div>
                </article>
              );
            })}
          </div>
        </>
      )}
    </div>
  );
}
