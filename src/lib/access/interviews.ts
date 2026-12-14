import { isAdmin, isHead } from "@/lib/access/roles";
import { auditActor } from "@/lib/audit";
import type { AuditActor } from "@/lib/audit/types";
import {
  CURRENT_TENURE,
  MODULES,
  PROJECT_MODULES,
  type ProjectModuleName,
} from "@/lib/constants";
import { parseManagedModules, parseRoles } from "@/lib/users/roles";

export type Organizer = {
  actor: AuditActor;
  scopes: readonly ProjectModuleName[];
  isSeniorCoordinator: boolean;
};

export function interviewOrganizer(user?: {
  id: string;
  name: string;
  access: string;
  managedModules?: unknown;
  roles?: unknown;
  tenure?: string;
}): Organizer | null {
  if (!user) return null;
  if (isHead(user.access)) {
    return {
      actor: auditActor(user),
      scopes: isAdmin(user.access)
        ? PROJECT_MODULES
        : parseManagedModules(user.managedModules),
      isSeniorCoordinator: false,
    };
  }

  if (
    user.tenure !== CURRENT_TENURE ||
    (user.access !== "Member" && user.access !== "Core Team")
  )
    return null;
  const roles = parseRoles(user.roles);
  const scopes = MODULES.filter((module) =>
    roles.some(
      (role) =>
        role.module === module && role.position === "Senior Coordinator",
    ),
  );
  if (!scopes.length) return null;
  return { actor: auditActor(user), scopes, isSeniorCoordinator: true };
}

export function interviewLinkFilter(organizer: Organizer) {
  return {
    scope: { $in: organizer.scopes },
    ...(organizer.isSeniorCoordinator && { coordinatorVisible: true }),
  };
}
