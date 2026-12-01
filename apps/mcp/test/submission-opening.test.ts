import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { type CanonicalEntityInput, stableId } from '@unicontext/canonical-model';
import type { SubmissionOpening, UniContext } from '@unicontext/context-engine';
import { EntityStore } from '@unicontext/database';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createMcpServer, ProposalStore, type McpEnvelope } from '../src/index.js';
import { createSeeded } from './seeded.js';

// #5: 提出受付の開始 is its own field, with the source's state when there is no value.

let uc: UniContext;
let tmp: string;
let client: Client;

const course = stableId('courseOffering', 'lcu', 'J2401-2026-2');
const ids = {
  lcuOpen: stableId('assignment', 'livecampusu', '900001'),
  lcuNoStart: stableId('assignment', 'livecampusu', '900002'),
  teams: stableId('assignment', 'teams-web', 't1'),
  teamsCard: stableId('assignment', 'teams-web', 'card', 't2'),
  edNoStart: stableId('assignment', 'edstem', '777'),
  text: stableId('assignment', 'wordpress-portal', 'w1'),
};

async function call<T>(name: string, args: Record<string, unknown> = {}): Promise<T> {
  const res = await client.callTool({ name, arguments: args });
  expect(res.isError).not.toBe(true);
  return (res.structuredContent as unknown as McpEnvelope).data as T;
}

beforeAll(async () => {
  ({ uc } = await createSeeded());
  tmp = mkdtempSync(path.join(tmpdir(), 'uc-mcp-opening-'));
  const store = new EntityStore(uc.db, { clock: uc.clock });
  const put = (sourceId: string, input: Record<string, unknown>): void => {
    store.upsert(
      { kind: 'assignment', courseOfferingId: course, ...input } as CanonicalEntityInput,
      { sourceId },
    );
  };
  const due = '2026-10-20T03:45:00.000Z';
  put('livecampusu', {
    id: ids.lcuOpen,
    title: '受付開始ありの課題',
    dueAt: due,
    availableFrom: '2026-10-13T05:15:00.000Z',
    submissionType: 'レポート',
    extra: { submissionSeq: '900001' },
  });
  put('livecampusu', {
    id: ids.lcuNoStart,
    title: '受付開始なしの課題',
    dueAt: due,
    submissionType: 'レポート',
    extra: { submissionSeq: '900002' },
  });
  put('teams-web', {
    id: ids.teams,
    title: 'Teams課題',
    dueAt: due,
    availableFrom: '2026-10-12T23:00:00.000Z',
    extra: { platform: 'teams-assignments', source: 'assignments-api' },
  });
  put('teams-web', {
    id: ids.teamsCard,
    title: 'Teamsカードだけの課題',
    dueAt: due,
    availableFrom: '2026-10-13T00:00:00.000Z',
    extra: { platform: 'teams-assignments', source: 'bot-card' },
  });
  put('edstem', {
    id: ids.edNoStart,
    title: 'Ed 当日課題',
    dueAt: due,
    submissionType: 'edstem-lesson',
  });
  put('wordpress-portal', { id: ids.text, title: '文中の締切の課題', dueAt: due });
  uc.tasks.derive();
  const proposals = new ProposalStore(path.join(tmp, 'proposals'), { clock: uc.clock });
  const server = createMcpServer({ uc, proposals, surface: 'local' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  client = new Client({ name: 'opening-test', version: '0.0.0' });
  await client.connect(b);
});

afterAll(async () => {
  await client.close();
  await uc.close();
  rmSync(tmp, { recursive: true, force: true });
});

describe('提出受付の開始 (opensAt)', () => {
  it('get_assignment: a set opening time comes with its zone, source field and citation', async () => {
    const d = await call<{ assignment: { dueAt: string; opensAt: SubmissionOpening } }>(
      'get_assignment',
      { id: ids.lcuOpen, refresh: false },
    );
    expect(d.assignment.dueAt).toBe('2026-10-20T03:45:00.000Z');
    expect(d.assignment.opensAt).toMatchObject({
      status: 'set',
      at: '2026-10-13T05:15:00.000Z',
      local: '2026-10-13T14:15:00+09:00',
      timezone: 'Asia/Tokyo',
      note: '学務情報システムの提出期間の開始',
    });
  });

  it('each state is told apart and nothing is estimated', async () => {
    const out = await call<{
      assignments: { title: string; dueAt?: string; opensAt: SubmissionOpening }[];
    }>('get_assignments', {});
    const by = new Map(out.assignments.map((a) => [a.title, a]));
    const status = (title: string) => by.get(title)?.opensAt.status;
    expect(status('受付開始ありの課題')).toBe('set');
    expect(status('Teams課題')).toBe('set');
    expect(by.get('Teams課題')?.opensAt.local).toBe('2026-10-13T08:00:00+09:00');
    expect(status('受付開始なしの課題')).toBe('not_set');
    expect(status('Ed 当日課題')).toBe('not_set');
    expect(status('Teamsカードだけの課題')).toBe('not_fetched');
    expect(status('文中の締切の課題')).toBe('not_provided');
    for (const t of [
      '受付開始なしの課題',
      'Ed 当日課題',
      'Teamsカードだけの課題',
      '文中の締切の課題',
    ]) {
      expect(by.get(t)?.opensAt.at, t).toBeUndefined();
      // The deadline is unaffected by a missing opening time.
      expect(by.get(t)?.dueAt, t).toBe('2026-10-20T03:45:00.000Z');
    }
  });

  it('get_course lists the opening time with each assignment', async () => {
    const c = await call<{ assignments: { title: string; opensAt: SubmissionOpening }[] }>(
      'get_course',
      { courseOfferingId: course },
    );
    const a = c.assignments.find((x) => x.title === '受付開始ありの課題');
    expect(a?.opensAt).toMatchObject({ status: 'set', local: '2026-10-13T14:15:00+09:00' });
    expect(c.assignments.find((x) => x.title === '受付開始なしの課題')?.opensAt.status).toBe(
      'not_set',
    );
  });
});
