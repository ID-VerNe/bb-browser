(() => {
  // Hoisted static lookup tables and event lists (allocated once per script load).
  const HIGHLIGHT_COLORS = [
    '#FF0000',
    '#00FF00',
    '#0000FF',
    '#FFA500',
    '#800080',
    '#008080',
    '#FF69B4',
    '#4B0082',
    '#FF4500',
    '#2E8B57',
    '#DC143C',
    '#4682B4',
  ];

  // Always accept body and common container elements
  const ALWAYS_ACCEPT_TAGS = new Set(['body', 'div', 'main', 'article', 'section', 'nav', 'header', 'footer']);
  const LEAF_ELEMENT_DENY_LIST = new Set(['svg', 'script', 'style', 'link', 'meta', 'noscript', 'template']);

  // Define interactive cursors
  const INTERACTIVE_CURSORS = new Set([
    'pointer', // Link/clickable elements
    'move', // Movable elements
    'text', // Text selection
    'grab', // Grabbable elements
    'grabbing', // Currently grabbing
    'cell', // Table cell selection
    'copy', // Copy operation
    'alias', // Alias creation
    'all-scroll', // Scrollable content
    'col-resize', // Column resize
    'context-menu', // Context menu available
    'crosshair', // Precise selection
    'e-resize', // East resize
    'ew-resize', // East-west resize
    'help', // Help available
    'n-resize', // North resize
    'ne-resize', // Northeast resize
    'nesw-resize', // Northeast-southwest resize
    'ns-resize', // North-south resize
    'nw-resize', // Northwest resize
    'nwse-resize', // Northwest-southeast resize
    'row-resize', // Row resize
    's-resize', // South resize
    'se-resize', // Southeast resize
    'sw-resize', // Southwest resize
    'vertical-text', // Vertical text selection
    'w-resize', // West resize
    'zoom-in', // Zoom in
    'zoom-out', // Zoom out
  ]);

  // Define non-interactive cursors
  const NON_INTERACTIVE_CURSORS = new Set([
    'not-allowed', // Action not allowed
    'no-drop', // Drop not allowed
    'wait', // Processing
    'progress', // In progress
    'initial', // Initial value
    'inherit', // Inherited value
    //? Let's just include all potentially clickable elements that are not specifically blocked
    // 'none',        // No cursor
    // 'default',     // Default cursor
    // 'auto',        // Browser default
  ]);

  // Kept distinct from INTERACTIVE_CANDIDATE_TAGS and DISTINCT_INTERACTIVE_TAGS
  const INTERACTIVE_ELEMENT_TAGS = new Set([
    'a', // Links
    'button', // Buttons
    'input', // All input types (text, checkbox, radio, etc.)
    'select', // Dropdown menus
    'textarea', // Text areas
    'details', // Expandable details
    'summary', // Summary element (clickable part of details)
    'label', // Form labels (often clickable)
    'option', // Select options
    'optgroup', // Option groups
    'fieldset', // Form fieldsets (can be interactive with legend)
    'legend', // Fieldset legends
  ]);

  // Define explicit disable attributes and properties
  const EXPLICIT_DISABLE_TAGS = new Set([
    'disabled', // Standard disabled attribute
    // 'aria-disabled',      // ARIA disabled state
    'readonly', // Read-only state
    // 'aria-readonly',     // ARIA read-only state
    // 'aria-hidden',       // Hidden from accessibility
    // 'hidden',            // Hidden attribute
    // 'inert',             // Inert attribute
    // 'aria-inert',        // ARIA inert state
    // 'tabindex="-1"',     // Removed from tab order
    // 'aria-hidden="true"' // Hidden from screen readers
  ]);

  // Kept distinct from INTERACTIVE_ROLES below (includes menu/menubar, excludes link)
  const ELEMENT_INTERACTIVE_ROLES = new Set([
    'button', // Directly clickable element
    // 'link',            // Clickable link
    'menu', // Menu container (ARIA menus)
    'menubar', // Menu bar container
    'menuitem', // Clickable menu item
    'menuitemradio', // Radio-style menu item (selectable)
    'menuitemcheckbox', // Checkbox-style menu item (toggleable)
    'radio', // Radio button (selectable)
    'checkbox', // Checkbox (toggleable)
    'tab', // Tab (clickable to switch content)
    'switch', // Toggle switch (clickable to change state)
    'slider', // Slider control (draggable)
    'spinbutton', // Number input with up/down controls
    'combobox', // Dropdown with text input
    'searchbox', // Search input field
    'textbox', // Text input field
    'listbox', // Selectable list
    'option', // Selectable option in a list
    'scrollbar', // Scrollable control
  ]);

  const MOUSE_EVENTS = ['click', 'mousedown', 'mouseup', 'dblclick'];
  const INTERACTION_EVENTS = [
    'click',
    'mousedown',
    'mouseup',
    'keydown',
    'keyup',
    'submit',
    'change',
    'input',
    'focus',
    'blur',
  ];
  const COMMON_MOUSE_ATTRS = ['onclick', 'onmousedown', 'onmouseup', 'ondblclick'];

  // Fast-path for common interactive elements in isInteractiveCandidate
  const INTERACTIVE_CANDIDATE_TAGS = new Set(['a', 'button', 'input', 'select', 'textarea', 'details', 'summary', 'label']);

  // Constants for distinct interaction check (kept distinct from ELEMENT_INTERACTIVE_ROLES)
  const DISTINCT_INTERACTIVE_TAGS = new Set([
    'a',
    'button',
    'input',
    'select',
    'textarea',
    'summary',
    'details',
    'label',
    'option',
  ]);
  const INTERACTIVE_ROLES = new Set([
    'button',
    'link',
    'menuitem',
    'menuitemradio',
    'menuitemcheckbox',
    'radio',
    'checkbox',
    'tab',
    'switch',
    'slider',
    'spinbutton',
    'combobox',
    'searchbox',
    'textbox',
    'listbox',
    'option',
    'scrollbar',
  ]);
  const COMMON_EVENT_ATTRS = [
    'onmousedown',
    'onmouseup',
    'onkeydown',
    'onkeyup',
    'onsubmit',
    'onchange',
    'oninput',
    'onfocus',
    'onblur',
  ];
  const HEURISTIC_INTERACTIVE_CLASS_RE = /\b(btn|clickable|menu|item|entry|link)\b/i;
  // Keep in sync with CONSUMED_DOM_ATTRIBUTES in packages/daemon/src/command-dispatch.ts.
  const CONSUMED_ATTRIBUTES = new Set([
    'role',
    'type',
    'data-1p-ignore',
    'name',
    'id',
    'aria-label',
    'placeholder',
    'autocomplete',
    'value',
    'title',
    'alt',
  ]);

window.buildDomTree = (
  args = {
    showHighlightElements: true,
    focusHighlightIndex: -1,
    viewportExpansion: 0,
    debugMode: false,
    startId: 0,
    startHighlightIndex: 0,
    highlightOverlays: true,
    staticHighlightOverlays: false,
  },
) => {
  const {
    showHighlightElements,
    focusHighlightIndex,
    viewportExpansion,
    startHighlightIndex,
    startId,
    debugMode = false,
  } = args;
  // Highlight overlays are a *visual* aid only: they draw boxes on the page but
  // contribute nothing to the snapshot (tag/attrs/xpath/highlightIndex are all
  // assigned before/independently of the overlay DOM writes). Callers that only
  // need snapshot data (the daemon) pass highlightOverlays:false; index
  // assignment and every ref stay byte-for-byte identical.
  const doHighlightElements = args.highlightOverlays !== false;
  // Static annotated captures (e.g. screenshot --annotate) tear down overlays
  // immediately after capture and do not need scroll/resize listeners.
  const staticHighlightOverlays = args.staticHighlightOverlays === true;
  /** @type {Array<{ element: HTMLElement, index: number, parentIframe: HTMLElement | null, rects: Array<{ top: number, left: number, width: number, height: number }>, iframeOffset: { x: number, y: number } }>} */
  const pendingHighlights = [];

  let highlightIndex = startHighlightIndex; // Reset highlight index

  // Add caching mechanisms at the top level
  const DOM_CACHE = {
    boundingRects: new WeakMap(),
    clientRects: new WeakMap(),
    computedStyles: new WeakMap(),
    clearCache: () => {
      DOM_CACHE.boundingRects = new WeakMap();
      DOM_CACHE.clientRects = new WeakMap();
      DOM_CACHE.computedStyles = new WeakMap();
    },
  };

  /**
   * Gets the cached bounding rect for an element.
   *
   * @param {HTMLElement} element - The element to get the bounding rect for.
   * @returns {DOMRect | null} The cached bounding rect, or null if the element is not found.
   */
  function getCachedBoundingRect(element) {
    if (!element) return null;

    if (DOM_CACHE.boundingRects.has(element)) {
      return DOM_CACHE.boundingRects.get(element);
    }

    const rect = element.getBoundingClientRect();

    if (rect) {
      DOM_CACHE.boundingRects.set(element, rect);
    }
    return rect;
  }

  /**
   * Gets the cached computed style for an element.
   *
   * @param {HTMLElement} element - The element to get the computed style for.
   * @returns {CSSStyleDeclaration | null} The cached computed style, or null if the element is not found.
   */
  function getCachedComputedStyle(element) {
    if (!element) return null;

    if (DOM_CACHE.computedStyles.has(element)) {
      return DOM_CACHE.computedStyles.get(element);
    }

    const style = window.getComputedStyle(element);

    if (style) {
      DOM_CACHE.computedStyles.set(element, style);
    }
    return style;
  }

  /**
   * Gets the cached client rects for an element.
   *
   * @param {HTMLElement} element - The element to get the client rects for.
   * @returns {DOMRectList | null} The cached client rects, or null if the element is not found.
   */
  function getCachedClientRects(element) {
    if (!element) return null;

    if (DOM_CACHE.clientRects.has(element)) {
      return DOM_CACHE.clientRects.get(element);
    }

    const rects = element.getClientRects();

    if (rects) {
      DOM_CACHE.clientRects.set(element, rects);
    }
    return rects;
  }

  /**
   * Hash map of DOM nodes indexed by their highlight index.
   *
   * @type {Object<string, any>}
   */
  const DOM_HASH_MAP = {};

  const ID = { current: startId };

  const HIGHLIGHT_CONTAINER_ID = 'playwright-highlight-container';

  // Clean up any previous highlights before building a new tree
  if (window._highlightCleanupFunctions && window._highlightCleanupFunctions.length) {
    window._highlightCleanupFunctions.forEach(fn => { try { fn(); } catch { /* ignore stale cleanup errors */ } });
    window._highlightCleanupFunctions = [];
  }
  const existingContainer = document.getElementById(HIGHLIGHT_CONTAINER_ID);
  if (existingContainer) existingContainer.remove();

  // Add a WeakMap cache for XPath strings
  const xpathCache = new WeakMap();
  // Separate cache for the boundary-free variant: same element, different
  // result (see getXPathWithinRoot), so it must not share the map above.
  const xpathWithinRootCache = new WeakMap();
  // Element -> root chain (or null). Chains repeat for every node in the same
  // subtree, and hop elements (shadow hosts, iframe owners) are revisited from
  // each of their descendants.
  const rootChainCache = new WeakMap();
  // Parent -> (child element -> 1-based index among same-tag siblings).
  // getXPathTree walks every element's full ancestor chain; without this each
  // step re-scanned all children via Array.from().filter().indexOf(), which is
  // O(N²) on a flat DOM with N same-tag siblings. Build once per parent.
  const siblingPositionCache = new WeakMap();

  // // Initialize once and reuse
  // const viewportObserver = new IntersectionObserver(
  //   (entries) => {
  //     entries.forEach(entry => {
  //       elementVisibilityMap.set(entry.target, entry.isIntersecting);
  //     });
  //   },
  //   { rootMargin: `${viewportExpansion}px` }
  // );

  /**
   * Read-phase helper: collects highlight overlay geometry using cached rect
   * reads without mutating the DOM. All overlay nodes are created and appended
   * in a single batched write phase after traversal completes.
   *
   * @param {HTMLElement} element - The element to highlight.
   * @param {number} index - The index of the element.
   * @param {HTMLElement | null} parentIframe - The parent iframe node.
   * @returns {number} The index of the next element.
   */
  function collectHighlightGeometry(element, index, parentIframe = null) {
    if (!element) return index;

    const rawRects = getCachedClientRects(element);
    if (!rawRects || rawRects.length === 0) return index;

    const rects = [];
    for (let i = 0; i < rawRects.length; i++) {
      const r = rawRects[i];
      rects.push({ top: r.top, left: r.left, width: r.width, height: r.height });
    }

    let iframeOffset = { x: 0, y: 0 };
    if (parentIframe) {
      const iframeRect = getCachedBoundingRect(parentIframe);
      if (iframeRect) {
        iframeOffset = { x: iframeRect.left, y: iframeRect.top };
      }
    }

    pendingHighlights.push({ element, index, parentIframe, rects, iframeOffset });
    return index + 1;
  }

  /**
   * Write-phase helper: builds all highlight overlays and labels inside a
   * single DocumentFragment and appends `#playwright-highlight-container` once
   * so layout reads never interleave with DOM writes.
   */
  function renderPendingHighlights() {
    if (pendingHighlights.length === 0 || !document.body) return;

    const viewportHeight = window.innerHeight;
    const viewportWidth = window.innerWidth;

    const container = document.createElement('div');
    container.id = HIGHLIGHT_CONTAINER_ID;
    container.style.position = 'fixed';
    container.style.pointerEvents = 'none';
    container.style.top = '0';
    container.style.left = '0';
    container.style.width = '100%';
    container.style.height = '100%';
    // Use the maximum valid value in zIndex to ensure the element is not blocked by overlapping elements.
    container.style.zIndex = '2147483647';
    container.style.backgroundColor = 'transparent';
    // Show or hide the container based on the showHighlightElements flag
    container.style.display = showHighlightElements ? 'block' : 'none';

    const fragment = document.createDocumentFragment();
    /** @type {Array<{ element: HTMLElement, parentIframe: HTMLElement | null, overlays: HTMLElement[], label: HTMLElement, labelWidth: number, labelHeight: number }>} */
    const liveEntries = [];

    for (let h = 0; h < pendingHighlights.length; h++) {
      const item = pendingHighlights[h];
      const { element, index, parentIframe, rects, iframeOffset } = item;

      const colorIndex = index % HIGHLIGHT_COLORS.length;
      const baseColor = HIGHLIGHT_COLORS[colorIndex];
      const backgroundColor = baseColor + '1A'; // 10% opacity version of the color
      const overlays = [];

      for (let i = 0; i < rects.length; i++) {
        const rect = rects[i];
        if (rect.width === 0 || rect.height === 0) continue; // Skip empty rects

        const overlay = document.createElement('div');
        overlay.style.position = 'fixed';
        overlay.style.border = `2px solid ${baseColor}`;
        overlay.style.backgroundColor = backgroundColor;
        overlay.style.pointerEvents = 'none';
        overlay.style.boxSizing = 'border-box';

        const top = rect.top + iframeOffset.y;
        const left = rect.left + iframeOffset.x;

        overlay.style.top = `${top}px`;
        overlay.style.left = `${left}px`;
        overlay.style.width = `${rect.width}px`;
        overlay.style.height = `${rect.height}px`;

        fragment.appendChild(overlay);
        overlays.push(overlay);
      }

      const firstRect = rects[0];
      const fontSize = Math.min(12, Math.max(8, firstRect.height / 2));
      const labelText = index.toString();
      // Deterministic label bounds from font size & digit count — avoids forcing
      // synchronous layout via offsetWidth/offsetHeight on detached nodes.
      const labelWidth = Math.max(20, Math.ceil(labelText.length * fontSize * 0.65) + 8);
      const labelHeight = Math.max(16, Math.ceil(fontSize * 1.2) + 2);

      const label = document.createElement('div');
      label.className = 'playwright-highlight-label';
      label.style.position = 'fixed';
      label.style.background = baseColor;
      label.style.color = 'white';
      label.style.padding = '1px 4px';
      label.style.borderRadius = '4px';
      label.style.fontSize = `${fontSize}px`;
      label.textContent = labelText;

      const firstRectTop = firstRect.top + iframeOffset.y;
      const firstRectLeft = firstRect.left + iframeOffset.x;

      let labelTop = firstRectTop + 2;
      let labelLeft = firstRectLeft + firstRect.width - labelWidth - 2;

      // Adjust label position if first rect is too small
      if (firstRect.width < labelWidth + 4 || firstRect.height < labelHeight + 4) {
        labelTop = firstRectTop - labelHeight - 2;
        labelLeft = firstRectLeft + firstRect.width - labelWidth;
        if (labelLeft < iframeOffset.x) labelLeft = firstRectLeft;
      }

      // Ensure label stays within viewport bounds slightly better
      labelTop = Math.max(0, Math.min(labelTop, viewportHeight - labelHeight));
      labelLeft = Math.max(0, Math.min(labelLeft, viewportWidth - labelWidth));

      label.style.top = `${labelTop}px`;
      label.style.left = `${labelLeft}px`;

      fragment.appendChild(label);

      if (!staticHighlightOverlays) {
        liveEntries.push({ element, parentIframe, overlays, label, labelWidth, labelHeight });
      }
    }

    container.appendChild(fragment);
    document.body.appendChild(container);

    if (!staticHighlightOverlays && liveEntries.length > 0) {
      const updateAllPositions = () => {
        const curViewportHeight = window.innerHeight;
        const curViewportWidth = window.innerWidth;
        const iframeOffsets = new WeakMap();

        // Phase 1: read all fresh geometry before writing styles
        const snapshots = liveEntries.map((entry) => {
          const newRects = entry.element.getClientRects();
          let offset = { x: 0, y: 0 };
          if (entry.parentIframe) {
            if (iframeOffsets.has(entry.parentIframe)) {
              offset = iframeOffsets.get(entry.parentIframe);
            } else {
              const iframeRect = entry.parentIframe.getBoundingClientRect();
              offset = { x: iframeRect.left, y: iframeRect.top };
              iframeOffsets.set(entry.parentIframe, offset);
            }
          }
          return { entry, newRects, offset };
        });

        // Phase 2: apply all style updates
        for (let s = 0; s < snapshots.length; s++) {
          const { entry, newRects, offset } = snapshots[s];
          const { overlays, label, labelWidth, labelHeight } = entry;

          for (let i = 0; i < overlays.length; i++) {
            if (i < newRects.length) {
              const newRect = newRects[i];
              overlays[i].style.top = `${newRect.top + offset.y}px`;
              overlays[i].style.left = `${newRect.left + offset.x}px`;
              overlays[i].style.width = `${newRect.width}px`;
              overlays[i].style.height = `${newRect.height}px`;
              overlays[i].style.display = newRect.width === 0 || newRect.height === 0 ? 'none' : 'block';
            } else {
              overlays[i].style.display = 'none';
            }
          }

          if (newRects.length > 0) {
            const firstNewRect = newRects[0];
            const firstNewRectTop = firstNewRect.top + offset.y;
            const firstNewRectLeft = firstNewRect.left + offset.x;

            let newLabelTop = firstNewRectTop + 2;
            let newLabelLeft = firstNewRectLeft + firstNewRect.width - labelWidth - 2;

            if (firstNewRect.width < labelWidth + 4 || firstNewRect.height < labelHeight + 4) {
              newLabelTop = firstNewRectTop - labelHeight - 2;
              newLabelLeft = firstNewRectLeft + firstNewRect.width - labelWidth;
              if (newLabelLeft < offset.x) newLabelLeft = firstNewRectLeft;
            }

            newLabelTop = Math.max(0, Math.min(newLabelTop, curViewportHeight - labelHeight));
            newLabelLeft = Math.max(0, Math.min(newLabelLeft, curViewportWidth - labelWidth));

            label.style.top = `${newLabelTop}px`;
            label.style.left = `${newLabelLeft}px`;
            label.style.display = 'block';
          } else {
            label.style.display = 'none';
          }
        }
      };

      let lastCall = 0;
      const throttledUpdatePositions = () => {
        const now = performance.now();
        if (now - lastCall < 16) return;
        lastCall = now;
        updateAllPositions();
      };

      window.addEventListener('scroll', throttledUpdatePositions, true);
      window.addEventListener('resize', throttledUpdatePositions);

      const cleanupFn = () => {
        window.removeEventListener('scroll', throttledUpdatePositions, true);
        window.removeEventListener('resize', throttledUpdatePositions);
        container.remove();
      };
      (window._highlightCleanupFunctions = window._highlightCleanupFunctions || []).push(cleanupFn);
    }
  }

  /**
   * Gets the position of an element in its parent.
   *
   * @param {HTMLElement} currentElement - The element to get the position for.
   * @returns {number} The position of the element in its parent.
   */
  function getElementPosition(currentElement) {
    // parentNode, not parentElement: a top-level child of a ShadowRoot has a
    // DocumentFragment as its parent, so parentElement is null there. That used
    // to make every first segment inside a shadow root index-less, which is
    // ambiguous when the root has two same-tag children — the resolver then
    // picked the first one and clicked the wrong element without any error.
    // parentNode.children exists for Element, ShadowRoot and Document alike.
    const parentNode = currentElement.parentNode;
    if (!parentNode || !parentNode.children) {
      return 0; // No parent means no siblings
    }

    let byChild = siblingPositionCache.get(parentNode);
    if (!byChild) {
      // One pass over children to assign each its 1-based same-tag position.
      // Same result as Array.from().filter().indexOf() but O(children) once
      // per parent instead of O(children) on every XPath segment lookup.
      byChild = new Map();
      const counts = new Map();
      const children = parentNode.children;
      for (let i = 0; i < children.length; i++) {
        const t = children[i].nodeName.toLowerCase();
        counts.set(t, (counts.get(t) || 0) + 1);
      }
      const seen = new Map();
      for (let i = 0; i < children.length; i++) {
        const child = children[i];
        const t = child.nodeName.toLowerCase();
        const pos = (seen.get(t) || 0) + 1;
        seen.set(t, pos);
        byChild.set(child, counts.get(t) === 1 ? 0 : pos);
      }
      siblingPositionCache.set(parentNode, byChild);
    }

    return byChild.get(currentElement) || 0; // 0 = no index / only of its type
  }

  function getXPathTree(element, stopAtBoundary = true) {
    if (xpathCache.has(element)) return xpathCache.get(element);

    const segments = [];
    let currentElement = element;

    while (currentElement && currentElement.nodeType === Node.ELEMENT_NODE) {
      // Stop if we hit a shadow root or iframe
      if (
        stopAtBoundary &&
        (currentElement.parentNode instanceof ShadowRoot || currentElement.parentNode instanceof HTMLIFrameElement)
      ) {
        break;
      }

      const position = getElementPosition(currentElement);
      const tagName = currentElement.nodeName.toLowerCase();
      const xpathIndex = position > 0 ? `[${position}]` : '';
      segments.unshift(`${tagName}${xpathIndex}`);

      currentElement = currentElement.parentNode;
    }

    const result = segments.join('/');
    xpathCache.set(element, result);
    return result;
  }

  /**
   * XPath of an element **relative to its own root** (the document, or the
   * shadow root it lives in), without stopping at the shadow boundary.
   *
   * getXPathTree() breaks *before* pushing the element whose parent is a
   * ShadowRoot, so for anything inside a shadow tree the result is a path
   * missing its first segment(s): it can be resolved neither from the document
   * nor from the shadow root. This variant keeps walking until the root is
   * reached, which is exactly what a "descend through shadowRoot" resolver
   * needs. It is only emitted for shadow-hosted nodes, so light-DOM payloads
   * are unchanged.
   */
  function getXPathWithinRoot(element) {
    if (xpathWithinRootCache.has(element)) return xpathWithinRootCache.get(element);

    const segments = [];
    let currentElement = element;

    while (currentElement && currentElement.nodeType === Node.ELEMENT_NODE) {
      const position = getElementPosition(currentElement);
      const tagName = currentElement.nodeName.toLowerCase();
      const xpathIndex = position > 0 ? `[${position}]` : '';
      segments.unshift(`${tagName}${xpathIndex}`);

      // A shadow root (DocumentFragment) ends the loop by nodeType, which is
      // the point: no explicit boundary check here.
      currentElement = currentElement.parentNode;
    }

    const result = segments.join('/');
    xpathWithinRootCache.set(element, result);
    return result;
  }

  /**
   * Chain of `{kind, path}` describing how to walk from the top document down to
   * `element`, or null when the plain `xpath` already resolves it.
   *
   * Two kinds of boundary break a path: a shadow root (XPath does not cross it)
   * and an iframe document (XPath stops at the boundary too, and the frame is a
   * separate document). `kind` on a segment says how to get *out of* the element
   * that segment resolves to: `shadow` → `shadowRoot`, `frame` → `contentDocument`.
   * The last segment names `element` itself and has no kind.
   *
   * Built from `getRootNode()`, not from the parentNode chain: those two
   * disagree for projected content. A light-DOM child of a host that has a
   * shadow root lives in the host's *own* tree (the slot only renders it), so
   * walking parents would count a boundary that was never crossed and every
   * later segment would be looked up in the wrong root — resolving to a
   * same-shaped element there, silently, or failing for no visible reason.
   * `getRootNode()` is the only reliable answer to "which tree is this in".
   */
  function getRootChain(element) {
    if (rootChainCache.has(element)) return rootChainCache.get(element);

    // Numeric nodeType, not `instanceof`: a node inside an iframe belongs to
    // that frame's realm, whose ShadowRoot/Document constructors are different
    // objects, so `instanceof` is false exactly in the case this function exists
    // for. Node.DOCUMENT_FRAGMENT_NODE is 11, DOCUMENT_NODE is 9.
    const root = element.getRootNode();
    let hop = null;
    let kind = null;

    if (root.nodeType === 11 && root.host) {
      hop = root.host;
      kind = 'shadow';
    } else if (root.nodeType === 9 && root !== document) {
      // An iframe's document. Its owner element is the only way back, and only
      // for same-origin frames: cross-origin contentDocument is null, so
      // buildDomTree never descends into it in the first place. `frameElement`
      // reads as null from inside a cross-origin frame (measured, not thrown);
      // the try/catch stays because the access crosses realms and an engine that
      // throws would otherwise abort the whole snapshot.
      try {
        hop = root.defaultView ? root.defaultView.frameElement : null;
      } catch {
        hop = null;
      }
      kind = 'frame';
      if (!hop) {
        rootChainCache.set(element, null);
        return null;
      }
    } else {
      rootChainCache.set(element, null);
      return null;
    }

    // The hop is either shadow-scoped / in another frame (recurse) or in the top
    // document, where it contributes its own document-relative path as the first
    // segment. Without that first segment nothing later could be reached.
    const hopRoot = hop.getRootNode();
    const prefix = hopRoot === document ? [{ path: getXPathWithinRoot(hop) }] : getRootChain(hop);
    if (!prefix || prefix.length === 0) {
      rootChainCache.set(element, null);
      return null;
    }

    // Copy: `kind` is written into the last prefix segment, and cache entries are
    // shared between every element in the same subtree.
    const steps = prefix.map((step) => ({ ...step }));
    steps[steps.length - 1].kind = kind;
    steps.push({ path: getXPathWithinRoot(element) });
    rootChainCache.set(element, steps);
    return steps;
  }

  /**
   * Checks if a text node is visible.
   *
   * @param {Text} textNode - The text node to check.
   * @returns {boolean} Whether the text node is visible.
   */
  function isTextNodeVisible(textNode) {
    try {
      // Special case: when viewportExpansion is -1, consider all text nodes as visible
      if (viewportExpansion === -1) {
        // Still check parent visibility for basic filtering
        const parentElement = textNode.parentElement;
        if (!parentElement) return false;

        try {
          return parentElement.checkVisibility({
            checkOpacity: true,
            checkVisibilityCSS: true,
          });
        } catch {
          // Fallback if checkVisibility is not supported
          const style = window.getComputedStyle(parentElement);
          return style.display !== 'none' && style.visibility !== 'hidden' && style.opacity !== '0';
        }
      }

      const range = document.createRange();
      range.selectNodeContents(textNode);
      const rects = range.getClientRects(); // Use getClientRects for Range

      if (!rects || rects.length === 0) {
        return false;
      }

      let isAnyRectVisible = false;
      let isAnyRectInViewport = false;

      for (const rect of rects) {
        // Check size
        if (rect.width > 0 && rect.height > 0) {
          isAnyRectVisible = true;

          // Viewport check for this rect
          if (
            !(
              rect.bottom < -viewportExpansion ||
              rect.top > window.innerHeight + viewportExpansion ||
              rect.right < -viewportExpansion ||
              rect.left > window.innerWidth + viewportExpansion
            )
          ) {
            isAnyRectInViewport = true;
            break; // Found a visible rect in viewport, no need to check others
          }
        }
      }

      if (!isAnyRectVisible || !isAnyRectInViewport) {
        return false;
      }

      // Check parent visibility
      const parentElement = textNode.parentElement;
      if (!parentElement) return false;

      try {
        return parentElement.checkVisibility({
          checkOpacity: true,
          checkVisibilityCSS: true,
        });
      } catch {
        // Fallback if checkVisibility is not supported
        const style = window.getComputedStyle(parentElement);
        return style.display !== 'none' && style.visibility !== 'hidden' && style.opacity !== '0';
      }
    } catch (e) {
      console.warn('Error checking text node visibility:', e);
      return false;
    }
  }

  /**
   * Checks if an element is accepted.
   *
   * @param {HTMLElement} element - The element to check.
   * @returns {boolean} Whether the element is accepted.
   */
  function isElementAccepted(element) {
    if (!element || !element.tagName) return false;

    const tagName = element.tagName.toLowerCase();

    if (ALWAYS_ACCEPT_TAGS.has(tagName)) return true;

    return !LEAF_ELEMENT_DENY_LIST.has(tagName);
  }

  /**
   * Checks if an element is visible.
   *
   * @param {HTMLElement} element - The element to check.
   * @returns {boolean} Whether the element is visible.
   */
  function isElementVisible(element) {
    const style = getCachedComputedStyle(element);
    return (
      element.offsetWidth > 0 && element.offsetHeight > 0 && style?.visibility !== 'hidden' && style?.display !== 'none'
    );
  }

  /**
   * Checks if an element is interactive.
   *
   * lots of comments, and uncommented code - to show the logic of what we already tried
   *
   * One of the things we tried at the beginning was also to use event listeners, and other fancy class, style stuff -> what actually worked best was just combining most things with computed cursor style :)
   *
   * @param {HTMLElement} element - The element to check.
   */
  function isInteractiveElement(element) {
    if (!element || element.nodeType !== Node.ELEMENT_NODE) {
      return false;
    }

    // Cache the tagName and style lookups
    const tagName = element.tagName.toLowerCase();
    const style = getCachedComputedStyle(element);

    // Genius fix for almost all interactive elements
    if (tagName !== 'html' && style?.cursor && INTERACTIVE_CURSORS.has(style.cursor)) {
      return true;
    }

    // handle inputs, select, checkbox, radio, textarea, button and make sure they are not cursor style disabled/not-allowed
    if (INTERACTIVE_ELEMENT_TAGS.has(tagName)) {
      // Check for non-interactive cursor
      if (style?.cursor && NON_INTERACTIVE_CURSORS.has(style.cursor)) {
        return false;
      }

      // Check for explicit disable attributes
      for (const disableTag of EXPLICIT_DISABLE_TAGS) {
        if (
          element.hasAttribute(disableTag) ||
          element.getAttribute(disableTag) === 'true' ||
          element.getAttribute(disableTag) === ''
        ) {
          return false;
        }
      }

      // Check for disabled property on form elements
      if (element.disabled) {
        return false;
      }

      // Check for readonly property on form elements
      if (element.readOnly) {
        return false;
      }

      // Check for inert property
      if (element.inert) {
        return false;
      }

      return true;
    }

    const role = element.getAttribute('role');
    const ariaRole = element.getAttribute('aria-role');

    // Check for contenteditable attribute
    if (element.getAttribute('contenteditable') === 'true' || element.isContentEditable) {
      return true;
    }

    // Added enhancement to capture dropdown interactive elements
    if (
      element.classList &&
      (element.classList.contains('button') ||
        element.classList.contains('dropdown-toggle') ||
        element.getAttribute('data-index') ||
        element.getAttribute('data-toggle') === 'dropdown' ||
        element.getAttribute('aria-haspopup') === 'true')
    ) {
      return true;
    }

    // Basic role/attribute checks
    const hasInteractiveRole =
      INTERACTIVE_ELEMENT_TAGS.has(tagName) ||
      (role && ELEMENT_INTERACTIVE_ROLES.has(role)) ||
      (ariaRole && ELEMENT_INTERACTIVE_ROLES.has(ariaRole));

    if (hasInteractiveRole) return true;

    // check whether element has event listeners by window.getEventListeners
    try {
      if (typeof getEventListeners === 'function') {
        const listeners = getEventListeners(element);
        for (const eventType of MOUSE_EVENTS) {
          if (listeners[eventType] && listeners[eventType].length > 0) {
            return true; // Found a mouse interaction listener
          }
        }
      }

      const getEventListenersForNode =
        element?.ownerDocument?.defaultView?.getEventListenersForNode || window.getEventListenersForNode;
      if (typeof getEventListenersForNode === 'function') {
        const listeners = getEventListenersForNode(element);
        for (const eventType of INTERACTION_EVENTS) {
          for (const listener of listeners) {
            if (listener.type === eventType) {
              return true; // Found a common interaction listener
            }
          }
        }
      }
      // Fallback: Check common event attributes if getEventListeners is not available (getEventListeners doesn't work in page.evaluate context)
      for (const attr of COMMON_MOUSE_ATTRS) {
        if (element.hasAttribute(attr) || typeof element[attr] === 'function') {
          return true;
        }
      }
    } catch {
      // console.warn(`Could not check event listeners for ${element.tagName}:`, e);
      // If checking listeners fails, rely on other checks
    }

    return false;
  }

  /**
   * Checks if an element is the topmost element at its position.
   *
   * @param {HTMLElement} element - The element to check.
   * @returns {boolean} Whether the element is the topmost element at its position.
   */
  function isTopElement(element) {
    // Special case: when viewportExpansion is -1, consider all elements as "top" elements
    if (viewportExpansion === -1) {
      return true;
    }

    const rects = getCachedClientRects(element); // Replace element.getClientRects()

    if (!rects || rects.length === 0) {
      return false; // No geometry, cannot be top
    }

    let isAnyRectInViewport = false;
    for (const rect of rects) {
      // Use the same logic as isInExpandedViewport check
      if (
        rect.width > 0 &&
        rect.height > 0 &&
        !(
          // Only check non-empty rects
          (
            rect.bottom < -viewportExpansion ||
            rect.top > window.innerHeight + viewportExpansion ||
            rect.right < -viewportExpansion ||
            rect.left > window.innerWidth + viewportExpansion
          )
        )
      ) {
        isAnyRectInViewport = true;
        break;
      }
    }

    if (!isAnyRectInViewport) {
      return false; // All rects are outside the viewport area
    }

    // Find the correct document context and root element
    let doc = element.ownerDocument;

    // If we're in an iframe, elements are considered top by default
    if (doc !== window.document) {
      return true;
    }

    // For shadow DOM, we need to check within its own root context
    const shadowRoot = element.getRootNode();
    if (shadowRoot instanceof ShadowRoot) {
      const centerX = rects[Math.floor(rects.length / 2)].left + rects[Math.floor(rects.length / 2)].width / 2;
      const centerY = rects[Math.floor(rects.length / 2)].top + rects[Math.floor(rects.length / 2)].height / 2;

      try {
        const topEl = shadowRoot.elementFromPoint(centerX, centerY);
        if (!topEl) return false;

        let current = topEl;
        while (current && current !== shadowRoot) {
          if (current === element) return true;
          current = current.parentElement;
        }
        return false;
      } catch {
        return true;
      }
    }

    const margin = 5;
    const rect = rects[Math.floor(rects.length / 2)];

    // For elements in viewport, check if they're topmost. Do the check in the
    // center of the element and at the corners to ensure we catch more cases.
    const checkPoints = [
      // Initially only this was used, but it was not enough
      { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 },
      { x: rect.left + margin, y: rect.top + margin }, // top left
      // { x: rect.right - margin, y: rect.top + margin },    // top right
      // { x: rect.left + margin, y: rect.bottom - margin },  // bottom left
      { x: rect.right - margin, y: rect.bottom - margin }, // bottom right
    ];

    return checkPoints.some(({ x, y }) => {
      try {
        const topEl = document.elementFromPoint(x, y);
        if (!topEl) return false;

        let current = topEl;
        while (current && current !== document.documentElement) {
          if (current === element) return true;
          current = current.parentElement;
        }
        return false;
      } catch {
        return true;
      }
    });
  }

  /**
   * Checks if an element is within the expanded viewport.
   *
   * @param {HTMLElement} element - The element to check.
   * @param {number} viewportExpansion - The viewport expansion.
   * @returns {boolean} Whether the element is within the expanded viewport.
   */
  function isInExpandedViewport(element, viewportExpansion) {
    if (viewportExpansion === -1) {
      return true;
    }

    const rects = getCachedClientRects(element);

    if (!rects || rects.length === 0) {
      // Fallback to getBoundingClientRect if getClientRects is empty,
      // useful for elements like <svg> that might not have client rects but have a bounding box.
      const boundingRect = getCachedBoundingRect(element);
      if (!boundingRect || boundingRect.width === 0 || boundingRect.height === 0) {
        return false;
      }
      return !(
        boundingRect.bottom < -viewportExpansion ||
        boundingRect.top > window.innerHeight + viewportExpansion ||
        boundingRect.right < -viewportExpansion ||
        boundingRect.left > window.innerWidth + viewportExpansion
      );
    }

    // Check if *any* client rect is within the viewport
    for (const rect of rects) {
      if (rect.width === 0 || rect.height === 0) continue; // Skip empty rects

      if (
        !(
          rect.bottom < -viewportExpansion ||
          rect.top > window.innerHeight + viewportExpansion ||
          rect.right < -viewportExpansion ||
          rect.left > window.innerWidth + viewportExpansion
        )
      ) {
        return true; // Found at least one rect in the viewport
      }
    }

    return false; // No rects were found in the viewport
  }

  // /**
  //  * Gets the effective scroll of an element.
  //  *
  //  * @param {HTMLElement} element - The element to get the effective scroll for.
  //  * @returns {Object} The effective scroll of the element.
  //  */
  // function getEffectiveScroll(element) {
  //   let currentEl = element;
  //   let scrollX = 0;
  //   let scrollY = 0;

  //   while (currentEl && currentEl !== document.documentElement) {
  //     if (currentEl.scrollLeft || currentEl.scrollTop) {
  //       scrollX += currentEl.scrollLeft;
  //       scrollY += currentEl.scrollTop;
  //     }
  //     currentEl = currentEl.parentElement;
  //   }

  //   scrollX += window.scrollX;
  //   scrollY += window.scrollY;

  //   return { scrollX, scrollY };
  // }

  /**
   * Checks if an element is an interactive candidate.
   *
   * @param {HTMLElement} element - The element to check.
   * @returns {boolean} Whether the element is an interactive candidate.
   */
  function isInteractiveCandidate(element) {
    if (!element || element.nodeType !== Node.ELEMENT_NODE) return false;

    const tagName = element.tagName.toLowerCase();

    // Fast-path for common interactive elements
    if (INTERACTIVE_CANDIDATE_TAGS.has(tagName)) return true;

    // Quick attribute checks without getting full lists
    const hasQuickInteractiveAttr =
      element.hasAttribute('onclick') ||
      element.hasAttribute('role') ||
      element.hasAttribute('tabindex') ||
      element.hasAttribute('aria-') ||
      element.hasAttribute('data-action') ||
      element.getAttribute('contenteditable') === 'true';

    return hasQuickInteractiveAttr;
  }

  /**
   * Heuristically determines if an element should be considered as independently interactive,
   * even if it's nested inside another interactive container.
   *
   * This function helps detect deeply nested actionable elements (e.g., menu items within a button)
   * that may not be picked up by strict interactivity checks.
   *
   * @param {HTMLElement} element - The element to check.
   * @param {boolean} [isKnownInteractive=false] - Whether the caller already confirmed interactivity.
   * @returns {boolean} Whether the element is heuristically interactive.
   */
  function isHeuristicallyInteractive(element, isKnownInteractive = false) {
    if (!element || element.nodeType !== Node.ELEMENT_NODE) return false;

    // Skip non-visible elements early for performance
    if (!isElementVisible(element)) return false;

    // Check for common attributes that often indicate interactivity
    const hasInteractiveAttributes =
      element.hasAttribute('role') ||
      element.hasAttribute('tabindex') ||
      element.hasAttribute('onclick') ||
      typeof element.onclick === 'function';

    // Check for semantic class names suggesting interactivity
    const hasInteractiveClass = HEURISTIC_INTERACTIVE_CLASS_RE.test(element.className || '');

    // Determine whether the element is inside a known interactive container
    const isInKnownContainer = Boolean(element.closest('button,a,[role="button"],.menu,.dropdown,.list,.toolbar'));

    // Ensure the element has at least one visible child (to avoid marking empty wrappers)
    const hasVisibleChildren = [...element.children].some(isElementVisible);

    // Avoid highlighting elements whose parent is <body> (top-level wrappers)
    const isParentBody = element.parentElement && element.parentElement.isSameNode(document.body);

    return (
      (isKnownInteractive || isInteractiveElement(element) || hasInteractiveAttributes || hasInteractiveClass) &&
      hasVisibleChildren &&
      isInKnownContainer &&
      !isParentBody
    );
  }

  /**
   * Checks if an element likely represents a distinct interaction
   * separate from its parent (if the parent is also interactive).
   *
   * @param {HTMLElement} element - The element to check.
   * @param {boolean} [isKnownInteractive=false] - Whether the caller already confirmed interactivity.
   * @returns {boolean} Whether the element is a distinct interaction.
   */
  function isElementDistinctInteraction(element, isKnownInteractive = false) {
    if (!element || element.nodeType !== Node.ELEMENT_NODE) {
      return false;
    }

    const tagName = element.tagName.toLowerCase();
    const role = element.getAttribute('role');

    // Check if it's an iframe - always distinct boundary
    if (tagName === 'iframe') {
      return true;
    }

    // Check tag name
    if (DISTINCT_INTERACTIVE_TAGS.has(tagName)) {
      return true;
    }
    // Check interactive roles
    if (role && INTERACTIVE_ROLES.has(role)) {
      return true;
    }
    // Check contenteditable
    if (element.isContentEditable || element.getAttribute('contenteditable') === 'true') {
      return true;
    }
    // Check for common testing/automation attributes
    if (element.hasAttribute('data-testid') || element.hasAttribute('data-cy') || element.hasAttribute('data-test')) {
      return true;
    }
    // Check for explicit onclick handler (attribute or property)
    if (element.hasAttribute('onclick') || typeof element.onclick === 'function') {
      return true;
    }

    // return false

    // Check for other common interaction event listeners
    try {
      const getEventListenersForNode =
        element?.ownerDocument?.defaultView?.getEventListenersForNode || window.getEventListenersForNode;
      if (typeof getEventListenersForNode === 'function') {
        const listeners = getEventListenersForNode(element);
        for (const eventType of INTERACTION_EVENTS) {
          for (const listener of listeners) {
            if (listener.type === eventType) {
              return true; // Found a common interaction listener
            }
          }
        }
      }
      // Fallback: Check common event attributes if getEventListeners is not available (getEventListenersForNode doesn't work in page.evaluate context)
      if (COMMON_EVENT_ATTRS.some(attr => element.hasAttribute(attr))) {
        return true;
      }
    } catch {
      // console.warn(`Could not check event listeners for ${element.tagName}:`, e);
      // If checking listeners fails, rely on other checks
    }

    // if the element is not strictly interactive but appears clickable based on heuristic signals
    if (isHeuristicallyInteractive(element, isKnownInteractive)) {
      return true;
    }

    // Default to false: if it's interactive but doesn't match above,
    // assume it triggers the same action as the parent.
    return false;
  }
  // --- End distinct interaction check ---

  /**
   * Handles the logic for deciding whether to highlight an element and performing the highlight.
   * @param {
    {
        tagName: string;
        attributes: Record<string, string>;
        xpath: any;
        children: never[];
        isVisible?: boolean;
        isTopElement?: boolean;
        isInteractive?: boolean;
        isInViewport?: boolean;
        highlightIndex?: number;
        shadowRoot?: boolean;
   }} nodeData - The node data object.
   * @param {HTMLElement} node - The node to highlight.
   * @param {HTMLElement | null} parentIframe - The parent iframe node.
   * @param {boolean} isParentHighlighted - Whether the parent node is highlighted.
   * @returns {boolean} Whether the element was highlighted.
   */
  function handleHighlighting(nodeData, node, parentIframe, isParentHighlighted, isInteractive) {
    if (!isInteractive) return false; // Not interactive, definitely don't highlight

    let shouldHighlight = false;
    if (!isParentHighlighted) {
      // Parent wasn't highlighted, this interactive node can be highlighted.
      shouldHighlight = true;
    } else {
      // Parent *was* highlighted. Only highlight this node if it represents a distinct interaction.
      if (isElementDistinctInteraction(node, isInteractive)) {
        shouldHighlight = true;
      } else {
        // console.log(`Skipping highlight for ${nodeData.tagName} (parent highlighted)`);
        shouldHighlight = false;
      }
    }

    if (shouldHighlight) {
      // Check viewport status before assigning index and highlighting
      const inViewport = isInExpandedViewport(node, viewportExpansion);
      if (debugMode) {
        nodeData.isInViewport = inViewport;
      }

      // When viewportExpansion is -1, all interactive elements should get a highlight index
      // regardless of viewport status
      if (inViewport || viewportExpansion === -1) {
        nodeData.highlightIndex = highlightIndex++;

        if (doHighlightElements) {
          if (focusHighlightIndex >= 0) {
            if (focusHighlightIndex === nodeData.highlightIndex) {
              collectHighlightGeometry(node, nodeData.highlightIndex, parentIframe);
            }
          } else {
            collectHighlightGeometry(node, nodeData.highlightIndex, parentIframe);
          }
        }
        // Report the assignment regardless of whether an overlay was drawn:
        // handleHighlighting's return value feeds `isParentHighlighted` for
        // descendants, which decides whether a nested interactive element is
        // "distinct" and gets its own ref. Returning false when overlays are
        // disabled changes ref numbering — it must not depend on the visual.
        return true;
      } else {
        // console.log(`Skipping highlight for ${nodeData.tagName} (outside viewport)`);
      }
    }

    return false; // Did not highlight
  }

  /**
   * Creates a node data object for a given node and its descendants.
   *
   * @param {HTMLElement} node - The node to process.
   * @param {HTMLElement | null} parentIframe - The parent iframe node.
   * @param {boolean} isParentHighlighted - Whether the parent node is highlighted.
   * @returns {string | null} The ID of the node data object, or null if the node is not processed.
   */
  const MAX_DEPTH = 100;
  let visitedNodes;

  function buildDomTree(node, parentIframe = null, isParentHighlighted = false, depth = 0) {
    // Initialize visited nodes tracking on first call
    if (!visitedNodes) {
      visitedNodes = new WeakSet();
    }

    // Prevent infinite recursion
    if (depth > MAX_DEPTH) {
      return null;
    }

    // Fast rejection checks first
    if (
      !node ||
      node.id === HIGHLIGHT_CONTAINER_ID ||
      (node.nodeType !== Node.ELEMENT_NODE && node.nodeType !== Node.TEXT_NODE)
    ) {
      return null;
    }

    // Prevent circular references (only for valid nodes)
    if (node.nodeType === Node.ELEMENT_NODE && visitedNodes.has(node)) {
      return null;
    }
    if (node.nodeType === Node.ELEMENT_NODE) {
      visitedNodes.add(node);
    }

    // Special handling for root node (body)
    if (node === document.body) {
      const children = [];
      const nodeData = {
        tagName: 'body',
      };
      if (debugMode) {
        nodeData.attributes = {};
        nodeData.xpath = '/body';
      }

      // Process children of body
      for (const child of Array.from(node.childNodes)) {
        const domElement = buildDomTree(child, parentIframe, false, depth + 1); // Body's children have no highlighted parent initially
        if (domElement) children.push(domElement);
      }

      if (children.length > 0 || debugMode) {
        nodeData.children = children;
      }

      const id = `${ID.current++}`;
      DOM_HASH_MAP[id] = nodeData;
      return id;
    }

    // Early bailout for non-element nodes except text
    if (node.nodeType !== Node.ELEMENT_NODE && node.nodeType !== Node.TEXT_NODE) {
      return null;
    }

    // Process text nodes
    if (node.nodeType === Node.TEXT_NODE) {
      const textContent = node.textContent?.trim();
      if (!textContent) {
        return null;
      }

      // Only check visibility for text nodes that might be visible
      const parentElement = node.parentElement;
      if (!parentElement || parentElement.tagName.toLowerCase() === 'script') {
        return null;
      }

      const id = `${ID.current++}`;
      const textNodeData = {
        type: 'TEXT_NODE',
        text: textContent,
      };
      if (debugMode) {
        textNodeData.isVisible = isTextNodeVisible(node);
      }
      DOM_HASH_MAP[id] = textNodeData;
      return id;
    }

    // Quick checks for element nodes
    if (node.nodeType === Node.ELEMENT_NODE && !isElementAccepted(node)) {
      return null;
    }

    // Early viewport check - only filter out elements clearly outside viewport
    // The getBoundingClientRect() of the Shadow DOM host element may return width/height = 0
    if (viewportExpansion !== -1 && !node.shadowRoot) {
      const rect = getCachedBoundingRect(node); // Keep for initial quick check
      const style = getCachedComputedStyle(node);

      // Skip viewport check for fixed/sticky elements as they may appear anywhere
      const isFixedOrSticky = style && (style.position === 'fixed' || style.position === 'sticky');

      // Check if element has actual dimensions using offsetWidth/Height (quick check)
      const hasSize = node.offsetWidth > 0 || node.offsetHeight > 0;

      // Use getBoundingClientRect for the quick OUTSIDE check.
      // isInExpandedViewport will do the more accurate check later if needed.
      if (
        !rect ||
        (!isFixedOrSticky &&
          !hasSize &&
          (rect.bottom < -viewportExpansion ||
            rect.top > window.innerHeight + viewportExpansion ||
            rect.right < -viewportExpansion ||
            rect.left > window.innerWidth + viewportExpansion))
      ) {
        // console.log("Skipping node outside viewport (quick check):", node.tagName, rect);
        return null;
      }
    }

    /**
     * @type {
      {
          tagName: string;
          attributes: Record<string, string | null>;
          xpath: any;
          children: never[];
          isVisible?: boolean;
          isTopElement?: boolean;
          isInteractive?: boolean;
          isInViewport?: boolean;
          highlightIndex?: number;
          shadowRoot?: boolean;
      }
    } nodeData - The node data object.
     */
    const tagName = node.tagName.toLowerCase();
    const children = [];
    const nodeData = {
      tagName,
    };
    if (debugMode) {
      nodeData.attributes = {};
    }

    // Get attributes for interactive elements or potential text containers
    if (
      isInteractiveCandidate(node) ||
      tagName === 'iframe' ||
      tagName === 'body'
    ) {
      const attributeNames = node.getAttributeNames?.() || [];
      let attrs = nodeData.attributes;
      for (const name of attributeNames) {
        if (!debugMode && !CONSUMED_ATTRIBUTES.has(name)) continue;
        if (!attrs) {
          attrs = {};
          nodeData.attributes = attrs;
        }
        attrs[name] = node.getAttribute(name);
      }

      // The `value` attribute only holds the default value; React-controlled
      // inputs/textarea update the live DOM property instead, so after typing
      // the attribute can be absent/stale and the snapshot would otherwise
      // show the placeholder (#201). Capture the current property separately;
      // the daemon decides whether to display or mask it. `undefined` (old
      // script / inaccessible node) leaves the attribute fallback intact.
      if (tagName === 'input' || tagName === 'textarea') {
        try {
          if (typeof node.value === 'string') {
            nodeData.liveValue = node.value;
          }
        } catch {
          // Reading the value can throw for a detached/cross-origin node;
          // fall back to the copied attributes.
        }
      }
    }

    let nodeWasHighlighted = false;
    // Perform visibility, interactivity, and highlighting checks
    if (node.nodeType === Node.ELEMENT_NODE) {
      const isVisible = isElementVisible(node); // isElementVisible uses offsetWidth/Height, which is fine
      if (debugMode) nodeData.isVisible = isVisible;
      if (isVisible) {
        const isTop = isTopElement(node);
        if (debugMode) nodeData.isTopElement = isTop;

        // Special handling for ARIA menu containers - check interactivity even if not top element
        const role = node.getAttribute('role');
        const isMenuContainer = role === 'menu' || role === 'menubar' || role === 'listbox';

        if (isTop || isMenuContainer) {
          const isInteractive = isInteractiveElement(node);
          if (debugMode) nodeData.isInteractive = isInteractive;
          // Call the dedicated highlighting function
          nodeWasHighlighted = handleHighlighting(nodeData, node, parentIframe, isParentHighlighted, isInteractive);
        }
      }
    }

    // Defer path and rootChain computation until highlighting is decided:
    // convertBuildDomTreeResult only reads xpath/rootChain for highlighted refs.
    if (nodeWasHighlighted || debugMode) {
      nodeData.xpath = getXPathTree(node, true);
      // Shadow-hosted elements carry the whole chain, not a path: `xpath` above
      // stops at the boundary and lost the segment that sits directly under the
      // shadow root, and the daemon cannot rebuild the chain from the flat node
      // map (a projected child's host is not on its parentNode chain).
      const rootChain = getRootChain(node);
      if (rootChain) nodeData.rootChain = rootChain;
    }

    // Process children, with special handling for iframes and rich text editors
    if (node.tagName) {
      // Handle iframes
      if (tagName === 'iframe') {
        const rect = getCachedBoundingRect(node);
        if (debugMode) {
          nodeData.attributes['computedHeight'] = String(Math.ceil(rect.height));
          nodeData.attributes['computedWidth'] = String(Math.ceil(rect.width));
        }

        // Check if iframe should be skipped (invisible tracking/ad iframes)
        const shouldSkipIframe =
          // Invisible iframes (1x1 pixel or similar)
          (rect.width <= 1 && rect.height <= 1) ||
          // Positioned off-screen
          rect.left < -1000 ||
          rect.top < -1000;

        // Early detection for sandboxed iframes
        const sandbox = node.getAttribute('sandbox');
        const isSandboxed = sandbox !== null;
        const isRestrictiveSandbox = isSandboxed && !sandbox.includes('allow-same-origin');

        if (shouldSkipIframe) {
          // Skip processing invisible/tracking iframes entirely
          if (debugMode) {
            nodeData.attributes['skipped'] = 'invisible-tracking-iframe';
          }
        } else if (isRestrictiveSandbox) {
          // Set error directly for sandboxed iframes we know will fail
          if (debugMode) {
            nodeData.attributes['error'] = 'Cross-origin iframe access blocked by sandbox';
          }
        } else {
          // Only attempt access for iframes that might succeed
          try {
            const iframeDoc = node.contentDocument || node.contentWindow?.document;
            if (iframeDoc && iframeDoc.childNodes) {
              for (const child of Array.from(iframeDoc.childNodes)) {
                const domElement = buildDomTree(child, node, false, depth + 1);
                if (domElement) children.push(domElement);
              }
            }
          } catch (e) {
            if (debugMode) {
              nodeData.attributes['error'] = e.message;
            }
            // Only log unexpected errors, not predictable ones
            if (!e.message.includes('cross-origin') && !e.message.includes('origin "null"')) {
              console.warn('Unable to access iframe:', e);
            }
          }
        }
      }
      // Handle rich text editors and contenteditable elements
      else if (
        node.isContentEditable ||
        node.getAttribute('contenteditable') === 'true' ||
        node.id === 'tinymce' ||
        node.classList.contains('mce-content-body') ||
        (tagName === 'body' && node.getAttribute('data-id')?.startsWith('mce_'))
      ) {
        // Process all child nodes to capture formatted text
        for (const child of Array.from(node.childNodes)) {
          const domElement = buildDomTree(child, parentIframe, nodeWasHighlighted, depth + 1);
          if (domElement) children.push(domElement);
        }
      } else {
        // Handle shadow DOM
        if (node.shadowRoot) {
          if (debugMode) nodeData.shadowRoot = true;
          for (const child of Array.from(node.shadowRoot.childNodes)) {
            const domElement = buildDomTree(child, parentIframe, nodeWasHighlighted, depth + 1);
            if (domElement) children.push(domElement);
          }
        }
        // Handle regular elements
        for (const child of Array.from(node.childNodes)) {
          // Pass the highlighted status of the *current* node to its children
          const passHighlightStatusToChild = nodeWasHighlighted || isParentHighlighted;
          const domElement = buildDomTree(child, parentIframe, passHighlightStatusToChild, depth + 1);
          if (domElement) children.push(domElement);
        }
      }
    }

    // Skip empty anchor tags only if they have no dimensions and no children
    if (tagName === 'a' && children.length === 0 && !node.getAttribute('href')) {
      // Check if the anchor has actual dimensions
      const rect = getCachedBoundingRect(node);
      const hasSize = (rect && rect.width > 0 && rect.height > 0) || node.offsetWidth > 0 || node.offsetHeight > 0;

      if (!hasSize) {
        return null;
      }
    }

    if (children.length > 0 || debugMode) {
      nodeData.children = children;
    }

    const id = `${ID.current++}`;
    DOM_HASH_MAP[id] = nodeData;
    return id;
  }

  // Reset visited nodes for new DOM tree build
  visitedNodes = null;

  // Scoped snapshot (#116): with `rootSelector` the tree is built only from the
  // subtrees rooted at the elements the CSS selector matches, so callers get
  // CSS semantics and a scope, not the whole page.
  if (typeof args.rootSelector === 'string' && args.rootSelector.trim()) {
    // An invalid selector throws here; the daemon surfaces that as the command
    // error instead of silently falling back to the full page.
    const matches = Array.from(document.querySelectorAll(args.rootSelector));
    const rootIds = [];
    for (const match of matches) {
      // Nested matches dedupe through visitedNodes: a matched element inside an
      // already-built subtree returns null and is not reported twice.
      const id = buildDomTree(match);
      if (id) rootIds.push(id);
    }
    if (doHighlightElements) {
      renderPendingHighlights();
    }
    DOM_CACHE.clearCache();
    return { rootId: rootIds[0] ?? null, rootIds, matched: matches.length, map: DOM_HASH_MAP };
  }

  const rootId = buildDomTree(document.body);

  if (doHighlightElements) {
    renderPendingHighlights();
  }

  // Clear the cache before starting
  DOM_CACHE.clearCache();

  return { rootId, map: DOM_HASH_MAP };
};
})();
