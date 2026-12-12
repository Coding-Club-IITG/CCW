import type { MetadataRoute } from "next";

import { connectMongoDB } from "@/lib/db/mongodb";
import { SITE_URL } from "@/lib/seo/metadata";
import { errorToLogMetadata, logger } from "@/lib/telemetry/logger";

import BlogPost from "@/models/BlogPost";
import Event from "@/models/Event";
import Recruitment from "@/models/Recruitment";

export const revalidate = 3600;

const staticPages: MetadataRoute.Sitemap = [
  { url: SITE_URL, changeFrequency: "weekly", priority: 1 },
  { url: `${SITE_URL}/team`, changeFrequency: "monthly", priority: 0.8 },
  { url: `${SITE_URL}/webring`, changeFrequency: "daily", priority: 0.7 },
  { url: `${SITE_URL}/blog`, changeFrequency: "weekly", priority: 0.9 },
  { url: `${SITE_URL}/events`, changeFrequency: "weekly", priority: 0.8 },
  { url: `${SITE_URL}/projects`, changeFrequency: "monthly", priority: 0.8 },
  { url: `${SITE_URL}/recruitment`, changeFrequency: "weekly", priority: 0.8 },
  { url: `${SITE_URL}/privacy`, changeFrequency: "yearly", priority: 0.3 },
];

export default async function sitemap(): Promise<MetadataRoute.Sitemap> {
  try {
    await connectMongoDB();
    const [posts, events, recruitments] = await Promise.all([
      BlogPost.find({ status: "published" }).select("slug updatedAt").lean(),
      Event.find({ status: "published", slug: { $type: "string", $ne: "" } })
        .select("slug updatedAt")
        .lean(),
      Recruitment.find({ status: "published" }).select("slug updatedAt").lean(),
    ]);
    return [
      ...staticPages,
      ...posts.map((post) => ({
        url: `${SITE_URL}/blog/${post.slug}`,
        lastModified: post.updatedAt,
        changeFrequency: "monthly" as const,
        priority: 0.7,
      })),
      ...events.map((event) => ({
        url: `${SITE_URL}/events/${event.slug}`,
        lastModified: event.updatedAt,
        changeFrequency: "monthly" as const,
        priority: 0.7,
      })),
      ...recruitments.map((edition) => ({
        url: `${SITE_URL}/recruitment?edition=${edition.slug}`,
        lastModified: edition.updatedAt,
        changeFrequency: "weekly" as const,
        priority: 0.7,
      })),
    ];
  } catch (error) {
    logger.error("Dynamic sitemap content unavailable", {
      route: "/sitemap.xml",
      operation: "build_sitemap",
      ...errorToLogMetadata(error),
    });
    return staticPages;
  }
}
