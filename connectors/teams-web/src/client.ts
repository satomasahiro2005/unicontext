import { randomBytes } from 'node:crypto';
import { hasVisibleCredentialField, type PageLike } from '@unicontext/adapter-browser';
import {
  AuthRequiredError,
  type Clock,
  ConnectorError,
  errorMessage,
  type Logger,
  RateLimitedError,
  silentLogger,
} from '@unicontext/core';
import {
  CLIENT_READY,
  call,
  DOWNLOAD_CLOSE,
  DOWNLOAD_OPEN,
  DOWNLOAD_READ,
  DRIVE_DELTA,
  NAVIGATE_HASH,
  READ_CONVERSATIONS,
  READ_REPLY_CHAINS,
  SCROLL_TO_END,
  SWAY_READ,
} from './page-scripts.js';
import { LINK_GET_JSON } from './link-resolver.js';
import type { SwayStoryRead } from '@unicontext/connector-sdk';
import { ASSIGNMENTS_APP_ID } from './parse.js';

// ---------------------------------------------------------------------------------------------
// What the adapter needs from the Teams web client (fakeable in tests)

export interface ConversationRow {
  id: string;
  teamId?: string | null;
  lastMessageTimeUtc?: number | null;
  threadProperties: Record<string, unknown>;
}

export interface ClientConversations {
  userId: string | undefined;
  tenantId: string | undefined;
  spaces: ConversationRow[];
  topics: ConversationRow[];
  /** What each cached database held (diagnosis of a partial team list; no ids or names). */
  databases?: ConversationDbInfo[];
  /** The team list stopped changing before it was read (false: read at the time limit). */
  settled?: boolean;
}

export interface ConversationDbInfo {
  live: boolean;
  sameAccount: boolean;
  locale: string | null;
  spaces: number;
  topics: number;
  newest: number | null;
  error?: string;
}

export interface ReplyChainRow {
  replyChainId: string;
  latestDeliveryTime: number | string | null;
  messages: Record<string, unknown>[];
}

export interface ChannelTarget {
  channelId: string;
  channelName: string;
  groupId: string;
  tenantId: string | undefined;
}

export interface DriveDeltaResult {
  items: Record<string, unknown>[];
  deltaLink: string | undefined;
  /** SharePoint answered 410: the delta link expired, list everything again. */
  resync?: boolean;
  /** Stopped at the page limit; the next run continues with a fresh listing. */
  truncated?: boolean;
}

export interface TeamsWebClient {
  /** Boot the client; throws AuthRequiredError when Microsoft asks for a sign-in. */
  open(): Promise<{ version: string }>;
  conversations(): Promise<ClientConversations>;
  /** Open a channel through its deep link and let the client load (and scroll) its posts. */
  openChannel(
    target: ChannelTarget,
    options: { scrollPages: number; settleMs: number },
  ): Promise<{ fetched: boolean }>;
  replyChains(conversationId: string): Promise<ReplyChainRow[]>;
  /** Open the Assignments (課題) app; every `edu/me/work` item it received, all tabs. */
  assignments(): Promise<{ items: Record<string, unknown>[]; complete: boolean }>;
  driveDelta(siteUrl: string, deltaLink: string | undefined): Promise<DriveDeltaResult>;
  /**
   * Stream one file's content from a page on the team site (same-origin GET with the page's own
   * session). `onChunk` receives the bytes in order (awaited: back-pressure).
   */
  streamFile(
    request: StreamFileRequest,
    onChunk: (chunk: Uint8Array) => Promise<void>,
  ): Promise<StreamFileResult>;
  /**
   * Same-origin GET of a JSON resource from a page on `siteUrl`'s host (open_link: SharePoint /
   * OneDrive links). `redeemSharingLink` sends `Prefer: redeemSharingLinkIfNecessary`.
   */
  getJson?(
    siteUrl: string,
    url: string,
    options?: { redeemSharingLink?: boolean },
  ): Promise<JsonGetResult>;
  /** Open a Sway page with the signed-in session and read its content (open_link #8). */
  readSway?(url: string): Promise<SwayStoryRead>;
}

export interface JsonGetResult {
  status: number;
  body?: unknown;
  retryAfter?: string | null;
  error?: string;
}

export interface StreamFileRequest {
  siteUrl: string;
  itemId: string;
  /** SharePoint UniqueId (from the eTag) for the classic-REST fallback. */
  uniqueId?: string;
  maxBytes: number;
}

export type StreamFileResult =
  | { ok: true; bytes: number; contentType: string | undefined }
  | { ok: false; reason: 'tooLarge' | 'notFound' | 'failed'; status?: number };

/** Read a whole (small) file into memory through `streamFile`; undefined when it was not read. */
export async function readFileBytes(
  client: TeamsWebClient,
  request: StreamFileRequest,
): Promise<Uint8Array | undefined> {
  const parts: Uint8Array[] = [];
  const r = await client.streamFile(request, (chunk) => {
    parts.push(chunk);
    return Promise.resolve();
  });
  return r.ok ? new Uint8Array(Buffer.concat(parts)) : undefined;
}

// ---------------------------------------------------------------------------------------------
// Read-only request policy

/** POSTs the client makes that only read (lookups, token exchange, batched reads). */
export const READ_ONLY_POSTS: readonly RegExp[] = [
  /\/api\/authsvc\/v\d(\.\d)?\/authz/,
  /\/v1\/skypetokenauth\b/,
  /\/v1\/[^/]+\/aadtokenauth\b/,
  /\/batch\/posts\b/,
  /\/beta\/users\/fetch(ShortProfile|featuresettings)?\b/i,
  /\/beta\/users\/(effectivePolicies|useraggregatesettings|groupsSettings)\b/i,
  /\/users\/apps\/(aggregatedEntitlements|eligibilities|batchedDefinitions)\b/i,
  /\/presence\/getpresence\/?$/,
];

const AUTH_HOSTS =
  /(^|\.)(login\.microsoftonline\.com|login\.live\.com|login\.windows\.net|msauth\.net|msftauth\.net)$/i;
const SWAY_HOST = /^(sway\.cloud\.microsoft|(www\.)?sway\.office\.com|(www\.)?sway\.com)$/i;
/** Microsoft service hosts: here only the read-only POSTs above may leave the browser. */
const SERVICE_HOSTS =
  /(^|\.)(cloud\.microsoft|microsoft\.com|microsoftonline\.com|sharepoint\.com|skype\.com|office\.com|office\.net|office365\.com|outlook\.com|onenote\.com|live\.com|trouter\.io)$/i;

/**
 * Keeps the session read-only: GET/HEAD/OPTIONS pass, sign-in traffic passes, and on Microsoft
 * service hosts only the read-only POSTs above pass. Everything else there (marking read,
 * presence, posting, reacting, joining, turning in, telemetry) is aborted before it leaves the
 * browser. Other hosts (a federated identity provider's sign-in form) are left alone.
 */
export function routeDecision(method: string, url: string): 'continue' | 'abort' {
  const m = method.toUpperCase();
  if (m === 'GET' || m === 'HEAD' || m === 'OPTIONS') return 'continue';
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return 'abort';
  }
  if (u.protocol === 'data:' || u.protocol === 'blob:') return 'continue';
  if (AUTH_HOSTS.test(u.hostname)) return 'continue';
  // SharePoint's sign-in form post (the SSO hand-back), nothing else on SharePoint.
  if (/\.sharepoint\.com$/i.test(u.hostname) && /^\/_forms\/default\.aspx$/i.test(u.pathname))
    return 'continue';
  if (!SERVICE_HOSTS.test(u.hostname)) return 'continue';
  if (m === 'POST' && READ_ONLY_POSTS.some((re) => re.test(u.pathname))) return 'continue';
  // A Sway's content read (open_link #8); its view counter and analytics stay blocked.
  if (m === 'POST' && SWAY_HOST.test(u.hostname) && /^\/s\/[A-Za-z0-9]+\/get$/.test(u.pathname))
    return 'continue';
  return 'abort';
}

// ---------------------------------------------------------------------------------------------
// Structural views of the Playwright objects used here

interface PwRequest {
  method(): string;
  url(): string;
  resourceType(): string;
}
interface PwRoute {
  request(): PwRequest;
  continue(): Promise<void>;
  abort(errorCode?: string): Promise<void>;
  fallback(): Promise<void>;
}
interface PwResponse {
  url(): string;
  status(): number;
  request(): PwRequest;
  json(): Promise<unknown>;
}
interface PwLocator {
  count(): Promise<number>;
  first(): PwLocator;
  nth(i: number): PwLocator;
  click(options?: { timeout?: number }): Promise<void>;
  dispatchEvent(type: string): Promise<void>;
}
interface PwFrame {
  url(): string;
  evaluate(expression: string): Promise<unknown>;
  locator(selector: string): PwLocator;
}
interface PwPage {
  url(): string;
  waitForLoadState(
    state?: 'load' | 'domcontentloaded',
    options?: { timeout?: number },
  ): Promise<void>;
  goto(url: string, options?: { waitUntil?: string; timeout?: number }): Promise<unknown>;
  evaluate(expression: string): Promise<unknown>;
  waitForTimeout(ms: number): Promise<void>;
  locator(selector: string): PwLocator;
  keyboard: { press(key: string): Promise<void> };
  frames(): PwFrame[];
  mouse: {
    move(x: number, y: number): Promise<void>;
    wheel(dx: number, dy: number): Promise<void>;
  };
  route(pattern: string, handler: (route: PwRoute) => unknown): Promise<void>;
  isClosed(): boolean;
  close(): Promise<void>;
}
export interface PwContext {
  route(pattern: string, handler: (route: PwRoute) => unknown): Promise<void>;
  on(event: 'response', listener: (response: PwResponse) => void): void;
  off(event: 'response', listener: (response: PwResponse) => void): void;
  newPage(): Promise<PwPage>;
  newCDPSession?(
    page: PwPage,
  ): Promise<{ send(method: string, params?: unknown): Promise<unknown> }>;
}

/** Teams' own site data (never cookies): cleared before every run, see resetSiteData. */
export const TEAMS_SITE_ORIGINS = [
  'https://teams.cloud.microsoft',
  'https://teams.microsoft.com',
  'https://assignments.edu.cloud.microsoft',
] as const;

/** Install the read-only route on a freshly launched context (before the first navigation). */
export async function installReadOnlyRoute(
  context: unknown,
  logger: Logger = silentLogger,
): Promise<void> {
  const ctx = context as PwContext;
  await ctx.route('**/*', async (route) => {
    const req = route.request();
    if (routeDecision(req.method(), req.url()) === 'continue') return route.continue();
    logger.debug('blocked non-read request', { method: req.method(), host: hostOf(req.url()) });
    return route.abort('blockedbyclient');
  });
}

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return '';
  }
}

// ---------------------------------------------------------------------------------------------

const EDU_WORK = /^https:\/\/[^/]*assignments[^/]*\/api\/v1\.0\/edu\/me\/work\b/i;
const POSTS = /\/containers\/([^/?]+)\/posts\b/;

export interface PlaywrightClientOptions {
  clientUrl: string;
  bootTimeoutMs: number;
  clock: Clock;
  logger?: Logger;
  /** Clear Teams' site data before each boot (default true; see resetSiteData). */
  resetSiteData?: boolean;
}

/** The official Teams web client driven read-only in the UniContext browser profile. */
export class PlaywrightTeamsClient implements TeamsWebClient {
  private readonly page: PwPage;
  private readonly context: PwContext;
  private readonly logger: Logger;
  private readonly postsSeen = new Set<string>();
  private readonly work: { filter: string; nextLink: boolean; items: Record<string, unknown>[] }[] =
    [];
  private sharepoint: PwPage | undefined;
  /** `<userId>:<tenantId>` of the live conversation cache (reply chains are read from its databases). */
  private owner: string | undefined;
  private readonly onResponse = (r: PwResponse): void => {
    const url = r.url();
    const posts = POSTS.exec(url);
    if (posts?.[1]) this.postsSeen.add(decodeURIComponent(posts[1]));
    if (EDU_WORK.test(url) && r.request().method() === 'GET' && r.status() === 200) {
      const filter = new URL(url).searchParams.get('$filter') ?? '';
      r.json()
        .then((body) => {
          const b = body as { value?: unknown; '@odata.nextLink'?: unknown };
          this.work.push({
            filter,
            nextLink: typeof b['@odata.nextLink'] === 'string',
            items: Array.isArray(b.value) ? (b.value as Record<string, unknown>[]) : [],
          });
        })
        .catch(() => undefined);
    }
  };

  constructor(
    page: PageLike,
    context: unknown,
    private readonly options: PlaywrightClientOptions,
  ) {
    this.page = page as unknown as PwPage;
    this.context = context as PwContext;
    this.logger = options.logger ?? silentLogger;
    this.context.on('response', this.onResponse);
  }

  private get origin(): string {
    return this.options.clientUrl.replace(/\/+$/, '');
  }

  private async sleep(ms: number): Promise<void> {
    await this.options.clock.sleep(ms);
  }

  private async ready(): Promise<boolean> {
    const r = (await this.page.evaluate(call(CLIENT_READY)).catch(() => undefined)) as
      { ready?: boolean } | undefined;
    return r?.ready === true;
  }

  /**
   * Clear the Teams web client's stored state (local storage, IndexedDB, service workers, caches;
   * cookies stay) so the run boots like a first visit. Found 2026-12-01 (#6): in a headless profile
   * only the first boot after a sign-in gets the Assignments app's token; every later boot asks for
   * 「追加のアクセス許可」 and an interactive sign-in, even with no request blocked. A fresh boot also
   * rebuilds the cached team list instead of reading a frozen one.
   */
  private async resetSiteData(): Promise<void> {
    const cdp = await this.context.newCDPSession?.(this.page).catch(() => undefined);
    if (!cdp) return;
    for (const origin of TEAMS_SITE_ORIGINS)
      await cdp
        .send('Storage.clearDataForOrigin', {
          origin,
          storageTypes: 'local_storage,indexeddb,service_workers,cache_storage,websql,file_systems',
        })
        .catch((e: unknown) =>
          this.logger.warn('teams-web: could not clear site data', {
            origin,
            error: errorMessage(e),
          }),
        );
  }

  async open(): Promise<{ version: string }> {
    if (this.options.resetSiteData !== false) {
      await this.resetSiteData();
      await this.page.goto('about:blank').catch(() => undefined);
    }
    const onClient = hostOf(this.page.url()) === new URL(this.origin).host;
    if (!onClient || !(await this.ready()))
      await this.page.goto(`${this.origin}/_#/`, {
        waitUntil: 'domcontentloaded',
        timeout: 60_000,
      });
    const deadline = this.options.clock.now().getTime() + this.options.bootTimeoutMs;
    let onLoginSince: number | undefined;
    for (;;) {
      const host = hostOf(this.page.url());
      if (AUTH_HOSTS.test(host)) {
        onLoginSince ??= this.options.clock.now().getTime();
        // Silent SSO passes through the sign-in host; a visible form (or a long stay) needs a human.
        if (
          (await hasVisibleCredentialField(this.page as unknown as PageLike)) ||
          (await this.page.locator('#tilesHolder, [data-test-id="accountList"]').count()) > 0 ||
          this.options.clock.now().getTime() - onLoginSince > 25_000
        )
          throw new AuthRequiredError(
            'Microsoft のサインインが必要です。「unicontext login teams-web」でサインインしてください。 / Microsoft sign-in required; run `unicontext login teams-web`.',
          );
      } else {
        onLoginSince = undefined;
        const r = (await this.page.evaluate(call(CLIENT_READY)).catch(() => undefined)) as
          { ready?: boolean } | undefined;
        if (r?.ready) break;
      }
      if (this.options.clock.now().getTime() > deadline)
        throw new ConnectorError('The Teams web client did not finish loading in time');
      await this.sleep(1000);
    }
    return { version: 'v2' };
  }

  /**
   * The cached team list once the client has applied its incremental update: read until two reads
   * in a row agree (team and channel count, latest activity), at least 4 s after boot and at most
   * 30 s. `settled: false` when it was still changing at the limit.
   */
  async conversations(): Promise<ClientConversations> {
    const read = async (): Promise<ClientConversations> => {
      const r = (await this.page.evaluate(call(READ_CONVERSATIONS))) as
        ClientConversations | undefined;
      if (!r) throw new ConnectorError('The Teams client cache (conversations) is not available');
      return r;
    };
    const signature = (r: ClientConversations): string => {
      let newest = 0;
      for (const x of [...r.spaces, ...r.topics]) {
        const t = Number(x.lastMessageTimeUtc) || Date.parse(String(x.lastMessageTimeUtc)) || 0;
        if (t > newest) newest = t;
      }
      return `${r.spaces.length}/${r.topics.length}/${newest}`;
    };
    await this.sleep(4000);
    const deadline = this.options.clock.now().getTime() + 26_000;
    let last = await read();
    let settled = false;
    while (this.options.clock.now().getTime() < deadline) {
      await this.sleep(2000);
      const next = await read();
      const same = signature(next) === signature(last);
      last = next;
      if (same) {
        settled = true;
        break;
      }
    }
    this.owner = last.userId && last.tenantId ? `${last.userId}:${last.tenantId}` : undefined;
    return { ...last, settled };
  }

  async openChannel(
    target: ChannelTarget,
    options: { scrollPages: number; settleMs: number },
  ): Promise<{ fetched: boolean }> {
    const q = new URLSearchParams({
      groupId: target.groupId,
      ...(target.tenantId ? { tenantId: target.tenantId } : {}),
    });
    const path = `/l/channel/${encodeURIComponent(target.channelId)}/${encodeURIComponent(target.channelName)}?${q.toString()}`;
    this.postsSeen.delete(target.channelId);
    await this.page.evaluate(call(NAVIGATE_HASH, path));
    // A channel the client has cached may not be fetched again: wait for its posts response a
    // little, then give the client time to write what it received to its cache.
    const until = this.options.clock.now().getTime() + options.settleMs * 2;
    while (!this.postsSeen.has(target.channelId) && this.options.clock.now().getTime() < until)
      await this.sleep(500);
    await this.sleep(Math.round(options.settleMs / 2));
    for (let i = 0; i < options.scrollPages; i++) {
      await this.page.mouse.move(700, 500);
      await this.page.mouse.wheel(0, -6000);
      await this.sleep(1500);
    }
    return { fetched: this.postsSeen.has(target.channelId) };
  }

  async replyChains(conversationId: string): Promise<ReplyChainRow[]> {
    const r = await this.page.evaluate(
      call(READ_REPLY_CHAINS, { conversationId, ...(this.owner ? { owner: this.owner } : {}) }),
    );
    return Array.isArray(r) ? (r as ReplyChainRow[]) : [];
  }

  private assignmentsFrame(): PwFrame | undefined {
    return this.page.frames().find((f) => /assignments\.[^/]*\/(classes|\?|$)/.test(f.url()));
  }

  async assignments(): Promise<{ items: Record<string, unknown>[]; complete: boolean }> {
    this.work.length = 0;
    const button = this.page
      .locator(`button[data-tid="${ASSIGNMENTS_APP_ID}"], button[id="${ASSIGNMENTS_APP_ID}"]`)
      .first();
    if ((await button.count()) === 0) {
      this.logger.info('Assignments app button not found');
      return { items: [], complete: false };
    }
    await this.dismissDialogs(this.page);
    await this.clickThrough(this.page, button, 15_000);
    await this.sleep(5000);
    // The app may ask for a one-time permission that needs an interactive sign-in (seen from
    // 2026-11-07: 「あと少しで完了です。追加のアクセス許可が必要です」, then 「もう一度サインインする
    // 必要があります」). A human has to do it; say so instead of reading an empty list.
    const blocked = (await this.page
      .evaluate(
        `(() => { const t = document.body ? document.body.innerText : ''; return /追加のアクセス許可が必要|additional permissions? (are )?(needed|required)|もう一度サインインする必要|need to sign in again/i.test(t); })()`,
      )
      .catch(() => false)) as boolean;
    if (blocked)
      throw new ConnectorError(
        'Teams の「課題」アプリが追加のアクセス許可（サインインし直し）を求めています。PC で `unicontext login teams-web` を実行し、Teams の「課題」を開いて「続行」→サインインを済ませてください / the Assignments app needs a one-time permission with an interactive sign-in',
      );
    let frame: PwFrame | undefined;
    for (let i = 0; i < 40 && !(frame && this.work.length > 0); i++) {
      frame ??= this.assignmentsFrame();
      await this.sleep(500);
    }
    if (!frame) return { items: [], complete: false };
    await this.sleep(3000);
    // Tabs: 今後の予定 / 期限を経過 / 完了 — by position, so the UI language does not matter.
    const tabs = frame.locator('[role="tab"]');
    const tabCount = await tabs.count();
    for (let t = 0; t < Math.min(tabCount, 3); t++) {
      if (t > 0) {
        await this.dismissDialogs(frame);
        await this.clickThrough(frame, tabs.nth(t), 10_000);
        await this.sleep(3000);
      }
      // Page through the list: scroll until no new responses arrive.
      for (let round = 0; round < 15; round++) {
        const before = this.work.length;
        await frame.evaluate(call(SCROLL_TO_END));
        await this.sleep(2000);
        if (this.work.length === before) break;
      }
    }
    const byId = new Map<string, Record<string, unknown>>();
    for (const w of this.work)
      for (const item of w.items) if (typeof item.id === 'string') byId.set(item.id, item);
    const lastByFilter = new Map<string, boolean>();
    for (const w of this.work) lastByFilter.set(w.filter, w.nextLink);
    const complete =
      tabCount >= 3 && lastByFilter.size >= 3 && [...lastByFilter.values()].every((x) => !x);
    return { items: [...byId.values()], complete };
  }

  /**
   * Close a dialog the Teams / Assignments UI put over the page (a what's-new or announcement
   * surface whose backdrop swallowed every click from 2026-11-07, so no assignment was read for
   * weeks). Escape first, then the dialog's own close button; the read-only route policy stops any
   * write a dialog button could start. The dialog's title is logged for diagnosis.
   */
  private async dismissDialogs(target: PwPage | PwFrame): Promise<void> {
    const dialogs = target.locator('[role="dialog"], [role="alertdialog"], .fui-DialogSurface');
    for (let attempt = 0; attempt < 3; attempt++) {
      if ((await dialogs.count().catch(() => 0)) === 0) return;
      const title = await target
        .evaluate(
          `(() => { const d = document.querySelector('[role="dialog"], [role="alertdialog"], .fui-DialogSurface'); return d ? (d.getAttribute('aria-label') || (d.textContent || '').trim()).slice(0, 80) : ''; })()`,
        )
        .catch(() => '');
      this.logger.info('teams-web: closing a dialog over the page', { dialog: String(title) });
      if (attempt === 0) await this.page.keyboard.press('Escape').catch(() => undefined);
      else {
        const close = target
          .locator(
            '[role="dialog"] button[aria-label*="閉じる"], [role="dialog"] button[aria-label*="Close" i], [role="dialog"] button[aria-label*="Dismiss" i], .fui-DialogSurface button[aria-label*="閉じる"], .fui-DialogSurface button[aria-label*="Close" i]',
          )
          .first();
        if ((await close.count().catch(() => 0)) > 0)
          await close.click({ timeout: 3000 }).catch(() => undefined);
        else await this.page.keyboard.press('Escape').catch(() => undefined);
      }
      await this.sleep(800);
    }
  }

  /**
   * Click, and when something still covers the element (a backdrop that did not close), send the
   * click to the element itself: tab and app-bar buttons only switch views.
   */
  private async clickThrough(
    target: PwPage | PwFrame,
    locator: PwLocator,
    timeout: number,
  ): Promise<void> {
    try {
      await locator.click({ timeout: Math.min(timeout, 5000) });
    } catch (e) {
      if (!/intercepts pointer events|Timeout/i.test(errorMessage(e))) throw e;
      await this.dismissDialogs(target);
      this.logger.info('teams-web: element covered; sending the click to it directly');
      await locator.dispatchEvent('click');
    }
  }

  private async sharepointPage(siteUrl: string): Promise<PwPage> {
    const origin = new URL(siteUrl).origin;
    if (this.sharepoint && !this.sharepoint.isClosed() && this.sharepoint.url().startsWith(origin))
      return this.sharepoint;
    // A download session starts on the site itself (withClient `url`): use that page.
    if (!this.sharepoint && this.page.url().startsWith(origin)) {
      this.sharepoint = this.page;
      await this.page
        .waitForLoadState('domcontentloaded', { timeout: 60_000 })
        .catch(() => undefined);
      return this.page;
    }
    if (!this.sharepoint || this.sharepoint.isClosed()) {
      this.sharepoint = await this.context.newPage();
      // Data only: skip images, fonts and media on the SharePoint page.
      await this.sharepoint.route('**/*', (route) =>
        ['image', 'font', 'media'].includes(route.request().resourceType())
          ? route.abort()
          : route.fallback(),
      );
    }
    const page = this.sharepoint;
    await page.goto(siteUrl, { waitUntil: 'domcontentloaded', timeout: 60_000 });
    const deadline = this.options.clock.now().getTime() + 45_000;
    while (!page.url().startsWith(origin)) {
      if (
        AUTH_HOSTS.test(hostOf(page.url())) &&
        (await hasVisibleCredentialField(page as unknown as PageLike))
      )
        throw new AuthRequiredError(
          'SharePoint のサインインが必要です / SharePoint sign-in required',
        );
      if (this.options.clock.now().getTime() > deadline)
        throw new AuthRequiredError('SharePoint did not finish the sign-in');
      await this.sleep(1000);
    }
    return page;
  }

  async driveDelta(siteUrl: string, deltaLink: string | undefined): Promise<DriveDeltaResult> {
    const page = await this.sharepointPage(siteUrl);
    const r = (await page.evaluate(call(DRIVE_DELTA, { siteUrl, deltaLink, maxPages: 50 }))) as {
      items?: Record<string, unknown>[];
      deltaLink?: string;
      truncated?: boolean;
      error?: string;
      status?: number;
      retryAfter?: string | null;
    };
    if (r.error) {
      if (r.status === 410) return { items: [], deltaLink: undefined, resync: true };
      if (r.status === 401 || r.status === 403)
        throw new AuthRequiredError(`SharePoint answered ${r.status}`);
      if (r.status === 429 || r.status === 503) {
        const sec = Number(r.retryAfter ?? '60');
        throw new RateLimitedError('SharePoint is throttling', {
          retryAfterMs: (Number.isFinite(sec) ? sec : 60) * 1000,
        });
      }
      throw new ConnectorError(`SharePoint delta failed (${r.error} ${r.status ?? ''})`);
    }
    return {
      items: r.items ?? [],
      deltaLink: r.deltaLink,
      ...(r.truncated ? { truncated: true } : {}),
    };
  }

  async streamFile(
    request: StreamFileRequest,
    onChunk: (chunk: Uint8Array) => Promise<void>,
  ): Promise<StreamFileResult> {
    const page = await this.sharepointPage(request.siteUrl);
    const key = randomBytes(12).toString('hex');
    const opened = (await page.evaluate(
      call(DOWNLOAD_OPEN, {
        siteUrl: request.siteUrl,
        itemId: request.itemId,
        uniqueId: request.uniqueId ?? null,
        maxBytes: request.maxBytes,
        key,
      }),
    )) as {
      ok?: boolean;
      error?: string;
      status?: number;
      retryAfter?: string | null;
      contentType?: string;
    };
    if (!opened.ok) {
      if (opened.error === 'too large') return { ok: false, reason: 'tooLarge' };
      const status = opened.status ?? 0;
      if (status === 429 || status === 503) {
        const sec = Number(opened.retryAfter ?? '60');
        throw new RateLimitedError('SharePoint is throttling', {
          retryAfterMs: (Number.isFinite(sec) ? sec : 60) * 1000,
        });
      }
      if (status === 401) throw new AuthRequiredError('SharePoint answered 401');
      return { ok: false, reason: status === 404 ? 'notFound' : 'failed', status };
    }
    let bytes = 0;
    try {
      for (;;) {
        const r = (await page.evaluate(call(DOWNLOAD_READ, { key, maxChunk: 1024 * 1024 }))) as {
          base64?: string;
          done?: boolean;
          error?: string;
        };
        if (r.error === 'too large') return { ok: false, reason: 'tooLarge' };
        if (r.error || r.base64 === undefined) return { ok: false, reason: 'failed' };
        const chunk = Buffer.from(r.base64, 'base64');
        bytes += chunk.byteLength;
        if (bytes > request.maxBytes) return { ok: false, reason: 'tooLarge' };
        if (chunk.byteLength > 0) await onChunk(new Uint8Array(chunk));
        if (r.done) break;
      }
    } finally {
      await page.evaluate(call(DOWNLOAD_CLOSE, { key })).catch(() => undefined);
    }
    return { ok: true, bytes, contentType: opened.contentType || undefined };
  }

  async getJson(
    siteUrl: string,
    url: string,
    options: { redeemSharingLink?: boolean } = {},
  ): Promise<JsonGetResult> {
    const page = await this.sharepointPage(siteUrl);
    return (await page.evaluate(
      call(LINK_GET_JSON, { url, redeem: options.redeemSharingLink === true }),
    )) as JsonGetResult;
  }

  async readSway(url: string): Promise<SwayStoryRead> {
    const page = await this.context.newPage();
    try {
      await page.route('**/*', (route) =>
        ['image', 'font', 'media'].includes(route.request().resourceType())
          ? route.abort()
          : route.fallback(),
      );
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60_000 });
      const deadline = this.options.clock.now().getTime() + 45_000;
      while (!SWAY_HOST.test(hostOf(page.url()))) {
        if (
          AUTH_HOSTS.test(hostOf(page.url())) &&
          (await hasVisibleCredentialField(page as unknown as PageLike))
        )
          return {
            status: 'authRequired',
            reason: 'Microsoft のサインインが必要です / Microsoft sign-in required',
          };
        if (this.options.clock.now().getTime() > deadline)
          return { status: 'authRequired', reason: 'Sway の サインインが終わりませんでした' };
        await this.sleep(1000);
      }
      await page.waitForLoadState('domcontentloaded', { timeout: 60_000 }).catch(() => undefined);
      return (await page.evaluate(call(SWAY_READ))) as SwayStoryRead;
    } finally {
      await page.close().catch(() => undefined);
    }
  }

  async close(): Promise<void> {
    this.context.off('response', this.onResponse);
    if (this.sharepoint && !this.sharepoint.isClosed()) await this.sharepoint.close();
  }
}
