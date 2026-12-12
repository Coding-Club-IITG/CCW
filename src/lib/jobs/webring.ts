import mongoose from "mongoose";

import { WEBRING_FAILURE_LIMIT, type WebringCheck } from "@/lib/constants";
import { connectMongoDB } from "@/lib/db/mongodb";
import { enqueuePushNotifications, notify } from "@/lib/notifications/service";
import { formatDateInput } from "@/lib/shared/dates";
import { errorToLogMetadata, logger } from "@/lib/telemetry/logger";
import { checkWebsite } from "@/lib/webring/reachability";

import WebringEntry, { type WebringRecord } from "@/models/WebringEntry";

async function recordCheck(
  site: Pick<WebringRecord, "_id" | "url" | "publicationId">,
  day: string,
  result: WebringCheck,
) {
  const notificationId = await mongoose.connection.transaction(
    async (session) => {
      const entry = await WebringEntry.findOne({
        _id: site._id,
        active: true,
        url: site.url,
        publicationId: site.publicationId,
        $or: [{ checkDay: null }, { checkDay: { $lt: day } }],
      });
      if (!entry) return;
      const previouslySkipped = entry.failures >= WEBRING_FAILURE_LIMIT;
      entry.checkedAt = new Date();
      entry.checkedUrl = site.url;
      entry.checkDay = day;
      entry.result = result;
      if (result === "reachable") entry.failures = 0;
      else if (
        result === "http" ||
        result === "timeout" ||
        result === "network"
      )
        entry.failures++;
      await entry.save();
      if (!previouslySkipped && entry.failures >= WEBRING_FAILURE_LIMIT) {
        const notification = await notify(
          {
            userId: String(site._id),
            type: "webring_outage",
            title: "Your webring site is unreachable",
            message:
              "Three daily checks failed. The ring will skip your site until it responds again. Check the homepage or submit a URL change.",
            link: "/internal/webring",
          },
          { session },
        );
        return String(notification._id);
      }
    },
  );
  if (notificationId) await enqueuePushNotifications([notificationId]);
}

export async function checkWebring(now = new Date()) {
  await connectMongoDB();
  const day = formatDateInput(now);
  const sites = await WebringEntry.find({
    active: true,
    $or: [{ checkDay: null }, { checkDay: { $lt: day } }],
  })
    .select("url publicationId")
    .lean();
  for (let i = 0; i < sites.length; i += 5) {
    await Promise.all(
      sites.slice(i, i + 5).map(async (site) => {
        try {
          const result = await checkWebsite(site.url!);
          await recordCheck(site, day, result);
        } catch (error) {
          logger.error("Webring check failed", {
            operation: "check_webring",
            entryId: String(site._id),
            ...errorToLogMetadata(error),
          });
        }
      }),
    );
  }
}
