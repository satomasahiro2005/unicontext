import type { FactOrigin, Task, TaskStatus } from '@unicontext/canonical-model';
import type {
  Citation,
  CourseRef,
  EstimatedDue,
  RecordedMarker,
  SubmissionOpening,
  UniContext,
} from '@unicontext/context-engine';
import { toCitation, uniqueCitations } from '@unicontext/provenance';
import { linkedTodoDetails } from '@unicontext/task-engine';

/** One task/assignment as shown to AI clients and the REST twin (apps/daemon `AssignmentItem`). */
export interface AssignmentItem {
  taskId: string;
  /**
   * The assignment behind the task (undefined for an exam or a self-made to-do). get_assignment
   * takes it (or taskId) and returns the full content: questions, choices, files, saved answers.
   */
  assignmentId?: string | undefined;
  title: string;
  course: CourseRef | undefined;
  dueAt: string | undefined;
  status: TaskStatus;
  taskKind: string;
  origin: FactOrigin;
  createdBy: string;
  overdue: boolean;
  hoursLeft: number | undefined;
  /**
   * Due date unknown (work with a deadline): the earliest plausible deadline, 「推定」 with its
   * basis, range and where to confirm. Plan against it; never present it as the deadline.
   */
  estimatedDue?: EstimatedDue | undefined;
  /**
   * 提出受付開始, separate from dueAt (#5): status set (at / local with offset) / not_set / not_fetched
   * / not_provided, never estimated.
   */
  opensAt: SubmissionOpening;
  evidence: string | undefined;
  /** What the student told / a recording said about it (a to-do linked to this assignment). */
  details?: string | undefined;
  citations: Citation[];
  /** Registered by an AI client (「チャットで登録」 / 「録音から」) and not confirmed by the owner. */
  recorded?: RecordedMarker | undefined;
}

export interface AssignmentFilter {
  /** Canonical offering id (identity-expanded by the task engine). */
  courseOfferingId?: string;
  /** Explicit statuses; overrides the defaults below. */
  statuses?: TaskStatus[];
  /** Default statuses are pending / in_progress / unknown; this adds submitted and completed. */
  includeCompleted?: boolean;
  /** Restrict to some task kinds (default: all). */
  kinds?: Task['taskKind'][];
  /**
   * Also list unfinished work of terms that have ended (status `expired_past_term`). Off by
   * default: such tasks are not part of what the student still has to do.
   */
  includePast?: boolean;
}

export const OPEN_TASK_STATUSES: TaskStatus[] = ['pending', 'in_progress', 'unknown'];
export const FINISHED_TASK_STATUSES: TaskStatus[] = ['submitted', 'completed'];
export const PAST_TERM_STATUS: TaskStatus = 'expired_past_term';
export const ALL_TASK_STATUSES: TaskStatus[] = [
  'pending',
  'in_progress',
  'submitted',
  'completed',
  'cancelled',
  'unknown',
  PAST_TERM_STATUS,
];

function taskCitations(uc: UniContext, t: Task): Citation[] {
  const entityIds = [t.assignmentId, t.examId].filter((x): x is NonNullable<typeof x> => !!x);
  const fromFacts = uc.resolver.facts
    .withSources(uc.resolver.facts.getMany(t.sourceFactIds))
    .flatMap((f) => (f.source ? [toCitation(f.source, uc.timezone)] : []));
  return uniqueCitations([...uc.context.citationsFor(entityIds), ...fromFacts]);
}

/** Tasks as AssignmentItems, due-date order (undated last, with estimates). Shared with the daemon's REST twin. */
export function buildAssignments(uc: UniContext, filter: AssignmentFilter = {}): AssignmentItem[] {
  const base =
    filter.statuses && filter.statuses.length > 0
      ? filter.statuses
      : filter.includeCompleted
        ? [...OPEN_TASK_STATUSES, ...FINISHED_TASK_STATUSES]
        : OPEN_TASK_STATUSES;
  const statuses =
    filter.includePast && !base.includes(PAST_TERM_STATUS) ? [...base, PAST_TERM_STATUS] : base;
  const now = uc.clock.now().getTime();
  const estimate = uc.context.dueEstimator();
  return uc.tasks
    .list({
      statuses,
      ...(filter.courseOfferingId ? { courseOfferingId: filter.courseOfferingId } : {}),
    })
    .filter((t) => !filter.kinds || filter.kinds.includes(t.taskKind))
    .map((t): AssignmentItem => {
      const hoursLeft = t.dueAt
        ? Math.round(((new Date(t.dueAt).getTime() - now) / 3_600_000) * 10) / 10
        : undefined;
      const recorded = uc.context.recordedMarker(t);
      const estimatedDue =
        t.dueAt || !OPEN_TASK_STATUSES.includes(t.status) ? undefined : estimate(t);
      return {
        taskId: t.id,
        ...(t.assignmentId ? { assignmentId: t.assignmentId } : {}),
        title: t.title,
        course: uc.context.courseRef(t.courseOfferingId),
        dueAt: t.dueAt,
        status: t.status,
        taskKind: t.taskKind,
        origin: t.origin,
        createdBy: t.createdBy,
        overdue: t.status !== PAST_TERM_STATUS && hoursLeft !== undefined && hoursLeft < 0,
        hoursLeft,
        ...(estimatedDue ? { estimatedDue } : {}),
        opensAt: uc.context.submissionOpening(t.assignmentId),
        evidence: t.evidence ?? recorded?.evidence,
        ...(() => {
          const details = linkedTodoDetails(t.notes);
          return details ? { details } : {};
        })(),
        citations: taskCitations(uc, t),
        ...(recorded ? { recorded } : {}),
      };
    });
}
