import { marked, type Token, type MarkedToken } from 'marked';
import hljs from 'highlight.js/lib/core';
import javascript from 'highlight.js/lib/languages/javascript';
import typescript from 'highlight.js/lib/languages/typescript';
import python from 'highlight.js/lib/languages/python';
import json from 'highlight.js/lib/languages/json';
import css from 'highlight.js/lib/languages/css';
import xml from 'highlight.js/lib/languages/xml';
import bash from 'highlight.js/lib/languages/bash';
import sql from 'highlight.js/lib/languages/sql';
import yaml from 'highlight.js/lib/languages/yaml';
import rust from 'highlight.js/lib/languages/rust';
import go from 'highlight.js/lib/languages/go';
import java from 'highlight.js/lib/languages/java';
import cpp from 'highlight.js/lib/languages/cpp';
import c from 'highlight.js/lib/languages/c';
import ruby from 'highlight.js/lib/languages/ruby';
import markdown from 'highlight.js/lib/languages/markdown';
import diff from 'highlight.js/lib/languages/diff';

for (const [name, grammar] of Object.entries({
  javascript,
  typescript,
  python,
  json,
  css,
  xml,
  bash,
  sql,
  yaml,
  rust,
  go,
  java,
  cpp,
  c,
  ruby,
  markdown,
  diff,
}))
  hljs.registerLanguage(name, grammar);

const types = new Map(
  Object.entries({
    png: 'png',
    jpg: 'jpeg',
    jpeg: 'jpeg',
    gif: 'gif',
    webp: 'webp',
    avif: 'avif',
    svg: 'svg+xml',
    bmp: 'bmp',
    ico: 'x-icon',
  }),
);
const aliases = new Map(
  Object.entries({
    jsx: 'javascript',
    tsx: 'typescript',
    mjs: 'javascript',
    cjs: 'javascript',
    mts: 'typescript',
    cts: 'typescript',
    htm: 'xml',
    html: 'xml',
    sh: 'bash',
    h: 'c',
    hpp: 'cpp',
  }),
);
function extension(path: string): string {
  return path.split('.').pop()?.toLowerCase() ?? '';
}
export function imageType(path: string): string | undefined {
  const type = types.get(extension(path));
  return type ? 'image/' + type : undefined;
}
export function languageFor(path: string): string {
  const ext = extension(path);
  const lang = aliases.get(ext) ?? ext;
  return ['md', 'markdown', 'mdown'].includes(ext)
    ? 'markdown'
    : hljs.getLanguage(lang)
      ? lang
      : '';
}
export function displayImage(
  target: HTMLElement,
  data: Uint8Array,
  mime: string,
  alt: string,
): void {
  const image = globalThis.document.createElement('img');
  image.alt = alt;
  const url = URL.createObjectURL(new Blob([Uint8Array.from(data)], { type: mime }));
  image.onload = () => URL.revokeObjectURL(url);
  image.onerror = () => {
    URL.revokeObjectURL(url);
    image.replaceWith('Cannot display ' + alt);
  };
  image.src = url;
  target.replaceChildren(image);
}
function markdownCodeBlock(source: string, language: string): HTMLElement {
  const block = globalThis.document.createElement('div');
  block.className = 'markdown-code';
  const header = globalThis.document.createElement('div');
  header.className = 'markdown-code-header';
  const label = globalThis.document.createElement('span');
  label.textContent = language === '' ? 'Code' : language === 'text' ? 'Output' : language;
  const copy = globalThis.document.createElement('button');
  copy.type = 'button';
  copy.className = 'markdown-code-copy';
  copy.textContent = 'Copy';
  copy.addEventListener('click', () => {
    void globalThis.navigator.clipboard
      .writeText(source)
      .then(() => {
        copy.textContent = 'Copied';
        globalThis.setTimeout(() => {
          copy.textContent = 'Copy';
        }, 1_500);
      })
      .catch(() => {
        copy.textContent = 'Unavailable';
      });
  });
  const pre = globalThis.document.createElement('pre');
  const code = globalThis.document.createElement('code');
  code.textContent = source;
  if (language && source.length < 100000 && hljs.getLanguage(language)) {
    code.className = 'language-' + language;
    hljs.highlightElement(code);
  }
  pre.append(code);
  header.append(label, copy);
  block.append(header, pre);
  return block;
}

type ImageLoader = (target: HTMLElement, href: string, alt: string) => void;

// Build only the DOM elements we support. Never inject raw Markdown HTML or remote images.
function appendTokens(parent: HTMLElement, tokens: Token[], image?: ImageLoader): void {
  const doc = globalThis.document;
  for (const token of tokens as MarkedToken[]) {
    switch (token.type) {
      case 'space':
      case 'def':
        break;
      case 'html':
        parent.append(token.raw);
        break;
      case 'text':
        if (token.tokens) appendTokens(parent, token.tokens, image);
        else parent.append(token.text);
        break;
      case 'escape':
        parent.append(token.text);
        break;
      case 'codespan': {
        const code = doc.createElement('code');
        code.textContent = token.text;
        parent.append(code);
        break;
      }
      case 'code':
        parent.append(markdownCodeBlock(token.text, token.lang?.split(/\s+/u)[0] ?? ''));
        break;
      case 'hr':
      case 'br':
        parent.append(doc.createElement(token.type));
        break;
      case 'paragraph':
      case 'heading':
      case 'strong':
      case 'em':
      case 'del':
      case 'blockquote':
      case 'list_item': {
        const tag =
          token.type === 'heading'
            ? 'h' + String(Math.min(6, token.depth + 1))
            : token.type === 'paragraph'
              ? 'p'
              : token.type === 'list_item'
                ? 'li'
                : token.type;
        const el = doc.createElement(tag);
        if (token.type === 'list_item' && token.task) el.append(token.checked ? '☑ ' : '☐ ');
        appendTokens(el, token.tokens, image);
        parent.append(el);
        break;
      }
      case 'list': {
        const list = doc.createElement(token.ordered ? 'ol' : 'ul');
        if (token.ordered && token.start !== '') list.setAttribute('start', String(token.start));
        appendTokens(list, token.items, image);
        parent.append(list);
        break;
      }
      case 'table': {
        const table = doc.createElement('table');
        for (const row of [token.header, ...token.rows]) {
          const tr = table.insertRow();
          for (const cell of row) {
            const el = doc.createElement(cell.header ? 'th' : 'td');
            appendTokens(el, cell.tokens, image);
            tr.append(el);
          }
        }
        parent.append(table);
        break;
      }
      case 'link': {
        if (!/^https?:\/\//iu.test(token.href)) {
          appendTokens(parent, token.tokens, image);
          break;
        }
        const link = doc.createElement('a');
        link.href = token.href;
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        appendTokens(link, token.tokens, image);
        parent.append(link);
        break;
      }
      case 'image': {
        const placeholder = doc.createElement('span');
        placeholder.textContent = token.text || 'Image';
        parent.append(placeholder);
        image?.(placeholder, token.href, token.text);
        break;
      }
    }
  }
}
export function renderMarkdown(
  container: HTMLElement,
  markdown: string,
  image?: ImageLoader,
): void {
  container.replaceChildren();
  if (markdown.length > 500000) {
    container.textContent = markdown;
    return;
  }
  try {
    appendTokens(container, marked.lexer(markdown), image);
  } catch {
    container.textContent = markdown;
  }
}
export function renderTextPreview(
  container: HTMLElement,
  path: string,
  source: string,
  image: ImageLoader,
): void {
  const language = languageFor(path);
  if (language === 'markdown') renderMarkdown(container, source, image);
  else container.replaceChildren(markdownCodeBlock(source, language || 'text'));
}
