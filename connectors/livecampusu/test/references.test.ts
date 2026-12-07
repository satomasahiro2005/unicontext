import { describe, expect, it } from 'vitest';
import {
  parsePersonalQuestion,
  parseReferenceBoard,
  parseReferenceList,
} from '../src/core/parsers/references.js';
import { assertRequestAllowed } from '../src/core/policy.js';

const list = `<main><h2 class="c-heading-h1">授業参考情報一覧</h2>
<table id="BoardInfoListTable"><tbody><tr _index="3"><td>演習のお知らせ</td><td>2</td><td>2026/12/07 10:00</td></tr></tbody></table>
<table id="TeachingPersonalQuestionTable"><tbody><tr _index="4"><td>質問</td><td>hidden student id</td><td>hidden student name</td><td>回答済</td><td>2026/12/07 11:00</td></tr></tbody></table>
<div class="c-box-shadow"><h2 class="c-heading-h3">共有ファイル</h2>
<li class="c-bulletin-board-item"><label id="shareFile_0">演習資料</label>
<script>url: "/lcu-web/fileUpload/load/SC_12001B00_01_SHARE0"</script></li></div>
<div class="c-box-shadow"><h2 class="c-heading-h3">リンク</h2><a href="https://example.edu/help">参考サイト</a></div>
<div class="c-box-shadow"><h2 class="c-heading-h3">FAQ</h2>
<li class="c-bulletin-board-item">提出先は？<br>授業ページ</li></div></main>`;

const board = `<main><h2 class="c-heading-h1">掲示板コメント一覧</h2>
<h2 class="c-heading-h3">演習のお知らせ</h2>
<table class="c-table-non-line"><tr><td>参考資料</td><td><script>url: "/lcu-web/fileUpload/load/SC_19003B00_02"</script></td></tr>
<tr><td><div class="c-form-box"><p>課題の説明です。</p><p><a href="https://example.edu/task">詳細</a></p></div></td></tr></table>
<li class="c-bulletin-board-item"><p class="c-bulletin-board-name">1. 教員</p><p class="c-bulletin-board-date">2026年12月07日 11時10分</p><div class="c-bulletin-board-text">コメント本文</div><script>url: "/lcu-web/fileUpload/load/SC_19003B00_02_7309"</script></li></main>`;

describe('授業参考情報', () => {
  it('parses board rows, shared folders, links and FAQ without session file ids', () => {
    expect(parseReferenceList(list)).toEqual({
      boards: [
        { rowIndex: 3, title: '演習のお知らせ', commentCount: 2, updated: '2026/12/07 10:00' },
      ],
      questions: [{ rowIndex: 4, title: '質問', status: '回答済', updated: '2026/12/07 11:00' }],
      folders: [{ name: '演習資料', loadPath: 'fileUpload/load/SC_12001B00_01_SHARE0' }],
      links: [{ title: '参考サイト', url: 'https://example.edu/help' }],
      faqs: [{ question: '提出先は？', answer: '授業ページ' }],
    });
    expect(parseReferenceList('<h2>ログイン</h2>')).toBeUndefined();
  });

  it('reads the board body and distinguishes an empty board from a failed screen', () => {
    expect(parseReferenceBoard(board)).toMatchObject({
      title: '演習のお知らせ',
      body: expect.stringContaining('課題の説明です。'),
      links: ['https://example.edu/task'],
      attachmentLoadPath: 'fileUpload/load/SC_19003B00_02',
      comments: [
        {
          key: 'SC_19003B00_02_7309',
          author: '教員',
          posted: '2026年12月07日 11時10分',
          body: 'コメント本文',
          attachmentLoadPath: 'fileUpload/load/SC_19003B00_02_7309',
        },
      ],
    });
    expect(parseReferenceBoard(board.replace('課題の説明です。', ''))?.body).toBeDefined();
    expect(parseReferenceBoard(list)).toBeUndefined();
  });

  it('reads personal question and answer without retaining student identity columns', () => {
    expect(
      parsePersonalQuestion(
        '<main><h2>個別質問詳細</h2><table><tr><th>タイトル</th><td>質問</td></tr><tr><th>質問内容</th><td>提出先はどこですか</td></tr><tr><th>回答内容</th><td>授業ページです</td></tr></table></main>',
      ),
    ).toEqual({
      title: '質問',
      question: '提出先はどこですか',
      answer: '授業ページです',
    });
  });

  it('permits only read-only file widget calls under the reference grant', () => {
    expect(() =>
      assertRequestAllowed('POST', 'fileUpload/load/SC_12001B00_01_SHARE0', {
        gradesEnabled: false,
        grant: 'reference-attachments',
      }),
    ).not.toThrow();
    expect(() =>
      assertRequestAllowed('POST', 'fileUpload/delete/SC_12001B00_01_SHARE0', {
        gradesEnabled: false,
        grant: 'reference-attachments',
      }),
    ).toThrow();
  });
});
