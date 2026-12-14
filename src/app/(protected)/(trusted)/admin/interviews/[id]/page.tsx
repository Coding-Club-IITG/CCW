import { currentOrganizer, pageRead } from "@/lib/interviews/http";
import { readOrganizer } from "@/lib/interviews/store";
import OrganizerCalendar from "@/components/interviews/OrganizerCalendar";
export default async function Manage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  const view = await pageRead(async () =>
    readOrganizer(await currentOrganizer(), id),
  );
  return <OrganizerCalendar initial={view} asOf={Date.now()} />;
}
