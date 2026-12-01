import { type CanonicalEntityInput, stableId } from '@unicontext/canonical-model';
import { buildDeadlineCoverage, coverageHealth, type UniContext } from '@unicontext/context-engine';
import { EntityStore } from '@unicontext/database';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { trimCourseForAi } from '../src/trim.js';
import { createSeeded } from './seeded.js';

// #6: Teams per course (this year's team / only earlier years' / none) and a Teams source whose run
// partly failed shows as a coverage gap instead of "ok". Synthetic data only.

let uc: UniContext;
const course = stableId('courseOffering', 'lcu', 'J2401-2026-2');

beforeAll(async () => {
  ({ uc } = await createSeeded());
});
afterAll(async () => uc.close());

describe('Teams per course (#6)', () => {
  it('a course with only an earlier year’s team says so, apart from the source health', () => {
    const view = uc.context.course(course);
    const title = view.course.title;
    new EntityStore(uc.db, { clock: uc.clock }).upsert(
      {
        id: stableId('courseOffering', 'teams', 'old-team'),
        kind: 'courseOffering',
        title,
        academicYear: 2024,
        instructorIds: [],
        instructorNames: [],
        schedule: [],
        extra: { platform: 'teams', teamGroupId: 'old-team' },
      } as CanonicalEntityInput,
      { sourceId: 'teams' },
    );
    const after = uc.context.course(course);
    expect(after.teams).toMatchObject({
      status: 'past_years_only',
      current: [],
      assignments: 'no_team',
    });
    expect(after.teams?.pastYears.map((t) => t.academicYear)).toEqual([2024]);
    expect(after.teams?.note).toMatch(
      /今年度の「.+」のチームが Teams の一覧にありません（2024年度のチームだけ）/,
    );
    // get_course carries it to the AI.
    expect(trimCourseForAi(after).data.teams?.status).toBe('past_years_only');
  });

  it('a Teams run whose assignments failed is a "partial" gap, not ok', () => {
    const now = new Date('2026-10-01T00:30:00.000Z');
    const input = {
      sourceId: 'teams-web',
      label: 'Teams',
      capabilities: ['assignments', 'messages'],
      authority: undefined,
      referenceOnly: false,
      state: 'degraded',
      message:
        '一部を取得できていません / partly failed: assignments: locator.click: Timeout; teams: 1 class(es) missing',
      lastSuccessAt: '2026-10-01T00:20:00.000Z',
      staleAfterMs: undefined,
    };
    expect(coverageHealth(input, now)).toBe('partial');
    expect(coverageHealth({ ...input, state: 'healthy' }, now)).toBe('ok');
    const cov = buildDeadlineCoverage({
      now,
      sources: [input],
      courses: [],
      courseScoped: false,
      undated: [],
      formatTime: () => '10/1 09:20',
    } as unknown as Parameters<typeof buildDeadlineCoverage>[0]);
    expect(cov.complete).toBe(false);
    expect(cov.gaps[0]).toMatchObject({ kind: 'source_unhealthy', health: 'partial' });
    expect((cov.gaps[0] as { detail: string }).detail).toMatch(
      /Teams: 同期は動いていますが、一部を取得できていません（失敗: assignments・teams）/,
    );
  });
});
