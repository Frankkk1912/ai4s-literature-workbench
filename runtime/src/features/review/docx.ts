import { randomUUID } from 'node:crypto';
import type { ClusterItem } from '../citation/citeproc-engine.js';
import type { DraftMarker } from './draft-markers.js';
import { zipXml } from './zip.js';

const XML = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
const WORD = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const PACKAGE = 'http://schemas.openxmlformats.org/package/2006';
const OFFICE_REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const DOC_PROPS = 'http://schemas.openxmlformats.org/officeDocument/2006';
const CITATION_SCHEMA = 'https://github.com/citation-style-language/schema/raw/master/csl-citation.json';
const BIBLIOGRAPHY = 'ADDIN ZOTERO_BIBL {"uncited":[],"omitted":[],"custom":[]} CSL_BIBLIOGRAPHY';
const FIELD = '\u0000'; // Reserved for resolved review markers during draft cleanup.

interface DocxOptions {
  draft: string;
  markers: DraftMarker[];
  clusters: ClusterItem[][];
  items: Map<string, Record<string, unknown>>;
  uris: Map<string, string>;
  citations: string[];
  formattedCitations: string[];
  entries: string[];
  heading: string;
  styleId: string;
  locale: string;
}

interface RunStyle {
  bold?: boolean;
  italic?: boolean;
  vertical?: 'superscript' | 'subscript';
  smallCaps?: boolean;
}

function escapeXml(text: string): string {
  return text.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/gu, '')
    .replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;').replaceAll("'", '&apos;');
}

function textRun(text: string, style: RunStyle = {}): string {
  if (!text) return '';
  const properties = [
    style.bold && '<w:b/>',
    style.italic && '<w:i/>',
    style.smallCaps && '<w:smallCaps/>',
    style.vertical && `<w:vertAlign w:val="${style.vertical}"/>`,
  ].filter(Boolean).join('');
  return `<w:r>${properties ? `<w:rPr>${properties}</w:rPr>` : ''}<w:t xml:space="preserve">${escapeXml(text)}</w:t></w:r>`;
}

function paragraph(runs: string, style?: string): string {
  return `<w:p>${style ? `<w:pPr><w:pStyle w:val="${style}"/></w:pPr>` : ''}${runs}</w:p>`;
}

function fieldChar(type: 'begin' | 'separate' | 'end') {
  return `<w:r><w:fldChar w:fldCharType="${type}"/></w:r>`;
}

function openField(instruction: string) {
  return fieldChar('begin') + `<w:r><w:instrText xml:space="preserve"> ${escapeXml(instruction)} </w:instrText></w:r>`
    + fieldChar('separate');
}

function decodeEntities(text: string) {
  const entities: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0' };
  return text.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos|nbsp);/giu, (match, code: string) => {
    if (code[0] !== '#') return entities[code] ?? match;
    const value = code[1]?.toLowerCase() === 'x' ? parseInt(code.slice(2), 16) : Number(code.slice(1));
    return value <= 0x10ffff ? String.fromCodePoint(value) : match;
  });
}

// citeproc emits a small set of inline formatting tags. Keep their formatting
// in Word and use the same visible text for Zotero's plainCitation property.
function formattedRuns(html: string, base: RunStyle = {}) {
  const stack = [base];
  const runs: { text: string; style: RunStyle }[] = [];
  for (const token of html.trim().match(/<[^>]+>|[^<]+|</gu) ?? []) {
    const tag = /^<(\/?)(\w+)\b([^>]*)>$/u.exec(token);
    if (!tag) {
      runs.push({ text: decodeEntities(token.replace(/\s*\n\s*/gu, ' ')), style: stack.at(-1)! });
    } else if (/^(?:b|strong|i|em|span|sup|sub)$/u.test(tag[2]!)) {
      if (tag[1]) {
        if (stack.length > 1) stack.pop();
      } else {
        const next = { ...stack.at(-1) };
        if (/^(?:b|strong)$/u.test(tag[2]!) || /font-weight:\s*bold/u.test(tag[3]!)) next.bold = true;
        if (/^(?:i|em)$/u.test(tag[2]!) || /font-style:\s*italic/u.test(tag[3]!)) next.italic = true;
        if (/font-style:\s*normal/u.test(tag[3]!)) next.italic = false;
        if (/font-variant:\s*small-caps/u.test(tag[3]!)) next.smallCaps = true;
        if (tag[2] === 'sup' || tag[2] === 'sub') next.vertical = tag[2] === 'sup' ? 'superscript' : 'subscript';
        stack.push(next);
      }
    }
  }
  return {
    plain: runs.map(({ text }) => text).join('').trim(),
    xml: runs.map(({ text, style }) => textRun(text, style)).join(''),
  };
}

function citationRun(options: DocxOptions, index: number, itemIds: Map<string, number>, style: RunStyle) {
  const fallback = formattedRuns(options.citations[index]!, style);
  const payload = {
    citationID: randomUUID(),
    properties: {
      formattedCitation: options.formattedCitations[index],
      plainCitation: fallback.plain,
      noteIndex: 0,
    },
    citationItems: options.clusters[index]!.map(({ id: key, ...locator }) => {
      const id = itemIds.get(key)!;
      return { id, uris: [options.uris.get(key)!], itemData: { ...options.items.get(key), id }, ...locator };
    }),
    schema: CITATION_SCHEMA,
  };
  return openField('ADDIN ZOTERO_ITEM CSL_CITATION ' + JSON.stringify(payload)) + fallback.xml + fieldChar('end');
}

function cleanDraftProse(draft: string) {
  const ungroup = (text: string) => text.replace(/[{}]/gu, '');
  return draft
    .replace(/(?<!\\)\\(?:cite[pt]?|parencite|textcite)\*?(?:[ \t]*\[([^\]\r\n]*)\])?(?:[ \t]*\[([^\]\r\n]*)\])?[ \t]*\{([^{}\r\n]+)\}/gu,
      (_match, prefix, suffix, keys) => `[citation key: ${[keys, prefix, suffix].filter(Boolean).join('; ')}]`)
    .replace(/(?<!\\)\\(?:textbf|textit|emph|text|mathrm)[ \t]*\{((?:[^{}\r\n]|\{[^{}\r\n]*\})*)\}/gu,
      (_match, text: string) => ungroup(text.replace(/\\(?:textbf|textit|emph|text|mathrm)[ \t]*(?=\{)/gu, '')))
    .replace(/(?<!\\)(?:\$\$([\s\S]*?)(?<!\\)\$\$|\\\[([\s\S]*?)(?<!\\)\\\]|\\\(([^\r\n]*?)(?<!\\)\\\))/gu,
      (_match, display, bracketed, inline) => ungroup(display ?? bracketed ?? inline))
    // A closing dollar sign before a price or identifier can start a separate token.
    .replace(/(?<![\\$])\$(?![\s$])([^$\r\n]+?)(?<![\\\s])\$(?![a-zA-Z0-9$])/gu,
      (_match, math: string) => ungroup(math))
    .replace(/[ \t]*\\\\[ \t]*(?=[\r\n]|$)/gu, '')
    .replace(/[ \t]*\\\\[ \t]*/gu, ' ');
}

function draftParagraphs(options: DocxOptions, writeCitation: (index: number, style: RunStyle) => string) {
  // Substitute only markers resolved from the original draft. Cleaning the prose
  // can then span a field without changing which citations or locators it carries.
  let endOfMarker = 0;
  const beforeFields = options.markers.map(({ start, end }) => {
    const before = options.draft.slice(endOfMarker, start).replaceAll(FIELD, '');
    endOfMarker = end;
    return before + FIELD;
  });
  const draft = cleanDraftProse(beforeFields.join('') + options.draft.slice(endOfMarker).replaceAll(FIELD, ''));
  const blocks: string[] = [];
  let start = 0;
  let cursor = 0;
  let markerIndex = 0;

  function writeRange(from: number, to: number, style: RunStyle = {}) {
    const chunks = draft.slice(from, to).replace(/\r\n?|\n/gu, ' ').split(FIELD);
    return chunks.map((chunk, index) => (index ? writeCitation(markerIndex++, style) : '') + textRun(chunk, style)).join('');
  }

  function addBlock(from: number, to: number, heading?: number) {
    while (to > from && /\s/u.test(draft[to - 1]!)) to--;
    if (to <= from) return;
    const text = draft.slice(from, to);
    const runs: string[] = [];
    // Match emphasis across live fields, but ignore asterisks or underscores
    // inside a marker itself by matching against a same-length masked copy.
    const masked = text.replaceAll(FIELD, 'x')
      .replace(/[\[［][^\S\r\n]*[@＠][^\[［\]］\r\n]*[\]］]/gu, (marker) => 'x'.repeat(marker.length));
    let inlineStart = from;
    for (const match of masked.matchAll(/(?<![\p{L}\p{N}*_])((?:\*{1,3}|_{1,3}))(?=\S)(.+?)(?<=\S)\1(?![*_])/gu)) {
      const delimiter = match[1]!;
      const opening = from + match.index;
      const contentStart = opening + delimiter.length;
      const contentEnd = contentStart + match[2]!.length;
      runs.push(writeRange(inlineStart, opening), writeRange(contentStart, contentEnd, {
        bold: delimiter.length >= 2, italic: delimiter.length % 2 === 1,
      }));
      inlineStart = contentEnd + delimiter.length;
    }
    runs.push(writeRange(inlineStart, to));
    blocks.push(paragraph(runs.join(''), heading ? `Heading${heading}` : undefined));
  }

  for (const line of draft.split(/(?<=\n)|(?<=\r)(?!\n)/u)) {
    const end = cursor + line.length;
    const heading = /^ {0,3}(#{1,6})[ \t]+/u.exec(line);
    if (heading || !line.trim()) {
      addBlock(start, cursor);
      if (heading) addBlock(cursor + heading[0].length, end, heading[1]!.length);
      start = end;
    }
    cursor = end;
  }
  addBlock(start, cursor);
  return blocks.join('');
}

function customProperties(styleId: string, locale: string, hasBibliography: boolean) {
  const prefs = `<data data-version="3" zotero-version="7.0"><session id="${randomUUID()}"/>`
    + `<style id="http://www.zotero.org/styles/${escapeXml(styleId)}" locale="${escapeXml(locale)}" hasBibliography="${hasBibliography ? '1' : '0'}" bibliographyStyleHasBeenSet="0"/>`
    + '<prefs><pref name="fieldType" value="Field"/></prefs></data>';
  // The Word integration stores sequential chunks in document properties.
  const properties = prefs.match(/.{1,255}/gu)!.map((chunk, index) =>
    `<property fmtid="{D5CDD505-2E9C-101B-9397-08002B2CF9AE}" pid="${index + 2}" name="ZOTERO_PREF_${index + 1}"><vt:lpwstr>${escapeXml(chunk)}</vt:lpwstr></property>`,
  ).join('');
  return `${XML}<Properties xmlns="${DOC_PROPS}/custom-properties" xmlns:vt="${DOC_PROPS}/docPropsVTypes">${properties}</Properties>`;
}

function wordStyles() {
  const headings = Array.from({ length: 6 }, (_, index) => {
    const level = index + 1;
    return `<w:style w:type="paragraph" w:styleId="Heading${level}"><w:name w:val="heading ${level}"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/><w:pPr><w:keepNext/><w:spacing w:before="240" w:after="120"/><w:outlineLvl w:val="${index}"/></w:pPr><w:rPr><w:b/><w:sz w:val="${Math.max(22, 34 - 3 * index)}"/></w:rPr></w:style>`;
  }).join('');
  return `${XML}<w:styles xmlns:w="${WORD}"><w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:qFormat/><w:pPr><w:spacing w:after="160"/></w:pPr></w:style>${headings}</w:styles>`;
}

export function createReviewDocx(options: DocxOptions): Buffer {
  const itemIds = new Map([...options.items.keys()].map((key, index) => [key, index + 1]));
  const body = draftParagraphs(options, (index, style) => citationRun(options, index, itemIds, style));
  const bibliography = options.entries.length ? paragraph(textRun(options.heading), 'Heading2')
    + options.entries.map((entry, index) => paragraph(
      (index === 0 ? openField(BIBLIOGRAPHY) : '') + formattedRuns(entry).xml
      + (index === options.entries.length - 1 ? fieldChar('end') : ''),
    )).join('') : '';

  return zipXml({
    '[Content_Types].xml': `${XML}<Types xmlns="${PACKAGE}/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/><Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/><Override PartName="/docProps/custom.xml" ContentType="application/vnd.openxmlformats-officedocument.custom-properties+xml"/></Types>`,
    '_rels/.rels': `${XML}<Relationships xmlns="${PACKAGE}/relationships"><Relationship Id="rId1" Type="${OFFICE_REL}/officeDocument" Target="word/document.xml"/><Relationship Id="rId2" Type="${OFFICE_REL}/custom-properties" Target="docProps/custom.xml"/></Relationships>`,
    'word/_rels/document.xml.rels': `${XML}<Relationships xmlns="${PACKAGE}/relationships"><Relationship Id="rId1" Type="${OFFICE_REL}/styles" Target="styles.xml"/></Relationships>`,
    'word/document.xml': `${XML}<w:document xmlns:w="${WORD}"><w:body>${body}${bibliography}<w:sectPr/></w:body></w:document>`,
    'word/styles.xml': wordStyles(),
    'docProps/custom.xml': customProperties(options.styleId, options.locale, options.entries.length > 0),
  });
}
