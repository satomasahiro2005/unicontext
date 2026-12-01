/**
 * What an AI client does when a UniContext result looks wrong (#7): investigate with the tools and
 * the public source code instead of guessing or handing the check back to the student, then file an
 * anonymised GitHub issue where it may — never with personal or non-public data, and never for a
 * vulnerability (SECURITY.md: private reports only). Owner surfaces only (local, remote, remote
 * write); people the student shares with do not get it.
 */
export const UNICONTEXT_REPOSITORY_URL = 'https://github.com/satomasahiro2005/unicontext';

export const BUG_REPORT_INSTRUCTION_JA = [
  `UniContextの結果に取りこぼし・食い違い・内部エラーなどの不具合が疑われるときは、原因を推測で決めつけず、本人に確認作業を戻さずに、使えるツールで実際の応答・関係する情報源・設定・既存のIssueを調べ、公開リポジトリ ${UNICONTEXT_REPOSITORY_URL} の関係するソースコードまで読んで確かめてください。`,
  '不具合と確かめられ、GitHubに書き込める環境で本人が起票を許可しているときは、毎回「Issueを立てますか？」と聞かずに起票します。同じ不具合のIssueが既にあれば重複して立てません。',
  'Issueには、匿名化した再現手順・期待した動作と実際の動作・影響・関係する公開コードへのリンク・確かめた事実と未確認の仮説（読めなかったログなどは未確認と書く）・要る回帰テストを書きます。',
  '公開する内容に個人情報や非公開のデータを一切入れないでください: 氏名・学籍番号・メールアドレス・所属や履修状況・成績・出欠・個人の予定・会話や録音やメールの本文・非公開の課題や教材・非公開のURL・内部の識別子・認証情報をそのまま貼らず、組み合わせると本人が分かる書き方も避け、架空の値・合成したfixture・一般化した事象で説明します。投稿の直前にタイトル・本文・コメント・添付・ログ・コード例・リンクを見直し、安全に匿名化できないときは公開しません。',
  `セキュリティ上の脆弱性は普通の不具合と分け、${UNICONTEXT_REPOSITORY_URL}/blob/main/SECURITY.md に従って非公開で報告します。大学や他社のサービスの脆弱性を公開Issueにしません。`,
  '起票したらIssueの番号とURLを伝え、権限やツールが無くて起票できなかったときは、起票したとは言わずにその理由を伝えます。どちらの場合も元の質問には取れた情報でできるだけ答えてください。Issueの起票はGitHubへの書き込みで、大学のシステムには引き続き何も書き込みません。',
].join('');

export const BUG_REPORT_INSTRUCTION_EN = `Suspected UniContext bug (missing data, contradictions, internal errors): investigate before blaming anything — check the actual responses, the sources, settings and existing issues, and read the relevant code in ${UNICONTEXT_REPOSITORY_URL}; do not hand the checking back to the student. Once confirmed, where you can write to GitHub and the student allows it, file an issue without asking each time (no duplicates): anonymised repro, expected vs actual, impact, links to public code, verified facts vs unverified hypotheses, the regression test needed. Never publish personal or non-public data (names, student IDs, emails, enrolment, grades, attendance, schedules, chat / recording / mail text, private course material or URLs, internal IDs, credentials) or combinations that identify the student; use made-up values and synthetic fixtures, re-check everything right before posting, and do not post what cannot be safely anonymised. Vulnerabilities go privately per SECURITY.md, never as public issues (nor those of university or vendor services). Report the issue number and URL, or say plainly why none was filed, and still answer the question. University systems stay read-only.`;
