import type { RawItem, SyncInput, SyncResult } from '@unicontext/connector-sdk';
import {
  AuthRequiredError,
  classifyNoticeImportance,
  type Clock,
  contentHash,
  type Logger,
  OfflineError,
  PolicyViolationError,
  RateLimitedError,
  sha256,
  zonedParts,
} from '@unicontext/core';
import type { ContactKind, LcuDeploymentProfile } from './deployment.js';
import {
  type AssignmentRow,
  parseAssignmentDetail,
  parseAssignmentList,
} from './parsers/assignments.js';
import { parseCalendarEvents } from './parsers/calendar.js';
import {
  parsePersonalQuestion,
  parseReferenceBoard,
  parseReferenceList,
} from './parsers/references.js';
import {
  type NoticeListRow,
  noticeKey,
  parseNoticeAttachments,
  parseNoticeDetail,
  parseNoticeList,
} from './parsers/notices.js';
import {
  type AttendanceRow,
  type ExamRow,
  parseAttendance,
  parseExamTimetable,
} from './parsers/records.js';
import {
  type CreditRequirements,
  type GradeRow,
  gradeTableColumns,
  gradeViewKind,
  parseCreditRequirements,
  parseGradeMarkers,
  parseGrades,
  selectedOption,
} from './parsers/grades.js';
import {
  activeSemesterLabel,
  type OffGridEntry,
  parseTimetablePage,
  type TimetableEntry,
} from './parsers/timetable.js';
import {
  type AssignmentDetailPayload,
  type AssignmentPayload,
  type ClassSubject,
  type CoursePayload,
  type ImportantNotice,
  type NoticeDetailPayload,
  type NoticePayload,
  type ReferencePayload,
  RAW_TYPES,
} from './schemas.js';
import {
  type LcuPage,
  type LcuSession,
  OnDemandNoticePermit,
  SessionRestartedError,
} from './session.js';
import { parseSubjectText, splitTitleClass, titleKey } from './text.js';
import {
  composeVersion,
  pluginFingerprint,
  type ScriptFingerprint,
  scriptFingerprint,
  scriptMatches,
  VERSION_PRODUCT,
} from './version.js';

export interface LcuSyncOptions {
  academicYear: number;
  /** Semester codes to read (timetable, exams, class subject lists). */
  semesters: string[];
  grades: boolean;
  attendance: boolean;
  /** Read 授業参考情報 (on when omitted). */
  references?: boolean;
  noticeDetails: boolean;
  maxNoticeDetailsPerRun: number;
  /**
   * Open notices that are unread in LCU too (LCU marks them read; UniContext keeps them unread).
   * The session must have been created with `openUnreadNoticesInSync` as well. Off when omitted;
   * the adapter resolves the config (default on).
   */
  openUnreadNotices?: boolean;
  /** Unread notices that are neither course-linked nor high importance opened per run. */
  maxUnreadNoticesPerRun?: number;
  /** Read each assignment's own screen (本文, 参考資料). Off when omitted. */
  assignmentDetails?: boolean;
  maxAssignmentDetailsPerRun?: number;
}

export interface AssignmentCacheEntry {
  /** Hash of the list row the detail was read for. */
  rowHash: string;
  detail: AssignmentDetailPayload;
}

export interface NoticeCacheEntry {
  /** Hash of the list row (without row index / read state). */
  rowHash: string;
  detail?: NoticeDetailPayload;
}

export interface VersionState {
  plugins: string;
  script?: ScriptFingerprint;
  version: string;
}

/** Persisted in SyncCursor.extra. */
export interface LcuCursorExtra {
  notices?: Record<string, NoticeCacheEntry>;
  assignments?: Record<string, AssignmentCacheEntry>;
  version?: VersionState;
}

export interface LcuSyncContext {
  session: LcuSession;
  deployment: LcuDeploymentProfile;
  options: LcuSyncOptions;
  clock: Clock;
  timezone: string;
  logger: Logger;
  /** Product name reported in SyncResult.productVersion. */
  product: string;
  /** Adapter-owned caches (seeded from the cursor). */
  noticeCache: Map<string, NoticeCacheEntry>;
  /** Assignment screens read so far, by submissionSeq (seeded from the cursor). */
  assignmentCache?: Map<string, AssignmentCacheEntry>;
  /** Called after each fetched notice detail (checkpoint: a cut-off backfill resumes from here). */
  onNoticeDetail?: ((key: string, entry: NoticeCacheEntry) => void | Promise<void>) | undefined;
  version: VersionState | undefined;
}

export interface LcuSyncOutcome {
  result: SyncResult;
  version: VersionState | undefined;
  stats: {
    noticeDetailsFetched: number;
    noticeDetails: NoticeDetailStats;
    steps: Record<string, 'ok' | 'failed' | 'skipped'>;
  };
}

export interface NoticeDetailStats {
  /** Details read this run (read and, with openUnreadNotices, unread notices). */
  fetched: number;
  /** Of `fetched`: notices that were unread in LCU (opening them marked them read there). */
  unreadOpened: number;
  failed: number;
  /** Unread notices still without a body (openUnreadNotices off, or over this run's budget). */
  unreadNotOpened: number;
  /** Notices left for a later run by this run's budget (read ones, and unread ones to be opened). */
  pending: number;
  /** fileUpload/load calls that returned a file list. */
  attachmentLists: number;
}

const MAX_DETAIL_BODY = 20_000;

function shortHash(...parts: string[]): string {
  return sha256(parts.join('\u0000')).slice(0, 16);
}

export { noticeKey };

function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function isFatal(e: unknown): boolean {
  return (
    e instanceof AuthRequiredError ||
    e instanceof PolicyViolationError ||
    e instanceof RateLimitedError ||
    e instanceof OfflineError ||
    (e instanceof Error && e.name === 'AbortError')
  );
}

interface OfferingRec {
  key: string;
  year: number;
  subjectCode: string;
  classCode: string;
  title: string;
  className?: string;
  semesterCode?: string;
  subjectList?: ClassSubject;
  entries: TimetableEntry[];
  /** From the 時間割外講義 / 集中講義 lists. */
  offGrid?: OffGridEntry;
}

/** Title → offering resolution inside this source (deterministic, best effort). */
class OfferingIndex {
  private readonly byTitle = new Map<string, OfferingRec[]>();
  constructor(readonly recs: OfferingRec[]) {
    for (const r of recs) {
      const k = titleKey(r.title);
      this.byTitle.set(k, [...(this.byTitle.get(k) ?? []), r]);
    }
  }

  resolve(
    title: string | undefined,
    className?: string,
    semesterCode?: string,
  ): OfferingRec | undefined {
    if (!title) return undefined;
    let list = this.byTitle.get(titleKey(title)) ?? [];
    if (list.length > 1 && semesterCode) {
      const sameTerm = list.filter((r) => r.semesterCode === semesterCode);
      if (sameTerm.length) list = sameTerm;
    }
    if (list.length === 1) return list[0];
    if (list.length > 1 && className) {
      const hits = list.filter((r) => r.className && titleKey(r.className) === titleKey(className));
      if (hits.length === 1) return hits[0];
    }
    return undefined;
  }

  /** Resolve 「科目名(クラス)\n学期/曜日・時限…」. */
  resolveSubjectText(text: string | undefined): OfferingRec | undefined {
    const s = text ? parseSubjectText(text) : undefined;
    return s ? this.resolve(s.title, s.className) : undefined;
  }

  bySubjectCode(code: string, semesterCode?: string): OfferingRec | undefined {
    let hits = this.recs.filter((r) => r.subjectCode === code);
    if (hits.length > 1 && semesterCode) {
      const sameTerm = hits.filter((r) => r.semesterCode === semesterCode);
      if (sameTerm.length) hits = sameTerm;
    }
    return hits.length === 1 ? hits[0] : undefined;
  }
}

/**
 * One sync run over LCU-Web: JSON endpoints first, then the HTML screens, all through the single
 * serial session. Each step restarts once after a mid-step re-authentication; a step that fails
 * otherwise is reported as a warning and its types are not marked complete (no false deletions).
 */
export async function runLcuSync(ctx: LcuSyncContext, input: SyncInput): Promise<LcuSyncOutcome> {
  // While a sync runs the session refuses to open unread notices unless it was created with
  // openUnreadNoticesInSync, and then only the ones this sync issued a permit for.
  return ctx.session.duringSync(() => runLcuSyncSteps(ctx, input));
}

async function runLcuSyncSteps(ctx: LcuSyncContext, input: SyncInput): Promise<LcuSyncOutcome> {
  const { session, deployment: d, options: o } = ctx;
  const items = new Map<string, RawItem>();
  const warnings: string[] = [];
  const steps: Record<string, 'ok' | 'failed' | 'skipped'> = {};
  const add = (item: RawItem): void => {
    items.set(`${item.sourceType}\u0000${item.externalId}`, item);
  };

  const step = async <T>(name: string, fn: () => Promise<T>): Promise<T | undefined> => {
    for (let attempt = 0; ; attempt++) {
      try {
        const v = await fn();
        steps[name] = 'ok';
        return v;
      } catch (e) {
        if (e instanceof SessionRestartedError && attempt === 0) continue;
        if (isFatal(e)) throw e;
        steps[name] = 'failed';
        warnings.push(`${name}: ${errorMessage(e)}`);
        ctx.logger.warn('LiveCampusU step failed', { step: name, error: errorMessage(e) });
        return undefined;
      }
    }
  };

  session.beginRun(input.signal);

  // 0. Landing page: tokens + product version (§72).
  const landing = await session.bootstrap();
  const version = await detectVersion(ctx, landing, warnings);

  const now = ctx.clock.now();
  const zp = zonedParts(now, ctx.timezone);

  // 1. JSON endpoints (research §1.7).
  const important =
    (await step('importantNotice', async () => {
      const v = await session.getJson(d.endpoints.importantNotice);
      if (!Array.isArray(v)) throw new Error('importantNotice did not return an array');
      return v as unknown[];
    })) ?? undefined;

  const submissionInfo = await step('submissionInformation', async () => {
    const v = await session.getJson(d.endpoints.submissionInformation);
    if (!Array.isArray(v)) throw new Error('submissionInformation did not return an array');
    return v as unknown[];
  });
  if (submissionInfo) {
    for (const raw of submissionInfo) {
      const rec = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
      const seq = rec.submissionSeq;
      const title = typeof rec.title === 'string' ? rec.title : undefined;
      const deadline = [rec.submittalEndDate, rec.deadline, rec.submittalTerm].find(
        (x): x is string => typeof x === 'string',
      );
      const externalId =
        typeof seq === 'string' || typeof seq === 'number'
          ? String(seq)
          : `h-${contentHash(raw).slice(0, 16)}`;
      add({
        sourceType: RAW_TYPES.submissionInfo,
        externalId,
        payload: {
          item: raw,
          extracted: {
            ...(seq !== undefined ? { submissionSeq: String(seq) } : {}),
            ...(title ? { title } : {}),
            ...(deadline ? { deadline } : {}),
          },
          source: {
            screen: d.screens.home,
            selector: `submissionInformation[submissionSeq=${externalId}]`,
          },
        },
      });
    }
  }

  const warningNotices = await step('warningNoticeInformation', async () => {
    const v = await session.getJson(d.endpoints.warningNotice);
    if (!Array.isArray(v)) throw new Error('warningNoticeInformation did not return an array');
    return v as unknown[];
  });
  if (warningNotices) {
    for (const raw of warningNotices) {
      if (!raw || typeof raw !== 'object') continue;
      // warningNoticeRequestPath is an opaque, session-bound request path: never stored.
      const { warningNoticeRequestPath: _drop, ...item } = raw as Record<string, unknown>;
      const id =
        typeof item.warningNoticeId === 'string' && item.warningNoticeId
          ? item.warningNoticeId
          : `h-${contentHash(item.warningNoticeName ?? item).slice(0, 16)}`;
      const months = Array.isArray(item.warningNoticeInformationDateList)
        ? (item.warningNoticeInformationDateList as Record<string, unknown>[])
            .map((e) => Number(e.warningNoticeContentMonth))
            .filter((m) => m >= 1 && m <= 12)
        : [];
      add({
        sourceType: RAW_TYPES.warningNotice,
        externalId: id,
        payload: {
          item,
          year: inferYear(months[0] ?? zp.month, zp.year, zp.month),
          source: {
            screen: d.screens.home,
            selector: `warningNoticeInformation[warningNoticeId=${id}]`,
          },
        },
      });
    }
  }

  // 2. スケジュール → 時間割 (both semesters) → 試験時間割.
  const calendar: Record<string, unknown>[] = [];
  const timetable = new Map<string, TimetableEntry[]>();
  const offGrid = new Map<string, OffGridEntry[]>();
  const exams = new Map<string, ExamRow[]>();
  let examsOk = false;
  let semestersVerified = true;
  const semesterName = (code: string | undefined): string | undefined =>
    d.semesters.find((s) => s.code === code)?.name;
  /** False when the page shows another semester than the one requested (switch did not apply). */
  const showsSemester = (html: string, sem: string, screen: string): boolean => {
    const shown = activeSemesterLabel(html);
    const want = semesterName(sem);
    if (!shown || !want || shown === want) return true;
    semestersVerified = false;
    warnings.push(
      `${screen}: asked for semester ${want} but the page shows ${shown}; its rows were skipped`,
    );
    return false;
  };
  await step('timetable', async () => {
    calendar.length = 0;
    timetable.clear();
    offGrid.clear();
    exams.clear();
    examsOk = false;
    semestersVerified = true;
    const sched = await session.open(d.screens.scheduler);
    const cal = parseCalendarEvents(sched.html);
    if (cal.error) warnings.push(`calendar events: ${cal.error}`);
    calendar.push(...(cal.events as Record<string, unknown>[]));
    await session.post(d.actions.schedulerToTimetable);
    for (const sem of o.semesters) {
      const page = await session.post(d.actions.timetableChangeSemester, [
        [d.actions.semesterField, sem],
      ]);
      if (!showsSemester(page.html, sem, 'timetable')) continue;
      const parsed = parseTimetablePage(page.html);
      timetable.set(sem, parsed.entries);
      offGrid.set(sem, parsed.offGrid);
    }
    try {
      await session.post(d.actions.timetableToExams);
      for (const sem of o.semesters) {
        const page = await session.post(d.actions.examChangeSemester, [
          [d.actions.semesterField, sem],
        ]);
        if (!showsSemester(page.html, sem, 'examTimetable')) continue;
        exams.set(sem, parseExamTimetable(page.html));
      }
      examsOk = semestersVerified;
    } catch (e) {
      if (e instanceof SessionRestartedError || isFatal(e)) throw e;
      warnings.push(`examTimetable: ${errorMessage(e)}`);
    }
  });
  const timetableOk = steps.timetable === 'ok' && semestersVerified;

  // 3. 課題・アンケートリスト (full list) + getClassSubjectList (JSON, X-CSRF-TOKEN).
  let assignmentRows: ListedAssignmentRow[] = [];
  const subjectLists = new Map<string, ClassSubject[]>();
  let subjectListsOk = false;
  await step('assignments', async () => {
    subjectLists.clear();
    subjectListsOk = false;
    assignmentRows = await readAssignmentRows(session, d, o.academicYear);
    const f = d.forms.classSubjectList;
    for (const sem of o.semesters) {
      const v = await session.postJson(d.endpoints.classSubjectList, {
        ...f.extra,
        [f.yearField]: String(o.academicYear),
        [f.semesterField]: sem,
      });
      if (!Array.isArray(v)) throw new Error('getClassSubjectList did not return an array');
      subjectLists.set(
        sem,
        v.filter(
          (x): x is ClassSubject =>
            !!x && typeof x === 'object' && typeof (x as ClassSubject).value === 'string',
        ),
      );
    }
    subjectListsOk = true;
  });
  const assignmentsOk = steps.assignments === 'ok';

  // Courses: union of timetable cells, off-grid lists and enrolled class subjects.
  const offerings = buildOfferings(o, timetable, offGrid, subjectLists);
  const index = new OfferingIndex([...offerings.values()]);
  for (const rec of offerings.values()) {
    add({
      sourceType: RAW_TYPES.course,
      externalId: rec.key,
      payload: coursePayload(d, rec, semesterName(rec.semesterCode)),
    });
  }

  // 3b. Each assignment's own screen (本文, 参考資料 names): new or changed rows, and accepting ones
  // daily. Accepting ones first; the rest follow in later runs over the budget.
  const assignmentCache = ctx.assignmentCache ?? new Map<string, AssignmentCacheEntry>();
  if (assignmentsOk && o.assignmentDetails && d.actions.assignmentRowSelect) {
    await step('assignmentDetails', () =>
      readAssignmentDetails(ctx, assignmentRows, assignmentCache, warnings),
    );
    const listed = new Set(assignmentRows.map((r) => r.submissionSeq));
    for (const k of [...assignmentCache.keys()]) if (!listed.has(k)) assignmentCache.delete(k);
  } else steps.assignmentDetails = 'skipped';

  for (const r of assignmentRows) {
    const off = index.resolveSubjectText(r.subjectText);
    add(
      assignmentItem(
        d,
        o.academicYear,
        r,
        off ? { offeringKey: off.key, offeringTitle: off.title } : {},
        assignmentCache.get(r.submissionSeq)?.detail,
      ),
    );
  }

  // 授業参考情報: select every enrolled course, then read its boards and shared-file widgets.
  // A failed course leaves its prior raw item untouched because this type is not marked complete.
  if (
    o.references !== false &&
    d.screens.referenceList &&
    d.screens.referenceBoard &&
    d.actions.referenceInit &&
    d.actions.referenceSelectSubject &&
    d.actions.referenceSelectBoard &&
    subjectListsOk
  ) {
    await step('references', async () => {
      let failed = 0;
      for (const rec of offerings.values()) {
        const value = rec.subjectList?.value;
        const semester = rec.semesterCode;
        if (!value || !semester) continue;
        try {
          const select = async () => {
            await session.openReferenceList();
            const page = await session.selectReferenceCourse(rec.year, semester, value);
            const parsed = parseReferenceList(page.html);
            if (!parsed) throw new Error('the reference list did not open');
            return parsed;
          };
          const list = await select();
          const folders: ReferencePayload['folders'] = [];
          for (const folder of list.folders) {
            const files = parseNoticeAttachments(await session.loadReferenceFiles(folder.loadPath));
            if (!files) throw new Error(`shared-file list failed: ${folder.name}`);
            folders.push({ name: folder.name, files, filesComplete: true });
          }
          const boards: ReferencePayload['boards'] = [];
          for (const row of list.boards) {
            await select();
            const page = await session.openReferenceBoard(row.rowIndex);
            let detail = parseReferenceBoard(page.html);
            if (!detail) throw new Error(`board detail failed: ${row.title}`);
            if (detail.comments.length < row.commentCount && d.actions.referenceShowAllComments) {
              detail = parseReferenceBoard((await session.showAllReferenceComments()).html);
              if (!detail || detail.comments.length < row.commentCount)
                throw new Error(`board comments were incomplete: ${row.title}`);
            }
            const files = detail.attachmentLoadPath
              ? parseNoticeAttachments(await session.loadReferenceFiles(detail.attachmentLoadPath))
              : [];
            if (!files) throw new Error(`board file list failed: ${row.title}`);
            const comments: ReferencePayload['boards'][number]['comments'] = [];
            for (const comment of detail.comments) {
              const attached = comment.attachmentLoadPath
                ? parseNoticeAttachments(
                    await session.loadReferenceFiles(comment.attachmentLoadPath),
                  )
                : [];
              if (!attached) throw new Error(`comment file list failed: ${row.title}`);
              comments.push({
                key: comment.key,
                author: comment.author,
                posted: comment.posted,
                body: comment.body,
                attachments: attached,
              });
            }
            boards.push({
              title: row.title,
              body: detail.body,
              updated: row.updated,
              commentCount: row.commentCount,
              links: detail.links,
              attachments: files,
              attachmentsComplete: true,
              comments,
            });
          }
          const personalQuestions: ReferencePayload['personalQuestions'] = [];
          for (const row of list.questions) {
            await select();
            const detail = parsePersonalQuestion(
              (await session.openPersonalQuestion(row.rowIndex)).html,
            );
            if (!detail) throw new Error(`personal question detail failed: ${row.title}`);
            personalQuestions.push({
              title: row.title,
              status: row.status,
              updated: row.updated,
              question: detail.question,
              answer: detail.answer,
            });
          }
          add({
            sourceType: RAW_TYPES.reference,
            externalId: rec.key,
            payload: {
              offeringKey: rec.key,
              year: rec.year,
              semester,
              classSubject: value,
              boards,
              folders,
              links: list.links,
              faqs: list.faqs,
              personalQuestions,
              source: { screen: d.screens.referenceList! },
            } satisfies ReferencePayload,
          });
        } catch (e) {
          if (e instanceof SessionRestartedError || isFatal(e)) throw e;
          failed++;
          warnings.push(`reference ${rec.key}: ${errorMessage(e)}`);
        }
      }
      if (failed) throw new Error(`${failed} course reference lists failed`);
    });
  } else steps.references = 'skipped';

  for (const ev of calendar) {
    const title = String(ev.title);
    const start = String(ev.start);
    const listType = typeof ev.listType === 'string' ? ev.listType : undefined;
    const externalId = `c-${shortHash(listType ?? '', start, title)}`;
    add({
      sourceType: RAW_TYPES.calendarEvent,
      externalId,
      payload: {
        title,
        start,
        ...(typeof ev.end === 'string' ? { end: ev.end } : {}),
        ...(typeof ev.allDay === 'boolean' ? { allDay: ev.allDay } : {}),
        ...(listType ? { listType } : {}),
        event: ev,
        source: { screen: d.screens.scheduler, selector: `events[start=${start}]` },
      },
    });
  }

  for (const [sem, rows] of exams) {
    for (const r of rows) add(examItem(d, o.academicYear, sem, r, index));
  }

  // 4. 出欠 (counts per course).
  let attendanceOk = false;
  if (o.attendance) {
    const rows = await step('attendance', async () => {
      const page = await session.open(d.screens.attendance);
      const action = d.actions.attendanceSearch;
      const form = d.forms.attendanceSearch;
      // The screen opens on the current semester only; search each configured semester.
      if (!action || form.length === 0)
        return parseAttendance(page.html).map((r) => ({ r, sem: undefined }));
      const out: { r: AttendanceRow; sem: string | undefined }[] = [];
      for (const sem of o.semesters) {
        const fields = form.map(
          ([k, v]) =>
            [
              k,
              v.replaceAll('{year}', String(o.academicYear)).replaceAll('{semester}', sem),
            ] as const,
        );
        const res = await session.post(action, fields);
        out.push(...parseAttendance(res.html).map((r) => ({ r, sem })));
      }
      return out;
    });
    if (rows) {
      attendanceOk = true;
      for (const { r, sem } of rows) add(attendanceItem(d, r, index, sem));
    }
  } else steps.attendance = 'skipped';

  // 5. 連絡: importantNotice JSON + 連絡一覧 HTML, details only for READ rows that changed.
  const noticeOutcome = await syncNotices(
    ctx,
    important as ImportantNotice[] | undefined,
    index,
    step,
    warnings,
  );
  for (const it of noticeOutcome.items) add(it);

  // 6. 成績 (opt-in): every graded attempt of every year (failed ones and re-exams included),
  // in the 履修中含む view when the deployment has it, then 単位修得情報 (requirement status).
  let gradesOk = false;
  let requirementsOk = false;
  if (o.grades) {
    const got = await step('grades', async () => {
      await session.open(d.screens.gradeDashboard);
      let page = await session.post(d.actions.gradesFromDashboard);
      const markers = parseGradeMarkers(page.html);
      let view = gradeViewKind(page.html);
      const a = d.actions;
      if (a.gradesChangeKind && a.gradesKindIncludingInProgress && view !== 'includingInProgress') {
        const req = selectedOption(page.html, 'requirementTypeCode');
        const switched = await session.post(a.gradesChangeKind, [
          [a.gradesKindField, a.gradesKindIncludingInProgress],
          ...(req ? ([['requirementTypeCode', req.value]] as const) : []),
        ]);
        const switchedView = gradeViewKind(switched.html);
        if (switchedView === 'includingInProgress' || gradeTableColumns(switched.html).length) {
          page = switched;
          view = switchedView;
        }
        if (switchedView !== 'includingInProgress')
          warnings.push(
            'grades: the 履修中含む view did not open; registered courses without a grade may be missing',
          );
      }
      const rows = parseGrades(page.html, markers);
      if (rows.length === 0 && gradeTableColumns(page.html).length === 0)
        throw new Error('the grade table (th#subjectCode) was not found on the grade screen');
      let requirements: CreditRequirements | undefined;
      if (a.gradesToRequirements && d.screens.creditRequirements) {
        try {
          const req = await session.post(a.gradesToRequirements, [
            ['rowIndex', ''],
            ['viewRowIndexArray', ''],
          ]);
          requirements = parseCreditRequirements(req.html);
          if (!requirements) throw new Error('the requirement table was not found');
        } catch (e) {
          if (e instanceof SessionRestartedError || isFatal(e)) throw e;
          warnings.push(`creditRequirements: ${errorMessage(e)}`);
        }
      }
      return { rows, markers, view, requirements };
    });
    if (got) {
      gradesOk = true;
      for (const r of got.rows) add(gradeItem(d, r, index, got.view));
      if (got.requirements) {
        requirementsOk = true;
        add({
          sourceType: RAW_TYPES.creditRequirements,
          externalId: got.requirements.requirementType?.code ?? 'default',
          payload: {
            ...got.requirements,
            ...(got.markers.length ? { markers: got.markers } : {}),
            source: { screen: d.screens.creditRequirements ?? d.screens.grades },
          },
        });
      }
    }
  } else steps.grades = 'skipped';

  try {
    await session.persistCookies();
  } catch (e) {
    warnings.push(`could not persist rotated session cookies: ${errorMessage(e)}`);
  }

  const complete: string[] = [];
  if (timetableOk && assignmentsOk && subjectListsOk) complete.push(RAW_TYPES.course);
  if (assignmentsOk) complete.push(RAW_TYPES.assignment);
  if (timetableOk && examsOk) complete.push(RAW_TYPES.exam);
  if (submissionInfo) complete.push(RAW_TYPES.submissionInfo);
  if (warningNotices) complete.push(RAW_TYPES.warningNotice);
  if (noticeOutcome.listOk) complete.push(RAW_TYPES.notice);
  if (steps.references === 'ok') complete.push(RAW_TYPES.reference);
  // Disabled opt-in types are complete with zero items: previously synced rows are removed.
  if (attendanceOk || !o.attendance) complete.push(RAW_TYPES.attendance);
  if (gradesOk || !o.grades) complete.push(RAW_TYPES.grade);
  if (requirementsOk || !o.grades) complete.push(RAW_TYPES.creditRequirements);

  const notices: Record<string, NoticeCacheEntry> = {};
  for (const [k, v] of ctx.noticeCache) notices[k] = v;
  const assignmentDetails: Record<string, AssignmentCacheEntry> = {};
  for (const [k, v] of assignmentCache) assignmentDetails[k] = v;
  const extra: LcuCursorExtra = {
    notices,
    ...(assignmentCache.size ? { assignments: assignmentDetails } : {}),
    ...(version ? { version } : {}),
  };

  return {
    result: {
      items: [...items.values()],
      cursor: { lastModified: now.toISOString(), extra: extra as Record<string, unknown> },
      hasMore: false,
      ...(complete.length ? { complete: { sourceTypes: complete } } : {}),
      ...(version ? { productVersion: { product: ctx.product, version: version.version } } : {}),
      ...(warnings.length ? { warnings } : {}),
    },
    version,
    stats: {
      noticeDetailsFetched: noticeOutcome.details.fetched,
      noticeDetails: noticeOutcome.details,
      steps,
    },
  };
}

/** Year for a month/day without a year: the one closest to now. */
export function inferYear(month: number, nowYear: number, nowMonth: number): number {
  if (month - nowMonth > 6) return nowYear - 1;
  if (nowMonth - month > 6) return nowYear + 1;
  return nowYear;
}

async function detectVersion(
  ctx: LcuSyncContext,
  landing: LcuPage,
  warnings: string[],
): Promise<VersionState | undefined> {
  const plugins = pluginFingerprint(landing.html);
  if (!plugins) return ctx.version;
  const prev = ctx.version;
  if (prev && prev.plugins === plugins && prev.script) return prev;
  // Fingerprint missing or changed: check the static script once (an extra GET).
  const path = ctx.deployment.endpoints.commonScript;
  const known = ctx.deployment.version.scripts.find((s) => s.path === path);
  let script: ScriptFingerprint | undefined;
  try {
    script = scriptFingerprint(path, await ctx.session.getBytes(path));
  } catch (e) {
    // A static file; a failure (or a session restart) only skips the extra check.
    if (isFatal(e)) throw e;
    warnings.push(`version check (${path}): ${errorMessage(e)}`);
  }
  const state: VersionState = {
    plugins,
    ...(script ? { script } : {}),
    version: composeVersion(plugins, script, script ? scriptMatches(script, known) : true),
  };
  return state;
}

function buildOfferings(
  o: LcuSyncOptions,
  timetable: Map<string, TimetableEntry[]>,
  offGrid: Map<string, OffGridEntry[]>,
  subjectLists: Map<string, ClassSubject[]>,
): Map<string, OfferingRec> {
  const out = new Map<string, OfferingRec>();
  const get = (year: number, code: string, cls: string, title: string): OfferingRec => {
    const key = `${year}-${code}-${cls}`;
    let rec = out.get(key);
    if (!rec) {
      rec = { key, year, subjectCode: code, classCode: cls, title, entries: [] };
      out.set(key, rec);
    }
    return rec;
  };
  for (const [sem, entries] of timetable) {
    for (const e of entries) {
      const rec = get(e.year ?? o.academicYear, e.subjectCode, e.classCode, e.title);
      rec.semesterCode ??= e.semesterCode ?? sem;
      if (!rec.entries.some((x) => x.week === e.week && x.period === e.period)) rec.entries.push(e);
    }
  }
  for (const [sem, list] of offGrid) {
    for (const e of list) {
      const rec = get(e.year ?? o.academicYear, e.subjectCode, e.classCode, e.title);
      rec.semesterCode ??= e.semesterCode ?? sem;
      rec.offGrid ??= e;
    }
  }
  for (const [sem, list] of subjectLists) {
    for (const s of list) {
      const [code, cls] = s.value.split('_');
      if (!code || !/^\w+$/.test(code)) continue;
      const tc = splitTitleClass(s.label);
      const rec = get(o.academicYear, code, cls ?? '', tc.title);
      rec.subjectList = s;
      rec.semesterCode ??= sem;
      if (tc.className) rec.className = tc.className;
    }
  }
  for (const rec of out.values())
    rec.entries.sort((a, b) => a.week - b.week || a.period - b.period);
  return out;
}

function coursePayload(
  d: LcuDeploymentProfile,
  rec: OfferingRec,
  termName: string | undefined,
): CoursePayload {
  const first = rec.entries[0];
  const og = rec.offGrid;
  const rooms = [...new Set(rec.entries.map((e) => e.room).filter((r): r is string => !!r))];
  const scheduleType: CoursePayload['scheduleType'] = first ? 'regular' : og ? og.kind : undefined;
  const retake = /再履修/.test(rec.className ?? '') || undefined;
  const info = first ?? og;
  return {
    key: rec.key,
    year: rec.year,
    ...(rec.semesterCode ? { semesterCode: rec.semesterCode } : {}),
    ...(termName ? { termName } : {}),
    subjectCode: rec.subjectCode,
    classCode: rec.classCode,
    title: rec.title,
    ...(rec.className ? { className: rec.className } : {}),
    ...(rec.subjectList ? { subjectList: rec.subjectList } : {}),
    ...(scheduleType ? { scheduleType } : {}),
    ...(retake ? { retake } : {}),
    ...(info
      ? {
          timetable: {
            ...(info.teacher ? { teacher: info.teacher } : {}),
            ...(info.credits !== undefined ? { credits: info.credits } : {}),
            ...(info.numbering ? { numbering: info.numbering } : {}),
            ...(info.campus ? { campus: info.campus } : {}),
            ...(first
              ? rooms.length === 1 && rooms[0]
                ? { room: rooms[0] }
                : {}
              : og?.room
                ? { room: og.room }
                : {}),
            flags: info.flags,
            slots: rec.entries.map((e) => ({
              week: e.week,
              period: e.period,
              ...(e.room ? { room: e.room } : {}),
              ...(e.campus ? { campus: e.campus } : {}),
              selector: e.selector,
            })),
          },
        }
      : {}),
    source: info
      ? { screen: d.screens.timetable, selector: info.selector }
      : {
          screen: d.screens.assignmentList,
          selector: `getClassSubjectList[value=${rec.subjectCode}_${rec.classCode}]`,
        },
  };
}

function examItem(
  d: LcuDeploymentProfile,
  year: number,
  sem: string,
  r: ExamRow,
  index: OfferingIndex,
): RawItem {
  const tc = splitTitleClass(r.subject);
  const off = index.resolve(tc.title, tc.className, sem);
  return {
    sourceType: RAW_TYPES.exam,
    externalId: `x-${shortHash(sem, r.subject, r.date ?? '', r.period ?? '', r.time ?? '')}`,
    payload: {
      year,
      semesterCode: sem,
      subject: r.subject,
      ...(r.date ? { date: r.date } : {}),
      ...(r.period ? { period: r.period } : {}),
      ...(r.time ? { time: r.time } : {}),
      ...(r.room ? { room: r.room } : {}),
      ...(r.teacher ? { teacher: r.teacher } : {}),
      cells: r.cells,
      context: off ? { offeringKey: off.key, offeringTitle: off.title } : {},
      source: { screen: d.screens.examTimetable, selector: `tr[subject="${r.subject}"]` },
    },
  };
}

function attendanceItem(
  d: LcuDeploymentProfile,
  r: AttendanceRow,
  index: OfferingIndex,
  sem: string | undefined,
): RawItem {
  const tc = splitTitleClass(r.subject);
  const off =
    (r.subjectCode ? index.bySubjectCode(r.subjectCode, sem) : undefined) ??
    index.resolve(tc.title, tc.className, sem);
  return {
    sourceType: RAW_TYPES.attendance,
    externalId: `a-${shortHash(r.subject, r.schedule)}`,
    payload: {
      subject: r.subject,
      ...(r.subjectCode ? { subjectCode: r.subjectCode } : {}),
      ...(sem ? { semesterCode: sem } : {}),
      schedule: r.schedule,
      ...(r.published ? { published: r.published } : {}),
      counts: r.counts,
      context: off ? { offeringKey: off.key, offeringTitle: off.title } : {},
      source: { screen: d.screens.attendance, selector: `tr[講義名="${r.subject}"]` },
    },
  };
}

function gradeItem(
  d: LcuDeploymentProfile,
  r: GradeRow,
  index: OfferingIndex,
  view: 'earned' | 'includingInProgress' | undefined,
): RawItem {
  const off = index.bySubjectCode(r.subjectCode);
  const { outcome: _derived, ...row } = r;
  return {
    sourceType: RAW_TYPES.grade,
    // Stable across views: code + 成績報告時期 + 試験種別 (one row per attempt).
    externalId: `g-${shortHash(r.subjectCode, r.reportTerm ?? '', r.examType ?? '')}`,
    payload: {
      ...row,
      ...(view ? { view } : {}),
      context: off ? { offeringKey: off.key, offeringTitle: off.title } : {},
      source: { screen: d.screens.grades, selector: `tr[subjectCode=${r.subjectCode}]` },
    },
  };
}

/** Read the notice detail that is currently open (body + attachment names) into a cache entry. */
async function readOpenNoticeDetail(
  ctx: LcuSyncContext,
  detailPage: LcuPage,
  listed: NoticeListRow,
  hash: string,
  opened: { whileRead: boolean; onDemand?: boolean },
  warnings: string[],
  stats?: NoticeDetailStats,
): Promise<NoticeCacheEntry> {
  const { session } = ctx;
  const detail = parseNoticeDetail(detailPage.html);
  if (!detail) throw new Error('the detail screen had no notice heading');
  let attachments = detail.attachments;
  let attachmentsComplete = true;
  if (listed.hasAttachment) {
    try {
      const parsedFiles = parseNoticeAttachments(await session.loadNoticeAttachments());
      if (parsedFiles) {
        attachments = parsedFiles;
        if (stats) stats.attachmentLists++;
      } else attachmentsComplete = false;
    } catch (e) {
      if (e instanceof SessionRestartedError || isFatal(e)) throw e;
      attachmentsComplete = false;
      warnings.push(`notice attachments (${detail.title}): ${errorMessage(e)}`);
    }
  }
  return {
    rowHash: hash,
    detail: {
      ...detail,
      body: detail.body.slice(0, MAX_DETAIL_BODY),
      attachments,
      ...(attachmentsComplete ? {} : { attachmentsComplete: false }),
      fetchedAt: ctx.clock.now().toISOString(),
      openedWhileRead: opened.whileRead,
      ...(opened.onDemand ? { openedOnDemand: true } : {}),
    },
  };
}

/**
 * Notices whose content matters most are opened first: course-linked ones (教員連絡 and other
 * notices with a 講義名), a 教員 contact type, and the ones the list row already makes high importance.
 */
function noticeDetailPriority(d: LcuDeploymentProfile, row: NoticeListRow): boolean {
  const type = d.contactTypes[row.typeCode ?? ''];
  const courseLinked = row.subjectKey !== undefined || row.subjectText.trim() !== '';
  if (courseLinked || /教員/.test(type?.title ?? row.category)) return true;
  return (
    classifyNoticeImportance({ title: row.title, kind: type?.kind ?? 'notice', courseLinked })
      .importance === 'high'
  );
}

function rowHash(row: NoticeListRow): string {
  const { rowIndex: _i, unread: _u, ...rest } = row;
  return contentHash(rest);
}

async function syncNotices(
  ctx: LcuSyncContext,
  important: ImportantNotice[] | undefined,
  index: OfferingIndex,
  step: <T>(name: string, fn: () => Promise<T>) => Promise<T | undefined>,
  warnings: string[],
): Promise<{ items: RawItem[]; listOk: boolean; details: NoticeDetailStats }> {
  const { session, deployment: d, options: o } = ctx;
  const details: NoticeDetailStats = {
    fetched: 0,
    unreadOpened: 0,
    failed: 0,
    unreadNotOpened: 0,
    pending: 0,
    attachmentLists: 0,
  };
  const rows = await step('noticeList', async () => {
    let list = await session.open(d.screens.noticeList);
    const parsed = parseNoticeList(list.html);
    // Details for rows whose detail is missing or whose list row changed (incremental). Unread
    // rows too when openUnreadNotices is on: opening marks them read in LCU and LCU cannot set them
    // back, which the student accepted (content wins over the unread flag); UniContext keeps them
    // unread until read there (detail.openedWhileRead = false). Course-linked and high-importance
    // notices first, newest first within each group; at most maxNoticeDetailsPerRun, and at most
    // maxUnreadNoticesPerRun of the other unread ones (the rest follow in later syncs).
    const openUnread = o.openUnreadNotices === true;
    const needs = parsed
      .map((r) => ({
        r,
        key: noticeKey(r.contactDateTime ?? '', r.typeCode ?? '', r.title),
        hash: rowHash(r),
        priority: noticeDetailPriority(d, r),
      }))
      .filter(({ key, hash }) => {
        const c = ctx.noticeCache.get(key);
        return !c?.detail || c.rowHash !== hash;
      });
    const candidates = needs
      .filter(({ r }) => openUnread || !r.unread)
      .sort(
        (a, b) =>
          Number(b.priority) - Number(a.priority) ||
          (b.r.contactDateTime ?? '').localeCompare(a.r.contactDateTime ?? ''),
      );
    let otherUnreadLeft = o.maxUnreadNoticesPerRun ?? 0;
    const wanted =
      o.noticeDetails && o.maxNoticeDetailsPerRun > 0
        ? candidates
            .filter(({ r, priority }) => {
              if (!r.unread || priority) return true;
              if (otherUnreadLeft <= 0) return false;
              otherUnreadLeft--;
              return true;
            })
            .slice(0, o.maxNoticeDetailsPerRun)
        : [];
    const wantedKeys = new Set(wanted.map(({ key }) => key));
    // Only the unread notices planned above may be opened, each once.
    const permit = OnDemandNoticePermit.forKeys(
      wanted.filter(({ r }) => r.unread).map(({ key }) => key),
    );
    for (const { key, r } of needs) {
      if (wantedKeys.has(key)) continue;
      if (r.unread) details.unreadNotOpened++;
      if (!r.unread || openUnread) details.pending++;
    }
    for (const { key, hash, r: listed } of wanted) {
      // Row indexes belong to the list page we are on; find the row again on the current list.
      const current = parseNoticeList(list.html).find(
        (r) => noticeKey(r.contactDateTime ?? '', r.typeCode ?? '', r.title) === key,
      );
      if (!current || (current.unread && !listed.unread) || list.noticeListVersion === undefined) {
        details.pending++;
        if (current?.unread) details.unreadNotOpened++;
        continue;
      }
      const previous = ctx.noticeCache.get(key)?.detail;
      let opened = false;
      try {
        const detailPage = current.unread
          ? await session.openNoticeOnDemand(
              {
                rowIndex: current.rowIndex,
                unread: true,
                listVersion: list.noticeListVersion,
                key,
              },
              permit,
            )
          : await session.openNoticeDetail({
              rowIndex: current.rowIndex,
              unread: false,
              listVersion: list.noticeListVersion,
            });
        opened = true;
        const entry = await readOpenNoticeDetail(
          ctx,
          detailPage,
          listed,
          hash,
          // Once UniContext opened it while unread, LCU's read state no longer means the student
          // read it: keep that on later re-reads.
          { whileRead: !current.unread && previous?.openedWhileRead !== false },
          warnings,
          details,
        );
        ctx.noticeCache.set(key, entry);
        details.fetched++;
        if (current.unread) details.unreadOpened++;
        try {
          await ctx.onNoticeDetail?.(key, entry);
        } catch (e) {
          warnings.push(`notice detail checkpoint: ${errorMessage(e)}`);
        }
      } catch (e) {
        if (e instanceof SessionRestartedError || isFatal(e)) throw e;
        details.failed++;
        if (current.unread && !opened) details.unreadNotOpened++;
        warnings.push(`notice detail: ${errorMessage(e)}`);
      }
      list = opened
        ? await session.post(d.actions.noticeDetailBack)
        : list.screenId === d.screens.noticeList
          ? list
          : await session.open(d.screens.noticeList);
      if (list.screenId !== d.screens.noticeList) list = await session.open(d.screens.noticeList);
    }
    return parsed;
  });

  const byKey = new Map<string, { important?: ImportantNotice; row?: NoticeListRow }>();
  for (const n of important ?? []) {
    if (!n || typeof n !== 'object' || typeof n.title !== 'string') continue;
    const key = noticeKey(
      `${n.contactDate ?? ''} ${n.contactTime ?? ''}`,
      n.contactTypeCode ?? '',
      n.title,
    );
    byKey.set(key, { ...byKey.get(key), important: n });
  }
  for (const r of rows ?? []) {
    const key = noticeKey(r.contactDateTime ?? '', r.typeCode ?? '', r.title);
    byKey.set(key, { ...byKey.get(key), row: r });
  }

  const items: RawItem[] = [];
  for (const [key, { important: imp, row }] of byKey) {
    const typeCode = imp?.contactTypeCode || row?.typeCode || '';
    const type = d.contactTypes[typeCode];
    const kind: ContactKind = type?.kind ?? 'notice';
    let offeringKey: string | undefined;
    let offeringTitle: string | undefined;
    if (row?.subjectKey) {
      offeringKey = `${row.subjectKey.year}-${row.subjectKey.subjectCode}-${row.subjectKey.classCode}`;
      offeringTitle = parseSubjectText(row.subjectText)?.title;
    } else {
      const off = index.resolveSubjectText(imp?.subjectClassSemesterWeekHour || row?.subjectText);
      offeringKey = off?.key;
      offeringTitle = off?.title;
    }
    const cached = ctx.noticeCache.get(key);
    if (row && cached && cached.rowHash !== rowHash(row) && !cached.detail)
      ctx.noticeCache.delete(key);
    const { rowIndex: _ri, ...listRow } = row ?? ({} as NoticeListRow);
    // Unread and not opened: 'pending' when a later sync will open it, else 'notOpened'.
    const bodyStatus: NoticePayload['bodyStatus'] = cached?.detail
      ? 'fetched'
      : row?.unread && !(o.openUnreadNotices === true && o.noticeDetails)
        ? 'notOpened'
        : row
          ? 'pending'
          : undefined;
    const dt = row?.contactDateTime ?? `${imp?.contactDate ?? ''} ${imp?.contactTime ?? ''}`.trim();
    const payload: NoticePayload = {
      key,
      kind,
      ...(type?.title ? { typeTitle: type.title } : {}),
      ...(imp ? { important: imp } : {}),
      ...(row ? { listRow } : {}),
      ...(cached?.detail ? { detail: cached.detail } : {}),
      ...(bodyStatus ? { bodyStatus } : {}),
      context: {
        ...(offeringKey ? { offeringKey } : {}),
        ...(offeringTitle ? { offeringTitle } : {}),
      },
      source: row
        ? { screen: d.screens.noticeList, selector: `tr[contactDateTime="${dt}"]` }
        : {
            screen: d.screens.landing,
            selector: `importantNotice[contactSeq=${imp?.contactSeq ?? ''}]`,
          },
    };
    items.push({ sourceType: RAW_TYPES.notice, externalId: key, payload });
  }

  // Prune cache entries of notices that disappeared from a complete listing.
  if (rows)
    for (const k of [...ctx.noticeCache.keys()]) if (!byKey.has(k)) ctx.noticeCache.delete(k);

  return { items, listOk: rows !== undefined, details };
}

export interface OnDemandNoticeRequest {
  key: string;
  /** The notice's last stored raw payload (merged so nothing the sync stored is lost). */
  previous?: NoticePayload | undefined;
}

export interface OnDemandNoticeResult {
  key: string;
  status: 'opened' | 'notFound' | 'failed';
  /** It was unread in LCU before this request (opening it marked it read there). */
  wasUnread?: boolean;
  error?: string;
}

export interface OnDemandNoticeOutcome {
  items: RawItem[];
  results: OnDemandNoticeResult[];
  warnings: string[];
}

/**
 * Fetch the bodies of notices the USER explicitly asked for (CLI `announcements open`, REST, Web UI
 * button, MCP open_announcement), unread ones included: LCU marks an opened notice read and has no
 * way back, which the user accepted. This also works when the source has `openUnreadNotices: false`
 * (then the only path that opens unread notices). Serialized with the sync by the adapter. Returns
 * the notices as raw items with the body, merged over the previously stored payload.
 */
export async function openNoticesOnDemand(
  ctx: LcuSyncContext,
  requests: readonly OnDemandNoticeRequest[],
  signal?: AbortSignal,
): Promise<OnDemandNoticeOutcome> {
  const { session, deployment: d } = ctx;
  const warnings: string[] = [];
  const results: OnDemandNoticeResult[] = [];
  const items: RawItem[] = [];
  const wanted = new Map(requests.map((r) => [r.key, r]));
  const permit = OnDemandNoticePermit.forKeys(wanted.keys());
  session.beginRun(signal);
  await session.bootstrap();
  let list = await session.open(d.screens.noticeList);
  for (const [key, req] of wanted) {
    const current = parseNoticeList(list.html).find(
      (r) => noticeKey(r.contactDateTime ?? '', r.typeCode ?? '', r.title) === key,
    );
    if (!current || list.noticeListVersion === undefined) {
      results.push({ key, status: 'notFound' });
      continue;
    }
    const wasUnread = current.unread;
    let opened = false;
    try {
      const detailPage = await session.openNoticeOnDemand(
        {
          rowIndex: current.rowIndex,
          unread: current.unread,
          listVersion: list.noticeListVersion,
          key,
        },
        permit,
      );
      opened = true;
      const entry = await readOpenNoticeDetail(
        ctx,
        detailPage,
        current,
        rowHash(current),
        {
          whileRead: !wasUnread && ctx.noticeCache.get(key)?.detail?.openedWhileRead !== false,
          onDemand: true,
        },
        warnings,
      );
      ctx.noticeCache.set(key, entry);
      try {
        await ctx.onNoticeDetail?.(key, entry);
      } catch (e) {
        warnings.push(`notice detail checkpoint: ${errorMessage(e)}`);
      }
      const { rowIndex: _ri, ...listRow } = current;
      const type = d.contactTypes[current.typeCode ?? ''];
      const base: NoticePayload = req.previous ?? {
        key,
        kind: type?.kind ?? 'notice',
        ...(type?.title ? { typeTitle: type.title } : {}),
        context: {},
        source: {
          screen: d.screens.noticeList,
          selector: `tr[contactDateTime="${current.contactDateTime ?? ''}"]`,
        },
      };
      const payload: NoticePayload = {
        ...base,
        key,
        // Opening it made it read in LCU.
        listRow: { ...(base.listRow ?? listRow), ...listRow, unread: false },
        ...(entry.detail ? { detail: entry.detail } : {}),
        bodyStatus: 'fetched',
      };
      items.push({ sourceType: RAW_TYPES.notice, externalId: key, payload });
      results.push({ key, status: 'opened', wasUnread });
    } catch (e) {
      if (e instanceof SessionRestartedError || isFatal(e)) throw e;
      results.push({ key, status: 'failed', wasUnread, error: errorMessage(e) });
      warnings.push(`notice detail: ${errorMessage(e)}`);
    }
    list = opened
      ? await session.post(d.actions.noticeDetailBack)
      : list.screenId === d.screens.noticeList
        ? list
        : await session.open(d.screens.noticeList);
    if (list.screenId !== d.screens.noticeList) list = await session.open(d.screens.noticeList);
  }
  return { items, results, warnings };
}

export interface NoticeAttachmentRequest {
  /** Notice key (the `lcu.notice` external id). */
  key: string;
  /** File name as listed (`physicalFileName`). */
  name: string;
  maxBytes: number;
}

export interface NoticeAttachmentResult {
  key: string;
  name: string;
  status: 'downloaded' | 'notFound' | 'failed';
  bytes?: Uint8Array;
  contentType?: string;
  error?: string;
}

/**
 * Attachments of notices, on the student's request for them (get_document / download_course_file):
 * each notice's detail is opened the way open_announcement opens it, the file is fetched through
 * the screen's own file link, and the screen is left with 戻る. Nothing else is touched.
 */
export async function downloadNoticeAttachmentsOnDemand(
  ctx: LcuSyncContext,
  requests: readonly NoticeAttachmentRequest[],
  signal?: AbortSignal,
): Promise<NoticeAttachmentResult[]> {
  const { session, deployment: d } = ctx;
  const results: NoticeAttachmentResult[] = [];
  const byKey = new Map<string, NoticeAttachmentRequest[]>();
  for (const r of requests) byKey.set(r.key, [...(byKey.get(r.key) ?? []), r]);
  const permit = OnDemandNoticePermit.forKeys(byKey.keys());
  session.beginRun(signal);
  await session.bootstrap();
  let list = await session.open(d.screens.noticeList);
  for (const [key, wanted] of byKey) {
    const current = parseNoticeList(list.html).find(
      (r) => noticeKey(r.contactDateTime ?? '', r.typeCode ?? '', r.title) === key,
    );
    if (!current || list.noticeListVersion === undefined) {
      for (const w of wanted)
        results.push({
          key,
          name: w.name,
          status: 'notFound',
          error: 'the notice is no longer listed',
        });
      continue;
    }
    let opened = false;
    try {
      await session.openNoticeOnDemand(
        {
          rowIndex: current.rowIndex,
          unread: current.unread,
          listVersion: list.noticeListVersion,
          key,
        },
        permit,
      );
      opened = true;
      for (const w of wanted) {
        try {
          const file = await session.downloadNoticeAttachment(w.name, w.maxBytes);
          results.push(
            file
              ? {
                  key,
                  name: w.name,
                  status: 'downloaded',
                  bytes: file.bytes,
                  ...(file.contentType ? { contentType: file.contentType } : {}),
                }
              : {
                  key,
                  name: w.name,
                  status: 'notFound',
                  error: 'the notice no longer has this file',
                },
          );
        } catch (e) {
          if (e instanceof SessionRestartedError || isFatal(e)) throw e;
          results.push({ key, name: w.name, status: 'failed', error: errorMessage(e) });
        }
      }
    } catch (e) {
      if (e instanceof SessionRestartedError || isFatal(e)) throw e;
      for (const w of wanted)
        if (!results.some((r) => r.key === key && r.name === w.name))
          results.push({ key, name: w.name, status: 'failed', error: errorMessage(e) });
    }
    list = opened
      ? await session.post(d.actions.noticeDetailBack)
      : list.screenId === d.screens.noticeList
        ? list
        : await session.open(d.screens.noticeList);
    if (list.screenId !== d.screens.noticeList) list = await session.open(d.screens.noticeList);
  }
  return results;
}

/**
 * 課題・アンケートリスト of one academic year (the list screen and its search post; nothing else).
 * The same read the sync makes; the 課題提出 screen itself is never opened (policy).
 */
export async function readAssignmentRows(
  session: LcuSession,
  d: LcuDeploymentProfile,
  year: number,
): Promise<ListedAssignmentRow[]> {
  const listPage = await session.open(d.screens.assignmentList);
  const fields = searchFields(d, year, 0);
  const page = fields.length ? await session.post(d.actions.assignmentSearch, fields) : listPage;
  const rows: ListedAssignmentRow[] = parseAssignmentList(page.html).map((r) => ({
    ...r,
    search: 0,
  }));
  const seen = new Set(rows.map((r) => r.submissionSeq));
  for (let i = 1; i <= d.forms.assignmentSearchExtra.length; i++) {
    const more = await session.post(d.actions.assignmentSearch, searchFields(d, year, i));
    for (const r of parseAssignmentList(more.html))
      if (!seen.has(r.submissionSeq)) {
        seen.add(r.submissionSeq);
        rows.push({ ...r, search: i });
      }
  }
  return rows;
}

/** A list row and the search that listed it (0: the main search, i: assignmentSearchExtra[i-1]). */
export type ListedAssignmentRow = AssignmentRow & { search: number };

function searchFields(d: LcuDeploymentProfile, year: number, search: number) {
  const form = search === 0 ? d.forms.assignmentSearch : d.forms.assignmentSearchExtra[search - 1];
  return (form ?? []).map(([k, v]) => [k, v.replaceAll('{year}', String(year))] as const);
}

/**
 * Open the screen of one listed assignment: the list, the search that lists it, then its row
 * (detail screen when closed, submission screen when accepting; read-only, see the policy).
 * Undefined when the row is no longer listed.
 */
async function openAssignmentRow(
  session: LcuSession,
  d: LcuDeploymentProfile,
  year: number,
  row: ListedAssignmentRow,
): Promise<LcuPage | undefined> {
  const listPage = await session.open(d.screens.assignmentList);
  const fields = searchFields(d, year, row.search);
  const page = fields.length ? await session.post(d.actions.assignmentSearch, fields) : listPage;
  const current = parseAssignmentList(page.html).find((r) => r.submissionSeq === row.submissionSeq);
  if (current?.rowIndex === undefined) return undefined;
  return session.openAssignmentDetail(current.rowIndex);
}

function assignmentRowHash(r: AssignmentRow): string {
  return contentHash([r.submissionType, r.subjectText, r.title, r.statusCode, r.submittalTerm]);
}

function acceptingAssignment(r: AssignmentRow): boolean {
  return r.statusCode === '3' || /受付中/.test(r.statusName);
}

const ASSIGNMENT_DETAIL_REFRESH_MS = 24 * 60 * 60 * 1000;

/** Read the screen of one assignment (本文 and the 参考資料 list). */
async function readAssignmentDetail(
  ctx: LcuSyncContext,
  year: number,
  row: ListedAssignmentRow,
  warnings: string[],
): Promise<AssignmentDetailPayload | undefined> {
  const { session, deployment: d } = ctx;
  const page = await openAssignmentRow(session, d, year, row);
  if (!page) return undefined;
  const parsed = parseAssignmentDetail(page.html);
  if (!parsed) throw new Error('the assignment screen had no heading');
  let references: AssignmentDetailPayload['references'] = [];
  let complete = true;
  if (parsed.hasReferenceWidget) {
    try {
      const files = parseNoticeAttachments(await session.loadAssignmentReferences());
      if (files) references = files;
      else complete = false;
    } catch (e) {
      if (e instanceof SessionRestartedError || isFatal(e)) throw e;
      complete = false;
      warnings.push(`assignment 参考資料 (${row.title}): ${errorMessage(e)}`);
    }
  }
  return {
    body: parsed.body.slice(0, MAX_DETAIL_BODY),
    ...(parsed.links.length ? { links: parsed.links } : {}),
    references,
    ...(complete ? {} : { referencesComplete: false }),
    screen: page.screenId ?? '',
    fetchedAt: ctx.clock.now().toISOString(),
  };
}

/** The sync step: screens of new or changed assignments, and of accepting ones once a day. */
async function readAssignmentDetails(
  ctx: LcuSyncContext,
  rows: readonly ListedAssignmentRow[],
  cache: Map<string, AssignmentCacheEntry>,
  warnings: string[],
): Promise<void> {
  const now = ctx.clock.now().getTime();
  const due = rows.filter((r) => {
    const c = cache.get(r.submissionSeq);
    if (!c || c.rowHash !== assignmentRowHash(r)) return true;
    return (
      acceptingAssignment(r) && now - Date.parse(c.detail.fetchedAt) > ASSIGNMENT_DETAIL_REFRESH_MS
    );
  });
  due.sort(
    (a, b) =>
      Number(acceptingAssignment(b)) - Number(acceptingAssignment(a)) ||
      b.submittalTerm.localeCompare(a.submittalTerm),
  );
  const budget = ctx.options.maxAssignmentDetailsPerRun ?? 100;
  for (const r of due.slice(0, budget)) {
    try {
      const detail = await readAssignmentDetail(ctx, ctx.options.academicYear, r, warnings);
      if (detail) cache.set(r.submissionSeq, { rowHash: assignmentRowHash(r), detail });
    } catch (e) {
      // An unexpected redirect is refused by the policy: stop reading screens, keep the sync.
      if (e instanceof PolicyViolationError) {
        warnings.push(`assignment screens: ${errorMessage(e)}`);
        return;
      }
      if (e instanceof SessionRestartedError || isFatal(e)) throw e;
      warnings.push(`assignment screen (${r.title}): ${errorMessage(e)}`);
    }
  }
  if (due.length > budget)
    ctx.logger.info('LiveCampusU assignment screens left for a later run', {
      pending: due.length - budget,
    });
}

/** The `lcu.assignment` raw item of one list row. */
export function assignmentItem(
  d: LcuDeploymentProfile,
  year: number,
  r: AssignmentRow,
  context: AssignmentPayload['context'],
  detail?: AssignmentDetailPayload,
): RawItem {
  const payload: AssignmentPayload = {
    submissionSeq: r.submissionSeq,
    year,
    submissionType: r.submissionType,
    subjectText: r.subjectText,
    title: r.title,
    statusName: r.statusName,
    statusCode: r.statusCode,
    submittalTerm: r.submittalTerm,
    submittalStatus: r.submittalStatus,
    ...(detail ? { detail } : {}),
    context,
    source: {
      screen: d.screens.assignmentList,
      selector: `tr[submissionSeq=${r.submissionSeq}]`,
    },
  };
  return { sourceType: RAW_TYPES.assignment, externalId: r.submissionSeq, payload };
}

export interface OnDemandAssignmentRequest {
  submissionSeq: string;
  /** The stored payload (its year and course context are kept). */
  previous?: AssignmentPayload | undefined;
}

export interface OnDemandAssignmentOutcome {
  items: RawItem[];
  results: { submissionSeq: string; status: 'fetched' | 'notFound' }[];
}

/**
 * Re-read the submission state (提出済 / 未提出) of these assignments now, on the student's request
 * (verify_submission right after submitting): the 課題・アンケートリスト of each one's year, and only
 * the requested rows are returned. Read-only like the sync step; file bodies are never touched
 * (LiveCampusU downloads stay denied) and the 課題提出 screen is never opened.
 */
export async function readAssignmentsOnDemand(
  ctx: LcuSyncContext,
  requests: readonly OnDemandAssignmentRequest[],
  signal?: AbortSignal,
): Promise<OnDemandAssignmentOutcome> {
  const { session, deployment: d } = ctx;
  const items: RawItem[] = [];
  const results: OnDemandAssignmentOutcome['results'] = [];
  const byYear = new Map<number, OnDemandAssignmentRequest[]>();
  for (const r of requests) {
    const year = r.previous?.year ?? ctx.options.academicYear;
    byYear.set(year, [...(byYear.get(year) ?? []), r]);
  }
  session.beginRun(signal);
  await session.bootstrap();
  for (const [year, wanted] of byYear) {
    const rows = await readAssignmentRows(session, d, year);
    for (const w of wanted) {
      const row = rows.find((r) => r.submissionSeq === w.submissionSeq);
      if (!row) {
        results.push({ submissionSeq: w.submissionSeq, status: 'notFound' });
        continue;
      }
      items.push(
        assignmentItem(
          d,
          year,
          row,
          w.previous?.context ?? {},
          w.previous?.detail ?? ctx.assignmentCache?.get(w.submissionSeq)?.detail,
        ),
      );
      results.push({ submissionSeq: w.submissionSeq, status: 'fetched' });
    }
  }
  return { items, results };
}

export interface AssignmentReferenceRequest {
  submissionSeq: string;
  /** Academic year of its list (the stored payload's). */
  year: number;
  /** File name as listed (`physicalFileName`). */
  name: string;
  maxBytes: number;
}

export interface AssignmentReferenceResult {
  submissionSeq: string;
  name: string;
  status: 'downloaded' | 'notFound' | 'failed';
  bytes?: Uint8Array;
  contentType?: string;
  error?: string;
}

/**
 * 参考資料 of assignments, on the student's request for them (get_document / download_course_file):
 * the assignment's screen is opened like the sync opens it and the file comes through the widget's
 * own file link. Read-only; the download link is session-bound and never stored.
 */
export async function downloadAssignmentReferencesOnDemand(
  ctx: LcuSyncContext,
  requests: readonly AssignmentReferenceRequest[],
  signal?: AbortSignal,
): Promise<AssignmentReferenceResult[]> {
  const { session, deployment: d } = ctx;
  const results: AssignmentReferenceResult[] = [];
  session.beginRun(signal);
  await session.bootstrap();
  const byYear = new Map<number, AssignmentReferenceRequest[]>();
  for (const r of requests) byYear.set(r.year, [...(byYear.get(r.year) ?? []), r]);
  for (const [year, wanted] of byYear) {
    const rows = await readAssignmentRows(session, d, year);
    const bySeq = new Map<string, AssignmentReferenceRequest[]>();
    for (const w of wanted) bySeq.set(w.submissionSeq, [...(bySeq.get(w.submissionSeq) ?? []), w]);
    for (const [seq, files] of bySeq) {
      const fail = (status: 'notFound' | 'failed', error: string): void => {
        for (const f of files)
          if (!results.some((r) => r.submissionSeq === seq && r.name === f.name))
            results.push({ submissionSeq: seq, name: f.name, status, error });
      };
      const row = rows.find((r) => r.submissionSeq === seq);
      if (!row) {
        fail('notFound', 'the assignment is no longer listed');
        continue;
      }
      try {
        const page = await openAssignmentRow(session, d, year, row);
        if (!page) {
          fail('notFound', 'the assignment is no longer listed');
          continue;
        }
        for (const f of files) {
          try {
            const file = await session.downloadAssignmentReference(f.name, f.maxBytes);
            results.push(
              file
                ? {
                    submissionSeq: seq,
                    name: f.name,
                    status: 'downloaded',
                    bytes: file.bytes,
                    ...(file.contentType ? { contentType: file.contentType } : {}),
                  }
                : {
                    submissionSeq: seq,
                    name: f.name,
                    status: 'notFound',
                    error: 'the assignment no longer has this file',
                  },
            );
          } catch (e) {
            if (e instanceof SessionRestartedError || isFatal(e)) throw e;
            results.push({
              submissionSeq: seq,
              name: f.name,
              status: 'failed',
              error: errorMessage(e),
            });
          }
        }
      } catch (e) {
        if (e instanceof SessionRestartedError || isFatal(e)) throw e;
        fail('failed', errorMessage(e));
      }
    }
  }
  return results;
}

export { VERSION_PRODUCT };
