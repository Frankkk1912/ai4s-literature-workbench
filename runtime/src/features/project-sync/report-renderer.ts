import { createHash } from 'node:crypto';

function escapeHtml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function inline(value: string): string {
  // Tokenize inline code first so asterisks inside backticks never become <em> (#22).
  const parts: string[] = [];
  const masked = value.replace(/`([^`]+)`/g, (_match, code: string) => {
    parts.push(`<code>${escapeHtml(code)}</code>`);
    return `\u0000CODE${parts.length - 1}\u0000`;
  });
  let rendered = escapeHtml(masked);
  rendered = rendered.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2">$1</a>');
  rendered = rendered.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  rendered = rendered.replace(/(?<!\*)\*([^*]+)\*(?!\*)/g, '<em>$1</em>');
  return rendered.replace(/\u0000CODE(\d+)\u0000/g, (_match, index) => parts[Number(index)]!);
}

function tableRow(line: string): string[] {
  return line.trim().replace(/^\||\|$/g, '').split('|').map((cell) => cell.trim());
}

function isDivider(line: string): boolean {
  const cells = tableRow(line);
  return cells.length > 0 && cells.every((cell) => /^:?-{3,}:?$/.test(cell));
}

function isListItem(line: string): RegExpMatchArray | null {
  return line.match(/^\s*(?:[-*+]|\d+[.)])\s+(.+)$/);
}

function isSoftContinuation(line: string, inList: boolean): boolean {
  if (!inList || !line.trim()) return false;
  if (isListItem(line)) return false;
  if (line.startsWith('#') || line.startsWith('```') || line.startsWith('> ')) return false;
  if (line.includes('|')) return false;
  // Indented or plain wrap of the previous list item.
  return /^\s+\S/.test(line) || /^[^\s#>`|0-9*\-+]/.test(line);
}

/** Render the conservative Markdown subset used by literature-research reports. */
export function renderReportMarkdown(markdown: string): string {
  const lines = markdown.replace(/\r\n?/g, '\n').split('\n');
  const output: string[] = [];
  let index = 0;
  let list: 'ul' | 'ol' | null = null;
  let paragraph: string[] = [];
  const flushParagraph = () => {
    if (paragraph.length) output.push(`<p>${inline(paragraph.join(' '))}</p>`);
    paragraph = [];
  };
  const closeList = () => {
    if (list) output.push(`</${list}>`);
    list = null;
  };

  while (index < lines.length) {
    const line = lines[index] ?? '';
    if (!line.trim()) { flushParagraph(); closeList(); index += 1; continue; }
    if (line.startsWith('```')) {
      flushParagraph(); closeList();
      const code: string[] = [];
      index += 1;
      while (index < lines.length && !(lines[index] ?? '').startsWith('```')) code.push(lines[index++] ?? '');
      if (index < lines.length) index += 1;
      output.push(`<pre><code>${escapeHtml(code.join('\n'))}</code></pre>`);
      continue;
    }
    const heading = line.match(/^(#{1,6})\s+(.+)$/);
    if (heading) {
      flushParagraph(); closeList();
      const level = heading[1]!.length;
      output.push(`<h${level}>${inline(heading[2]!)}</h${level}>`);
      index += 1; continue;
    }
    if (line.includes('|') && index + 1 < lines.length && isDivider(lines[index + 1] ?? '')) {
      flushParagraph(); closeList();
      const headers = tableRow(line);
      index += 2;
      const rows: string[][] = [];
      while (index < lines.length && (lines[index] ?? '').includes('|') && (lines[index] ?? '').trim()) rows.push(tableRow(lines[index++] ?? ''));
      output.push('<table><thead><tr>');
      for (const cell of headers) output.push(`<th>${inline(cell)}</th>`);
      output.push('</tr></thead><tbody>');
      for (const row of rows) {
        output.push('<tr>');
        for (let cell = 0; cell < headers.length; cell += 1) output.push(`<td>${inline(row[cell] ?? '')}</td>`);
        output.push('</tr>');
      }
      output.push('</tbody></table>');
      continue;
    }
    const unordered = line.match(/^\s*[-*+]\s+(.+)$/);
    const ordered = line.match(/^\s*\d+[.)]\s+(.+)$/);
    if (unordered || ordered) {
      flushParagraph();
      const wanted = unordered ? 'ul' : 'ol';
      if (list !== wanted) { closeList(); list = wanted; output.push(`<${list}>`); }
      const chunks = [(unordered ?? ordered)![1]!];
      index += 1;
      while (index < lines.length && isSoftContinuation(lines[index] ?? '', true)) {
        chunks.push((lines[index] ?? '').trim());
        index += 1;
      }
      output.push(`<li>${inline(chunks.join(' '))}</li>`);
      continue;
    }
    if (line.startsWith('> ')) {
      flushParagraph(); closeList();
      output.push(`<blockquote><p>${inline(line.slice(2))}</p></blockquote>`);
      index += 1; continue;
    }
    closeList(); paragraph.push(line.trim()); index += 1;
  }
  flushParagraph(); closeList();
  return output.join('\n');
}

export function sha256(value: string | Uint8Array): string {
  return createHash('sha256').update(value).digest('hex');
}
