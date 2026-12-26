import type { RootChainStep } from "@bb-browser/shared";

/**
 * Shared page-side `descend` helper and root-chain boundary walker matching
 * `packages/shared/buildDomTree.js` (`getXPathWithinRoot` / `getRootChain`).
 *
 * Each generated script is stateless and self-contained so `Runtime.evaluate`
 * works across navigations without installing page globals.
 *
 * 'tag[2]' -> the 2nd direct child named 'tag'. The producer emits the index
 * only when the tag repeats among its siblings, and it counts 1-based, so 0
 * means "the only element of its type". Parsed by hand instead of a regex
 * because this code is generated inside a template literal, where every
 * backslash would have to be doubled.
 *
 * Descent, not CSS: 'section > div > button' means "a button with some
 * ancestor section" and matches at any depth, so a look-alike nested inside
 * the root wins on document order and the wrong element gets clicked with no
 * error. XPath's child::section is anchored at the root's own children, and
 * that anchoring is exactly what a chain means.
 */
const ROOT_CHAIN_WALKER_SNIPPET = `
  const descend = (container, segment) => {
    const open = segment.indexOf('[');
    const tag = (open < 0 ? segment : segment.slice(0, open)).toLowerCase();
    const close = open < 0 ? -1 : segment.indexOf(']', open);
    const index = close < 0 ? 0 : Number(segment.slice(open + 1, close)) || 0;
    const matches = [];
    const children = container.children;
    for (let i = 0; i < children.length; i += 1) {
      if (children[i].nodeName.toLowerCase() === tag) matches.push(children[i]);
    }
    return matches[index > 0 ? index - 1 : 0] || null;
  };
  const walkRootChain = (chain, onFrame) => {
    let root = document;
    let element = null;
    for (let i = 0; i < chain.length; i += 1) {
      const path = chain[i].path.split('/').filter(Boolean);
      for (let j = 0; j < path.length; j += 1) {
        element = descend(root, path[j]);
        if (!element) return null;
        root = element;
      }
      if (chain[i].kind === 'shadow') {
        root = element.shadowRoot;
        if (!root && (i < chain.length - 1 || onFrame)) return null;
      } else if (chain[i].kind === 'frame') {
        if (onFrame) onFrame(element);
        root = element.contentDocument;
        if (!root && (i < chain.length - 1 || onFrame)) return null;
      } else {
        root = null;
      }
      if (i < chain.length - 1 && !root) return null;
    }
    return element;
  };
`;

/**
 * Build a self-contained page script that walks `steps` across `shadowRoot` and
 * `contentDocument` boundaries and returns the target element, or `null`.
 */
export function buildRootChainResolveScript(steps: readonly RootChainStep[]): string {
  return `(() => {
    const steps = ${JSON.stringify(steps)};
    ${ROOT_CHAIN_WALKER_SNIPPET}
    return walkRootChain(steps);
  })()`;
}

/**
 * Build a self-contained page script that walks `steps` and accumulates
 * `getBoundingClientRect()` + `clientLeft`/`clientTop` across every `frame`
 * boundary, returning `{ x, y }` or `null` if any hop fails to resolve.
 */
export function buildFrameViewportOffsetScript(steps: readonly RootChainStep[]): string {
  return `(() => {
    const steps = ${JSON.stringify(steps)};
    if (steps.length === 0) return { x: 0, y: 0 };
    ${ROOT_CHAIN_WALKER_SNIPPET}
    let x = 0;
    let y = 0;
    const resolved = walkRootChain(steps, (element) => {
      const rect = element.getBoundingClientRect();
      x += rect.left + (element.clientLeft || 0);
      y += rect.top + (element.clientTop || 0);
    });
    return resolved ? { x, y } : null;
  })()`;
}

/**
 * Build a page-side prelude that defines `steps` and `scopeWindow` from a ref's
 * root chain so input probes arm and read in the ref's own document window.
 */
export function buildProbeScopePrelude(scope: readonly RootChainStep[]): string {
  return `const steps = ${JSON.stringify(scope)};
  ${ROOT_CHAIN_WALKER_SNIPPET}
  const scopeWindow = steps.length === 0
    ? window
    : (() => {
        const target = walkRootChain(steps);
        return target && target.ownerDocument ? target.ownerDocument.defaultView : null;
      })();`;
}
