import { stableId } from '@unicontext/canonical-model';
import {
  openSway,
  SWAY_SOURCE_ID,
  swayLookupId,
  type SwayLink,
  type SwaySection,
  type OpenLinkReport,
  type UniContext,
} from '@unicontext/context-engine';
import { errorMessage } from '@unicontext/core';

/** At most this many Sway links of one assignment are opened. */
export const MAX_LINKED_SWAYS = 3;

export interface LinkedSwayPage {
  url: string;
  /** page: read (sections / links); otherwise why not (authRequired, notFound, failed, …). */
  status: string;
  reason?: string;
  documentId?: string;
  title?: string;
  fetchedAt?: string;
  /** stored: the copy kept from an earlier read (refresh=false). */
  stored?: boolean;
  sections?: SwaySection[];
  links?: SwayLink[];
}

const SWAY_LINK = /https:\/\/(?:www\.)?sway\.(?:office\.com|cloud\.microsoft|com)\/[^\s"'<>)）]+/gi;

/**
 * The Sway pages an assignment's text points to: read live (and stored) by default, or the copy
 * stored earlier when `live` is false. Read-only; failures come back with their reason.
 */
export async function swayPagesOf(
  uc: UniContext,
  text: string | undefined,
  live: boolean,
  open: (url: string) => Promise<OpenLinkReport> = (url) => openSway(uc, url),
): Promise<LinkedSwayPage[]> {
  if (!text) return [];
  const byId = new Map<string, string>();
  for (const m of text.match(SWAY_LINK) ?? []) {
    const id = swayLookupId(m);
    if (id && !byId.has(id)) byId.set(id, m);
  }
  const out: LinkedSwayPage[] = [];
  for (const [lookupId, url] of [...byId].slice(0, MAX_LINKED_SWAYS)) {
    if (!live) {
      const d = uc.sync.stores.entities.getOfKind(
        'document',
        stableId('document', SWAY_SOURCE_ID, lookupId),
      );
      out.push(
        d
          ? {
              url,
              status: 'page',
              stored: true,
              documentId: d.id,
              title: d.title,
              ...(typeof d.extra?.fetchedAt === 'string' ? { fetchedAt: d.extra.fetchedAt } : {}),
            }
          : { url, status: 'notFetched', reason: 'まだ読んでいません（refresh=true で読みます）' },
      );
      continue;
    }
    let r: OpenLinkReport;
    try {
      r = await open(url);
    } catch (e) {
      out.push({ url, status: 'failed', reason: errorMessage(e) });
      continue;
    }
    out.push(
      r.status === 'page' && r.page
        ? {
            url,
            status: 'page',
            documentId: r.page.documentId,
            title: r.page.title,
            fetchedAt: r.page.fetchedAt,
            sections: r.page.sections,
            links: r.page.links,
          }
        : { url, status: r.status, ...(r.reason ? { reason: r.reason } : {}) },
    );
  }
  return out;
}
