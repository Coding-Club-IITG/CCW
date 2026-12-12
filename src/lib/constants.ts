/**
 * Shared constants
 */

export const CURRENT_TENURE = "2026-27";

export const APP_TIME_ZONE = "Asia/Kolkata";

/* Analytics */

export const PUBLIC_ANALYTICS_PAGES = [
  "/",
  "/blog",
  "/events",
  "/projects",
  "/team",
  "/webring",
  "/recruitment",
  "/privacy",
] as const;
export const PUBLIC_PAGE_VIEW_METRIC = "page_view";
export const VISITOR_COOKIE_NAME = "ccw_visitor";
export const VISITOR_COOKIE_MAX_AGE = 90 * 24 * 60 * 60;

/* Authorization */

export const ACCESS_LEVELS = ["Member", "Core Team", "Head", "Admin"] as const;
export type AccessLevel = (typeof ACCESS_LEVELS)[number];

export const AUTH_PROVIDERS = ["microsoft", "google"] as const;
export type AuthProvider = (typeof AUTH_PROVIDERS)[number];
export const AUTH_PROVIDER_LABELS: Record<AuthProvider, string> = {
  microsoft: "IITG SSO",
  google: "Google",
};
export const LOGIN_SWITCH_STATUSES = [
  "draft",
  "pending",
  "approved",
  "rejected",
  "cancelled",
  "expired",
] as const;
export type LoginSwitchStatus = (typeof LOGIN_SWITCH_STATUSES)[number];
export const LOGIN_SWITCH_RECENT_MS = 10 * 60 * 1000;
export const LOGIN_SWITCH_VALID_MS = 7 * 24 * 60 * 60 * 1000;
export const USER_SORT_FIELDS = [
  "createdAt",
  "name",
  "email",
  "access",
  "roles",
  "managedModules",
  "tenure",
  "pizza_count",
  "provider",
] as const;
export const USER_SORT_LABELS: Record<
  (typeof USER_SORT_FIELDS)[number],
  string
> = {
  createdAt: "Date added",
  name: "Name",
  email: "Email",
  access: "Access",
  roles: "Roles",
  managedModules: "Managed modules",
  tenure: "Tenure",
  pizza_count: "Pizza count",
  provider: "Sign-in method",
};

export const CLUB_POSITIONS = ["Secretary", "OC", "Projects Head"] as const;
export const HISTORICAL_CLUB_POSITIONS = [
  "Overall Projects Manager",
  "Operations Head",
  "Operations Manager",
  "Events Head",
] as const;
export const ROLE_CLUB_POSITIONS = [
  ...CLUB_POSITIONS,
  ...HISTORICAL_CLUB_POSITIONS,
] as const;
export type ClubPosition = (typeof ROLE_CLUB_POSITIONS)[number];

export const LEADERSHIP_ROLES = ROLE_CLUB_POSITIONS;
export type LeadershipRole = (typeof LEADERSHIP_ROLES)[number];

export const TEAM_ROLES = [...LEADERSHIP_ROLES, "Head", "Core Team"] as const;
export type TeamRole = (typeof TEAM_ROLES)[number];

/* Modules */

export const MODULES = [
  "Software Development",
  "Competitive Programming",
  "Machine Learning",
  "Cybersecurity",
  "Design",
] as const;

export type ModuleName = (typeof MODULES)[number];
export const HISTORICAL_MODULES = [
  "App Development",
  "Web Development",
] as const;
export const ROLE_MODULES = [...MODULES, ...HISTORICAL_MODULES] as const;
export type RoleModuleName = (typeof ROLE_MODULES)[number];

export const MODULE_POSITIONS = [
  "Head",
  "Core Team",
  "Senior Coordinator",
  "Coordinator",
  "Member",
] as const;
export type ModulePosition = (typeof MODULE_POSITIONS)[number];

export type UserRole =
  | { position: ClubPosition; module?: never }
  | { module: RoleModuleName; position: ModulePosition };

export const MODULE_ACCENTS: Record<
  ProjectModuleName | RoleModuleName,
  string
> = {
  "Software Development": "var(--module-software-accent)",
  "App Development": "var(--module-software-accent)",
  "Web Development": "var(--module-software-accent)",
  "Competitive Programming": "var(--module-cp-accent)",
  "Machine Learning": "var(--module-ml-accent)",
  Cybersecurity: "var(--module-security-accent)",
  Design: "var(--module-design-accent)",
  General: "var(--muted)",
};

export const MODULE_BARS: Record<ProjectModuleName | RoleModuleName, string> = {
  "Software Development": "var(--module-software-bar)",
  "App Development": "var(--module-software-bar)",
  "Web Development": "var(--module-software-bar)",
  "Competitive Programming": "var(--module-cp-bar)",
  "Machine Learning": "var(--module-ml-bar)",
  Cybersecurity: "var(--module-security-bar)",
  Design: "var(--module-design-bar)",
  General: "var(--muted)",
};

export const MODULE_DESCRIPTIONS: Record<RoleModuleName, string> = {
  "App Development": "Building applications for the club and beyond.",
  "Web Development": "Building responsive sites and interactive web apps.",
  "Software Development":
    "Building scalable solutions and modern applications.",
  "Competitive Programming":
    "Sharpening problem-solving skills through algorithmic contests and challenges.",
  "Machine Learning": "Harnessing data and artificial intelligence.",
  Cybersecurity: "Securing the digital frontier and exploring vulnerabilities.",
  Design: "Crafting intuitive interfaces and compelling visual experiences.",
};

const EXTRA_TAG_ACCENTS: Record<string, string> = {
  Tutorial: "var(--primary)",
  Announcement: "var(--brand-red)",
  "Event Recap": "var(--brand-ember)",
};

/* Projects */

export const PROJECT_MODULES = [...MODULES, "General"] as const;
export type ProjectModuleName = (typeof PROJECT_MODULES)[number];

export const PROJECT_STATUSES = ["Upcoming", "Ongoing", "Completed"] as const;
export type ProjectStatus = (typeof PROJECT_STATUSES)[number];

export function tagAccent(tag: string): string {
  return (
    MODULE_ACCENTS[tag as ProjectModuleName] ??
    EXTRA_TAG_ACCENTS[tag] ??
    "var(--muted)"
  );
}

/* Events */

export const EVENT_STATUSES = ["Upcoming", "Ongoing", "Completed"] as const;
export type EventStatus = (typeof EVENT_STATUSES)[number];

export const EVENT_RECURRENCE_TYPES = [
  "none",
  "daily",
  "weekly",
  "biweekly",
  "monthly",
] as const;
export type EventRecurrenceType = (typeof EVENT_RECURRENCE_TYPES)[number];

export const EVENT_PUBLICATION_STATUSES = ["draft", "published"] as const;
export type EventPublicationStatus =
  (typeof EVENT_PUBLICATION_STATUSES)[number];

/* Recruitment */

export const RECRUITMENT_SEASONS = ["Summer", "Winter"] as const;
export type RecruitmentSeason = (typeof RECRUITMENT_SEASONS)[number];
export const RECRUITMENT_MIN_YEAR = 2000;
export const RECRUITMENT_MAX_YEAR = 2200;
export const MAX_RECRUITMENT_SCHEDULE_TICKS = 12;
export const RECRUITMENT_STATUSES = ["draft", "published"] as const;
export type RecruitmentStatus = (typeof RECRUITMENT_STATUSES)[number];
export const RECRUITMENT_DOCUMENT_KINDS = ["resources", "task"] as const;
export type RecruitmentDocumentKind =
  (typeof RECRUITMENT_DOCUMENT_KINDS)[number];
export const MAX_RECRUITMENT_PDF_BYTES = 20 * 1024 * 1024;

/* Audit */

export const AUDIT_CATEGORIES = [
  "webring",
  "users",
  "blog",
  "projects",
  "events",
  "calendar",
  "files",
  "recruitment",
  "interviews",
  "notifications",
  "credits",
  "hackathons",
  "contests",
  "potd",
] as const;
export type AuditCategory = (typeof AUDIT_CATEGORIES)[number];

export const AUDIT_ACTIONS = [
  "create",
  "update",
  "delete",
  "publish",
  "upload",
  "broadcast",
  "schedule",
  "bulk_schedule",
  "sync",
  "status_change",
  "generate_bracket",
  "walkover",
] as const;
export type AuditAction = (typeof AUDIT_ACTIONS)[number];

/* Calendar */

export const CALENDAR_SCOPES = ["general", "module"] as const;
export type CalendarScope = (typeof CALENDAR_SCOPES)[number];

/* Files */
export const FILE_SHARING_LIMIT = 100;

export const UPLOAD_PREFIXES = [
  "files/",
  "files/recruitment/",
  "blog/",
  "events/",
  "projects/",
  "avatars/",
] as const;
export type UploadPrefix = (typeof UPLOAD_PREFIXES)[number];

/* CP Platforms */

export const PLATFORMS = ["codeforces", "atcoder"] as const;
export type Platform = (typeof PLATFORMS)[number];

export const PLATFORM_DISPLAY_NAMES: Record<Platform, string> = {
  codeforces: "Codeforces",
  atcoder: "AtCoder",
};

export const PLATFORM_PROFILE_URLS: Record<
  Platform,
  (handle: string) => string
> = {
  codeforces: (handle) => `https://codeforces.com/profile/${handle}`,
  atcoder: (handle) => `https://atcoder.jp/users/${handle}`,
};

export const PLATFORM_PROBLEM_URLS: Record<
  Platform,
  (contestId: string, problemIndex: string) => string
> = {
  codeforces: (contestId, index) =>
    `https://codeforces.com/problemset/problem/${contestId}/${index}`,
  atcoder: (contestId, index) =>
    `https://atcoder.jp/contests/${contestId}/tasks/${index}`,
};

export const CONTEST_PLATFORMS = [
  "codeforces",
  "atcoder",
  "codechef",
  "leetcode",
] as const;
export type ContestPlatform = (typeof CONTEST_PLATFORMS)[number];

export const CONTEST_PLATFORM_DISPLAY_NAMES: Record<ContestPlatform, string> = {
  codeforces: "Codeforces",
  atcoder: "AtCoder",
  codechef: "CodeChef",
  leetcode: "LeetCode",
};

/* POTD */

export const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000; // Offset from UTC to IST in ms

export const DIFFICULTIES = ["Easy", "Medium", "Hard"] as const;
export type Difficulty = (typeof DIFFICULTIES)[number];

export const DIFFICULTY_COLORS: Record<Difficulty, string> = {
  Easy: "#10b981",
  Medium: "#f59e0b",
  Hard: "#e11d48",
};

export const DIFFICULTY_ORDER: Record<Difficulty, number> = {
  Easy: 0,
  Medium: 1,
  Hard: 2,
};

/* Hackathons */

export const HACKATHON_STATUSES = ["active", "archived"] as const;
export type HackathonStatus = (typeof HACKATHON_STATUSES)[number];

export const HACKATHON_TEAM_STATUSES = ["open", "full", "closed"] as const;
export type HackathonTeamStatus = (typeof HACKATHON_TEAM_STATUSES)[number];

export const HACKATHON_REQUEST_TYPES = ["join_request", "invite"] as const;
export type HackathonRequestType = (typeof HACKATHON_REQUEST_TYPES)[number];

export const HACKATHON_REQUEST_STATUSES = [
  "pending",
  "accepted",
  "rejected",
] as const;
export type HackathonRequestStatus =
  (typeof HACKATHON_REQUEST_STATUSES)[number];

export const NOTIFICATION_TYPES = [
  "webring_outage",
  "team_invite",
  "join_request",
  "request_accepted",
  "request_rejected",
  "team_removed",
  "team_deleted",
  "hackathon_reminder",
  "potd_reminder",
  "announcement",
  "calendar_reminder",
  "file_shared",
] as const;
export type NotificationType = (typeof NOTIFICATION_TYPES)[number];

/* Blog */

export const BLOG_STATUSES = ["draft", "published"] as const;
export type BlogStatus = (typeof BLOG_STATUSES)[number];

export const BLOG_REVISION_SOURCES = [
  "initial_publish",
  "admin_edit",
  "approved_revision",
  "rollback",
] as const;
export type BlogRevisionSource = (typeof BLOG_REVISION_SOURCES)[number];

export const BLOG_REVISION_SOURCE_LABELS: Record<BlogRevisionSource, string> = {
  initial_publish: "Published",
  admin_edit: "Admin edit",
  approved_revision: "Approved edit",
  rollback: "Restored",
};

export const BLOG_EDITOR_API_PREFIXES = {
  admin: "/api/admin/blog",
  author: "/api/internal/blog",
} as const;
export type BlogEditorMode = keyof typeof BLOG_EDITOR_API_PREFIXES;

export const BLOG_REVISION_SUMMARY_MAX_LENGTH = 500;

export const BLOG_TAGS = [
  ...MODULES,
  "General",
  "Tutorial",
  "Event Recap",
  "Announcement",
] as const;
export type BlogTag = (typeof BLOG_TAGS)[number];

// Image upload constants
export const ALLOWED_IMAGE_EXTENSIONS = [
  ".jpg",
  ".jpeg",
  ".png",
  ".gif",
  ".webp",
  ".avif",
] as const;
export type ImageExtension = (typeof ALLOWED_IMAGE_EXTENSIONS)[number];

export const ALLOWED_IMAGE_MIME_TYPES = [
  "image/jpeg",
  "image/png",
  "image/gif",
  "image/webp",
  "image/avif",
] as const;
export type ImageMimeType = (typeof ALLOWED_IMAGE_MIME_TYPES)[number];

export const IMAGE_EXTENSION_TO_MIME: Record<ImageExtension, ImageMimeType> = {
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".avif": "image/avif",
};

// Regex fragment matching allowed image extensions
export const IMAGE_EXTENSIONS_REGEX_FRAGMENT = ALLOWED_IMAGE_EXTENSIONS.map(
  (e) => e.slice(1),
).join("|");

/* Code Runner */

export const CODE_RUNNER_LANGUAGES = ["cpp", "python"] as const;
export type CodeRunnerLanguage = (typeof CODE_RUNNER_LANGUAGES)[number];

export const CODE_RUNNER_LANGUAGE_LABELS: Record<CodeRunnerLanguage, string> = {
  cpp: "C++",
  python: "Python",
};

export const CODE_RUNNER_DEFAULT_CODE: Record<CodeRunnerLanguage, string> = {
  cpp: `#include <bits/stdc++.h>
using namespace std;

int main() {
    ios_base::sync_with_stdio(false);
    cin.tie(NULL);
    
    
    return 0;
}
`,
  python: `import sys
input = sys.stdin.readline

`,
};

export const CODE_RUNNER_TIMEOUT_MS: Record<CodeRunnerLanguage, number> = {
  cpp: 10000,
  python: 15000,
};

export type TestResultStatus = "pass" | "fail" | "error" | "tle";

export type WasmLoadState = "idle" | "downloading" | "ready" | "error";

export const CF_CONTEST_YEAR_OPTIONS = [
  { label: "Any Time (All Problems)", minContestId: 0 },
  { label: "2020 Onwards (ID ≥ 1300)", minContestId: 1300 },
  { label: "2021 Onwards (ID ≥ 1470)", minContestId: 1470 },
  { label: "2022 Onwards (ID ≥ 1620)", minContestId: 1620 },
  { label: "2023 Onwards (ID ≥ 1770)", minContestId: 1770 },
  { label: "2024 Onwards (ID ≥ 1915)", minContestId: 1915 },
  { label: "2025 Onwards (ID ≥ 2050)", minContestId: 2050 },
] as const;

/* Atlas */

export const ATLAS_RESULT_KINDS = [
  "route",
  "command",
  "module",
  "post",
  "event",
  "project",
  "team",
  "calendar",
  "file",
  "notification",
  "hackathon",
  "potd",
  "contest",
] as const;

export type AtlasResultKind = (typeof ATLAS_RESULT_KINDS)[number];

/* Contests */

export const CONTEST_RESULT_METHODS = [
  "score",
  "draw",
  "solve_time",
  "wrong_submissions",
  "penalty_time",
  "last_solve",
  "seed",
  "no_show",
  "admin",
  "bye",
  "empty",
] as const;
export type ContestResultMethod = (typeof CONTEST_RESULT_METHODS)[number];
export const CONTEST_RESULT_LABELS: Record<ContestResultMethod, string> = {
  score: "Decided by score",
  draw: "Draw",
  solve_time: "Tie decided by cumulative solve time",
  wrong_submissions: "Tie decided by fewer wrong submissions",
  penalty_time: "Tie decided by penalty time",
  last_solve: "Tie decided by last solve time",
  seed: "Tie decided by frozen seed",
  no_show: "Decided by readiness",
  admin: "Administrative override",
  bye: "Advanced by bye",
  empty: "No winner",
};

export const CONTEST_ABSENCE_LABELS: Record<string, string> = {
  opponent_absent:
    "Match awarded because the opposing team missed the ready deadline",
  both_absent: "Both teams missed the ready deadline and were eliminated",
};

export const CONTEST_TIMING = {
  startBufferSeconds: 60,
  startToleranceSeconds: 5,
  transitionLockSeconds: 5,
  heartbeatSeconds: 15,
  presenceExpirySeconds: 45,
  preparationRefreshSeconds: 5,
  cfRetryDelayMs: 5000,
  judgingPollMs: 5000,
  arenaWrongPenaltyMinutes: 20,
  cfRateWindowMs: 1000,
  syncRetentionSeconds: 3600,
  resultRedirectMs: 2000,
  workerLockMs: 600000,
  reconciliationRetryDelayMs: 2000,
  recoveryIntervalMs: 30000,
  displayRefreshMs: 1000,
  searchDebounceMs: 300,
  listingRefreshMs: 5000,
} as const;

/* Interviews */
export const INTERVIEW_STATES = ["draft", "published", "archived"] as const;
export const INTERVIEW_DECISIONS = ["Pending", "Accepted", "Rejected"] as const;
export const INTERVIEW_BRANCHES = {
  BSBE: "Biosciences and Bioengineering (BTech BSBE)",
  CL: "Chemical Engineering (BTech CL)",
  CST: "Chemical Science and Technology (BTech CST)",
  CE: "Civil Engineering (BTech CE)",
  CSE: "Computer Science and Engineering (BTech CSE)",
  DSAI: "Data Science and Artificial Intelligence (BTech DSAI)",
  ECE: "Electronics and Communication Engineering (BTech ECE)",
  EEE: "Electronics and Electrical Engineering (BTech EEE)",
  Energy: "Energy Engineering (BTech Energy)",
  EP: "Engineering Physics (BTech EP)",
  MnC: "Mathematics and Computing (BTech MnC)",
  ME: "Mechanical Engineering (BTech ME)",
  Design: "Design (BDes)",
  BS: "Biomedical Science and Engineering (BS)",
} as const;

export const CAMPUS_INTERVIEWS_PATH = "/interviews";
export const CAMPUS_AUTH_PATH = "/api/campus-auth";

/* Webring */
export const WEBRING_HANDLE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
export const WEBRING_OUTCOMES = [
  "pending",
  "approved",
  "rejected",
  "cancelled",
  "left",
] as const;
export const WEBRING_CHECKS = [
  "reachable",
  "blocked",
  "http",
  "timeout",
  "network",
  "unsafe",
  "error",
] as const;
export type WebringCheck = (typeof WEBRING_CHECKS)[number];
export const WEBRING_FAILURE_LIMIT = 3;
export const WEBRING_STATUS = {
  reachable: ["✓", "Reachable"],
  review: ["!", "Needs review"],
  unreachable: ["×", "Unreachable"],
  unchecked: ["○", "Unchecked"],
} as const;
export type WebringStatus = keyof typeof WEBRING_STATUS;
