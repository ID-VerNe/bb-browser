/**
 * Lightweight, zero-dependency Readability + HTML-to-Markdown + outline/filter +
 * direct URL fetch engine (with Accept: text/markdown, .md fallback, and
 * nearest-ancestor llms.txt / llms-full.txt discovery).
 */

import type { ReadOutlineItem } from "./protocol.js";
import { isLiteralRegexPattern, validateSafeRegexPattern } from "./safe-regex.js";

// ---------------------------------------------------------------------------
// Constants & Safety Caps
// ---------------------------------------------------------------------------

export const DEFAULT_READ_MAX_REDIRECTS = 5;
export const DEFAULT_READ_MAX_BYTES = 5 * 1024 * 1024; // 5 MiB
export const DEFAULT_READ_TIMEOUT_MS = 15_000;

export type ReadContentSource =
  | "markdown"
  | "md-fallback"
  | "llms-index"
  | "llms-full"
  | "html"
  | "text"
  | "tab"
  | "raw";

// ---------------------------------------------------------------------------
// HTML Entity Decoding
// ---------------------------------------------------------------------------

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  ndash: "\u2013",
  mdash: "\u2014",
  lsquo: "\u2018",
  rsquo: "\u2019",
  ldquo: "\u201C",
  rdquo: "\u201D",
  hellip: "\u2026",
  copy: "\u00A9",
  reg: "\u00AE",
  trade: "\u2122",
  bull: "\u2022",
  middot: "\u00B7",
  laquo: "\u00AB",
  raquo: "\u00BB",
  times: "\u00D7",
  divide: "\u00F7",
  rarr: "\u2192",
  larr: "\u2190",
};

export function decodeHtmlEntities(input: string): string {
  if (!input.includes("&")) return input;
  return input.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z]+);/g, (match, body: string) => {
    if (body.startsWith("#x") || body.startsWith("#X")) {
      const code = Number.parseInt(body.slice(2), 16);
      if (Number.isFinite(code) && code >= 0 && code <= 0x10ffff) {
        try {
          return String.fromCodePoint(code);
        } catch {
          return match;
        }
      }
      return match;
    }
    if (body.startsWith("#")) {
      const code = Number.parseInt(body.slice(1), 10);
      if (Number.isFinite(code) && code >= 0 && code <= 0x10ffff) {
        try {
          return String.fromCodePoint(code);
        } catch {
          return match;
        }
      }
      return match;
    }
    const named = NAMED_ENTITIES[body] ?? NAMED_ENTITIES[body.toLowerCase()];
    return named !== undefined ? named : match;
  });
}

// ---------------------------------------------------------------------------
// Lightweight HTML Parser
// ---------------------------------------------------------------------------

interface HtmlElement {
  kind: "element";
  tag: string;
  attrs: Record<string, string>;
  children: HtmlNode[];
}

interface HtmlText {
  kind: "text";
  value: string;
}

type HtmlNode = HtmlElement | HtmlText;

const VOID_TAGS = new Set([
  "area", "base", "br", "col", "embed", "hr", "img", "input",
  "link", "meta", "param", "source", "track", "wbr",
]);

const RAW_TEXT_TAGS = new Set([
  "script", "style", "noscript", "template", "iframe", "svg", "math",
]);

const RAW_TEXT_CLOSE_PATTERNS: Record<string, RegExp> = Object.fromEntries(
  Array.from(RAW_TEXT_TAGS, (tag) => [tag, new RegExp(`</${tag}\\s*>`, "gi")]),
);

const AUTO_CLOSE_SIBLINGS: Record<string, Set<string>> = {
  p: new Set([
    "address", "article", "aside", "blockquote", "details", "div", "dl",
    "fieldset", "figcaption", "figure", "footer", "form", "h1", "h2", "h3",
    "h4", "h5", "h6", "header", "hr", "main", "menu", "nav", "ol", "p",
    "pre", "section", "table", "ul",
  ]),
  li: new Set(["li"]),
  dt: new Set(["dt", "dd"]),
  dd: new Set(["dt", "dd"]),
  tr: new Set(["tr"]),
  td: new Set(["td", "th", "tr"]),
  th: new Set(["td", "th", "tr"]),
  thead: new Set(["tbody", "tfoot"]),
  tbody: new Set(["tbody", "tfoot"]),
};

function parseAttributes(raw: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  let i = 0;
  const len = raw.length;
  while (i < len) {
    while (i < len && /[\s/]/.test(raw[i])) i++;
    if (i >= len) break;
    const nameStart = i;
    while (i < len && !/[\s=/>]/.test(raw[i])) i++;
    const name = raw.slice(nameStart, i).toLowerCase();
    if (!name) {
      i++;
      continue;
    }
    while (i < len && /\s/.test(raw[i])) i++;
    if (i < len && raw[i] === "=") {
      i++;
      while (i < len && /\s/.test(raw[i])) i++;
      if (i < len && (raw[i] === '"' || raw[i] === "'")) {
        const quote = raw[i++];
        const valStart = i;
        while (i < len && raw[i] !== quote) i++;
        attrs[name] = decodeHtmlEntities(raw.slice(valStart, i));
        if (i < len && raw[i] === quote) i++;
      } else {
        const valStart = i;
        while (i < len && !/[\s>]/.test(raw[i])) i++;
        attrs[name] = decodeHtmlEntities(raw.slice(valStart, i));
      }
    } else {
      attrs[name] = "";
    }
  }
  return attrs;
}

function parseHtml(html: string): HtmlElement {
  const root: HtmlElement = { kind: "element", tag: "#document", attrs: {}, children: [] };
  const stack: HtmlElement[] = [root];
  const len = html.length;
  let i = 0;

  const pushText = (text: string): void => {
    if (!text) return;
    const parent = stack[stack.length - 1];
    parent.children.push({ kind: "text", value: decodeHtmlEntities(text) });
  };

  while (i < len) {
    const lt = html.indexOf("<", i);
    if (lt === -1) {
      pushText(html.slice(i));
      break;
    }
    if (lt > i) {
      pushText(html.slice(i, lt));
    }

    // Comment
    if (html.startsWith("<!--", lt)) {
      const end = html.indexOf("-->", lt + 4);
      i = end === -1 ? len : end + 3;
      continue;
    }

    // Doctype / processing instruction / CDATA
    if (html.startsWith("<!", lt) || html.startsWith("<?", lt)) {
      const end = html.indexOf(">", lt + 2);
      i = end === -1 ? len : end + 1;
      continue;
    }

    // Closing tag
    if (html[lt + 1] === "/") {
      const end = html.indexOf(">", lt + 2);
      if (end === -1) break;
      const closeTag = html.slice(lt + 2, end).trim().toLowerCase();
      // Pop up to matching tag if present in stack
      for (let s = stack.length - 1; s >= 1; s--) {
        if (stack[s].tag === closeTag) {
          stack.length = s;
          break;
        }
      }
      i = end + 1;
      continue;
    }

    // Opening tag: scan to matching '>' respecting quotes
    let pos = lt + 1;
    if (pos >= len || !/[a-zA-Z]/.test(html[pos])) {
      pushText("<");
      i = lt + 1;
      continue;
    }
    while (pos < len && /[a-zA-Z0-9:-]/.test(html[pos])) pos++;
    const tag = html.slice(lt + 1, pos).toLowerCase();

    let quote: string | null = null;
    let gt = -1;
    for (let k = pos; k < len; k++) {
      const ch = html[k];
      if (quote) {
        if (ch === quote) quote = null;
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === ">") {
        gt = k;
        break;
      }
    }
    if (gt === -1) {
      pushText(html.slice(lt));
      break;
    }

    const attrRaw = html.slice(pos, gt);
    const selfClosing = attrRaw.trimEnd().endsWith("/") || VOID_TAGS.has(tag);
    const attrs = parseAttributes(attrRaw);

    // Auto-close implicit siblings (e.g. <p>a<p>b, <li>1<li>2)
    while (stack.length > 1) {
      const top = stack[stack.length - 1];
      const closers = AUTO_CLOSE_SIBLINGS[top.tag];
      if (closers && closers.has(tag)) {
        stack.pop();
      } else {
        break;
      }
    }

    const elem: HtmlElement = { kind: "element", tag, attrs, children: [] };
    stack[stack.length - 1].children.push(elem);
    i = gt + 1;

    if (RAW_TEXT_TAGS.has(tag) && !selfClosing) {
      const closePattern = RAW_TEXT_CLOSE_PATTERNS[tag];
      closePattern.lastIndex = i;
      const match = closePattern.exec(html);
      if (match) {
        i = match.index + match[0].length;
      } else {
        i = len;
      }
      continue;
    }

    if (!selfClosing) {
      stack.push(elem);
    }
  }

  return root;
}

// ---------------------------------------------------------------------------
// Zero-Dependency CSS Selector Matcher for Parsed HtmlElement Trees
// ---------------------------------------------------------------------------

interface CssAttrMatcher {
  name: string;
  value?: string;
}

interface CssCompoundSelector {
  tag?: string; // lowercase tag name, or "*" for universal
  id?: string;
  classes: string[];
  attrs: CssAttrMatcher[];
}

interface CssComplexPart {
  compound: CssCompoundSelector;
  combinatorToPrev: " " | ">" | null;
}

type CssComplexSelector = CssComplexPart[];

function unsupportedSelectorError(selector: string, reason: string): Error {
  return new Error(
    `Unsupported CSS selector ${JSON.stringify(selector)} in direct-URL mode (${reason}). ` +
      `Use active-tab mode (--tab <tabId>) for full browser CSS selector support.`,
  );
}

function parseCssSelectorList(selector: string): CssComplexSelector[] {
  const trimmed = selector.trim();
  if (!trimmed) {
    throw unsupportedSelectorError(selector, "selector cannot be empty");
  }

  let i = 0;
  const len = trimmed.length;
  const list: CssComplexSelector[] = [];

  const skipWs = (): boolean => {
    const start = i;
    while (i < len && /\s/.test(trimmed[i])) i++;
    return i > start;
  };

  const readIdent = (allowColon = false): string => {
    const start = i;
    const re = allowColon ? /[a-zA-Z0-9_:-]/ : /[a-zA-Z0-9_-]/;
    while (i < len && re.test(trimmed[i])) i++;
    return trimmed.slice(start, i);
  };

  const parseCompound = (): CssCompoundSelector => {
    const compound: CssCompoundSelector = { classes: [], attrs: [] };
    let matchedAny = false;

    if (i < len && trimmed[i] === "*") {
      compound.tag = "*";
      i++;
      matchedAny = true;
    } else if (i < len && /[a-zA-Z]/.test(trimmed[i])) {
      compound.tag = readIdent(false).toLowerCase();
      matchedAny = true;
    }

    while (i < len) {
      const ch = trimmed[i];
      if (ch === "#") {
        i++;
        const id = readIdent(false);
        if (!id) throw unsupportedSelectorError(selector, "empty #id selector");
        if (compound.id !== undefined && compound.id !== id) {
          // Multiple distinct IDs on one element can never match, but still parse cleanly.
          compound.attrs.push({ name: "id", value: id });
        } else {
          compound.id = id;
        }
        matchedAny = true;
        continue;
      }
      if (ch === ".") {
        i++;
        const cls = readIdent(false);
        if (!cls) throw unsupportedSelectorError(selector, "empty .class selector");
        compound.classes.push(cls);
        matchedAny = true;
        continue;
      }
      if (ch === "[") {
        i++;
        skipWs();
        const attrName = readIdent(true).toLowerCase();
        if (!attrName) {
          throw unsupportedSelectorError(selector, "missing attribute name in [...]");
        }
        skipWs();
        if (i < len && trimmed[i] === "]") {
          i++;
          compound.attrs.push({ name: attrName });
          matchedAny = true;
          continue;
        }
        if (i < len && trimmed[i] === "=") {
          i++;
          skipWs();
          let value = "";
          if (i < len && (trimmed[i] === '"' || trimmed[i] === "'")) {
            const quote = trimmed[i++];
            const valStart = i;
            while (i < len && trimmed[i] !== quote) {
              if (trimmed[i] === "\\" && i + 1 < len) {
                i += 2;
              } else {
                i++;
              }
            }
            if (i >= len || trimmed[i] !== quote) {
              throw unsupportedSelectorError(selector, "unterminated quoted attribute value");
            }
            value = trimmed.slice(valStart, i).replace(/\\(.)/g, "$1");
            i++;
          } else {
            const valStart = i;
            while (i < len && !/[\s\]]/.test(trimmed[i])) i++;
            value = trimmed.slice(valStart, i);
            if (!value) {
              throw unsupportedSelectorError(selector, "missing attribute value after '='");
            }
          }
          skipWs();
          if (i >= len || trimmed[i] !== "]") {
            throw unsupportedSelectorError(selector, "expected ']' to close attribute selector");
          }
          i++;
          compound.attrs.push({ name: attrName, value });
          matchedAny = true;
          continue;
        }
        throw unsupportedSelectorError(
          selector,
          `unsupported attribute operator near "${trimmed.slice(i, i + 4)}"`,
        );
      }
      if (ch === ":") {
        throw unsupportedSelectorError(selector, "pseudo-classes and pseudo-elements are not supported");
      }
      if (ch === "+" || ch === "~") {
        throw unsupportedSelectorError(selector, `sibling combinator "${ch}" is not supported`);
      }
      if (ch === "," || ch === ">" || /\s/.test(ch)) {
        break;
      }
      throw unsupportedSelectorError(selector, `unexpected token "${ch}"`);
    }

    if (!matchedAny) {
      throw unsupportedSelectorError(selector, `expected selector near "${trimmed.slice(i, i + 10)}"`);
    }
    return compound;
  };

  while (i < len) {
    skipWs();
    const complex: CssComplexSelector = [];
    complex.push({ compound: parseCompound(), combinatorToPrev: null });

    while (i < len) {
      const hadWs = skipWs();
      if (i >= len) break;
      const ch = trimmed[i];
      if (ch === ",") {
        i++;
        skipWs();
        if (i >= len) {
          throw unsupportedSelectorError(selector, "trailing comma in selector list");
        }
        break;
      }
      if (ch === ">") {
        i++;
        skipWs();
        complex.push({ compound: parseCompound(), combinatorToPrev: ">" });
        continue;
      }
      if (ch === "+" || ch === "~") {
        throw unsupportedSelectorError(selector, `sibling combinator "${ch}" is not supported`);
      }
      if (hadWs) {
        complex.push({ compound: parseCompound(), combinatorToPrev: " " });
        continue;
      }
      throw unsupportedSelectorError(selector, `unexpected token "${ch}"`);
    }

    list.push(complex);
  }

  return list;
}

function matchesCompoundSelector(el: HtmlElement, compound: CssCompoundSelector): boolean {
  if (compound.tag && compound.tag !== "*" && el.tag !== compound.tag) {
    return false;
  }
  if (compound.id !== undefined && el.attrs.id !== compound.id) {
    return false;
  }
  if (compound.classes.length > 0) {
    const classList = (el.attrs.class ?? "").split(/\s+/).filter(Boolean);
    for (const cls of compound.classes) {
      if (!classList.includes(cls)) return false;
    }
  }
  for (const attr of compound.attrs) {
    if (!Object.hasOwn(el.attrs, attr.name)) return false;
    if (attr.value !== undefined && el.attrs[attr.name] !== attr.value) {
      return false;
    }
  }
  return true;
}

function matchesComplexSelector(
  el: HtmlElement,
  ancestors: readonly HtmlElement[],
  complex: CssComplexSelector,
): boolean {
  const lastIdx = complex.length - 1;
  if (!matchesCompoundSelector(el, complex[lastIdx].compound)) {
    return false;
  }
  if (lastIdx === 0) return true;

  const matchPart = (partIdx: number, ancestorIdx: number): boolean => {
    const combinator = complex[partIdx + 1].combinatorToPrev;
    if (combinator === ">") {
      if (ancestorIdx < 0) return false;
      if (!matchesCompoundSelector(ancestors[ancestorIdx], complex[partIdx].compound)) {
        return false;
      }
      return partIdx === 0 || matchPart(partIdx - 1, ancestorIdx - 1);
    }
    // Descendant combinator (" ")
    for (let j = ancestorIdx; j >= 0; j--) {
      if (matchesCompoundSelector(ancestors[j], complex[partIdx].compound)) {
        if (partIdx === 0 || matchPart(partIdx - 1, j - 1)) {
          return true;
        }
      }
    }
    return false;
  };

  return matchPart(lastIdx - 1, ancestors.length - 1);
}

function querySelectorFirst(root: HtmlElement, selector: string): HtmlElement | undefined {
  const selectorList = parseCssSelectorList(selector);
  const ancestors: HtmlElement[] = [];

  const visit = (node: HtmlElement): HtmlElement | undefined => {
    for (const child of node.children) {
      if (child.kind !== "element") continue;
      for (const complex of selectorList) {
        if (matchesComplexSelector(child, ancestors, complex)) {
          return child;
        }
      }
      ancestors.push(child);
      const found = visit(child);
      ancestors.pop();
      if (found) return found;
    }
    return undefined;
  };

  return visit(root);
}

// ---------------------------------------------------------------------------
// Readability / Boilerplate Stripping
// ---------------------------------------------------------------------------

const ALWAYS_STRIP_TAGS = new Set([
  "script", "style", "noscript", "template", "iframe", "svg", "math",
  "canvas", "object", "embed", "audio", "video", "head", "meta", "link",
  "title", "base",
]);

const CHROME_TAGS = new Set([
  "nav", "header", "footer", "aside", "menu", "dialog", "form",
]);

const CHROME_ROLES = new Set([
  "navigation", "banner", "contentinfo", "complementary", "search",
  "dialog", "alertdialog", "menu", "menubar", "toolbar",
]);

const CHROME_CLASS_OR_ID_PATTERN =
  /(?:^|[\s_-])(?:nav|navbar|sidebar|side-bar|breadcrumb|breadcrumbs|cookie|cookies|consent|footer|site-header|site-footer|toc-sidebar|advertisement|ad-banner|social-share|share-buttons|comments|comment-list|promo|newsletter)(?:$|[\s_-])/i;

function isHiddenElement(el: HtmlElement): boolean {
  if (Object.hasOwn(el.attrs, "hidden")) return true;
  if (el.attrs["aria-hidden"]?.toLowerCase() === "true") return true;
  const style = el.attrs.style ?? "";
  if (/(?:^|;)\s*display\s*:\s*none\b/i.test(style)) return true;
  if (/(?:^|;)\s*visibility\s*:\s*hidden\b/i.test(style)) return true;
  return false;
}

const CONTENT_CONTAINER_TAGS = new Set(["article", "main", "section"]);

function hasChromeClassOrId(el: HtmlElement): boolean {
  const id = el.attrs.id ?? "";
  const cls = el.attrs.class ?? "";
  if (
    (id && CHROME_CLASS_OR_ID_PATTERN.test(id)) ||
    (cls && CHROME_CLASS_OR_ID_PATTERN.test(cls))
  ) {
    // Avoid stripping containers that explicitly declare main/article content
    const combined = `${id} ${cls}`;
    if (!/(?:^|[\s_-])(?:main|article|content|post|doc-body|markdown)(?:$|[\s_-])/i.test(combined)) {
      return true;
    }
  }
  return false;
}

function isChromeElement(el: HtmlElement, insideContent = false): boolean {
  const role = el.attrs.role?.toLowerCase();
  if (role && CHROME_ROLES.has(role)) return true;
  if (el.tag === "header" && insideContent) {
    return hasChromeClassOrId(el);
  }
  if (CHROME_TAGS.has(el.tag)) return true;
  if (el.tag === "div" || el.tag === "section" || el.tag === "ul" || el.tag === "ol") {
    return hasChromeClassOrId(el);
  }
  return false;
}

function findFirstByTag(node: HtmlElement, tag: string): HtmlElement | undefined {
  for (const child of node.children) {
    if (child.kind === "element") {
      if (child.tag === tag) return child;
      const found = findFirstByTag(child, tag);
      if (found) return found;
    }
  }
  return undefined;
}

function findFirstByPredicate(
  node: HtmlElement,
  predicate: (el: HtmlElement) => boolean,
): HtmlElement | undefined {
  for (const child of node.children) {
    if (child.kind === "element") {
      if (predicate(child)) return child;
      const found = findFirstByPredicate(child, predicate);
      if (found) return found;
    }
  }
  return undefined;
}

function collectTextLength(node: HtmlNode, insideLink = false): { total: number; link: number } {
  if (node.kind === "text") {
    const len = node.value.replace(/\s+/g, " ").trim().length;
    return { total: len, link: insideLink ? len : 0 };
  }
  if (ALWAYS_STRIP_TAGS.has(node.tag) || isHiddenElement(node)) {
    return { total: 0, link: 0 };
  }
  let total = 0;
  let link = 0;
  const nextInsideLink = insideLink || node.tag === "a";
  for (const child of node.children) {
    const sub = collectTextLength(child, nextInsideLink);
    total += sub.total;
    link += sub.link;
  }
  return { total, link };
}

function extractPlainText(node: HtmlNode): string {
  if (node.kind === "text") return node.value;
  if (ALWAYS_STRIP_TAGS.has(node.tag)) return "";
  return node.children.map(extractPlainText).join("");
}

function findBestContentNode(root: HtmlElement): HtmlElement {
  const body = findFirstByTag(root, "body") ?? root;

  const article = findFirstByTag(body, "article");
  if (article && collectTextLength(article).total >= 40) {
    return article;
  }

  const main = findFirstByTag(body, "main");
  if (main && collectTextLength(main).total >= 40) {
    return main;
  }

  const roleMain = findFirstByPredicate(body, (el) => el.attrs.role?.toLowerCase() === "main");
  if (roleMain && collectTextLength(roleMain).total >= 40) {
    return roleMain;
  }

  // Score div/section candidates in a single bottom-up pass (O(N) total time),
  // preserving exact chrome-subtree text inclusion, link counting, and pre-order tie-breaking.
  let bestNode: HtmlElement | undefined;
  let bestScore = 0;
  let bestOrder = Number.POSITIVE_INFINITY;
  let nextOrder = 0;

  const visit = (node: HtmlNode, allowCandidates: boolean): { total: number; link: number } => {
    if (node.kind === "text") {
      const len = node.value.replace(/\s+/g, " ").trim().length;
      return { total: len, link: 0 };
    }
    if (ALWAYS_STRIP_TAGS.has(node.tag) || isHiddenElement(node)) {
      return { total: 0, link: 0 };
    }

    const order = nextOrder++;
    const canScore = allowCandidates && !isChromeElement(node);
    const isCandidateTag = canScore && (node.tag === "div" || node.tag === "section");

    let total = 0;
    let link = 0;
    let pCount = 0;
    let headingCount = 0;

    for (const child of node.children) {
      if (isCandidateTag && child.kind === "element") {
        if (child.tag === "p" || child.tag === "pre" || child.tag === "table") pCount++;
        if (/^h[1-6]$/.test(child.tag)) headingCount++;
      }
      const sub = visit(child, canScore);
      total += sub.total;
      link += sub.link;
    }

    if (isCandidateTag && (pCount > 0 || headingCount > 0)) {
      const linkDensity = total > 0 ? link / total : 1;
      const score = (total - link * 0.5) * (1 - linkDensity * 0.5) + pCount * 30 + headingCount * 20;
      if (
        total >= 80 &&
        (score > bestScore || (bestNode !== undefined && score === bestScore && order < bestOrder))
      ) {
        bestScore = score;
        bestOrder = order;
        bestNode = node;
      }
    }

    return node.tag === "a" ? { total, link: total } : { total, link };
  };

  visit(body, true);
  return bestNode ?? body;
}

function pruneNode(
  el: HtmlElement,
  stripChrome: boolean,
  insideContent = false,
): HtmlElement {
  const childInsideContent = insideContent || CONTENT_CONTAINER_TAGS.has(el.tag);
  const children: HtmlNode[] = [];
  for (const child of el.children) {
    if (child.kind === "text") {
      children.push(child);
      continue;
    }
    if (ALWAYS_STRIP_TAGS.has(child.tag) || isHiddenElement(child)) {
      continue;
    }
    if (stripChrome && isChromeElement(child, childInsideContent)) {
      continue;
    }
    children.push(pruneNode(child, stripChrome, childInsideContent));
  }
  return { kind: "element", tag: el.tag, attrs: el.attrs, children };
}

// ---------------------------------------------------------------------------
// HTML-to-Markdown Conversion
// ---------------------------------------------------------------------------

export interface HtmlToMarkdownOptions {
  /** Base URL used to resolve relative links and images. */
  baseUrl?: string;
  /** When true, convert the provided fragment without dropping chrome/main selection. */
  scoped?: boolean;
  /** Optional CSS selector to scope extraction to the first matching element. */
  selector?: string;
  /** Optional fallback title if `<title>` is absent. */
  title?: string;
}

function resolveUrlSafe(rawHref: string | undefined, baseUrl?: string): string | undefined {
  if (!rawHref) return undefined;
  const trimmed = rawHref.trim();
  if (!trimmed) return undefined;
  if (/^(?:javascript|vbscript|data):/i.test(trimmed)) return undefined;
  if (trimmed.startsWith("#")) return trimmed;
  if (!baseUrl) return trimmed;
  try {
    return new URL(trimmed, baseUrl).toString();
  } catch {
    return trimmed;
  }
}

function collapseInlineWhitespace(text: string): string {
  return text.replace(/[\t\r\n ]+/g, " ");
}

function extractRawCodeText(node: HtmlNode): string {
  if (node.kind === "text") return node.value;
  if (node.tag === "br") return "\n";
  return node.children.map(extractRawCodeText).join("");
}

function detectCodeLanguage(el: HtmlElement): string {
  const candidates: string[] = [];
  if (el.attrs.class) candidates.push(el.attrs.class);
  if (el.attrs["data-language"]) return el.attrs["data-language"].trim();
  for (const child of el.children) {
    if (child.kind === "element" && child.tag === "code") {
      if (child.attrs.class) candidates.push(child.attrs.class);
      if (child.attrs["data-language"]) return child.attrs["data-language"].trim();
    }
  }
  for (const cls of candidates) {
    const match = cls.match(/(?:^|\s)(?:language|lang)-([a-zA-Z0-9_+#.-]+)/i);
    if (match) return match[1].toLowerCase();
  }
  return "";
}

function escapeInlineCode(code: string): string {
  const trimmed = code.replace(/\r?\n/g, " ");
  if (!trimmed.includes("`")) return `\`${trimmed}\``;
  const longestRun = Math.max(
    ...Array.from(trimmed.matchAll(/`+/g), (m) => m[0].length),
  );
  const fence = "`".repeat(longestRun + 1);
  const needsPad = trimmed.startsWith("`") || trimmed.endsWith("`");
  return needsPad ? `${fence} ${trimmed} ${fence}` : `${fence}${trimmed}${fence}`;
}

interface RenderContext {
  baseUrl?: string;
  listDepth: number;
}

function renderInlineChildren(nodes: HtmlNode[], ctx: RenderContext): string {
  const parts: string[] = [];
  for (const node of nodes) {
    parts.push(renderNode(node, ctx));
  }
  return parts.join("");
}

function renderTable(table: HtmlElement, ctx: RenderContext): string {
  const rows: Array<{ cells: string[]; isHeader: boolean }> = [];

  const collectRows = (el: HtmlElement, inHead: boolean): void => {
    for (const child of el.children) {
      if (child.kind !== "element") continue;
      if (child.tag === "thead") {
        collectRows(child, true);
      } else if (child.tag === "tbody" || child.tag === "tfoot") {
        collectRows(child, false);
      } else if (child.tag === "tr") {
        const cells: string[] = [];
        let allTh = true;
        for (const cell of child.children) {
          if (cell.kind === "element" && (cell.tag === "th" || cell.tag === "td")) {
            if (cell.tag !== "th") allTh = false;
            const text = collapseInlineWhitespace(renderInlineChildren(cell.children, ctx))
              .trim()
              .replace(/\|/g, "\\|");
            cells.push(text);
          }
        }
        if (cells.length > 0) {
          rows.push({ cells, isHeader: inHead || allTh });
        }
      }
    }
  };

  collectRows(table, false);
  if (rows.length === 0) return "";

  const colCount = Math.max(...rows.map((r) => r.cells.length));
  const padRow = (cells: string[]): string => {
    const padded = Array.from({ length: colCount }, (_, idx) => cells[idx] ?? "");
    return `| ${padded.join(" | ")} |`;
  };

  const lines: string[] = [];
  const header = rows[0];
  lines.push(padRow(header.cells));
  lines.push(`| ${Array.from({ length: colCount }, () => "---").join(" | ")} |`);
  for (let r = 1; r < rows.length; r++) {
    lines.push(padRow(rows[r].cells));
  }
  return `\n\n${lines.join("\n")}\n\n`;
}

function renderList(el: HtmlElement, ordered: boolean, ctx: RenderContext): string {
  const indent = "  ".repeat(ctx.listDepth);
  const startAttr = ordered ? Number.parseInt(el.attrs.start ?? "1", 10) : 1;
  let index = Number.isFinite(startAttr) ? startAttr : 1;
  const items: string[] = [];

  for (const child of el.children) {
    if (child.kind !== "element" || child.tag !== "li") continue;
    const marker = ordered ? `${index++}. ` : "- ";
    const nestedCtx: RenderContext = { ...ctx, listDepth: ctx.listDepth + 1 };

    // Separate nested lists from inline/block content
    const inlineParts: string[] = [];
    const subLists: string[] = [];
    for (const liChild of child.children) {
      if (liChild.kind === "element" && (liChild.tag === "ul" || liChild.tag === "ol")) {
        const sub = renderList(liChild, liChild.tag === "ol", nestedCtx).trimEnd();
        if (sub) subLists.push(sub.replace(/^\n+/, ""));
      } else {
        inlineParts.push(renderNode(liChild, nestedCtx));
      }
    }

    const body = inlineParts
      .join("")
      .replace(/\n{2,}/g, "\n")
      .trim()
      .split("\n")
      .map((line, lineIdx) => (lineIdx === 0 ? line.trim() : `${indent}  ${line.trim()}`))
      .join("\n");

    let itemLine = `${indent}${marker}${body}`;
    if (subLists.length > 0) {
      itemLine += `\n${subLists.join("\n")}`;
    }
    if (body || subLists.length > 0) {
      items.push(itemLine);
    }
  }

  if (items.length === 0) return "";
  return ctx.listDepth === 0 ? `\n\n${items.join("\n")}\n\n` : `\n${items.join("\n")}`;
}

function renderNode(node: HtmlNode, ctx: RenderContext): string {
  if (node.kind === "text") {
    return collapseInlineWhitespace(node.value);
  }

  const tag = node.tag;

  // Headings
  if (/^h[1-6]$/.test(tag)) {
    const level = Number.parseInt(tag[1], 10);
    const text = collapseInlineWhitespace(renderInlineChildren(node.children, ctx)).trim();
    if (!text) return "";
    return `\n\n${"#".repeat(level)} ${text}\n\n`;
  }

  switch (tag) {
    case "br":
      return "\n";
    case "hr":
      return "\n\n---\n\n";
    case "p": {
      const text = renderInlineChildren(node.children, ctx)
        .replace(/[ \t]+\n/g, "\n")
        .replace(/\n[ \t]+/g, "\n")
        .trim();
      return text ? `\n\n${text}\n\n` : "";
    }
    case "strong":
    case "b": {
      const text = renderInlineChildren(node.children, ctx).trim();
      return text ? `**${text}**` : "";
    }
    case "em":
    case "i": {
      const text = renderInlineChildren(node.children, ctx).trim();
      return text ? `*${text}*` : "";
    }
    case "del":
    case "s":
    case "strike": {
      const text = renderInlineChildren(node.children, ctx).trim();
      return text ? `~~${text}~~` : "";
    }
    case "code": {
      const raw = extractRawCodeText(node);
      if (!raw.trim()) return "";
      return escapeInlineCode(raw.trim());
    }
    case "pre": {
      const lang = detectCodeLanguage(node);
      const raw = extractRawCodeText(node).replace(/^\r?\n/, "").replace(/\r?\n$/, "");
      if (!raw.trim()) return "";
      const longestFence = Math.max(
        2,
        ...Array.from(raw.matchAll(/`+/g), (m) => m[0].length),
      );
      const fence = "`".repeat(longestFence + 1);
      return `\n\n${fence}${lang}\n${raw}\n${fence}\n\n`;
    }
    case "blockquote": {
      const inner = renderInlineChildren(node.children, ctx).trim();
      if (!inner) return "";
      const quoted = inner
        .split("\n")
        .map((line) => (line.trim() ? `> ${line}` : ">"))
        .join("\n");
      return `\n\n${quoted}\n\n`;
    }
    case "a": {
      const text = collapseInlineWhitespace(renderInlineChildren(node.children, ctx)).trim();
      const href = resolveUrlSafe(node.attrs.href, ctx.baseUrl);
      if (!text) return "";
      if (!href) return text;
      return `[${text}](${href})`;
    }
    case "img": {
      const src = resolveUrlSafe(node.attrs.src, ctx.baseUrl);
      if (!src) return "";
      const alt = collapseInlineWhitespace(node.attrs.alt ?? "").trim();
      return `![${alt}](${src})`;
    }
    case "ul":
      return renderList(node, false, ctx);
    case "ol":
      return renderList(node, true, ctx);
    case "dl": {
      const lines: string[] = [];
      for (const child of node.children) {
        if (child.kind !== "element") continue;
        if (child.tag === "dt") {
          const term = collapseInlineWhitespace(renderInlineChildren(child.children, ctx)).trim();
          if (term) lines.push(`**${term}**`);
        } else if (child.tag === "dd") {
          const def = collapseInlineWhitespace(renderInlineChildren(child.children, ctx)).trim();
          if (def) lines.push(`: ${def}`);
        }
      }
      return lines.length > 0 ? `\n\n${lines.join("\n")}\n\n` : "";
    }
    case "table":
      return renderTable(node, ctx);
    case "figure":
    case "figcaption":
    case "section":
    case "article":
    case "main":
    case "div":
    case "details":
    case "summary": {
      const inner = renderInlineChildren(node.children, ctx).trim();
      return inner ? `\n\n${inner}\n\n` : "";
    }
    default:
      return renderInlineChildren(node.children, ctx);
  }
}

export function normalizeMarkdown(markdown: string): string {
  return markdown
    .replace(/\r\n/g, "\n")
    .replace(/[ \t]+$/gm, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export interface ReadableExtractionResult {
  markdown: string;
  title?: string;
}

/**
 * Extract readable content from an HTML document (or scoped HTML fragment)
 * and convert it to clean Markdown.
 */
export function extractReadableMarkdown(
  html: string,
  options: HtmlToMarkdownOptions = {},
): ReadableExtractionResult {
  const doc = parseHtml(html);

  const titleEl = findFirstByTag(doc, "title");
  const parsedTitle = titleEl
    ? collapseInlineWhitespace(titleEl.children.map(extractPlainText).join("")).trim()
    : "";
  const title = parsedTitle || options.title || undefined;

  let targetNode: HtmlElement;
  let stripChrome: boolean;
  if (options.selector !== undefined && options.selector.trim() !== "") {
    const matched = querySelectorFirst(doc, options.selector);
    if (!matched) {
      throw new Error(`Selector not found: ${options.selector}`);
    }
    targetNode = matched;
    stripChrome = false;
  } else {
    targetNode = options.scoped ? doc : findBestContentNode(doc);
    stripChrome = !options.scoped;
  }

  const cleaned = pruneNode(
    targetNode,
    stripChrome,
    CONTENT_CONTAINER_TAGS.has(targetNode.tag),
  );

  const rawMarkdown = renderNode(cleaned, {
    baseUrl: options.baseUrl,
    listDepth: 0,
  });

  return {
    markdown: normalizeMarkdown(rawMarkdown),
    title,
  };
}

/**
 * Convenience wrapper returning only the Markdown string from HTML.
 */
export function htmlToMarkdown(html: string, options: HtmlToMarkdownOptions = {}): string {
  return extractReadableMarkdown(html, options).markdown;
}

// ---------------------------------------------------------------------------
// Outline & Section Filtering
// ---------------------------------------------------------------------------

interface MarkdownSection {
  level: number; // 0 for preamble before first heading
  heading: string;
  headingLine: string;
  bodyLines: string[];
}

function splitMarkdownSections(markdown: string): MarkdownSection[] {
  const lines = markdown.replace(/\r\n/g, "\n").split("\n");
  const sections: MarkdownSection[] = [];
  let current: MarkdownSection = { level: 0, heading: "", headingLine: "", bodyLines: [] };
  let inFence = false;
  let fenceChar = "";
  let fenceLen = 0;

  for (const line of lines) {
    const fenceMatch = line.match(/^\s*(`{3,}|~{3,})/);
    if (fenceMatch) {
      const marker = fenceMatch[1];
      if (!inFence) {
        inFence = true;
        fenceChar = marker[0];
        fenceLen = marker.length;
      } else if (marker[0] === fenceChar && marker.length >= fenceLen) {
        inFence = false;
      }
      current.bodyLines.push(line);
      continue;
    }

    if (!inFence) {
      const headingMatch = line.match(/^(#{1,6})\s+(.+?)\s*#*$/);
      if (headingMatch) {
        if (current.level > 0 || current.bodyLines.some((l) => l.trim().length > 0)) {
          sections.push(current);
        }
        current = {
          level: headingMatch[1].length,
          heading: headingMatch[2].trim(),
          headingLine: line,
          bodyLines: [],
        };
        continue;
      }
    }

    current.bodyLines.push(line);
  }

  if (current.level > 0 || current.bodyLines.some((l) => l.trim().length > 0)) {
    sections.push(current);
  }

  return sections;
}

/** Extract ATX heading tree from Markdown (ignoring headings inside fenced code blocks). */
export function extractMarkdownOutline(markdown: string): ReadOutlineItem[] {
  return splitMarkdownSections(markdown)
    .filter((s) => s.level > 0)
    .map((s) => ({ level: s.level, text: s.heading }));
}

/** Render an outline heading tree as indented Markdown headings. */
export function formatOutline(outline: readonly ReadOutlineItem[]): string {
  if (outline.length === 0) return "";
  const minLevel = Math.min(...outline.map((h) => h.level));
  return outline
    .map((h) => `${"  ".repeat(Math.max(0, h.level - minLevel))}${"#".repeat(h.level)} ${h.text}`)
    .join("\n");
}

function buildSectionMatcher(pattern: string): (text: string) => boolean {
  validateSafeRegexPattern(pattern, "Filter pattern");
  if (isLiteralRegexPattern(pattern)) {
    const lower = pattern.toLowerCase();
    return (text: string) => text.toLowerCase().includes(lower);
  }
  try {
    const re = new RegExp(pattern, "i");
    return (text: string) => re.test(text);
  } catch {
    const lower = pattern.toLowerCase();
    return (text: string) => text.toLowerCase().includes(lower);
  }
}

/**
 * Keep only Markdown sections whose heading or content matches `pattern`,
 * including nested sub-sections under a matched parent heading.
 */
export function filterMarkdownSections(markdown: string, pattern: string): string {
  if (!pattern) return markdown;
  const sections = splitMarkdownSections(markdown);
  const matches = buildSectionMatcher(pattern);
  const kept: MarkdownSection[] = [];
  let includeUntilLevel = 0;

  for (const section of sections) {
    if (includeUntilLevel > 0 && section.level > includeUntilLevel) {
      kept.push(section);
      continue;
    }
    includeUntilLevel = 0;

    const fullText = [section.heading, ...section.bodyLines].join("\n");
    if (matches(fullText)) {
      kept.push(section);
      if (section.level > 0 && matches(section.heading)) {
        includeUntilLevel = section.level;
      }
    }
  }

  return normalizeMarkdown(
    kept
      .map((s) =>
        s.level > 0
          ? [s.headingLine, ...s.bodyLines].join("\n")
          : s.bodyLines.join("\n"),
      )
      .join("\n\n"),
  );
}

export interface PostProcessReadOptions {
  filter?: string;
  outline?: boolean;
  raw?: boolean;
}

export interface PostProcessReadResult {
  content: string;
  outline?: ReadOutlineItem[];
}

/** Apply `--filter` and `--outline` transformations to Markdown content (unless `--raw`). */
export function postProcessReadContent(
  content: string,
  options: PostProcessReadOptions = {},
): PostProcessReadResult {
  if (options.raw) {
    return { content };
  }

  let processed = content;
  if (options.filter) {
    processed = filterMarkdownSections(processed, options.filter);
  }

  const headings = extractMarkdownOutline(processed);
  if (options.outline) {
    return {
      content: formatOutline(headings),
      outline: headings,
    };
  }

  return {
    content: processed,
    ...(headings.length > 0 ? { outline: headings } : {}),
  };
}

// ---------------------------------------------------------------------------
// Direct URL Mode: Negotiation, .md Fallback, llms.txt Discovery & Safety Caps
// ---------------------------------------------------------------------------

export interface FetchReadableUrlOptions {
  llms?: "index" | "full";
  requireMd?: boolean;
  raw?: boolean;
  filter?: string;
  outline?: boolean;
  selector?: string;
  timeoutMs?: number;
  maxRedirects?: number;
  maxBytes?: number;
  /**
   * Called BEFORE fetching the initial URL and BEFORE every HTTP redirect hop
   * (before reading any response body). Should throw if the URL is blocked.
   */
  assertUrlAllowed?: (url: string) => void | Promise<void>;
  /** Custom fetch implementation for unit tests (defaults to globalThis.fetch). */
  fetchImpl?: typeof fetch;
}

export interface FetchReadableUrlResult {
  content: string;
  url: string;
  source: ReadContentSource;
  title?: string;
  outline?: ReadOutlineItem[];
  contentType?: string;
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

export function normalizeDirectReadUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    throw new Error("Missing URL for direct read");
  }
  const hasScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed);
  const candidate = hasScheme ? trimmed : `https://${trimmed}`;
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    throw new Error(`Invalid URL: ${JSON.stringify(rawUrl)}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(
      `Direct URL read only supports http:// and https:// URLs (got "${parsed.protocol}")`,
    );
  }
  return parsed.toString();
}

/**
 * Build nearest-ancestor candidate URLs for `llms.txt` or `llms-full.txt`,
 * walking from the most specific directory up to the origin root.
 */
export function buildLlmsCandidateUrls(
  rawUrl: string,
  mode: "index" | "full",
): string[] {
  const filename = mode === "full" ? "llms-full.txt" : "llms.txt";
  const parsed = new URL(rawUrl);
  const origin = parsed.origin;
  const pathname = parsed.pathname || "/";
  const segments = pathname.split("/").filter((s) => s.length > 0);

  const candidates: string[] = [];
  const seen = new Set<string>();
  const add = (dirSegments: string[]): void => {
    const prefix = dirSegments.length > 0 ? `/${dirSegments.join("/")}` : "";
    const candidate = `${origin}${prefix}/${filename}`;
    if (!seen.has(candidate)) {
      seen.add(candidate);
      candidates.push(candidate);
    }
  };

  // If the last segment looks like a file with an extension (e.g. intro.html),
  // start from its parent directory; otherwise try the segment itself as a directory first.
  const last = segments[segments.length - 1];
  const lastIsFile = Boolean(last && /\.[a-zA-Z0-9]{1,8}$/.test(last) && !pathname.endsWith("/"));
  const startLen = lastIsFile ? segments.length - 1 : segments.length;

  for (let len = startLen; len >= 0; len--) {
    add(segments.slice(0, len));
  }

  return candidates;
}

/** Build a `.md` suffix fallback URL for a given HTTP(S) URL, or undefined if already `.md`. */
export function buildMarkdownFallbackUrl(rawUrl: string): string | undefined {
  const parsed = new URL(rawUrl);
  const pathname = parsed.pathname || "/";
  if (/\.(?:md|markdown|mdx)$/i.test(pathname)) {
    return undefined;
  }

  let mdPath: string;
  if (pathname === "/" || pathname.endsWith("/")) {
    mdPath = `${pathname}index.md`;
  } else if (/\.html?$/i.test(pathname)) {
    mdPath = pathname.replace(/\.html?$/i, ".md");
  } else {
    mdPath = `${pathname}.md`;
  }

  return `${parsed.origin}${mdPath}`;
}

function isMarkdownContentType(contentType: string): boolean {
  const mime = contentType.split(";")[0]?.trim().toLowerCase() ?? "";
  return mime === "text/markdown" || mime === "text/x-markdown" || mime === "application/markdown";
}

function isHtmlContentType(contentType: string): boolean {
  const mime = contentType.split(";")[0]?.trim().toLowerCase() ?? "";
  return mime === "text/html" || mime === "application/xhtml+xml";
}

function isPlainTextContentType(contentType: string): boolean {
  const mime = contentType.split(";")[0]?.trim().toLowerCase() ?? "";
  return mime === "text/plain";
}

function looksLikeHtmlDocument(text: string): boolean {
  const sample = text.trimStart().slice(0, 256).toLowerCase();
  return (
    sample.startsWith("<!doctype html") ||
    sample.startsWith("<html") ||
    sample.startsWith("<head") ||
    sample.startsWith("<body")
  );
}

interface SafeFetchResponse {
  ok: boolean;
  status: number;
  statusText: string;
  url: string;
  contentType: string;
  body: string;
}

async function readResponseWithByteCap(
  response: globalThis.Response,
  maxBytes: number,
): Promise<string> {
  const contentLengthHeader = response.headers.get("content-length");
  if (contentLengthHeader) {
    const declared = Number.parseInt(contentLengthHeader, 10);
    if (Number.isFinite(declared) && declared > maxBytes) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error(`Response exceeded maximum size of ${maxBytes} bytes`);
    }
  }

  if (!response.body) {
    return "";
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        totalBytes += value.byteLength;
        if (totalBytes > maxBytes) {
          await reader.cancel().catch(() => undefined);
          throw new Error(`Response exceeded maximum size of ${maxBytes} bytes`);
        }
        chunks.push(value);
      }
    }
  } finally {
    reader.releaseLock();
  }

  const combined = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder("utf-8", { fatal: false }).decode(combined);
}

interface SafeFetchHeaderMeta {
  ok: boolean;
  status: number;
  statusText: string;
  url: string;
  contentType: string;
}

const LLMS_PROBE_CONCURRENCY = 4;

async function safeFetchText(
  initialUrl: string,
  accept: string,
  options: {
    maxRedirects: number;
    maxBytes: number;
    timeoutMs: number;
    assertUrlAllowed?: (url: string) => void | Promise<void>;
    fetchImpl: typeof fetch;
    signal?: AbortSignal;
    shouldReadBody?: (meta: SafeFetchHeaderMeta) => boolean;
  },
): Promise<SafeFetchResponse> {
  const controller = new AbortController();
  const onExternalAbort = (): void => {
    controller.abort(options.signal?.reason ?? new Error("Read request aborted"));
  };
  if (options.signal) {
    if (options.signal.aborted) {
      onExternalAbort();
    } else {
      options.signal.addEventListener("abort", onExternalAbort, { once: true });
    }
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  if (!controller.signal.aborted) {
    if (options.timeoutMs <= 0) {
      controller.abort(new Error(`Read request timed out after ${options.timeoutMs}ms`));
    } else {
      timer = setTimeout(() => {
        controller.abort(new Error(`Read request timed out after ${options.timeoutMs}ms`));
      }, options.timeoutMs);
    }
  }

  try {
    let currentUrl = initialUrl;
    for (let hop = 0; hop <= options.maxRedirects; hop++) {
      if (controller.signal.aborted) {
        const reason = controller.signal.reason;
        throw reason instanceof Error
          ? reason
          : new Error(`Read request timed out after ${options.timeoutMs}ms`);
      }

      // Validate scheme & domain allowlist BEFORE sending request or reading body
      const normalizedHop = normalizeDirectReadUrl(currentUrl);
      await options.assertUrlAllowed?.(normalizedHop);

      if (controller.signal.aborted) {
        const reason = controller.signal.reason;
        throw reason instanceof Error
          ? reason
          : new Error(`Read request timed out after ${options.timeoutMs}ms`);
      }

      const response = await options.fetchImpl(normalizedHop, {
        method: "GET",
        redirect: "manual",
        signal: controller.signal,
        headers: {
          Accept: accept,
          "User-Agent": "bb-browser-read/1.0",
        },
      });

      if (REDIRECT_STATUSES.has(response.status)) {
        const location = response.headers.get("location");
        await response.body?.cancel().catch(() => undefined);
        if (!location) {
          throw new Error(`HTTP ${response.status} redirect missing Location header for ${normalizedHop}`);
        }
        if (hop >= options.maxRedirects) {
          throw new Error(`Too many redirects (max ${options.maxRedirects}) while reading ${initialUrl}`);
        }
        currentUrl = new URL(location, normalizedHop).toString();
        continue;
      }

      const contentType = response.headers.get("content-type") ?? "";
      const meta: SafeFetchHeaderMeta = {
        ok: response.ok,
        status: response.status,
        statusText: response.statusText,
        url: normalizedHop,
        contentType,
      };
      if (options.shouldReadBody && !options.shouldReadBody(meta)) {
        await response.body?.cancel().catch(() => undefined);
        return {
          ...meta,
          body: "",
        };
      }

      const body = await readResponseWithByteCap(response, options.maxBytes);
      return {
        ...meta,
        body,
      };
    }

    throw new Error(`Too many redirects (max ${options.maxRedirects}) while reading ${initialUrl}`);
  } catch (error) {
    if (controller.signal.aborted) {
      const reason = controller.signal.reason;
      throw reason instanceof Error
        ? reason
        : new Error(`Read request timed out after ${options.timeoutMs}ms`);
    }
    throw error;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    options.signal?.removeEventListener("abort", onExternalAbort);
  }
}

/**
 * Direct URL mode (`bb-browser read <url>`) without launching Chrome.
 *
 * Supports:
 * - `--llms index|full` nearest-ancestor `llms.txt` / `llms-full.txt` discovery
 * - `Accept: text/markdown` content negotiation
 * - `.md` suffix fallback
 * - `--require-md` strict Markdown requirement
 * - HTML readability extraction + Markdown conversion fallback
 * - Redirect hop cap, response byte size cap, request timeout, and per-hop URL policy checks
 */
export async function fetchReadableUrl(
  rawUrl: string,
  options: FetchReadableUrlOptions = {},
): Promise<FetchReadableUrlResult> {
  const url = normalizeDirectReadUrl(rawUrl);
  const maxRedirects = options.maxRedirects ?? DEFAULT_READ_MAX_REDIRECTS;
  const maxBytes = options.maxBytes ?? DEFAULT_READ_MAX_BYTES;
  const timeoutMs = options.timeoutMs ?? DEFAULT_READ_TIMEOUT_MS;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;

  const fetchOpts = {
    maxRedirects,
    maxBytes,
    timeoutMs,
    assertUrlAllowed: options.assertUrlAllowed,
    fetchImpl,
  };

  // Validate filter regex and CSS selector syntax early before any network I/O
  if (options.filter) {
    validateSafeRegexPattern(options.filter, "Filter pattern");
  }
  const hasSelector = options.selector !== undefined && options.selector.trim() !== "";
  if (hasSelector) {
    parseCssSelectorList(options.selector!);
  }

  // Validate initial URL immediately before any probing
  await options.assertUrlAllowed?.(url);

  // 1. --llms index | full discovery (bounded parallel probes with strict nearest-ancestor precedence)
  if (options.llms) {
    if (hasSelector) {
      throw new Error(
        `Cannot apply --selector ${JSON.stringify(options.selector)} to non-HTML --llms content`,
      );
    }
    const candidates = buildLlmsCandidateUrls(url, options.llms);
    const filename = options.llms === "full" ? "llms-full.txt" : "llms.txt";
    const controllers = candidates.map(() => new AbortController());
    const errors: Array<unknown> = new Array(candidates.length);
    const abortLowerPriorityReason = new Error("Aborted lower-priority llms probe");
    const timeoutError = new Error(`Read request timed out after ${timeoutMs}ms`);
    const deadline = Date.now() + timeoutMs;

    let bestWinIndex = Number.POSITIVE_INFINITY;
    let bestWinRes: SafeFetchResponse | undefined;
    let lowestErrorIndex = Number.POSITIVE_INFINITY;
    let timedOut = false;

    const abortLowerPriority = (cutoff: number): void => {
      for (let j = cutoff + 1; j < controllers.length; j++) {
        if (!controllers[j].signal.aborted) {
          controllers[j].abort(abortLowerPriorityReason);
        }
      }
    };

    const discoveryTimer = setTimeout(() => {
      timedOut = true;
      for (const ctrl of controllers) {
        if (!ctrl.signal.aborted) {
          ctrl.abort(timeoutError);
        }
      }
    }, timeoutMs);

    try {
      let nextIndex = 0;
      const workerCount = Math.min(LLMS_PROBE_CONCURRENCY, candidates.length);
      const workers = Array.from({ length: workerCount }, async () => {
        while (true) {
          const idx = nextIndex++;
          if (idx >= candidates.length || idx >= bestWinIndex || idx >= lowestErrorIndex || timedOut) {
            return;
          }
          const remainingMs = deadline - Date.now();
          if (remainingMs <= 0) {
            timedOut = true;
            if (idx < lowestErrorIndex) {
              lowestErrorIndex = idx;
              errors[idx] = timeoutError;
              abortLowerPriority(idx);
            }
            return;
          }
          const ctrl = controllers[idx];
          if (ctrl.signal.aborted) {
            return;
          }
          try {
            const res = await safeFetchText(
              candidates[idx],
              "text/markdown, text/plain;q=0.9, */*;q=0.1",
              {
                ...fetchOpts,
                timeoutMs: remainingMs,
                signal: ctrl.signal,
                shouldReadBody: ({ ok, contentType }) => ok && !isHtmlContentType(contentType),
              },
            );
            if (res.ok && !isHtmlContentType(res.contentType) && !looksLikeHtmlDocument(res.body)) {
              if (idx < bestWinIndex) {
                bestWinIndex = idx;
                bestWinRes = res;
                abortLowerPriority(idx);
              }
            }
          } catch (error) {
            if (ctrl.signal.aborted && ctrl.signal.reason === abortLowerPriorityReason) {
              continue;
            }
            errors[idx] = error;
            if (idx < lowestErrorIndex) {
              lowestErrorIndex = idx;
              abortLowerPriority(idx);
            }
          }
        }
      });

      await Promise.all(workers);
    } finally {
      clearTimeout(discoveryTimer);
    }

    for (let i = 0; i < candidates.length; i++) {
      if (i === bestWinIndex && bestWinRes) {
        const processed = postProcessReadContent(bestWinRes.body, {
          filter: options.filter,
          outline: options.outline,
          raw: options.raw,
        });
        return {
          content: processed.content,
          url: bestWinRes.url,
          source: options.llms === "full" ? "llms-full" : "llms-index",
          ...(processed.outline ? { outline: processed.outline } : {}),
          ...(bestWinRes.contentType ? { contentType: bestWinRes.contentType } : {}),
        };
      }
      if (errors[i] !== undefined) {
        throw errors[i];
      }
    }

    throw new Error(`Could not discover ${filename} for ${url}`);
  }

  // 2. Primary fetch with Accept: text/markdown negotiation (or text/html when --selector is set)
  const primary = await safeFetchText(
    url,
    hasSelector
      ? "text/html, application/xhtml+xml;q=0.9, */*;q=0.1"
      : "text/markdown, text/plain;q=0.8, text/html;q=0.5, */*;q=0.1",
    {
      ...fetchOpts,
      shouldReadBody: ({ ok }) => ok,
    },
  );

  const primaryIsMd =
    primary.ok &&
    (isMarkdownContentType(primary.contentType) ||
      (/\.(?:md|markdown|mdx)$/i.test(new URL(primary.url).pathname) &&
        isPlainTextContentType(primary.contentType) &&
        !looksLikeHtmlDocument(primary.body)));

  if (primaryIsMd) {
    if (hasSelector) {
      throw new Error(
        `Cannot apply --selector ${JSON.stringify(options.selector)} to non-HTML Markdown response (${primary.contentType || "text/markdown"})`,
      );
    }
    const processed = postProcessReadContent(primary.body, {
      filter: options.filter,
      outline: options.outline,
      raw: options.raw,
    });
    return {
      content: processed.content,
      url: primary.url,
      source: options.raw ? "raw" : "markdown",
      ...(processed.outline ? { outline: processed.outline } : {}),
      ...(primary.contentType ? { contentType: primary.contentType } : {}),
    };
  }

  // 3. Try .md suffix fallback when primary did not return Markdown
  // (skip when --selector requests HTML, or when --raw is set without --require-md)
  const mdFallbackUrl =
    hasSelector || (options.raw && !options.requireMd)
      ? null
      : buildMarkdownFallbackUrl(primary.url);
  if (mdFallbackUrl) {
    try {
      const mdRes = await safeFetchText(
        mdFallbackUrl,
        "text/markdown, text/plain;q=0.9, */*;q=0.1",
        {
          ...fetchOpts,
          shouldReadBody: ({ ok, contentType }) =>
            ok && (isMarkdownContentType(contentType) || isPlainTextContentType(contentType)),
        },
      );
      if (
        mdRes.ok &&
        (isMarkdownContentType(mdRes.contentType) || isPlainTextContentType(mdRes.contentType)) &&
        !looksLikeHtmlDocument(mdRes.body)
      ) {
        const processed = postProcessReadContent(mdRes.body, {
          filter: options.filter,
          outline: options.outline,
          raw: options.raw,
        });
        return {
          content: processed.content,
          url: mdRes.url,
          source: options.raw ? "raw" : "md-fallback",
          ...(processed.outline ? { outline: processed.outline } : {}),
          ...(mdRes.contentType ? { contentType: mdRes.contentType } : {}),
        };
      }
    } catch (error) {
      // Surface security/policy errors immediately; ignore transient 404/network probe errors
      const msg = error instanceof Error ? error.message : String(error);
      if (msg.includes("--allowed-domains") || msg.includes("blocked")) {
        throw error;
      }
    }
  }

  // 4. Honor --require-md
  if (options.requireMd) {
    throw new Error(
      `Markdown content required (--require-md), but no Markdown representation was available for ${url}`,
    );
  }

  // 5. Fallback to primary response (HTML readability extraction or raw text)
  if (!primary.ok) {
    throw new Error(
      `HTTP ${primary.status}${primary.statusText ? ` ${primary.statusText}` : ""} fetching ${primary.url}`,
    );
  }

  if (options.raw) {
    return {
      content: primary.body,
      url: primary.url,
      source: "raw",
      ...(primary.contentType ? { contentType: primary.contentType } : {}),
    };
  }

  if (isPlainTextContentType(primary.contentType) && !looksLikeHtmlDocument(primary.body)) {
    if (hasSelector) {
      throw new Error(
        `Cannot apply --selector ${JSON.stringify(options.selector)} to non-HTML plain-text response (${primary.contentType || "text/plain"})`,
      );
    }
    const processed = postProcessReadContent(primary.body, {
      filter: options.filter,
      outline: options.outline,
    });
    return {
      content: processed.content,
      url: primary.url,
      source: "text",
      ...(processed.outline ? { outline: processed.outline } : {}),
      ...(primary.contentType ? { contentType: primary.contentType } : {}),
    };
  }

  const extracted = extractReadableMarkdown(primary.body, {
    baseUrl: primary.url,
    ...(hasSelector ? { selector: options.selector } : {}),
  });
  const processed = postProcessReadContent(extracted.markdown, {
    filter: options.filter,
    outline: options.outline,
  });

  return {
    content: processed.content,
    url: primary.url,
    source: "html",
    ...(extracted.title ? { title: extracted.title } : {}),
    ...(processed.outline ? { outline: processed.outline } : {}),
    ...(primary.contentType ? { contentType: primary.contentType } : {}),
  };
}
