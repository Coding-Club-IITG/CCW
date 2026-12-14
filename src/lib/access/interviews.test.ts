import { describe, expect, it } from "vitest";
import { CURRENT_TENURE, PROJECT_MODULES } from "@/lib/constants";
import { interviewOrganizer } from "./interviews";

const role = { module: "Design", position: "Senior Coordinator" };
const member = {
  id: "member",
  name: "Member",
  access: "Member",
  tenure: CURRENT_TENURE,
  roles: [role],
};

describe("interview organizers", () => {
  it("uses only current modules with an explicit Senior Coordinator role", () => {
    expect(interviewOrganizer(member)?.scopes).toEqual(["Design"]);
    const organizer = interviewOrganizer({
      ...member,
      access: "Core Team",
      managedModules: ["Cybersecurity"],
      roles: JSON.stringify([
        role,
        role,
        { ...role, module: "Machine Learning" },
        { ...role, module: "Web Development" },
        { module: "Cybersecurity", position: "Coordinator" },
      ]),
    });
    expect(organizer).toMatchObject({
      scopes: ["Machine Learning", "Design"],
      isSeniorCoordinator: true,
    });
  });

  it("rejects former, malformed, and unrelated assignments", () => {
    for (const fields of [
      { tenure: "2025-26" },
      { tenure: undefined },
      { access: "unknown" },
      { roles: "invalid" },
      { roles: [{ position: "Senior Coordinator" }] },
      { roles: [{ ...role, module: "Web Development" }] },
      { roles: [{ ...role, position: "Coordinator" }] },
    ])
      expect(interviewOrganizer({ ...member, ...fields })).toBeNull();
  });

  it("preserves Head and Admin permissions when roles overlap", () => {
    expect(
      interviewOrganizer({
        ...member,
        access: "Head",
        managedModules: ["Cybersecurity"],
      }),
    ).toMatchObject({ scopes: ["Cybersecurity"], isSeniorCoordinator: false });
    expect(interviewOrganizer({ ...member, access: "Admin" })).toMatchObject({
      scopes: PROJECT_MODULES,
      isSeniorCoordinator: false,
    });
  });
});
