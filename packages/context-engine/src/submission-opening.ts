import type { Assignment } from '@unicontext/canonical-model';
import { toZonedIso } from '@unicontext/core';
import type { Citation } from './types.js';

/**
 * When an assignment starts accepting submissions (提出受付開始), kept apart from the deadline (#5).
 *
 * - `set`: the source gives the opening time (`at` in UTC, `local` with the university's offset).
 * - `not_set`: the source has an opening field and it is empty for this assignment.
 * - `not_fetched`: the source can give it but UniContext has not read it (a Teams bot card seen in
 *   a channel, not yet in the Assignments service).
 * - `not_provided`: the source has no opening time at all (deadlines read from text, chat or
 *   recordings, or no assignment behind the task).
 *
 * Never estimated: without a value from the source there is no `at`.
 */
export type SubmissionOpeningStatus = 'set' | 'not_set' | 'not_fetched' | 'not_provided';

export interface SubmissionOpening {
  status: SubmissionOpeningStatus;
  /** UTC ISO instant (only with status `set`). */
  at?: string;
  /** The same instant in the university's time zone with its offset, e.g. 2026-11-24T14:15:00+09:00. */
  local?: string;
  timezone: string;
  /** Which field of which source it comes from, or why there is none. */
  note: string;
  citations: Citation[];
}

type OpeningSource = 'lcu' | 'teams' | 'teams-card' | 'ed' | undefined;

function extraOf(a: Assignment): Record<string, unknown> {
  const e = (a as { extra?: unknown }).extra;
  return e && typeof e === 'object' ? (e as Record<string, unknown>) : {};
}

function openingSource(a: Assignment): OpeningSource {
  const extra = extraOf(a);
  if (extra.submissionSeq !== undefined) return 'lcu';
  if (extra.source === 'assignments-api') return 'teams';
  if (extra.source === 'bot-card') return 'teams-card';
  if (a.submissionType === 'edstem-lesson') return 'ed';
  return undefined;
}

const FIELD: Record<Exclude<OpeningSource, undefined | 'teams-card'>, string> = {
  lcu: '学務情報システムの提出期間の開始',
  teams: 'Teams 課題の配布日時（assignedDateTime）',
  ed: 'Ed Lessons の公開日時（availableAt）',
};

export function submissionOpening(
  a: Assignment | undefined,
  timezone: string,
  citations: Citation[],
): SubmissionOpening {
  const base = { timezone, citations: a ? citations : [] };
  if (!a)
    return {
      ...base,
      status: 'not_provided',
      note: '課題の提出先に結びついていないため、受付開始日時はない',
    };
  const source = openingSource(a);
  if (source === 'teams-card')
    return {
      ...base,
      status: 'not_fetched',
      note: 'Teams のチャネルの課題カードだけを見ていて、課題サービスから受付開始日時を読めていない（カードの投稿時刻は受付開始として扱わない）',
    };
  if (!source)
    return {
      ...base,
      status: 'not_provided',
      note: 'この課題の情報源（文中の締切・チャット・録音など）には受付開始日時の項目がない',
    };
  if (a.availableFrom) {
    const date = new Date(a.availableFrom);
    if (!Number.isNaN(date.getTime()))
      return {
        ...base,
        status: 'set',
        at: date.toISOString(),
        local: toZonedIso(date, timezone),
        note: FIELD[source],
      };
  }
  return {
    ...base,
    status: 'not_set',
    note: `${FIELD[source]}が空（情報源に受付開始日時が設定されていない）`,
  };
}
