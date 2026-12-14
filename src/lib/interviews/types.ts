import type { CampusIdentity } from "@/lib/auth/institute";
import type {
  INTERVIEW_BRANCHES,
  INTERVIEW_DECISIONS,
  INTERVIEW_STATES,
  ProjectModuleName,
} from "@/lib/constants";

export type Contact = {
  name: string;
  email: string;
  phone: string;
  branch: keyof typeof INTERVIEW_BRANCHES;
};
export type Evaluation = {
  score: number | null;
  decision: (typeof INTERVIEW_DECISIONS)[number];
};
export type Booking = { bookingId: string } & Contact &
  Evaluation &
  Pick<CampusIdentity, "tenant" | "subject">;
export type Period = { start: string; end: string };
export type Slot = Period & { id: string };
export type CalendarSlot = Slot & {
  status: "Open" | "Booked" | "Your interview";
};
export type CalendarInfo = {
  title: string;
  scope: ProjectModuleName;
  note: string;
  freeze: string | null;
};
export type ParticipantView = CalendarInfo & {
  slots: CalendarSlot[];
  contact: Contact | null;
};
export type OrganizerView = CalendarInfo & {
  id: string;
  coordinatorVisible: boolean;
  token: string;
  state: (typeof INTERVIEW_STATES)[number];
  revision: number;
  slots: (Slot & {
    booking: (Contact & Evaluation & { bookingId: string }) | null;
  })[];
};

export type BookedInterview = Pick<OrganizerView, "token" | "title" | "scope"> &
  Period;
