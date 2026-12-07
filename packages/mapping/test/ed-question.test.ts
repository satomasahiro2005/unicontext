import { describe, expect, it } from 'vitest';
import { edQuestionView } from '../src/ed-question.js';

describe('Ed custom quiz questions', () => {
  it('renders the full prompt and inline dropdown choices instead of its short title', () => {
    const view = edQuestionView({
      type: 'custom',
      content: 'DB・DBMS',
      template:
        '<ed-question><ed-paragraph>空欄を埋めてください。</ed-paragraph><ed-paragraph>料理は <ed-select inline name="dish" options=\'["DB","DBMS"]\'/> です。</ed-paragraph></ed-question>',
    });
    expect(view.status).toBe('full');
    expect(view.text).toContain('空欄を埋めてください。');
    expect(view.text).toContain('[選択欄 dish: 1. DB / 2. DBMS]');
    expect(view.fields).toEqual([{ kind: 'select', name: 'dish', options: ['DB', 'DBMS'] }]);
  });

  it('retains multi-part questions, choices, code and numeric inputs', () => {
    const view = edQuestionView({
      type: 'custom',
      content: '課題',
      template:
        '<ed-question><ed-code language="text">table A\nrow B</ed-code><ed-part label="(a)" title="選びなさい"><ed-checkgroup name="choices"><ed-option>甲</ed-option><ed-option>乙</ed-option></ed-checkgroup></ed-part><ed-paragraph>値: <ed-number inline name="count"/></ed-paragraph></ed-question>',
    });
    expect(view.text).toContain('```text\ntable A\nrow B\n```');
    expect(view.text).toContain('(a) 選びなさい');
    expect(view.text).toContain('複数選択 choices:\n1. 甲\n2. 乙');
    expect(view.text).toContain('[数値入力欄 count]');
    expect(view.fields).toEqual([
      { kind: 'multipleChoice', name: 'choices', options: ['甲', '乙'] },
      { kind: 'number', name: 'count' },
    ]);
  });

  it('keeps tables, formulas, images and separately named blanks in reading order', () => {
    const view = edQuestionView({
      type: 'custom',
      content: '短い題名',
      template:
        '<ed-question><ed-paragraph>次の表を見よ。</ed-paragraph><ed-table><ed-row><ed-cell>列A</ed-cell><ed-cell>列B</ed-cell></ed-row><ed-row><ed-cell>x</ed-cell><ed-cell>y</ed-cell></ed-row></ed-table><ed-paragraph><ed-math latex="x^2+y^2"/>を計算。</ed-paragraph><ed-image src="https://example.edu/chart.png" alt="散布図"/><ed-paragraph>一つ目 <ed-input name="first"/> 二つ目 <ed-input name="second"/></ed-paragraph><ed-solution>SECRET-ANSWER</ed-solution></ed-question>',
    });
    expect(view.status).toBe('full');
    expect(view.text).toContain('| 列A | 列B |\n| --- | --- |\n| x | y |');
    expect(view.text).toContain('$x^2+y^2$');
    expect(view.text).toContain('![散布図](https://example.edu/chart.png)');
    expect(view.text).not.toContain('SECRET-ANSWER');
    expect(view.fields).toEqual([
      { kind: 'text', name: 'first' },
      { kind: 'text', name: 'second' },
    ]);
  });

  it('labels a title-only custom response as partial; standard choices remain complete', () => {
    expect(edQuestionView({ type: 'custom', content: '短い題名' })).toEqual({
      text: '短い題名',
      status: 'partial',
      fields: [],
    });
    expect(
      edQuestionView({ type: 'multiple_choice', content: '問い', answers: ['A', 'B'] }),
    ).toEqual({
      text: '問い\n選択肢:\n1. A\n2. B',
      status: 'full',
      fields: [],
    });
    expect(edQuestionView({ type: 'custom' }).status).toBe('partial');
  });
});
