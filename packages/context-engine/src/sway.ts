import { stableId } from '@unicontext/canonical-model';
import type { LinkFailureStatus, SwayStoryRead } from '@unicontext/connector-sdk';
import { errorMessage } from '@unicontext/core';
import type { UniContext } from './runtime.js';

/*
 * Microsoft Sway pages (#8): teachers put lecture material and the assignment's questions on a
 * Sway (「レポート課題は下記のオンデマンド資料の中で与えています https://sway.office.com/…」).
 * The page itself is a script shell: its content comes from `POST /s/<id>/get` as a render model
 * (cards with title / text runs / hyperlinks). A Sway shared with anyone is read over plain HTTP;
 * one limited to the university needs the student's Microsoft session (teams-web's browser).
 * Only Sway's own hosts are contacted, every redirect hop is checked, nothing is written there
 * (countView=false), and no credential is ever sent to another origin.
 */

/** Hosts that serve Sway pages: the old sway.office.com redirects to sway.cloud.microsoft. */
export const SWAY_HOSTS: readonly string[] = [
  'sway.cloud.microsoft',
  'sway.office.com',
  'www.sway.office.com',
  'sway.com',
  'www.sway.com',
];
const AUTH_HOSTS =
  /(^|\.)(login\.microsoftonline\.com|login\.live\.com|login\.microsoft\.com|account\.live\.com)$/i;
const RESERVED_PATHS = new Set([
  'my',
  'oops',
  's',
  'api',
  'json',
  'home',
  'sway',
  'edit',
  'signin',
]);
const MAX_REDIRECTS = 5;
const TIMEOUT_MS = 30_000;
const MAX_STORY_BYTES = 8 * 1024 * 1024;

/** The Sway's lookup id (the path segment of its link), or undefined when it is not a Sway page. */
export function swayLookupId(url: string): string | undefined {
  let u: URL;
  try {
    u = new URL(url.trim());
  } catch {
    return undefined;
  }
  if (u.protocol !== 'https:' || u.username || u.password) return undefined;
  if (!SWAY_HOSTS.includes(u.hostname.toLowerCase())) return undefined;
  const m = /^\/(?:s\/)?([A-Za-z0-9]{8,40})(?:\/(?:embed)?)?$/.exec(u.pathname);
  const id = m?.[1];
  return id && !RESERVED_PATHS.has(id.toLowerCase()) ? id : undefined;
}

export const isSwayUrl = (url: string): boolean => swayLookupId(url) !== undefined;

/** The one form a Sway is stored and cited under (old and new hosts are the same page). */
export const canonicalSwayUrl = (lookupId: string): string =>
  `https://sway.cloud.microsoft/${lookupId}`;

/** `var <name>={…};` from the page shell (balanced braces, strings respected). */
export function pageSettings(html: string, name: string): Record<string, unknown> | undefined {
  const at = html.indexOf(`var ${name}=`);
  if (at < 0) return undefined;
  const start = html.indexOf('{', at);
  if (start < 0) return undefined;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < html.length; i++) {
    const c = html[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (c === '\\') escaped = true;
      else if (c === '"') inString = false;
      continue;
    }
    if (c === '"') inString = true;
    else if (c === '{') depth++;
    else if (c === '}' && --depth === 0) {
      try {
        const v = JSON.parse(html.slice(start, i + 1)) as unknown;
        return v && typeof v === 'object' ? (v as Record<string, unknown>) : undefined;
      } catch {
        return undefined;
      }
    }
  }
  return undefined;
}

const str = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined);

export type SwayFetchImpl = (url: string, init: RequestInit) => Promise<Response>;

function fail(status: LinkFailureStatus, reason: string): SwayStoryRead {
  return { status, reason };
}

/**
 * Read a Sway shared with anyone over HTTP. A Sway limited to an organisation answers with a
 * sign-in redirect or a page without its story: `authRequired` (the caller may retry with the
 * student's session).
 */
export async function fetchSwayStory(
  url: string,
  options: { fetchImpl?: SwayFetchImpl; signal?: AbortSignal } = {},
): Promise<SwayStoryRead> {
  const lookupId = swayLookupId(url);
  if (!lookupId) return fail('unsupported', 'Sway のリンクではありません / not a Sway link');
  const doFetch = options.fetchImpl ?? ((u: string, init: RequestInit) => fetch(u, init));
  const timeout = AbortSignal.timeout(TIMEOUT_MS);
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  const cookies = new Map<string, string>();
  const keep = (res: Response): void => {
    for (const c of res.headers.getSetCookie?.() ?? []) {
      const [pair] = c.split(';');
      const eq = pair?.indexOf('=') ?? -1;
      if (pair && eq > 0) cookies.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
    }
  };
  const cookieHeader = (): string => [...cookies].map(([k, v]) => `${k}=${v}`).join('; ');
  const headers = { 'user-agent': 'Mozilla/5.0 UniContext', 'accept-language': 'ja,en;q=0.8' };
  try {
    let current = new URL(url.trim());
    let res: Response;
    for (let hop = 0; ; hop++) {
      res = await doFetch(current.toString(), {
        redirect: 'manual',
        signal,
        headers: { ...headers, ...(cookies.size ? { cookie: cookieHeader() } : {}) },
      });
      keep(res);
      const location = res.headers.get('location');
      if (res.status >= 300 && res.status < 400 && location) {
        await res.body?.cancel();
        if (hop >= MAX_REDIRECTS) return fail('failed', 'Sway のリダイレクトが多すぎます');
        const next = new URL(location, current);
        if (AUTH_HOSTS.test(next.hostname))
          return fail(
            'authRequired',
            '組織内だけに公開された Sway で、Microsoft のサインインが要ります / this Sway needs a Microsoft sign-in',
          );
        if (next.protocol !== 'https:' || !SWAY_HOSTS.includes(next.hostname.toLowerCase()))
          return fail('failed', `Sway が想定外の場所へ転送しました: ${next.hostname}`);
        current = next;
        continue;
      }
      break;
    }
    if (res.status === 404)
      return fail('notFound', 'この Sway は見つかりません（削除されたかリンクが違います）');
    if (res.status === 401) return fail('authRequired', 'Sway がサインインを求めました');
    if (res.status === 403) return fail('forbidden', 'この Sway を見る権限がありません');
    if (!res.ok) return fail('failed', `Sway が HTTP ${res.status} を返しました`);
    const html = await res.text();
    const common = pageSettings(html, 'CommonSettings');
    const story = pageSettings(html, 'StoryPageSettings');
    const storyId = str(story?.StoryId);
    const pageLookup = str(story?.LookupId) ?? lookupId;
    if (!common || !story || !storyId) {
      if (common && common.UserStatus === 'UNAUTHENTICATED')
        return fail(
          'authRequired',
          '組織内だけに公開された Sway で、Microsoft のサインインが要ります / this Sway needs a Microsoft sign-in',
        );
      return fail(
        'failed',
        'Sway のページから内容の場所を読み取れませんでした（ページの形が変わった可能性）',
      );
    }
    const clientVersion = String(story.ClientVersion ?? common.ClientVersion ?? '');
    const post = await doFetch(
      `${current.origin}/s/${encodeURIComponent(pageLookup)}/get?currentClientVersion=${encodeURIComponent(clientVersion)}`,
      {
        method: 'POST',
        redirect: 'manual',
        signal,
        headers: {
          ...headers,
          'content-type': 'application/x-www-form-urlencoded; charset=UTF-8',
          'x-storyid': storyId,
          'x-lookupid': pageLookup,
          'x-webclientversion': clientVersion,
          ...(str(common.UserSessionId) ? { 'x-usersessionid': str(common.UserSessionId) } : {}),
          ...(str(common.AnonUserId) ? { anonuserid: str(common.AnonUserId) } : {}),
          ...(str(common.Canary) ? { 'x-key': str(common.Canary) } : {}),
          referer: current.toString(),
          ...(cookies.size ? { cookie: cookieHeader() } : {}),
        } as Record<string, string>,
        body: 'clientDevice=Desktop&width=1280&height=720&isAccessibleMode=&inEmbedHostMode=&returnPerformanceDetails=false&viewOptionOverrides={}&isEmbedded=false&countView=false',
      },
    );
    if (post.status === 401) return fail('authRequired', 'Sway がサインインを求めました');
    if (post.status === 403) return fail('forbidden', 'この Sway を見る権限がありません');
    if (!post.ok) {
      await post.body?.cancel();
      return fail('failed', `Sway の内容の取得が HTTP ${post.status} で失敗しました`);
    }
    const text = await post.text();
    if (text.length > MAX_STORY_BYTES) return fail('failed', 'Sway の内容が大きすぎます');
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      return fail('failed', 'Sway の内容を JSON として読めませんでした');
    }
    return {
      status: 'ok',
      url: current.toString(),
      lookupId: pageLookup,
      ...(str(story.PageTitle) ? { title: str(story.PageTitle) } : {}),
      ...(str(story.StoryAudience) ? { audience: str(story.StoryAudience) } : {}),
      story: body,
    };
  } catch (e) {
    return fail('failed', `Sway を読めませんでした: ${errorMessage(e)}`);
  }
}

// ---------- the render model → ordered text ----------

export interface SwayLink {
  text: string;
  url: string;
  /** sharepoint: open_link / get_document open it with the student's session. */
  kind: 'sharepoint' | 'sway' | 'web';
}

export interface SwaySection {
  /** Card title (chapter heading); the first section may have none. */
  heading?: string;
  paragraphs: string[];
  links: SwayLink[];
}

/** An image, video or embedded document card (a question may be given as an image). */
export interface SwayMedia {
  kind: string;
  name?: string;
  url: string;
}

export interface SwayPage {
  lookupId: string;
  url: string;
  title: string;
  audience?: string;
  sections: SwaySection[];
  links: SwayLink[];
  media: SwayMedia[];
}

interface Node {
  id?: string;
  type?: string;
  props?: Record<string, unknown> | null;
  children?: Node[];
}

const MICROSOFT_FILE_HOST = /(^|\.)sharepoint\.com$|(^|\.)onedrive\.live\.com$|^1drv\.ms$/i;

function linkKind(url: string): SwayLink['kind'] {
  if (isSwayUrl(url)) return 'sway';
  try {
    return MICROSOFT_FILE_HOST.test(new URL(url).hostname) ? 'sharepoint' : 'web';
  } catch {
    return 'web';
  }
}

const MEDIA_URL_KEYS = /(uri|url|source|src|embed)/i;

/** Cards of a Sway's render model in reading order: headings, paragraphs, links, media. */
export function parseSwayStory(
  story: unknown,
  meta: { lookupId: string; title?: string },
): SwayPage {
  const roots = ((story as { StoryDiff?: { propBags?: Node[] } })?.StoryDiff?.propBags ??
    []) as Node[];
  const sections: SwaySection[] = [];
  const media: SwayMedia[] = [];
  let title = meta.title;
  let current: SwaySection = { paragraphs: [], links: [] };
  const flush = (): void => {
    if (current.heading || current.paragraphs.length || current.links.length)
      sections.push(current);
  };
  const seenMedia = new Set<string>();

  const paragraphOf = (node: Node, links: SwayLink[]): string => {
    const parts: string[] = [];
    const visit = (n: Node): void => {
      if (n.type === 'Node-TextRunElement') {
        const text = str(n.props?.Text) ?? '';
        const href = str(n.props?.HyperlinkUri);
        if (href && /^https?:\/\//i.test(href)) {
          links.push({ text: text.trim() || href, url: href, kind: linkKind(href) });
          parts.push(text ? `${text} (${href})` : href);
        } else parts.push(text);
        return;
      }
      for (const c of n.children ?? []) visit(c);
    };
    visit(node);
    return parts.join('').replace(/\r\n?/g, '\n').trim();
  };

  const textBlock = (node: Node): { paragraphs: string[]; links: SwayLink[] } => {
    const paragraphs: string[] = [];
    const links: SwayLink[] = [];
    const visit = (n: Node): void => {
      if (n.type === 'Node-TextParagraph') {
        const p = paragraphOf(n, links);
        if (p) paragraphs.push(n.props?.ParagraphStyle === 'ListItem' ? `・${p}` : p);
        return;
      }
      for (const c of n.children ?? []) visit(c);
    };
    visit(node);
    if (paragraphs.length === 0) {
      const p = paragraphOf(node, links);
      if (p) paragraphs.push(p);
    }
    return { paragraphs, links };
  };

  const walk = (n: Node): void => {
    if (n.type === 'Node-ToCElement') return; // the navigation repeats the headings
    if (n.type === 'Node-TextBlockLayoutElement') {
      const style = str(n.props?.TextStyleId) ?? '';
      const block = textBlock(n);
      const text = block.paragraphs.join(' ').trim();
      if (/^StoryTitle/i.test(style)) {
        if (text) title = title ?? text;
        current.links.push(...block.links);
        return;
      }
      if (n.props?.ContentType === 'Title' || /^(Chapter|Heading|Section)/i.test(style)) {
        flush();
        current = { ...(text ? { heading: text } : {}), paragraphs: [], links: [...block.links] };
        return;
      }
      for (const p of block.paragraphs)
        if (current.paragraphs.at(-1) !== p) current.paragraphs.push(p);
      current.links.push(...block.links);
      return;
    }
    if (n.type && n.type !== 'Node-TextRunElement' && n.props) {
      for (const [k, v] of Object.entries(n.props)) {
        const url = str(v);
        if (!url || !MEDIA_URL_KEYS.test(k) || !/^https:\/\//i.test(url) || seenMedia.has(url))
          continue;
        seenMedia.add(url);
        const name = str(n.props.Name) ?? str(n.props.AltText) ?? str(n.props.Title);
        media.push({ kind: n.type.replace(/^Node-/, ''), ...(name ? { name } : {}), url });
      }
    }
    for (const c of n.children ?? []) walk(c);
  };
  for (const r of roots) walk(r);
  flush();
  const links = sections.flatMap((s) => s.links);
  return {
    lookupId: meta.lookupId,
    url: canonicalSwayUrl(meta.lookupId),
    title: title?.trim() || `Sway ${meta.lookupId}`,
    sections,
    links: links.filter((l, i) => links.findIndex((x) => x.url === l.url) === i),
    media,
  };
}

/** The page as Markdown (stored as the document's text; headings and links kept). */
export function swayMarkdown(page: SwayPage): string {
  const out: string[] = [`# ${page.title}`, ''];
  for (const s of page.sections) {
    if (s.heading) out.push(`## ${s.heading}`, '');
    for (const p of s.paragraphs) out.push(p, '');
  }
  if (page.media.length) {
    out.push('## 画像・埋め込み', '');
    for (const m of page.media) out.push(`- ${m.name ?? m.kind}: ${m.url}`);
    out.push('');
  }
  return `${out.join('\n').trim()}\n`;
}

// ---------- storage ----------

export const SWAY_SOURCE_ID = 'sway';

/** Course of the first assignment / announcement / message that links to this Sway. */
function courseLinkingTo(uc: UniContext, lookupId: string): `courseOffering:${string}` | undefined {
  const stores = uc.sync.stores;
  for (const a of stores.entities.list('assignment'))
    if (a.courseOfferingId && a.description?.includes(lookupId)) return a.courseOfferingId;
  for (const a of stores.entities.list('announcement')) {
    if (a.courseOfferingId && a.body?.includes(lookupId)) return a.courseOfferingId;
  }
  return undefined;
}

/**
 * Store the page as a document (title, canonical URL, Markdown text) with one searchable chunk per
 * card, cited as the Sway page and when it was read. Returns the document id.
 */
export function storeSwayPage(uc: UniContext, page: SwayPage): string {
  const stores = uc.sync.stores;
  const retrievedAt = uc.clock.now().toISOString();
  const documentId = stableId('document', SWAY_SOURCE_ID, page.lookupId);
  const courseOfferingId = courseLinkingTo(uc, page.lookupId);
  const text = swayMarkdown(page);
  const opts = { sourceId: SWAY_SOURCE_ID };
  stores.entities.upsert(
    {
      id: documentId,
      kind: 'document',
      title: page.title,
      url: page.url,
      mimeType: 'text/markdown',
      text,
      sizeBytes: Buffer.byteLength(text, 'utf8'),
      ...(courseOfferingId ? { courseOfferingId } : {}),
      extra: {
        platform: 'sway',
        lookupId: page.lookupId,
        ...(page.audience ? { audience: page.audience } : {}),
        links: page.links,
        media: page.media,
        fetchedAt: retrievedAt,
      },
    },
    opts,
  );
  const cards = page.sections.length ? page.sections : [{ paragraphs: [page.title], links: [] }];
  cards.forEach((s, i) => {
    stores.entities.upsert(
      {
        id: stableId('documentChunk', SWAY_SOURCE_ID, page.lookupId, String(i)),
        kind: 'documentChunk',
        documentId,
        ordinal: i,
        text: [s.heading, ...s.paragraphs].filter(Boolean).join('\n') || page.title,
        page: i + 1,
        ...(s.heading ? { heading: s.heading } : {}),
      },
      opts,
    );
  });
  // Cards the page no longer has.
  for (const c of stores.entities.list('documentChunk', { where: { documentId } }))
    if (c.ordinal >= cards.length) stores.entities.softDelete(c.id, retrievedAt);
  stores.sourceRefs.upsert({
    id: stableId('sourceReference', SWAY_SOURCE_ID, page.lookupId),
    sourceSystem: 'sway',
    sourceId: SWAY_SOURCE_ID,
    sourceLabel: 'Sway',
    authority: 'public-web',
    sourceItemId: page.lookupId,
    url: page.url,
    retrievedAt,
    entityId: documentId,
  });
  return documentId;
}
