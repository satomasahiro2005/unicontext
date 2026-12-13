import { createHttpClient, type HttpClient, type RateLimiter } from '@unicontext/connector-sdk';
import {
  AuthRequiredError,
  type Clock,
  ConnectorError,
  type FetchLike,
  type Logger,
  PolicyViolationError,
  silentLogger,
  systemClock,
} from '@unicontext/core';
import type { LcuAuthStrategy, LcuCookieJar } from './auth.js';
import { type LcuDeploymentProfile, lcuUrl, relativeLcuPath } from './deployment.js';
import {
  classifyPage,
  extractTokens,
  loadHtml,
  type PageTokens,
  screenIdFromUrl,
  stripJsessionid,
} from './html.js';
import { assignmentReferenceLoadPath } from './parsers/assignments.js';
import { noticeAttachmentLoadPath, noticeRowKey, parseNoticeList } from './parsers/notices.js';
import { parseReferenceList } from './parsers/references.js';
import { assertRequestAllowed, type PolicyGrant } from './policy.js';

/** The session is gone (login screen, error screen, CSRF failure, idle timeout, IdP redirect). */
export class SessionLostError extends ConnectorError {
  readonly reason: string;
  constructor(reason: string) {
    super(`LiveCampusU session lost: ${reason}`, { details: { reason } });
    this.reason = reason;
  }
}

/**
 * The session was re-established (re-auth + bootstrap) in the middle of a step. Navigation state
 * (current screen, row indexes) is gone, so the caller must restart the step from its menu entry.
 */
export class SessionRestartedError extends ConnectorError {
  constructor(reason: string) {
    super(`LiveCampusU session was re-established after: ${reason}`, { details: { reason } });
  }
}

export interface LcuPage {
  /** Final URL (after redirects, without `;jsessionid=`). */
  url: string;
  /** Path relative to the base URL. */
  path: string;
  screenId: string | undefined;
  html: string;
  status: number;
  /** Set on notice list pages: proofs for openNoticeDetail() must carry this version. */
  noticeListVersion?: number;
}

/**
 * Proof that a notice row is READ, built from the latest list page. The session re-checks it
 * against its own parse of that page before opening the detail (opening marks a notice read).
 */
export interface NoticeReadProof {
  rowIndex: number;
  unread: boolean;
  listVersion: number;
}

/**
 * Leave to open specific notices even though they are unread in LCU (opening one marks it read
 * there, and LCU cannot set it back). Each key can be used once. Issued by the on-demand path
 * (LiveCampusUAdapter.openAnnouncements: the user asked for these notices) and, when the source
 * opts in (`openUnreadNotices`, the default), by a sync for the unread notices it plans to read.
 * While a sync runs the session refuses permits unless it was created with
 * `openUnreadNoticesInSync`.
 */
export class OnDemandNoticePermit {
  private readonly remaining: Set<string>;
  private constructor(keys: Iterable<string>) {
    this.remaining = new Set(keys);
  }

  static forKeys(keys: Iterable<string>): OnDemandNoticePermit {
    return new OnDemandNoticePermit(keys);
  }

  /** @internal consumed by LcuSession.openNoticeOnDemand */
  take(key: string): boolean {
    return this.remaining.delete(key);
  }
}

export type FormFields = readonly (readonly [string, string])[] | Readonly<Record<string, string>>;

export interface LcuSessionOptions {
  deployment: LcuDeploymentProfile;
  auth: LcuAuthStrategy;
  fetch?: FetchLike | undefined;
  rateLimiter?: RateLimiter | undefined;
  clock?: Clock | undefined;
  logger?: Logger | undefined;
  /** Minimum gap between two requests (politeness, on top of the rate limiter). Default 1000. */
  minRequestIntervalMs?: number | undefined;
  /** Grade screens are refused unless true (opt-in). */
  gradesEnabled?: boolean | undefined;
  /**
   * Let a running sync open unread notices it holds a permit for (config `openUnreadNotices`).
   * Default false: during a sync, unread notices are refused even with a permit.
   */
  openUnreadNoticesInSync?: boolean | undefined;
  /** Re-authentication attempts per sync run. Default 1. */
  maxReauthPerRun?: number | undefined;
  userAgent?: string | undefined;
}

const MAX_REDIRECTS = 10;

/**
 * Plain-HTTP session against LCU-Web (research §1.4/§1.5):
 * - strictly ONE request in flight: every operation goes through a promise-chain queue;
 * - every fetch goes through the source RateLimiter (createHttpClient) plus a minimum interval;
 * - `redirect: 'manual'` — PRG 302s are followed here so cookies are updated on every hop;
 * - `_csrf` / `_TRANSACTION_TOKEN` are taken from the LATEST HTML response and sent with the
 *   next form POST; JSON POSTs send `X-CSRF-TOKEN` and `_csrf` in the body;
 * - session loss (login screen, error screen, CSRF failure, 401/403, IdP redirect, idle timeout)
 *   triggers ONE re-authentication through the strategy per run, then AuthRequiredError;
 * - the hard-coded request policy (policy.ts) is enforced before any fetch.
 */
export class LcuSession {
  private readonly d: LcuDeploymentProfile;
  private readonly auth: LcuAuthStrategy;
  private readonly clock: Clock;
  private readonly logger: Logger;
  private readonly http: HttpClient;
  private readonly minInterval: number;
  private readonly gradesEnabled: boolean;
  private readonly openUnreadInSync: boolean;
  private readonly maxReauth: number;
  private readonly idleMs: number;
  private queue: Promise<unknown> = Promise.resolve();
  private jar: LcuCookieJar | undefined;
  private tokens: PageTokens = {};
  private current: LcuPage | undefined;
  private lastActivityMs: number | undefined;
  private lastFetchMs: number | undefined;
  private noticeRows = new Map<number, boolean>();
  private noticeRowKeys = new Map<number, string>();
  /** >0 while runLcuSync() runs: unread notices are refused then unless openUnreadInSync. */
  private syncDepth = 0;
  private listVersion = 0;
  private reauthLeft: number;
  private signal: AbortSignal | undefined;
  readonly stats = { requests: 0, reauths: 0 };

  constructor(options: LcuSessionOptions) {
    this.d = options.deployment;
    this.auth = options.auth;
    this.clock = options.clock ?? systemClock;
    this.logger = options.logger ?? silentLogger;
    this.minInterval = options.minRequestIntervalMs ?? 1000;
    this.gradesEnabled = options.gradesEnabled ?? false;
    this.openUnreadInSync = options.openUnreadNoticesInSync ?? false;
    this.maxReauth = options.maxReauthPerRun ?? 1;
    this.reauthLeft = this.maxReauth;
    this.idleMs = this.d.idleTimeoutMinutes * 60_000;
    this.http = createHttpClient({
      ...(options.fetch ? { fetch: options.fetch } : {}),
      ...(options.rateLimiter ? { rateLimiter: options.rateLimiter } : {}),
      ...(options.userAgent ? { userAgent: options.userAgent } : {}),
      clock: this.clock,
    });
  }

  /** Reset the per-run re-auth budget (called at the start of each sync). */
  beginRun(signal?: AbortSignal): void {
    this.reauthLeft = this.maxReauth;
    this.signal = signal;
  }

  get currentScreen(): string | undefined {
    return this.current?.screenId;
  }

  /** Copy of the tokens taken from the latest HTML response (tests / diagnostics). */
  currentTokens(): PageTokens {
    return { ...this.tokens };
  }

  get lastActivity(): Date | undefined {
    return this.lastActivityMs === undefined ? undefined : new Date(this.lastActivityMs);
  }

  /** Forget the in-memory session state (cookies are re-read from the strategy next time). */
  reset(): void {
    this.jar = undefined;
    this.tokens = {};
    this.current = undefined;
    this.lastActivityMs = undefined;
    this.noticeRows.clear();
    this.noticeRowKeys.clear();
  }

  /** Persist rotated cookies through the strategy (e.g. a new JSESSIONID). */
  async persistCookies(): Promise<void> {
    if (this.jar && this.auth.persist) await this.auth.persist(this.jar);
  }

  // ---------------------------------------------------------------- public operations

  /** GET the landing screen (fresh tokens, version fingerprint). Re-authenticates if needed. */
  bootstrap(): Promise<LcuPage> {
    return this.run('bootstrap', () => this.bootstrapInternal());
  }

  /** Menu navigation: POST `<screen>/<menuInit>` with the current tokens → 302 → GET. */
  open(screenId: string): Promise<LcuPage> {
    return this.post(`${screenId}/${this.d.actions.menuInit}`);
  }

  /** Form POST of an action with the latest tokens; follows the PRG redirect. */
  post(path: string, fields: FormFields = []): Promise<LcuPage> {
    this.check('POST', path);
    return this.run('op', () => this.pageRequest('POST', path, { form: fields }));
  }

  /** GET an HTML screen. */
  getPage(path: string): Promise<LcuPage> {
    this.check('GET', path);
    return this.run('op', () => this.pageRequest('GET', path, {}));
  }

  /** GET a JSON endpoint (`$.ajaxGetJSON`: no extra headers). */
  getJson(path: string): Promise<unknown> {
    this.check('GET', path);
    return this.run('op', () => this.jsonRequest('GET', path, undefined));
  }

  /** POST a JSON endpoint (`$.ajaxPostJSON`: X-CSRF-TOKEN header + `_csrf` in the body). */
  postJson(path: string, body: Record<string, unknown> = {}): Promise<unknown> {
    this.check('POST', path);
    return this.run('op', () => this.jsonRequest('POST', path, body));
  }

  /** GET a static file (version fingerprint). */
  getBytes(path: string): Promise<Uint8Array> {
    this.check('GET', path);
    return this.run('op', async () => {
      const { res } = await this.fetchFollow('GET', path, {});
      if (!res.ok) throw new ConnectorError(`HTTP ${res.status} for ${path}`);
      this.touch();
      return new Uint8Array(await res.arrayBuffer());
    });
  }

  /**
   * Open the detail of a notice the list shows as READ. Refused (PolicyViolationError, before any
   * request) for unread rows, stale proofs, or when the current screen is not the notice list.
   */
  openNoticeDetail(proof: NoticeReadProof): Promise<LcuPage> {
    if (proof.unread !== false)
      throw new PolicyViolationError(
        'Refusing to open an unread notice: opening it would mark it as read',
        { details: { rowIndex: proof.rowIndex } },
      );
    const path = this.d.actions.noticeRowSelect;
    this.check('POST', path, 'notice-detail');
    return this.run('op', async () => {
      if (this.current?.screenId !== this.d.screens.noticeList)
        throw new PolicyViolationError('Notice detail requested while not on the notice list');
      if (proof.listVersion !== this.listVersion)
        throw new PolicyViolationError('Stale notice read-state proof (the list was reloaded)');
      const unread = this.noticeRows.get(proof.rowIndex);
      if (unread !== false)
        throw new PolicyViolationError(
          unread === undefined
            ? `Notice row ${proof.rowIndex} is not on the current list`
            : 'Refusing to open an unread notice: opening it would mark it as read',
        );
      return this.pageRequest('POST', path, {
        form: [
          [this.d.actions.rowIndexField, String(proof.rowIndex)],
          ['viewRowIndexArray', ''],
        ],
        grant: 'notice-detail',
      });
    });
  }

  /**
   * Run a sync: while it runs, unread notices cannot be opened even with a permit, unless the
   * session was created with openUnreadNoticesInSync.
   */
  async duringSync<T>(fn: () => Promise<T>): Promise<T> {
    this.syncDepth++;
    try {
      return await fn();
    } finally {
      this.syncDepth--;
    }
  }

  /**
   * Open the detail of a notice by key with a permit (the on-demand path, or a sync that may open
   * unread notices). A READ row is opened like openNoticeDetail(); an UNREAD row only with a permit
   * for its key, and during a sync only when the session has openUnreadNoticesInSync — opening it
   * marks it read in LCU, which the student accepted. The proof is re-checked against the session's
   * own parse of the current list (row index ↔ notice key).
   */
  openNoticeOnDemand(
    proof: NoticeReadProof & { key: string },
    permit: OnDemandNoticePermit,
  ): Promise<LcuPage> {
    if (this.syncDepth > 0 && !this.openUnreadInSync)
      throw new PolicyViolationError(
        'Unread notices are not opened during a sync (openUnreadNotices is off); only an explicit on-demand request may',
      );
    if (!(permit instanceof OnDemandNoticePermit))
      throw new PolicyViolationError('Opening an unread notice needs an on-demand permit');
    const path = this.d.actions.noticeRowSelect;
    this.check('POST', path, 'notice-detail-on-demand');
    return this.run('op', async () => {
      if (this.syncDepth > 0 && !this.openUnreadInSync)
        throw new PolicyViolationError(
          'Unread notices are not opened during a sync (openUnreadNotices is off); only an explicit on-demand request may',
        );
      if (this.current?.screenId !== this.d.screens.noticeList)
        throw new PolicyViolationError('Notice detail requested while not on the notice list');
      if (proof.listVersion !== this.listVersion)
        throw new PolicyViolationError('Stale notice proof (the list was reloaded)');
      if (this.noticeRowKeys.get(proof.rowIndex) !== proof.key)
        throw new PolicyViolationError(`Notice row ${proof.rowIndex} is not the requested notice`);
      const unread = this.noticeRows.get(proof.rowIndex);
      if (unread !== false && !permit.take(proof.key))
        throw new PolicyViolationError(
          'Refusing to open an unread notice without the user’s explicit request for it',
        );
      return this.pageRequest('POST', path, {
        form: [
          [this.d.actions.rowIndexField, String(proof.rowIndex)],
          ['viewRowIndexArray', ''],
        ],
        grant: unread === false ? 'notice-detail' : 'notice-detail-on-demand',
      });
    });
  }

  /**
   * Attachment list of the notice detail that is currently open: the same read-only
   * `POST fileUpload/load/<id>` (X-CSRF-TOKEN, empty body) the detail screen makes on every view.
   * Returns undefined when the page has no file widget. Refused unless the current screen is the
   * notice detail (opened for READ notices, or for unread ones opened with a permit).
   */
  loadNoticeAttachments(): Promise<unknown> {
    return this.run('op', async () => {
      const page = this.current;
      if (page?.screenId !== this.d.screens.noticeDetail)
        throw new PolicyViolationError('Attachment list requested while not on a notice detail');
      const path = noticeAttachmentLoadPath(page.html);
      if (!path) return undefined;
      this.check('POST', path, 'notice-attachments');
      return this.jsonRequest('POST', path, undefined, { grant: 'notice-attachments' });
    });
  }

  /**
   * One attachment of the notice detail that is currently open, on the student's request for that
   * file: the screen's file-list call, then what its file link fetches,
   * `GET fileUpload/download/<prefix>/<temporaryId>/?X-CSRF-TOKEN=…`. Read-only; refused unless
   * the current screen is the notice detail. Undefined when the notice has no file of that name.
   */
  downloadNoticeAttachment(
    name: string,
    maxBytes: number,
  ): Promise<{ bytes: Uint8Array; contentType?: string } | undefined> {
    return this.run('op', async () => {
      const page = this.current;
      if (page?.screenId !== this.d.screens.noticeDetail)
        throw new PolicyViolationError(
          'Attachment download requested while not on a notice detail',
        );
      const listPath = noticeAttachmentLoadPath(page.html);
      if (!listPath) return undefined;
      return this.downloadListedFile(listPath, name, maxBytes, 'notice');
    });
  }

  /**
   * Open one row of the 課題・アンケートリスト that is the current screen: `POST <list>/rowselect`
   * with the assignment-detail grant. LCU redirects a closed row to the detail screen and a row
   * that still accepts submissions to the submission screen; only that plain GET is made (the
   * policy refuses anything after the screen id), so nothing is saved or submitted. Opening a row
   * marks it read in LCU's list, as viewing it in the browser does.
   */
  openAssignmentDetail(rowIndex: number): Promise<LcuPage> {
    const path = this.d.actions.assignmentRowSelect;
    if (!path)
      throw new PolicyViolationError('This deployment has no assignment row transition configured');
    this.check('POST', path, 'assignment-detail');
    return this.run('op', async () => {
      if (this.current?.screenId !== this.d.screens.assignmentList)
        throw new PolicyViolationError(
          'Assignment detail requested while not on the assignment list',
        );
      const page = await this.pageRequest('POST', path, {
        form: [
          [this.d.actions.rowIndexField, String(rowIndex)],
          ['viewRowIndexArray', ''],
        ],
        grant: 'assignment-detail',
      });
      if (!this.assignmentScreens().includes(page.screenId ?? ''))
        throw new ConnectorError(
          `the assignment row opened ${page.screenId ?? page.path}, not an assignment screen`,
        );
      return page;
    });
  }

  /**
   * File list of the 参考資料 widget of the assignment screen that is open (the `fileUpload/load`
   * call that screen makes on every view). Undefined when the screen has no such widget.
   */
  loadAssignmentReferences(): Promise<unknown> {
    return this.run('op', async () => {
      const page = this.current;
      if (!this.assignmentScreens().includes(page?.screenId ?? ''))
        throw new PolicyViolationError('参考資料 requested while not on an assignment screen');
      const path = assignmentReferenceLoadPath(page!.html);
      if (!path) return undefined;
      this.check('POST', path, 'assignment-attachments');
      return this.jsonRequest('POST', path, undefined, { grant: 'assignment-attachments' });
    });
  }

  /**
   * One 参考資料 file of the assignment screen that is open, on the student's request: the widget's
   * file list, then what its file link fetches. Undefined when there is no file of that name.
   */
  downloadAssignmentReference(
    name: string,
    maxBytes: number,
  ): Promise<{ bytes: Uint8Array; contentType?: string } | undefined> {
    return this.run('op', async () => {
      const page = this.current;
      if (!this.assignmentScreens().includes(page?.screenId ?? ''))
        throw new PolicyViolationError(
          '参考資料 download requested while not on an assignment screen',
        );
      const listPath = assignmentReferenceLoadPath(page!.html);
      if (!listPath) return undefined;
      return this.downloadListedFile(listPath, name, maxBytes, 'assignment');
    });
  }

  private assignmentScreens(): string[] {
    return [this.d.screens.assignmentDetail, this.d.screens.assignmentSubmit].filter(
      (s): s is string => s !== undefined,
    );
  }

  /** Read the selected course's reference board, files, FAQ and links. */
  openReferenceList(): Promise<LcuPage> {
    const path = this.d.actions.referenceInit;
    if (!path) throw new PolicyViolationError('No reference list action configured');
    return this.post(path);
  }

  selectReferenceCourse(year: number, semester: string, classSubject: string): Promise<LcuPage> {
    const path = this.d.actions.referenceSelectSubject;
    if (!path || !this.d.screens.referenceList)
      throw new PolicyViolationError('No reference course action configured');
    this.check('POST', path);
    return this.run('op', async () => {
      if (this.current?.screenId !== this.d.screens.referenceList)
        throw new PolicyViolationError('Reference course selection requires the reference list');
      return this.pageRequest('POST', path, {
        form: [
          ['subjectInfomationSearch.staffCode', ''],
          ['subjectInfomationSearch.startYear', String(year)],
          ['subjectInfomationSearch.startSemester', semester],
          ['subjectInfomationSearch.classSubject', classSubject],
          ['selfListRowIndex', ''],
        ],
      });
    });
  }

  openReferenceBoard(rowIndex: number): Promise<LcuPage> {
    const path = this.d.actions.referenceSelectBoard;
    if (!path || !this.d.screens.referenceList || !this.d.screens.referenceBoard)
      throw new PolicyViolationError('No reference board action configured');
    this.check('POST', path);
    return this.run('op', async () => {
      const page = this.current;
      if (
        !page ||
        page.screenId !== this.d.screens.referenceList ||
        !parseReferenceList(page.html)?.boards.some((row) => row.rowIndex === rowIndex)
      )
        throw new PolicyViolationError('Board row is not on the current reference list');
      const detail = await this.pageRequest('POST', path, {
        form: [
          ['rowIndex', String(rowIndex)],
          ['viewRowIndexArray', ''],
        ],
      });
      if (detail.screenId !== this.d.screens.referenceBoard)
        throw new ConnectorError('The reference board did not open');
      return detail;
    });
  }

  openPersonalQuestion(rowIndex: number): Promise<LcuPage> {
    const path = this.d.actions.referenceSelectQuestion;
    if (!path || !this.d.screens.referenceList)
      throw new PolicyViolationError('No personal question action configured');
    this.check('POST', path);
    return this.run('op', async () => {
      const page = this.current;
      if (
        !page ||
        page.screenId !== this.d.screens.referenceList ||
        !parseReferenceList(page.html)?.questions.some((row) => row.rowIndex === rowIndex)
      )
        throw new PolicyViolationError(
          'Personal question row is not on the current reference list',
        );
      return this.pageRequest('POST', path, {
        form: [
          ['rowIndex', String(rowIndex)],
          ['viewRowIndexArray', ''],
        ],
      });
    });
  }

  showAllReferenceComments(): Promise<LcuPage> {
    const path = this.d.actions.referenceShowAllComments;
    if (!path || !this.d.screens.referenceBoard)
      throw new PolicyViolationError('No reference comment action configured');
    this.check('POST', path);
    return this.run('op', async () => {
      if (this.current?.screenId !== this.d.screens.referenceBoard)
        throw new PolicyViolationError('All comments require an open board');
      return this.pageRequest('POST', path, { form: [] });
    });
  }

  /** Only file widgets actually present on the current reference screen may be loaded. */
  loadReferenceFiles(path: string): Promise<unknown> {
    return this.run('op', async () => {
      this.assertReferenceWidget(path);
      this.check('POST', path, 'reference-attachments');
      return this.jsonRequest('POST', path, undefined, { grant: 'reference-attachments' });
    });
  }

  downloadReferenceFile(
    path: string,
    name: string,
    maxBytes: number,
  ): Promise<{ bytes: Uint8Array; contentType?: string } | undefined> {
    return this.run('op', async () => {
      this.assertReferenceWidget(path);
      return this.downloadListedFile(path, name, maxBytes, 'reference');
    });
  }

  private assertReferenceWidget(path: string): void {
    const page = this.current;
    if (
      !page ||
      ![this.d.screens.referenceList, this.d.screens.referenceBoard].includes(page.screenId) ||
      !page.html.includes(`fileUpload/load/${path.split('/').at(-1)}`) ||
      !/^fileUpload\/load\/SC_[A-Za-z0-9_]+$/.test(path)
    )
      throw new PolicyViolationError('Reference file widget is not on the current screen');
  }

  /** A file of a `fileUpload/load` list, fetched like the screen's own file link (inside run()). */
  private async downloadListedFile(
    listPath: string,
    name: string,
    maxBytes: number,
    of: 'notice' | 'assignment' | 'reference',
  ): Promise<{ bytes: Uint8Array; contentType?: string } | undefined> {
    const listGrant =
      of === 'notice'
        ? 'notice-attachments'
        : of === 'assignment'
          ? 'assignment-attachments'
          : 'reference-attachments';
    this.check('POST', listPath, listGrant);
    const json = (await this.jsonRequest('POST', listPath, undefined, {
      grant: listGrant,
    })) as {
      prefix?: unknown;
      temporaryPrefix?: unknown;
      temporaryFileList?:
        { temporaryId?: unknown; physicalFileName?: unknown; fileStatusType?: unknown }[] | null;
    } | null;
    const prefix = [json?.prefix, json?.temporaryPrefix].find(
      (x): x is string => typeof x === 'string' && x !== '',
    );
    const file = (json?.temporaryFileList ?? []).find(
      (f) =>
        f?.fileStatusType !== 'DELETE' &&
        typeof f?.physicalFileName === 'string' &&
        f.physicalFileName.trim() === name.trim(),
    );
    const id =
      typeof file?.temporaryId === 'string' || typeof file?.temporaryId === 'number'
        ? String(file.temporaryId)
        : undefined;
    if (!file) return undefined;
    if (!prefix || !id) throw new ConnectorError('the attachment list has no download id');
    if (!this.tokens.csrf) throw new SessionLostError('no CSRF token for the attachment link');
    const path = `fileUpload/download/${encodeURIComponent(prefix)}/${encodeURIComponent(id)}/?X-CSRF-TOKEN=${encodeURIComponent(this.tokens.csrf)}`;
    const { res, url } = await this.fetchFollow('GET', path, {
      headers: { accept: '*/*' },
      grant:
        of === 'notice'
          ? 'notice-attachment-download'
          : of === 'assignment'
            ? 'assignment-attachment-download'
            : 'reference-attachment-download',
    });
    const type = res.headers.get('content-type') ?? '';
    if (/text\/html/i.test(type)) {
      const html = await res.text();
      const cls = classifyPage(html, {
        loginFormId: this.d.auth.loginFormId,
        ssoStartSelector: this.d.auth.ssoStartSelector,
      });
      throw new SessionLostError(
        cls.kind === 'ok' ? 'HTML instead of the file' : (cls.reason ?? cls.kind),
      );
    }
    if (!res.ok)
      throw new ConnectorError(`HTTP ${res.status} for ${relativeLcuPath(this.d, url) ?? url}`);
    const declared = Number(res.headers.get('content-length'));
    if (Number.isFinite(declared) && declared > maxBytes) {
      await res.body?.cancel();
      throw new ConnectorError(`the attachment is larger than ${maxBytes} bytes`);
    }
    const bytes = new Uint8Array(await res.arrayBuffer());
    if (bytes.byteLength > maxBytes)
      throw new ConnectorError(`the attachment is larger than ${maxBytes} bytes`);
    this.touch();
    return { bytes, ...(type ? { contentType: type.split(';')[0]!.trim() } : {}) };
  }

  // ---------------------------------------------------------------- internals

  private check(method: string, path: string, grant?: PolicyGrant): void {
    assertRequestAllowed(method, path, {
      gradesEnabled: this.gradesEnabled,
      grant,
      extraDeniedScreens: [this.d.screens.assignmentSubmit],
      noticeListScreen: this.d.screens.noticeList,
      noticeDetailScreen: this.d.screens.noticeDetail,
      assignmentListScreen: this.d.screens.assignmentList,
      assignmentReadScreens: this.assignmentScreens(),
      gradeScreens: [
        this.d.screens.grades,
        this.d.screens.gradeDashboard,
        ...(this.d.screens.creditRequirements ? [this.d.screens.creditRequirements] : []),
      ],
    });
  }

  /** Policy check of an absolute URL: it must be under the base URL, then the path rules apply. */
  private checkUrl(method: string, url: string, grant?: PolicyGrant): void {
    const rel = relativeLcuPath(this.d, url);
    if (rel === undefined)
      throw new PolicyViolationError(
        `LiveCampusU request blocked: ${new URL(url).host} is outside the deployment base URL`,
      );
    this.check(method, rel, grant);
  }

  /** Serial queue: one operation (incl. its redirects) at a time, in call order. */
  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.queue.then(fn, fn);
    this.queue = next.catch(() => undefined);
    return next;
  }

  private run<T>(kind: 'bootstrap' | 'op', fn: () => Promise<T>): Promise<T> {
    return this.enqueue(async () => {
      try {
        await this.ensureReady(kind);
        return await fn();
      } catch (e) {
        if (!(e instanceof SessionLostError)) throw e;
        this.logger.info('LiveCampusU session lost; re-authenticating', { reason: e.reason });
        await this.recover(e.reason);
        if (kind === 'bootstrap' && this.current) return this.current as T;
        throw new SessionRestartedError(e.reason);
      }
    });
  }

  private async ensureReady(kind: 'bootstrap' | 'op'): Promise<void> {
    const now = this.clock.now().getTime();
    if (this.lastActivityMs !== undefined && now - this.lastActivityMs >= this.idleMs) {
      this.lastActivityMs = undefined;
      this.current = undefined;
      throw new SessionLostError(`idle for more than ${this.d.idleTimeoutMinutes} minutes`);
    }
    if (!this.jar) {
      this.jar = await this.auth.cookies();
      if (!this.jar) throw new SessionLostError('no stored session');
    }
    if (kind === 'op' && !this.current) await this.bootstrapInternal();
  }

  private async recover(reason: string): Promise<void> {
    this.current = undefined;
    this.tokens = {};
    this.noticeRows.clear();
    this.noticeRowKeys.clear();
    this.lastActivityMs = undefined;
    if (this.reauthLeft <= 0)
      throw new AuthRequiredError(
        `LiveCampusU session lost (${reason}) again after re-authentication. Run \`unicontext login\` for this source.`,
      );
    this.reauthLeft--;
    this.stats.reauths++;
    const ok = await this.auth.reauthenticate(this.signal);
    if (!ok)
      throw new AuthRequiredError(
        `LiveCampusU session expired (${reason}) and the non-interactive SSO refresh failed. Run \`unicontext login\` for this source.`,
      );
    this.jar = await this.auth.cookies();
    if (!this.jar)
      throw new AuthRequiredError('LiveCampusU re-authentication produced no session cookies');
    try {
      await this.bootstrapInternal();
    } catch (e) {
      if (e instanceof SessionLostError)
        throw new AuthRequiredError(
          `LiveCampusU session not usable after re-authentication (${e.reason}). Run \`unicontext login\` for this source.`,
        );
      throw e;
    }
  }

  private bootstrapInternal(): Promise<LcuPage> {
    return this.pageRequest('GET', this.d.screens.landing, {});
  }

  private touch(): void {
    this.lastActivityMs = this.clock.now().getTime();
  }

  private async pace(): Promise<void> {
    if (this.minInterval <= 0 || this.lastFetchMs === undefined) return;
    const wait = this.lastFetchMs + this.minInterval - this.clock.now().getTime();
    if (wait > 0) await this.clock.sleep(wait, this.signal);
  }

  private formBody(fields: FormFields): string {
    const params = new URLSearchParams();
    if (this.tokens.csrf) params.append('_csrf', this.tokens.csrf);
    if (this.tokens.transactionToken)
      params.append('_TRANSACTION_TOKEN', this.tokens.transactionToken);
    const entries: (readonly [string, string])[] = Array.isArray(fields)
      ? [...(fields as readonly (readonly [string, string])[])]
      : Object.entries(fields as Readonly<Record<string, string>>);
    for (const [k, v] of entries) {
      if (k === '_csrf' || k === '_TRANSACTION_TOKEN') continue;
      params.append(k, v);
    }
    return params.toString();
  }

  /** One fetch through the rate limiter with cookies; network/401 mapping by createHttpClient. */
  private async fetchOnce(
    method: string,
    url: string,
    headers: Record<string, string>,
    body: string | undefined,
  ): Promise<Response> {
    await this.pace();
    const h: Record<string, string> = { 'accept-language': 'ja,en;q=0.5', ...headers };
    const cookie = this.jar?.header(url);
    if (cookie) h.cookie = cookie;
    if (this.current?.url && !h.referer) h.referer = this.current.url;
    this.stats.requests++;
    try {
      return await this.http.request(url, {
        method,
        headers: h,
        redirect: 'manual',
        ...(body !== undefined ? { body } : {}),
        ...(this.signal ? { signal: this.signal } : {}),
      });
    } catch (e) {
      if (e instanceof AuthRequiredError) throw new SessionLostError('HTTP 401');
      throw e;
    } finally {
      this.lastFetchMs = this.clock.now().getTime();
    }
  }

  /** Request + manual redirect following (cookies updated and policy checked on every hop). */
  private async fetchFollow(
    method: string,
    path: string,
    opts: { body?: string; headers?: Record<string, string>; grant?: PolicyGrant },
  ): Promise<{ res: Response; url: string }> {
    let url = lcuUrl(this.d, path);
    let m = method;
    let body = opts.body;
    let headers = opts.headers ?? {};
    // The first hop too (covers internal requests such as the bootstrap GET, and resolves the
    // path the way fetch will, so `..` or an absolute URL cannot slip past the string check).
    this.checkUrl(m, url, opts.grant);
    for (let hop = 0; ; hop++) {
      const res = await this.fetchOnce(m, url, headers, body);
      const setCookie = res.headers.getSetCookie();
      if (setCookie.length && this.jar) this.jar.update(url, setCookie);
      // Name the request (path only: the query may carry the CSRF token) so a 403 that one
      // screen causes can be told apart from an expired session.
      if (res.status === 403)
        throw new SessionLostError(
          `HTTP 403 (CSRF/session rejected) on ${m} ${new URL(url).pathname}`,
        );
      if (![301, 302, 303, 307, 308].includes(res.status)) return { res, url };
      if (hop >= MAX_REDIRECTS) throw new ConnectorError('Too many redirects from LiveCampusU');
      const location = res.headers.get('location');
      if (!location)
        throw new ConnectorError(
          `Redirect without Location from ${relativeLcuPath(this.d, url) ?? url}`,
        );
      const stripped = stripJsessionid(new URL(location, url).toString());
      if (stripped.jsessionid && this.jar && !this.jar.get('JSESSIONID', stripped.url)) {
        const basePath = new URL(this.d.baseUrl).pathname.replace(/\/$/, '') || '/';
        this.jar.update(stripped.url, [
          `JSESSIONID=${stripped.jsessionid}; Path=${basePath}; Secure; HttpOnly`,
        ]);
      }
      const next = relativeLcuPath(this.d, stripped.url);
      if (next === undefined) {
        const host = new URL(stripped.url).host;
        throw new SessionLostError(`redirected to ${host} (SSO required)`);
      }
      const nextMethod = res.status === 307 || res.status === 308 ? m : 'GET';
      // Every hop obeys the policy (a redirect to a denied screen is never followed).
      this.check(nextMethod, next, opts.grant);
      url = stripped.url;
      if (nextMethod === 'GET') {
        body = undefined;
        headers = {};
      }
      m = nextMethod;
    }
  }

  private async pageRequest(
    method: 'GET' | 'POST',
    path: string,
    opts: { form?: FormFields; grant?: PolicyGrant },
  ): Promise<LcuPage> {
    const headers: Record<string, string> = { accept: 'text/html,application/xhtml+xml' };
    let body: string | undefined;
    if (method === 'POST') {
      headers['content-type'] = 'application/x-www-form-urlencoded;charset=UTF-8';
      body = this.formBody(opts.form ?? []);
    }
    const { res, url } = await this.fetchFollow(method, path, {
      headers,
      ...(body !== undefined ? { body } : {}),
      ...(opts.grant ? { grant: opts.grant } : {}),
    });
    const html = await res.text();
    const $ = loadHtml(html);
    const cls = classifyPage($, {
      loginFormId: this.d.auth.loginFormId,
      ssoStartSelector: this.d.auth.ssoStartSelector,
    });
    if (cls.kind !== 'ok') throw new SessionLostError(cls.reason ?? cls.kind);
    if (!res.ok)
      throw new ConnectorError(`HTTP ${res.status} for ${relativeLcuPath(this.d, url) ?? url}`);
    const tokens = extractTokens($);
    if (tokens.csrf) this.tokens.csrf = tokens.csrf;
    if (tokens.transactionToken) this.tokens.transactionToken = tokens.transactionToken;
    this.touch();
    const screenId = screenIdFromUrl(url);
    const page: LcuPage = {
      url,
      path: relativeLcuPath(this.d, url) ?? '',
      screenId,
      html,
      status: res.status,
    };
    if (screenId === this.d.screens.noticeList) {
      const rows = parseNoticeList(html);
      this.noticeRows = new Map(rows.map((r) => [r.rowIndex, r.unread]));
      this.noticeRowKeys = new Map(rows.map((r) => [r.rowIndex, noticeRowKey(r)]));
      this.listVersion++;
      page.noticeListVersion = this.listVersion;
    }
    this.current = page;
    return page;
  }

  private async jsonRequest(
    method: 'GET' | 'POST',
    path: string,
    body: Record<string, unknown> | undefined,
    opts: { grant?: PolicyGrant } = {},
  ): Promise<unknown> {
    const headers: Record<string, string> = {
      accept: 'application/json, text/javascript, */*; q=0.01',
      'x-requested-with': 'XMLHttpRequest',
    };
    let payload: string | undefined;
    if (method === 'POST') {
      if (!this.tokens.csrf) throw new SessionLostError('no CSRF token for a JSON POST');
      headers['x-csrf-token'] = this.tokens.csrf;
      if (body !== undefined) {
        headers['content-type'] = 'application/json;charset=utf-8';
        payload = JSON.stringify({ ...body, _csrf: this.tokens.csrf });
      } else payload = ''; // jQuery $.ajax({type: 'POST'}) without data
    }
    const { res, url } = await this.fetchFollow(method, path, {
      headers,
      ...(payload !== undefined ? { body: payload } : {}),
      ...(opts.grant ? { grant: opts.grant } : {}),
    });
    const text = await res.text();
    const type = res.headers.get('content-type') ?? '';
    if (/html/i.test(type) || /^\s*</.test(text)) {
      const cls = classifyPage(text, {
        loginFormId: this.d.auth.loginFormId,
        ssoStartSelector: this.d.auth.ssoStartSelector,
      });
      throw new SessionLostError(
        cls.kind === 'ok' ? 'HTML instead of JSON' : (cls.reason ?? cls.kind),
      );
    }
    if (!res.ok)
      throw new ConnectorError(`HTTP ${res.status} for ${relativeLcuPath(this.d, url) ?? url}`);
    this.touch();
    try {
      return text.trim() === '' ? null : (JSON.parse(text) as unknown);
    } catch (e) {
      throw new ConnectorError(`Invalid JSON from ${relativeLcuPath(this.d, url) ?? url}`, {
        cause: e,
      });
    }
  }
}
