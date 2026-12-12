import { pageMetadata } from "@/lib/seo/metadata";
import { roster } from "@/lib/webring/queries";

import PageHeader from "@/components/public/PageHeader";

import RingDial from "./RingDial";

const description = "Explore personal websites by members of Coding Club IITG.";
export const metadata = pageMetadata({
  title: "Webring",
  path: "/webring",
  description,
});

export default async function WebringPage({
  searchParams,
}: {
  searchParams: Promise<{ missing?: string }>;
}) {
  const [sites, params] = await Promise.all([roster(true), searchParams]);
  return (
    <>
      <PageHeader
        kicker={sites.length + " " + (sites.length === 1 ? "site" : "sites")}
        title="Webring"
        lead={description}
        glow="violet"
      />
      <RingDial sites={sites} missing={params.missing === "1"} />
    </>
  );
}
