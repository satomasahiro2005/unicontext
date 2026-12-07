import { load } from 'cheerio';
import { markupToText } from '@unicontext/core';

interface Node {
  type: string;
  name?: string;
  data?: string;
  children?: Node[];
  attribs?: Record<string, string>;
}

export interface EdQuestionField {
  kind: string;
  name?: string;
  options?: string[];
}

export interface EdQuestionView {
  text: string;
  status: 'full' | 'partial' | 'missing';
  fields: EdQuestionField[];
}

/** Render Ed's custom-question template while retaining every visible response control. */
export function edQuestionView(value: unknown): EdQuestionView {
  const q = value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
  const content = typeof q.content === 'string' ? q.content : '';
  const template = typeof q.template === 'string' ? q.template.trim() : '';
  const type = typeof q.type === 'string' ? q.type : '';
  const answers = Array.isArray(q.answers)
    ? q.answers.filter((x): x is string => typeof x === 'string')
    : [];
  if (!template) {
    const prompt = markupToText(content) ?? '';
    const choices = answers.map(
      (answer, index) => `${index + 1}. ${markupToText(answer) ?? answer}`,
    );
    return {
      text: [prompt, ...(choices.length ? ['選択肢:', ...choices] : [])].filter(Boolean).join('\n'),
      status: type === 'custom' ? 'partial' : prompt || choices.length ? 'full' : 'missing',
      fields: [],
    };
  }

  const $ = load(template, { xmlMode: true });
  const fields: EdQuestionField[] = [];
  const children = (node: Node): Node[] => node.children ?? [];
  const table = (node: Node): string => {
    const rows: string[][] = [];
    const visit = (part: Node): void => {
      if (part.name === 'tr' || part.name === 'ed-row') {
        rows.push(
          children(part)
            .filter((cell) => ['th', 'td', 'ed-cell'].includes(cell.name ?? ''))
            .map((cell) => children(cell).map(render).join('').trim().replace(/\|/g, '\\|')),
        );
      } else children(part).forEach(visit);
    };
    children(node).forEach(visit);
    if (rows.length === 0) return children(node).map(render).join('');
    const width = Math.max(...rows.map((row) => row.length));
    const line = (row: string[]) =>
      `| ${Array.from({ length: width }, (_, i) => row[i] ?? '').join(' | ')} |`;
    return `\n${line(rows[0] ?? [])}\n${line(Array(width).fill('---'))}\n${rows.slice(1).map(line).join('\n')}\n`;
  };
  const render = (node: Node): string => {
    if (node.type === 'text') return node.data ?? '';
    const tag = node.name?.toLowerCase() ?? '';
    const inside = () => children(node).map(render).join('');
    const name = node.attribs?.name;
    if (tag === 'ed-solution' || tag === 'ed-explanation' || tag === 'ed-answer') return '';
    if (tag === 'table' || tag === 'ed-table') return table(node);
    if (tag === 'img' || tag === 'ed-image') {
      const url = node.attribs?.src ?? node.attribs?.url ?? '';
      const alt = node.attribs?.alt ?? node.attribs?.title ?? '画像';
      return url ? `![${alt}](${url})` : `[画像: ${alt}]`;
    }
    if (tag === 'ed-math' || tag === 'ed-equation' || tag === 'math') {
      const formula = node.attribs?.latex ?? node.attribs?.tex ?? inside().trim();
      return formula ? `$${formula}$` : '';
    }
    if (tag === 'ed-select') {
      let options: string[] = [];
      try {
        const parsed: unknown = JSON.parse(node.attribs?.options ?? '[]');
        if (Array.isArray(parsed)) options = parsed.map(String);
      } catch {
        /* malformed options remain visible as a field */
      }
      fields.push({ kind: 'select', ...(name ? { name } : {}), options });
      return `[選択欄${name ? ` ${name}` : ''}${options.length ? `: ${options.map((x, i) => `${i + 1}. ${x}`).join(' / ')}` : ''}]`;
    }
    if (tag === 'ed-radio' || tag === 'ed-checkgroup') {
      const options = children(node)
        .filter((child) => child.name === 'ed-option')
        .map((child) => render(child).trim());
      const kind = tag === 'ed-radio' ? 'singleChoice' : 'multipleChoice';
      fields.push({ kind, ...(name ? { name } : {}), options });
      return `\n${kind === 'singleChoice' ? '単一選択' : '複数選択'}${name ? ` ${name}` : ''}:\n${options.map((x, i) => `${i + 1}. ${x}`).join('\n')}\n`;
    }
    if (tag === 'ed-number' || tag === 'ed-input' || tag === 'ed-textarea') {
      const kind = tag === 'ed-number' ? 'number' : 'text';
      fields.push({ kind, ...(name ? { name } : {}) });
      return `[${kind === 'number' ? '数値入力欄' : '記述欄'}${name ? ` ${name}` : ''}]`;
    }
    if (tag === 'ed-code')
      return `\n\n\`\`\`${node.attribs?.language ?? ''}\n${$(node as Parameters<typeof $>[0])
        .text()
        .trim()}\n\`\`\`\n\n`;
    if (tag === 'ed-part')
      return `\n${[node.attribs?.label, node.attribs?.title].filter(Boolean).join(' ')}\n${inside()}\n`;
    if (tag === 'ed-response')
      return `\n${node.attribs?.title ? `${node.attribs.title}\n` : ''}${inside()}\n`;
    if (tag === 'ed-paragraph' || tag === 'p' || tag === 'ed-question') return `${inside()}\n`;
    if (tag === 'br' || tag === 'ed-break') return '\n';
    if (tag === 'ed-option') return inside();
    if (tag.startsWith('ed-') && name && children(node).length === 0) {
      fields.push({ kind: tag.slice(3), name });
      return `[入力欄 ${name}]`;
    }
    return inside();
  };
  const text = children($.root()[0] as unknown as Node)
    .map(render)
    .join('')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n[ \t]+/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return { text: text || (markupToText(content) ?? ''), status: text ? 'full' : 'partial', fields };
}
