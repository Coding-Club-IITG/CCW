import {
  canTransitionPulseQuiz,
  PULSE_EDITABLE_STATUSES,
  PULSE_LOCKED_CONFIG_PATHS,
  PULSE_QUIZ_STATUSES,
  pulseStatusPredecessors,
  type PulseQuizStatus,
} from "@/lib/pulse/constants";

// Database-level lifecycle fence for PulseQuiz (design doc §7.9–7.11).
//
// Two invariants hold for every write, whichever service or script makes it:
//   1. The deck and gameplay configuration (PULSE_LOCKED_CONFIG_PATHS) change only while
//      the stored status is draft or scheduled. Once the lobby opens they are frozen.
//   2. The status changes only along PULSE_STATUS_TRANSITIONS.
//
// Query updates can't see the stored document, so the guard narrows the filter instead:
// a write that would break an invariant simply matches nothing, and callers already treat
// "no match" as a conflict (see deckService). Both conditions are judged against the
// status *before* the write, so a single update may open the lobby (scheduled → lobby_open)
// and record final configuration in the same atomic step.

type Filter = Record<string, unknown>;

const UPDATE_OPERATORS_WITH_PATHS = [
  "$set",
  "$unset",
  "$inc",
  "$mul",
  "$min",
  "$max",
  "$push",
  "$pull",
  "$pullAll",
  "$addToSet",
  "$pop",
  "$currentDate",
  "$setOnInsert",
  "$rename",
  "$bit",
] as const;

const topLevel = (path: string) => path.split(".")[0];
const isStatus = (value: unknown): value is PulseQuizStatus =>
  typeof value === "string" &&
  (PULSE_QUIZ_STATUSES as readonly string[]).includes(value);

/** Paths an update writes, plus the status it sets (`undefined` = untouched, `null` = invalid/removed). */
export function describePulseQuizUpdate(update: unknown): {
  paths: Set<string>;
  status: PulseQuizStatus | null | undefined;
  opaque: boolean;
} {
  const paths = new Set<string>();
  let status: PulseQuizStatus | null | undefined;
  // Aggregation-pipeline updates can't be inspected cheaply: treat them as touching everything.
  if (Array.isArray(update)) return { paths, status: undefined, opaque: true };
  if (!update || typeof update !== "object")
    return { paths, status, opaque: false };

  const record = (path: string, value: unknown, operator: string | null) => {
    paths.add(topLevel(path));
    if (path !== "status") return;
    status = operator === "$unset" ? null : isStatus(value) ? value : null;
  };
  for (const [key, value] of Object.entries(
    update as Record<string, unknown>,
  )) {
    if (!key.startsWith("$")) {
      record(key, value, null);
      continue;
    }
    if (
      !(UPDATE_OPERATORS_WITH_PATHS as readonly string[]).includes(key) ||
      !value ||
      typeof value !== "object"
    )
      continue;
    for (const [path, operand] of Object.entries(
      value as Record<string, unknown>,
    )) {
      record(path, operand, key);
      // $rename writes to its target path too.
      if (key === "$rename" && typeof operand === "string")
        record(operand, undefined, key);
    }
  }
  return { paths, status, opaque: false };
}

/** Returns the filter narrowed so the update can only apply where it keeps the lifecycle invariants. */
export function guardPulseQuizUpdate(filter: Filter, update: unknown): Filter {
  const { paths, status, opaque } = describePulseQuizUpdate(update);
  const conditions: Filter[] = [];
  if (opaque || PULSE_LOCKED_CONFIG_PATHS.some((path) => paths.has(path)))
    conditions.push({ status: { $in: [...PULSE_EDITABLE_STATUSES] } });
  if (status === null) conditions.push({ status: { $in: [] } });
  else if (status !== undefined)
    conditions.push({ status: { $in: pulseStatusPredecessors(status) } });
  return conditions.length ? { $and: [filter, ...conditions] } : filter;
}

/** Field errors for a document save, given the status the document was loaded with. */
export function pulseQuizSaveViolations(input: {
  storedStatus: PulseQuizStatus;
  nextStatus: PulseQuizStatus;
  modifiedPaths: readonly string[];
}): Record<string, string> {
  const errors: Record<string, string> = {};
  const { storedStatus, nextStatus } = input;
  if (
    storedStatus !== nextStatus &&
    !canTransitionPulseQuiz(storedStatus, nextStatus)
  )
    errors.status = `A quiz can't move from ${storedStatus} to ${nextStatus}.`;
  if (!(PULSE_EDITABLE_STATUSES as readonly string[]).includes(storedStatus)) {
    for (const path of PULSE_LOCKED_CONFIG_PATHS) {
      if (input.modifiedPaths.includes(path))
        errors[path] =
          "The lobby has opened, so the deck and gameplay configuration are permanently locked.";
    }
  }
  return errors;
}
