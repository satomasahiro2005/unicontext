import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { type CanonicalEntityInput, stableId } from '@unicontext/canonical-model';
import {
  fetchSwayStory,
  openLink,
  openSway,
  parseSwayStory,
  swayLookupId,
  type SwayFetchImpl,
  type UniContext,
} from '@unicontext/context-engine';
import { EntityStore } from '@unicontext/database';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createMcpServer, type McpEnvelope, ProposalStore } from '../src/index.js';
import { createSeeded } from './seeded.js';

// #8: Microsoft Sway pages (lecture material and assignment questions) are read, stored and
// reachable from search and the assignment. Synthetic fixture: no real course, teacher or link.

const ID = 'AbCdEfGh12345678';
const OLD = `https://sway.office.com/${ID}?ref=Link`;
const NEW = `https://sway.cloud.microsoft/${ID}`;
const SLIDES =
  'https://example-my.sharepoint.com/:p:/g/personal/teacher_example_ac_jp/EslideTOKEN?e=x';

const run = (text: string, href?: string) => ({
  type: 'Node-TextRunElement',
  props: { Text: text, ...(href ? { HyperlinkUri: href } : {}) },
});
const para = (...runs: object[]) => ({ type: 'Node-TextParagraph', props: null, children: runs });
const block = (style: string, contentType: string, ...paras: object[]) => ({
  type: 'Node-TextBlockLayoutElement',
  props: { TextStyleId: style, ContentType: contentType },
  children: [{ type: 'Edge-x', children: [{ type: 'Node-TextList', children: paras }] }],
});
const STORY = {
  StoryDiff: {
    propBags: [
      {
        type: 'Node-Root',
        children: [
          block('StoryTitleNone', 'Title', para(run('演習C 第1-2回'))),
          block('TextBodyNone', 'Text', para(run('各回の資料と課題です。'))),
          block('ChapterTitleNone', 'Title', para(run('第1回'))),
          block(
            'TextBodyNone',
            'Text',
            para(run('スライド資料', SLIDES), run('：整列')),
            para(run('課題: 問1 と問2 を解いて提出する')),
          ),
          block('ChapterTitleNone', 'Title', para(run('第2回'))),
          {
            type: 'Node-ImageLayoutElement',
            props: { Name: '問3の図', ImageUri: 'https://cdn.example.test/q3.png' },
          },
          { type: 'Node-ToCElement', props: { Title: '第1回' } },
          { type: 'Node-StaticImage', props: { Name: 'CloseButton', Filename: 'xButton.png' } },
        ],
      },
    ],
  },
};

const settings = (story: object | null) =>
  `<html><script>var CommonSettings={"UserStatus":"UNAUTHENTICATED","UserSessionId":"u-1","AnonUserId":"a-1","Canary":"k=,1","ClientVersion":201};${
    story ? `var StoryPageSettings=${JSON.stringify(story)};` : ''
  }</script></html>`;

interface Call {
  url: string;
  method: string;
  headers: Record<string, string>;
}

function fakeSway(mode: 'public' | 'org' | 'missing' | 'elsewhere'): {
  fetchImpl: SwayFetchImpl;
  calls: Call[];
} {
  const calls: Call[] = [];
  const fetchImpl: SwayFetchImpl = (url, init) => {
    calls.push({
      url,
      method: init.method ?? 'GET',
      headers: (init.headers ?? {}) as Record<string, string>,
    });
    const u = new URL(url);
    if (u.hostname === 'sway.office.com')
      return Promise.resolve(
        new Response(null, { status: 301, headers: { location: `${NEW}${u.search}` } }),
      );
    if (mode === 'missing') return Promise.resolve(new Response('no', { status: 404 }));
    if (mode === 'elsewhere')
      return Promise.resolve(
        new Response(null, { status: 302, headers: { location: 'https://evil.example.test/x' } }),
      );
    if (mode === 'org' && init.method !== 'POST')
      return Promise.resolve(
        new Response(null, {
          status: 302,
          headers: { location: 'https://login.microsoftonline.com/common/oauth2/authorize' },
        }),
      );
    if (init.method === 'POST')
      return Promise.resolve(
        new Response(JSON.stringify(STORY), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      );
    return Promise.resolve(
      new Response(
        settings({
          StoryId: 'story-1',
          LookupId: ID,
          StoryAudience: 'AnyoneWithLink',
          PageTitle: '演習C 第1-2回',
          ClientVersion: 201,
        }),
        { status: 200, headers: { 'set-cookie': 'swaysession=s1; path=/; secure' } },
      ),
    );
  };
  return { fetchImpl, calls };
}

let uc: UniContext;
let tmp: string;
const course = stableId('courseOffering', 'lcu', 'J2401-2026-2');
const assignment = stableId('assignment', 'livecampusu', '990001');

beforeAll(async () => {
  ({ uc } = await createSeeded());
  tmp = mkdtempSync(path.join(tmpdir(), 'uc-mcp-sway-'));
  new EntityStore(uc.db, { clock: uc.clock }).upsert(
    {
      id: assignment,
      kind: 'assignment',
      title: '第1回 レポート',
      courseOfferingId: course,
      dueAt: '2026-10-20T14:59:00.000Z',
      description: `第1回のレポートを提出してください。課題は下記のページにあります：\n${OLD}`,
      extra: { submissionSeq: '990001' },
    } as CanonicalEntityInput,
    { sourceId: 'livecampusu' },
  );
});

afterAll(async () => {
  await uc.close();
  rmSync(tmp, { recursive: true, force: true });
});

describe('Sway links', () => {
  it('recognises the old and new hosts as the same page, and nothing else', () => {
    expect(swayLookupId(OLD)).toBe(ID);
    expect(swayLookupId(NEW)).toBe(ID);
    expect(swayLookupId(`https://sway.cloud.microsoft/s/${ID}/embed`)).toBe(ID);
    expect(swayLookupId(`http://sway.office.com/${ID}`)).toBeUndefined();
    expect(swayLookupId(`https://sway.office.com.evil.test/${ID}`)).toBeUndefined();
    expect(swayLookupId(`https://user:pw@sway.office.com/${ID}`)).toBeUndefined();
    expect(swayLookupId('https://sway.cloud.microsoft/my')).toBeUndefined();
    expect(swayLookupId(SLIDES)).toBeUndefined();
  });

  it('reads a public Sway over HTTP following the redirect, without counting a view', async () => {
    const { fetchImpl, calls } = fakeSway('public');
    const r = await fetchSwayStory(OLD, { fetchImpl });
    expect(r.status).toBe('ok');
    if (r.status !== 'ok') return;
    expect(r).toMatchObject({ lookupId: ID, title: '演習C 第1-2回', audience: 'AnyoneWithLink' });
    expect(
      calls.map((c) => `${c.method} ${new URL(c.url).host}${new URL(c.url).pathname}`),
    ).toEqual([
      `GET sway.office.com/${ID}`,
      `GET sway.cloud.microsoft/${ID}`,
      `POST sway.cloud.microsoft/s/${ID}/get`,
    ]);
    const post = calls[2] as Call;
    expect(post.headers['x-storyid']).toBe('story-1');
    expect(post.headers.cookie).toBe('swaysession=s1');
    // Every request stays on Sway's own hosts.
    for (const c of calls) expect(new URL(c.url).hostname).toMatch(/^sway\./);
  });

  it('tells sign-in, missing and unexpected redirects apart', async () => {
    expect((await fetchSwayStory(NEW, fakeSway('org'))).status).toBe('authRequired');
    expect((await fetchSwayStory(NEW, fakeSway('missing'))).status).toBe('notFound');
    const away = fakeSway('elsewhere');
    const r = await fetchSwayStory(NEW, away);
    expect(r.status).toBe('failed');
    expect(away.calls.every((c) => new URL(c.url).hostname === 'sway.cloud.microsoft')).toBe(true);
    expect((await fetchSwayStory(SLIDES, fakeSway('public'))).status).toBe('unsupported');
  });

  it('turns the render model into cards in order with links and images', () => {
    const page = parseSwayStory(STORY, { lookupId: ID });
    expect(page.title).toBe('演習C 第1-2回');
    expect(page.url).toBe(NEW);
    expect(page.sections.map((s) => s.heading)).toEqual([undefined, '第1回', '第2回']);
    expect(page.sections[0]?.paragraphs).toEqual(['各回の資料と課題です。']);
    expect(page.sections[1]?.paragraphs).toEqual([
      `スライド資料 (${SLIDES})：整列`,
      '課題: 問1 と問2 を解いて提出する',
    ]);
    expect(page.links).toEqual([{ text: 'スライド資料', url: SLIDES, kind: 'sharepoint' }]);
    expect(page.media).toEqual([
      { kind: 'ImageLayoutElement', name: '問3の図', url: 'https://cdn.example.test/q3.png' },
    ]);
  });

  it('open_link stores the page: searchable, cited, tied to the course that links to it', async () => {
    const r = await openLink(uc, OLD, { filesDir: tmp, swayFetch: fakeSway('public').fetchImpl });
    expect(r.status).toBe('page');
    const docId = r.page?.documentId as string;
    expect(docId).toBe(stableId('document', 'sway', ID));
    const d = uc.sync.stores.entities.getOfKind('document', docId);
    expect(d).toMatchObject({ title: '演習C 第1-2回', url: NEW, courseOfferingId: course });
    expect(d?.text).toContain('## 第1回');
    const cite = uc.context.citationsFor([docId])[0];
    expect(cite?.url).toBe(NEW);
    expect(cite?.label).toMatch(/^Sway .*取得$/);
    const hits = await uc.search.search('問1 と問2を解いて');
    expect(hits.hits.map((h) => h.id)).toContain(docId);
  });

  it('a Sway that needs a sign-in, with no Microsoft session source, says so', async () => {
    const r = await openSway(uc, NEW, { swayFetch: fakeSway('org').fetchImpl });
    expect(r.status).toBe('authRequired');
    expect(r.reason).toMatch(/teams-web/);
  });

  it('get_assignment reads the Sway its text points to (linkedPages)', async () => {
    const proposals = new ProposalStore(path.join(tmp, 'proposals'), { clock: uc.clock });
    const server = createMcpServer({
      uc,
      proposals,
      surface: 'local',
      openLink: (url) =>
        openLink(uc, url, { filesDir: tmp, swayFetch: fakeSway('public').fetchImpl }),
    });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(a);
    const client = new Client({ name: 'sway-test', version: '0.0.0' });
    await client.connect(b);
    const res = await client.callTool({ name: 'get_assignment', arguments: { id: assignment } });
    expect(res.isError).not.toBe(true);
    const data = (res.structuredContent as unknown as McpEnvelope).data as {
      linkedPages?: { status: string; title?: string; sections?: { heading?: string }[] }[];
      notes?: string[];
    };
    expect(data.linkedPages?.[0]).toMatchObject({ status: 'page', title: '演習C 第1-2回' });
    expect(data.linkedPages?.[0]?.sections?.map((s) => s.heading)).toContain('第1回');
    expect(data.notes?.join('')).toMatch(/Sway/);
    // Without a refresh the stored copy is pointed to.
    const stored = await client.callTool({
      name: 'get_assignment',
      arguments: { id: assignment, refresh: false },
    });
    const sd = (stored.structuredContent as unknown as McpEnvelope).data as {
      linkedPages?: { stored?: boolean; documentId?: string }[];
    };
    expect(sd.linkedPages?.[0]).toMatchObject({ stored: true });
    await client.close();
  });
});
