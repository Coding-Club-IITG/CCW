import { isAdmin, isHead } from "@/lib/access/roles";
import { auditActor } from "@/lib/audit";
import { PROJECT_MODULES, type ProjectModuleName } from "@/lib/constants";
import { parseManagedModules } from "@/lib/users/roles";

export function interviewOrganizer(user?: {
  id: string;
  name: string;
  access: string;
  managedModules?: unknown;
}) {
  if (!user || !isHead(user.access)) return null;
  const scopes: readonly ProjectModuleName[] = isAdmin(user.access)
    ? PROJECT_MODULES
    : parseManagedModules(user.managedModules);
  return { actor: auditActor(user), scopes };
}
export type Organizer = NonNullable<ReturnType<typeof interviewOrganizer>>;
