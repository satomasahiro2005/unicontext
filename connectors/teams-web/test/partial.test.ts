import { describe, expect, it } from 'vitest';
import { call, READ_CONVERSATIONS, READ_REPLY_CHAINS } from '../src/page-scripts.js';
import { FakeTeamsClient, harness } from './helpers.js';

// #6: a run where part of Teams failed is not "healthy", and a team list that misses classes is not
// taken as complete. Synthetic data only.

describe('partial Teams runs (#6)', () => {
  it('an Assignments app that cannot be read makes the run degraded, not healthy', async () => {
    const client = new FakeTeamsClient();
    client.failAssignments = new Error(
      'locator.click: Timeout 10000ms exceeded. <div class="fui-DialogSurface__backdrop"> intercepts pointer events',
    );
    const { adapter } = harness({ client });
    const r = await adapter.sync({ mode: 'initial' });
    expect(r.failedParts?.map((f) => f.part)).toEqual(['assignments']);
    expect(r.complete?.sourceTypes).not.toContain('teamsweb.assignment');
    // channels and teams were still read
    expect(r.items.some((i) => i.sourceType === 'teamsweb.replychain')).toBe(true);
    expect((await adapter.health()).state).toBe('degraded');
  });

  it('an incomplete listing of work is reported, not read as "no assignments"', async () => {
    const client = new FakeTeamsClient();
    client.work = [];
    client.workComplete = false;
    const { adapter } = harness({ client });
    const r = await adapter.sync({ mode: 'initial' });
    expect(r.failedParts?.map((f) => f.part)).toEqual(['assignments']);
  });

  it('a class named by the Assignments service but missing from the team list: list incomplete', async () => {
    const client = new FakeTeamsClient();
    client.work = [
      ...client.work,
      {
        id: 'w-missing',
        classId: '99999999-0000-4000-8000-000000000000',
        displayName: '課題X',
        dueDateTime: '2026-10-09T14:59:00Z',
      },
      // An old class archived away from the list does not count.
      {
        id: 'w-old',
        classId: '88888888-0000-4000-8000-000000000000',
        displayName: '昔の課題',
        dueDateTime: '2024-07-01T14:59:00Z',
      },
    ];
    const { adapter } = harness({ client });
    const r = await adapter.sync({ mode: 'initial' });
    expect(r.complete?.sourceTypes).not.toContain('teamsweb.team');
    expect(r.failedParts?.find((f) => f.part === 'teams')?.message).toMatch(/1 class/);
    expect(adapter.lastRunCounts).toMatchObject({ unresolvedClasses: 1 });
  });

  it('a team list still changing when read is not taken as complete', async () => {
    const client = new FakeTeamsClient();
    client.conv = { ...client.conv, settled: false };
    const { adapter } = harness({ client });
    const r = await adapter.sync({ mode: 'initial' });
    expect(r.complete?.sourceTypes).not.toContain('teamsweb.team');
    expect(r.warnings?.join(' ')).toMatch(/still changing/);
  });

  it('a complete run stays healthy', async () => {
    const { adapter } = harness();
    const r = await adapter.sync({ mode: 'initial' });
    expect(r.failedParts).toBeUndefined();
    expect(r.complete?.sourceTypes).toContain('teamsweb.team');
    expect((await adapter.health()).state).toBe('healthy');
  });
});

// ---------- the page scripts against a stub IndexedDB ----------

type Row = Record<string, unknown>;

/** A read-only IndexedDB with named databases, each a map of store → rows. */
function stubIndexedDb(dbs: Record<string, Record<string, Row[]>>): unknown {
  return {
    databases: () => Promise.resolve(Object.keys(dbs).map((name) => ({ name }))),
    open(name: string) {
      const req: Record<string, unknown> = {};
      queueMicrotask(() => {
        const stores = dbs[name];
        req.result = {
          close: () => undefined,
          transaction: (store: string) => ({
            objectStore: () => ({
              getAll: (range?: { lower: unknown[]; upper: unknown[] }) => {
                const r: Record<string, unknown> = {};
                queueMicrotask(() => {
                  let rows = stores?.[store] ?? [];
                  if (range) rows = rows.filter((x) => x.conversationId === range.lower[0]);
                  r.result = rows;
                  (r.onsuccess as () => void)();
                });
                return r;
              },
            }),
          }),
        };
        (req.onsuccess as () => void)();
      });
      return req;
    },
  };
}

async function runScript(script: string, idb: unknown, arg?: unknown): Promise<unknown> {
  const g = globalThis as Record<string, unknown>;
  const saved = { indexedDB: g.indexedDB, IDBKeyRange: g.IDBKeyRange, location: g.location };
  g.indexedDB = idb;
  g.IDBKeyRange = { bound: (lower: unknown[], upper: unknown[]) => ({ lower, upper }) };
  try {
    return await (new Function(`return ${call(script, arg)}`)() as Promise<unknown>);
  } finally {
    Object.assign(g, saved);
  }
}

const OLD_DB = 'Teams:conversation-manager:react-web-client:user-1:tenant-1:en-us';
const LIVE_DB = 'Teams:conversation-manager:react-web-client:user-1:tenant-1:ja-jp';
const OTHER_ACCOUNT = 'Teams:conversation-manager:react-web-client:user-2:tenant-1:ja-jp';
const space = (id: string, topic: string, last: number): Row => ({
  id,
  type: 'Space',
  lastMessageTimeUtc: last,
  threadProperties: { spaceThreadTopic: topic, spaceType: 'class', groupId: `g-${id}` },
});

describe('reading the Teams conversation cache (#6)', () => {
  it('reads the live database, not just the first one, and never another account', async () => {
    const idb = stubIndexedDb({
      // An earlier locale's database kept a frozen snapshot and is listed first.
      [OLD_DB]: { conversations: [space('a', '2024 認知科学', 100)] },
      [LIVE_DB]: { conversations: [space('c', '2026 認知科学', 1000)] },
      // Someone who used this browser profile before.
      [OTHER_ACCOUNT]: { conversations: [space('x', '他人のチーム', 50)] },
    });
    const r = (await runScript(READ_CONVERSATIONS, idb)) as {
      userId: string;
      spaces: { id: string }[];
    };
    expect(r.userId).toBe('user-1');
    expect(r.spaces.map((s) => s.id).sort()).toEqual(['a', 'c']);
  });

  it('merges every database of the account, the newer copy of a row winning', async () => {
    const idb = stubIndexedDb({
      [OLD_DB]: { conversations: [space('a', '2024 認知科学', 100), space('b', '演習', 200)] },
      [LIVE_DB]: {
        conversations: [space('b', '演習', 900), space('c', '2026 認知科学', 1000)],
      },
    });
    const r = (await runScript(READ_CONVERSATIONS, idb)) as {
      userId: string;
      tenantId: string;
      spaces: { id: string; lastMessageTimeUtc: number }[];
      databases: { live: boolean; sameAccount: boolean; locale: string; spaces: number }[];
    };
    expect(r).toMatchObject({ userId: 'user-1', tenantId: 'tenant-1' });
    expect(r.spaces.map((s) => [s.id, s.lastMessageTimeUtc]).sort()).toEqual([
      ['a', 100],
      ['b', 900],
      ['c', 1000],
    ]);
    expect(r.databases).toEqual([
      expect.objectContaining({ live: true, sameAccount: true, locale: 'ja-jp', spaces: 2 }),
      expect.objectContaining({ live: false, sameAccount: true, locale: 'en-us', spaces: 2 }),
    ]);
    // Diagnosis carries no ids or names.
    expect(JSON.stringify(r.databases)).not.toMatch(/user-1|tenant-1|認知科学/);
  });

  it('reply chains come from every database of the account, newest delivery winning', async () => {
    const chain = (id: string, conv: string, at: number, text: string): Row => ({
      replyChainId: id,
      conversationId: conv,
      latestDeliveryTime: at,
      messageMap: { m: { id: 'm', content: text } },
    });
    const idb = stubIndexedDb({
      'Teams:replychain-manager:react-web-client:user-1:tenant-1:en-us': {
        replychains: [chain('r1', 'ch', 1, '古い'), chain('r2', 'ch', 5, '前からある')],
      },
      'Teams:replychain-manager:react-web-client:user-1:tenant-1:ja-jp': {
        replychains: [chain('r1', 'ch', 9, '新しい')],
      },
      'Teams:replychain-manager:react-web-client:user-2:tenant-1:ja-jp': {
        replychains: [chain('r9', 'ch', 99, '他人')],
      },
    });
    const rows = (await runScript(READ_REPLY_CHAINS, idb, {
      conversationId: 'ch',
      owner: 'user-1:tenant-1',
    })) as { replyChainId: string; messages: { content: string }[] }[];
    expect(rows.map((r) => [r.replyChainId, r.messages[0]?.content]).sort()).toEqual([
      ['r1', '新しい'],
      ['r2', '前からある'],
    ]);
  });
});
