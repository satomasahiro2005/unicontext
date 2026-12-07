import { load } from 'cheerio';
import { cleanText } from '../html.js';
import { richText } from './notices.js';

export interface ReferenceBoardRow {
  rowIndex: number;
  title: string;
  commentCount: number;
  updated: string;
}

export interface ReferenceFolder {
  name: string;
  loadPath: string;
}

export interface PersonalQuestionRow {
  rowIndex: number;
  title: string;
  status: string;
  updated: string;
}

export interface ReferenceLink {
  title: string;
  url: string;
}

export interface ReferenceComment {
  key: string;
  author: string;
  posted: string;
  body: string;
  attachmentLoadPath?: string;
}

/** The selected course's 授業参考情報一覧, including its independent file widgets. */
export function parseReferenceList(html: string):
  | {
      boards: ReferenceBoardRow[];
      questions: PersonalQuestionRow[];
      folders: ReferenceFolder[];
      links: ReferenceLink[];
      faqs: { question: string; answer: string }[];
    }
  | undefined {
  const $ = load(html);
  if ($('h2.c-heading-h1').first().text().trim() !== '授業参考情報一覧') return undefined;
  const boards: ReferenceBoardRow[] = [];
  $('#BoardInfoListTable tbody tr[_index]').each((_, row) => {
    const cells = $(row).children('td');
    const title = cleanText(cells.eq(0).text());
    const rowIndex = Number($(row).attr('_index'));
    if (title && Number.isSafeInteger(rowIndex))
      boards.push({
        rowIndex,
        title,
        commentCount: Number(cleanText(cells.eq(1).text())) || 0,
        updated: cleanText(cells.eq(2).text()),
      });
  });
  const questions: PersonalQuestionRow[] = [];
  $('#TeachingPersonalQuestionTable tbody tr[_index]').each((_, row) => {
    const cells = $(row).children('td');
    const rowIndex = Number($(row).attr('_index'));
    const title = cleanText(cells.eq(0).text());
    if (title && Number.isSafeInteger(rowIndex))
      questions.push({
        rowIndex,
        title,
        status: cleanText(cells.eq(3).text()),
        updated: cleanText(cells.eq(4).text()),
      });
  });
  const folders: ReferenceFolder[] = [];
  const links: ReferenceLink[] = [];
  const faqs: { question: string; answer: string }[] = [];
  $('.c-box-shadow').each((_, box) => {
    const heading = cleanText($(box).find('h2.c-heading-h3').first().text());
    if (heading === '共有ファイル') {
      $(box)
        .find('.c-bulletin-board-item')
        .each((__, folder) => {
          const name = cleanText($(folder).find('label[id^="shareFile_"]').first().text());
          const match = $(folder)
            .html()
            ?.match(/fileUpload\/load\/(SC_[A-Za-z0-9_]+_SHARE\d+)/);
          if (name && match) folders.push({ name, loadPath: `fileUpload/load/${match[1]}` });
        });
    } else if (heading === 'リンク') {
      $(box)
        .find('a[href]')
        .each((__, anchor) => {
          const url = ($(anchor).attr('href') ?? '').trim();
          if (/^https?:\/\//i.test(url))
            links.push({ title: cleanText($(anchor).text()) || url, url });
        });
    } else if (heading === 'FAQ') {
      $(box)
        .find('.c-bulletin-board-item')
        .each((__, item) => {
          const lines = richText($(item).html()).split(/\r?\n/).map(cleanText).filter(Boolean);
          if (lines[0]) faqs.push({ question: lines[0], answer: lines.slice(1).join('\n') });
        });
    }
  });
  return { boards, questions, folders, links, faqs };
}

/** Question/answer detail reached from one listed personal question. */
export function parsePersonalQuestion(
  html: string,
): { title: string; question: string; answer: string } | undefined {
  const $ = load(html);
  const heading = cleanText($('main h2').first().text());
  if (!heading.includes('個別質問') && !heading.includes('質問')) return undefined;
  const rows = new Map<string, string>();
  $('main tr').each((_, tr) => {
    const label = cleanText($(tr).children('th').first().text());
    const value = richText($(tr).children('td').first().html());
    if (label && value) rows.set(label, value);
  });
  const title = rows.get('タイトル') ?? cleanText($('main h2.c-heading-h3').first().text());
  const question = rows.get('質問内容') ?? rows.get('質問') ?? '';
  const answer = rows.get('回答内容') ?? rows.get('回答') ?? '';
  return title ? { title, question, answer } : undefined;
}

/** A board detail may have an empty body; that is distinct from a failed detail request. */
export function parseReferenceBoard(html: string):
  | {
      title: string;
      body: string;
      links: string[];
      attachmentLoadPath?: string;
      comments: ReferenceComment[];
    }
  | undefined {
  const $ = load(html);
  if ($('h2.c-heading-h1').first().text().trim() !== '掲示板コメント一覧') return undefined;
  const title = cleanText($('main h2.c-heading-h3').first().text());
  if (!title) return undefined;
  const bodyCell = $('table.c-table-non-line tr').eq(1).children('td').first();
  const body = richText(bodyCell.find('.c-form-box').first().html() ?? bodyCell.html());
  const links = new Set(body.match(/https?:\/\/[^\s<>"'（）「」、。]+/g) ?? []);
  bodyCell.find('a[href]').each((_, anchor) => {
    const href = ($(anchor).attr('href') ?? '').trim();
    if (/^https?:\/\//i.test(href)) links.add(href);
  });
  const match = $('table.c-table-non-line')
    .first()
    .html()
    ?.match(/fileUpload\/load\/(SC_[A-Za-z0-9_]+)/);
  const comments: ReferenceComment[] = [];
  $('.c-bulletin-board-item').each((index, element) => {
    const bodyElement = $(element).find('.c-bulletin-board-text').first();
    if (!bodyElement.length) return;
    const attachment = $(element)
      .html()
      ?.match(/fileUpload\/load\/(SC_[A-Za-z0-9_]+)/);
    const body = richText(bodyElement.html());
    comments.push({
      key: attachment?.[1] ?? `row-${index}`,
      author: cleanText($(element).find('.c-bulletin-board-name').first().text()).replace(
        /^\d+\.\s*/,
        '',
      ),
      posted: cleanText($(element).find('.c-bulletin-board-date').first().text()),
      body,
      ...(attachment ? { attachmentLoadPath: `fileUpload/load/${attachment[1]}` } : {}),
    });
  });
  return {
    title,
    body,
    links: [...links],
    comments,
    ...(match ? { attachmentLoadPath: `fileUpload/load/${match[1]}` } : {}),
  };
}
