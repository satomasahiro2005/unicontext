import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  BUG_REPORT_INSTRUCTION_EN,
  BUG_REPORT_INSTRUCTION_JA,
  REMOTE_SERVER_INSTRUCTIONS,
  REMOTE_WRITE_SERVER_INSTRUCTIONS,
  SERVER_INSTRUCTIONS,
  UNICONTEXT_REPOSITORY_URL,
} from '../src/index.js';

// #7: every AI that serves the student is told to investigate a suspected UniContext bug and to
// file only anonymised issues (vulnerabilities privately), while university systems stay read-only.

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const read = (p: string): string => readFileSync(path.join(root, p), 'utf8');

const OWNER_SURFACES = {
  local: SERVER_INSTRUCTIONS,
  remote: REMOTE_SERVER_INSTRUCTIONS,
  remoteWrite: REMOTE_WRITE_SERVER_INSTRUCTIONS,
};

describe('bug report rule (#7)', () => {
  it('the rule covers investigation, existing issues, anonymity, vulnerabilities and honesty', () => {
    const ja = BUG_REPORT_INSTRUCTION_JA;
    expect(ja).toContain(UNICONTEXT_REPOSITORY_URL);
    expect(ja).toMatch(/推測で決めつけず/);
    expect(ja).toMatch(/ソースコードまで読んで/);
    expect(ja).toMatch(/既存のIssue/);
    expect(ja).toMatch(/重複して立てません/);
    expect(ja).toMatch(/「Issueを立てますか？」と聞かずに/);
    expect(ja).toMatch(/本人が起票を許可/);
    for (const item of [
      '氏名',
      '学籍番号',
      'メールアドレス',
      '成績',
      '出欠',
      '認証情報',
      '非公開のURL',
    ])
      expect(ja, item).toContain(item);
    expect(ja).toMatch(/投稿の直前に/);
    expect(ja).toMatch(/安全に匿名化できないときは公開しません/);
    expect(ja).toMatch(/SECURITY\.md に従って非公開で報告/);
    expect(ja).toMatch(/大学や他社のサービスの脆弱性を公開Issueにしません/);
    expect(ja).toMatch(/起票したとは言わずにその理由/);
    expect(ja).toMatch(/元の質問には取れた情報でできるだけ答えて/);
    expect(ja).toMatch(/大学のシステムには引き続き何も書き込みません/);
    expect(BUG_REPORT_INSTRUCTION_EN).toMatch(/SECURITY\.md/);
    expect(BUG_REPORT_INSTRUCTION_EN).toMatch(/University systems stay read-only/);
  });

  it('every surface that serves the student carries it, with the read-only policy intact', () => {
    for (const [name, text] of Object.entries(OWNER_SURFACES)) {
      expect(text, name).toContain(BUG_REPORT_INSTRUCTION_JA);
      expect(text, name).toContain(BUG_REPORT_INSTRUCTION_EN);
    }
    expect(SERVER_INSTRUCTIONS).toMatch(/書き込みは propose-only です/);
    expect(SERVER_INSTRUCTIONS).toMatch(/課題の提出・履修登録や削除・成績に関わる操作はできません/);
    expect(REMOTE_SERVER_INSTRUCTIONS).toMatch(/UniContextも大学のシステムも何も変更できません/);
    expect(REMOTE_WRITE_SERVER_INSTRUCTIONS).toMatch(/大学のシステムには何も送りません/);
  });

  it('the ChatGPT plugin skill and the custom instructions carry it (custom ≤ 1500 characters)', () => {
    const skill = read('integrations/chatgpt/plugin/unicontext/skills/student-support/SKILL.md');
    expect(skill).toMatch(
      /13\. \*\*A suspected UniContext bug: investigate, then file it anonymised\.\*\*/,
    );
    expect(skill).toContain(UNICONTEXT_REPOSITORY_URL);
    expect(skill).toMatch(/Never publish personal or non-public\s+data/);
    expect(skill).toMatch(/report them privately as\s+`SECURITY\.md` says/);
    const custom = read('integrations/chatgpt/custom-instructions.ja.txt');
    expect([...custom].length).toBeLessThanOrEqual(1500);
    expect(custom).toMatch(/github\.com\/satomasahiro2005\/unicontext/);
    expect(custom).toMatch(/匿名化したIssue/);
    expect(custom).toMatch(/SECURITY\.mdに従い非公開で報告/);
  });
});
