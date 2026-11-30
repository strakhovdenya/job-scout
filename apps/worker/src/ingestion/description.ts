import { stripVTControlCharacters } from 'node:util';
import type { VacancyContent } from '@job-scout/core';
import {
  defaultTreeAdapter,
  html,
  parseFragment,
  type DefaultTreeAdapterTypes,
} from 'parse5';

const DESCRIPTION_LIMIT_BYTES = 64 * 1024;
const MARKUP =
  /<!--|<!doctype\b|<\/?[a-z][a-z\d:-]*(?=[\s/>]|$)|&(?:#[\da-fx]+|[a-z][\da-z]+);/iu;

const EMBEDDED_TAGS = new Set([
  'audio',
  'canvas',
  'embed',
  'frame',
  'frameset',
  'iframe',
  'img',
  'link',
  'meta',
  'noembed',
  'noframes',
  'noscript',
  'object',
  'picture',
  'script',
  'source',
  'style',
  'template',
  'video',
]);
const PARAGRAPH_TAGS = new Set([
  'address',
  'article',
  'aside',
  'blockquote',
  'dd',
  'div',
  'dl',
  'dt',
  'fieldset',
  'figcaption',
  'figure',
  'footer',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'header',
  'hr',
  'li',
  'main',
  'ol',
  'p',
  'pre',
  'section',
  'table',
  'tr',
  'ul',
]);

function withoutTerminalControls(value: string): string {
  return stripVTControlCharacters(value).replace(
    /[\p{Cc}\u202a-\u202e\u2066-\u2069]/gu,
    (character) => {
      return character === '\n' || character === '\t' ? character : '';
    },
  );
}

function htmlText(fragment: string): string {
  const root = parseFragment(fragment);
  const pending: (DefaultTreeAdapterTypes.ChildNode | string)[] =
    root.childNodes.toReversed();
  const text: string[] = [];
  while (pending.length > 0) {
    const node = pending.pop();
    if (node === undefined) {
      break;
    }
    if (typeof node === 'string') {
      text.push(node);
      continue;
    }
    if (defaultTreeAdapter.isTextNode(node)) {
      text.push(node.value.replace(/\s+/gu, ' '));
      continue;
    }
    if (
      !defaultTreeAdapter.isElementNode(node) ||
      node.namespaceURI !== html.NS.HTML ||
      EMBEDDED_TAGS.has(node.tagName)
    ) {
      continue;
    }
    if (node.tagName === 'br') {
      text.push('\n');
      continue;
    }

    const boundary = PARAGRAPH_TAGS.has(node.tagName);
    if (boundary) {
      text.push('\n\n');
      pending.push('\n\n');
    }
    for (const child of node.childNodes.toReversed()) {
      pending.push(child);
    }
  }
  return text.join('');
}

function renderDescription(
  original: string,
  coverage: 'full_as_supplied' | 'excerpt_only',
): VacancyContent['description'] | null {
  const format = MARKUP.test(original) ? 'html' : 'text';
  const readable = format === 'html' ? htmlText(original) : original;
  const text = withoutTerminalControls(readable.replace(/\r\n?/gu, '\n'))
    .replace(/[^\S\n]+/gu, ' ')
    .split(/\n(?: *\n)+/u)
    .map((paragraph) => paragraph.replace(/\s+/gu, ' ').trim())
    .filter(Boolean)
    .join('\n\n');
  if (text === '' || Buffer.byteLength(text) > DESCRIPTION_LIMIT_BYTES) {
    return null;
  }
  return { coverage, format, original, text };
}

export function normalizeDescription(
  supplied: unknown,
  excerpt: unknown,
): VacancyContent['description'] | 'oversize_item' {
  if (typeof supplied === 'string') {
    if (Buffer.byteLength(supplied) > DESCRIPTION_LIMIT_BYTES) {
      return 'oversize_item';
    }
    const description = renderDescription(supplied, 'full_as_supplied');
    if (description !== null) {
      return description;
    }
  }

  if (
    typeof excerpt === 'string' &&
    Buffer.byteLength(excerpt) <= DESCRIPTION_LIMIT_BYTES
  ) {
    const description = renderDescription(excerpt, 'excerpt_only');
    if (description !== null) {
      return description;
    }
  }
  return { coverage: 'missing', format: null, original: null, text: null };
}
