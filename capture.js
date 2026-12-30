const TILE_SIZE = 2048;
const MAX_PIXELS = 64_000_000;
const MAX_SIDE = 32767;

export function capturePlan(width, height, pixelRatio = 1, tiled = false, zoom = 1) {
  if (![width, height, pixelRatio, zoom].every((value) => Number.isFinite(value) && value > 0)) {
    throw new Error("The page has no capturable area.");
  }
  width = Math.ceil(width * pixelRatio);
  height = Math.ceil(height * pixelRatio);
  const size = tiled ? 1536 : TILE_SIZE;
  const step = tiled ? size - 64 : size;
  const columns = Math.max(1, Math.ceil((width - size) / step) + 1);
  const rows = Math.max(1, Math.ceil((height - size) / step) + 1);
  if (columns * rows > 256) {
    throw new Error("This page is too large to capture safely. Use text or PDF, or capture a shorter page.");
  }
  if (!tiled && (width > MAX_SIDE || height > MAX_SIDE || width * height > MAX_PIXELS)) {
    throw new Error("This page is too large for one lossless PNG. Choose AI tiles (ZIP), PDF, or text. No pixels were reduced.");
  }
  const tiles = [];
  for (let row = 0; row < rows; row++) {
    const y = row * step;
    for (let column = 0; column < columns; column++) {
      const x = column * step;
      const tileWidth = Math.min(size, width - x);
      const tileHeight = Math.min(size, height - y);
      tiles.push({
        // Released Chrome truncates fractional DIP sizes before applying display scale.
        clip: {x: x / pixelRatio * zoom, y: y / pixelRatio * zoom, width: Math.ceil(tileWidth / pixelRatio * zoom), height: Math.ceil(tileHeight / pixelRatio * zoom), scale: 1},
        destination: {x, y, width: tileWidth, height: tileHeight},
      });
    }
  }
  return {width, height, pixelRatio, tiles};
}

export function screenshotFilename(title, extension = "png") {
  // eslint-disable-next-line no-control-regex -- Windows filenames cannot contain control characters.
  const name = (title || "page").normalize("NFC").replace(/[<>:"/\\|?*\u0000-\u001f]/g, "-").replace(/[. ]+$/g, "").trim().slice(0, 100).replace(/[. ]+$/g, "").toWellFormed();
  return `page-copy-${name || "page"}.${extension}`;
}

export function readPage(includeText = true) {
  const body = includeText && document.body && [document.documentElement, document.body].every((node) => getComputedStyle(node).display !== "none") ? document.body : null;
  const text = includeText ? `${document.title}\n${location.href}\n\n${body?.innerText || ""}` : "";
  if (text.length > 8_000_000) return {error: "The page text exceeds the safe export limit. Capture a shorter page."};
  return {pixelRatio: window.devicePixelRatio, text};
}

// Many apps keep the document one screen tall and scroll an inner panel. Grow that panel so the document contains all of it.
export function expandPanel(maxHeight) {
  const root = document.scrollingElement || document.documentElement;
  const hidden = (node) => node.scrollHeight - node.clientHeight;
  // A document that scrolls on its own already exposes its content.
  if (hidden(root) > root.clientHeight / 4) return;
  // Named form controls can mask a form's own properties.
  const native = (prototype, name) => {
    const {get} = Object.getOwnPropertyDescriptor(prototype, name);
    return (node) => get.call(node);
  };
  const parentOf = native(Node.prototype, "parentNode");
  const childrenOf = native(Element.prototype, "children");
  const htmlStyle = native(HTMLElement.prototype, "style");
  const styleOf = (node) => node instanceof HTMLElement ? htmlStyle(node) : node.style;
  const scrolls = (node) => ["auto", "scroll"].includes(getComputedStyle(node).overflowY);
  const path = (node) => {
    const nodes = [];
    while (node instanceof Element && node !== document.documentElement) {
      nodes.push(node);
      const parent = parentOf(node);
      node = node.assignedSlot || (parent instanceof ShadowRoot ? parent.host : parent);
    }
    return nodes;
  };
  const candidates = [];
  const positions = new Map();
  const roots = [document];
  for (const tree of roots) {
    const elements = document.createNodeIterator(tree, NodeFilter.SHOW_ELEMENT);
    for (let node; (node = elements.nextNode());) {
      if (node.shadowRoot instanceof ShadowRoot) roots.push(node.shadowRoot);
      if (node === root || node === document.documentElement) continue;
      // Growing the panel can stretch its neighbors and clamp their scroll positions too.
      if (node.scrollLeft || node.scrollTop) positions.set(node, {left: node.scrollLeft, top: node.scrollTop});
      if (hidden(node) <= 1 || !scrolls(node)) continue;
      const box = node.getBoundingClientRect();
      const area = Math.max(0, Math.min(box.right, innerWidth) - Math.max(box.left, 0)) * Math.max(0, Math.min(box.bottom, innerHeight) - Math.max(box.top, 0));
      // Sidebars and widgets stay as they are. Fully transparent menus can cover the screen.
      if (area < innerWidth * innerHeight / 3 || !node.checkVisibility({checkOpacity: true, checkVisibilityCSS: true})) continue;
      candidates.push({node, area, parents: path(node)});
    }
  }
  // Follow the largest panel inward. Growing the innermost one also grows the panels around it.
  let panel;
  for (let rest = candidates; rest.length; rest = rest.filter(({node, parents}) => node !== panel && parents.includes(panel))) {
    panel = rest.reduce((largest, next) => next.area > largest.area ? next : largest).node;
  }
  if (!panel) return;

  const chain = path(panel);
  const scrollers = new Set(chain.filter(scrolls));
  for (const node of scrollers) positions.set(node, {left: node.scrollLeft, top: node.scrollTop});
  const changes = new Map();
  let fittedHeight = 0;
  // CSSOM reads an empty longhand when its shorthand uses var().
  const shorthands = {"overflow-y": "overflow", "transition-property": "transition", top: "inset", right: "inset", bottom: "inset", left: "inset"};
  const set = (node, styles) => {
    if (!changes.has(node)) changes.set(node, {bare: !node.hasAttribute("style"), properties: new Map()});
    const {properties} = changes.get(node);
    const style = styleOf(node);
    const read = (name) => [name, style.getPropertyValue(name), style.getPropertyPriority(name)];
    // Read every value first. Setting one longhand breaks the shorthand for the others.
    for (const name of Object.keys(styles)) {
      if (properties.has(name)) continue;
      const longhand = read(name);
      const shorthand = shorthands[name] && read(shorthands[name]);
      properties.set(name, {original: !longhand[1] && shorthand?.[1] ? shorthand : longhand});
    }
    for (const [name, value] of Object.entries(styles)) {
      style.setProperty(name, value, "important");
      properties.get(name).applied = style.getPropertyValue(name);
    }
  };
  const undo = () => {
    for (const [node, {bare, properties}] of changes) {
      const style = styleOf(node);
      for (const [name, {original, applied}] of properties) {
        // Keep a value that the page set during capture.
        if (style.getPropertyValue(name) === applied && style.getPropertyPriority(name) === "important") style.setProperty(...original);
      }
      if (bare && node.getAttribute("style") === "") node.removeAttribute("style");
    }
    changes.clear();
  };
  // Measure again after lazy or deferred content changes size. Returns whether content is still cut off.
  const fit = () => {
    undo();
    for (const node of chain) {
      set(node, {"transition-property": "none"});
      if (scrollers.has(node)) set(node, {"overflow-y": "hidden"});
    }
    // Chrome hides scrollbars while it captures. A new document scrollbar would change the width between tiles.
    const html = document.documentElement;
    if (getComputedStyle(html).overflowY !== "visible" || !document.body || getComputedStyle(document.body).overflowY === "visible") set(html, {"overflow-y": "hidden"});
    const before = chain.map(hidden);
    const children = [...childrenOf(panel)].flatMap((node) => node instanceof HTMLSlotElement ? node.assignedElements({flatten: true}) : node)
      .filter(styleOf).map((node) => [node, getComputedStyle(node).height]);
    for (const [index, node] of chain.entries()) {
      // Fixed panels neither extend the document nor move with it.
      if (getComputedStyle(node).position === "fixed") {
        const box = node.getBoundingClientRect();
        const {width, height} = getComputedStyle(node);
        set(node, {position: "absolute", isolation: "isolate", width, height, top: "0px", left: "0px", right: "auto", bottom: "auto"});
        const moved = node.getBoundingClientRect();
        set(node, {top: `${box.top - moved.top - window.scrollY}px`, left: `${box.left - moved.left - window.scrollX}px`});
      }
      const growth = Math.min(hidden(node) - (scrollers.has(node) ? 0 : before[index]), maxHeight - node.clientHeight);
      if (growth <= 0) continue;
      const height = `${parseFloat(getComputedStyle(node).height) + growth}px`;
      set(node, {height, "min-height": height, "max-height": "none"});
      // Full-height sections must keep the height of one screen instead of growing with the panel.
      if (node === panel) for (const [child, size] of children) {
        if (getComputedStyle(child).height !== size) set(child, {"transition-property": "none", height: size, "min-height": size, "max-height": size});
      }
    }
    fittedHeight = panel.scrollHeight;
    return hidden(panel) > 1;
  };
  // The fixed height hides later growth from the document. A panel at the limit cannot grow further.
  const grew = () => panel.clientHeight < maxHeight && panel.scrollHeight > fittedHeight + 1;
  const restore = () => {
    const changed = [...changes.keys()];
    undo();
    // A height transition would keep the panel tall for a moment and clamp its scroll position.
    for (const node of changed) set(node, {"transition-property": "none"});
    for (const [node, position] of positions) node.scrollTo({...position, behavior: "instant"});
    undo();
    window.removeEventListener("pagehide", restore);
    delete globalThis.pageCopyPanel;
  };
  globalThis.pageCopyPanel = {fit, grew, restore};
  window.addEventListener("pagehide", restore);
  fit();
}

// Runs in Chrome's isolated world.
export async function preparePage() {
  const position = {x: window.scrollX, y: window.scrollY};
  const style = document.createElement("style");
  style.textContent = "html, body { scroll-behavior: auto !important; scroll-snap-type: none !important; overflow-anchor: none !important; }";
  document.documentElement.append(style);
  const deadline = Date.now() + 20_000;
  const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const waitForViewport = async () => {
    const start = performance.now();
    if (!document.hidden) await new Promise((resolve) => {
      const done = () => {
        cancelAnimationFrame(frame);
        clearTimeout(timer);
        document.removeEventListener("visibilitychange", done);
        resolve();
      };
      const frame = requestAnimationFrame(done);
      const timer = setTimeout(done, deadline - Date.now());
      document.addEventListener("visibilitychange", done);
    });
    // Yield past layout for IntersectionObserver, even when a frame takes longer than the usual visit.
    await delay(Math.max(0, 50 - (performance.now() - start)));
  };
  const imageEvents = new AbortController();
  const warnings = [];
  try {
    // Visit the initial document once; infinite feeds must not move the finish line.
    const viewport = document.scrollingElement || document.documentElement;
    const {scrollWidth: width, scrollHeight: height} = viewport;
    let xDirection = 1;
    let yDirection = 1;
    if (width > viewport.clientWidth || height > viewport.clientHeight) {
      // Body styles can reverse either axis, and the origin can round above zero at fractional zoom.
      window.scrollTo({left: -viewport.clientWidth, top: -viewport.clientHeight, behavior: "instant"});
      if (window.scrollX < 0) xDirection = -1;
      if (window.scrollY < 0) yDirection = -1;
    }
    scan:
    for (let y = 0; ; y += Math.max(1, viewport.clientHeight * 0.8)) {
      for (let x = 0; ; x += Math.max(1, viewport.clientWidth * 0.8)) {
        if (Date.now() > deadline) {
          warnings.push("Lazy loading stopped after 20 seconds. The export contains the currently loaded page; some resources may be missing.");
          break scan;
        }
        window.scrollTo({left: x * xDirection, top: y * yDirection, behavior: "instant"});
        await waitForViewport();
        if (x + viewport.clientWidth >= width) break;
      }
      if (y + viewport.clientHeight >= height) break;
    }
    // document.images stops at shadow boundaries. Visit each open tree once after lazy loading.
    const resources = [document.fonts.ready];
    const imageSources = new Set();
    const roots = [document];
    for (const root of roots) {
      const elements = document.createNodeIterator(root, NodeFilter.SHOW_ELEMENT);
      for (let node; (node = elements.nextNode());) {
        if (node.shadowRoot instanceof ShadowRoot) roots.push(node.shadowRoot);
        if (!(node instanceof HTMLImageElement) || node.complete) continue;
        imageSources.add(node.currentSrc || node.src);
        if (!node.checkVisibility()) continue;
        resources.push(new Promise((resolve) => {
          node.addEventListener("load", resolve, {once: true, signal: imageEvents.signal});
          node.addEventListener("error", resolve, {once: true, signal: imageEvents.signal});
        }));
      }
    }
    // CSS images have no element load event. Observe the page's own requests without fetching them again.
    const waitForBackgroundImages = async () => {
      const start = performance.now();
      const urls = await chrome.runtime.sendMessage({target: "pending-images"});
      if (imageEvents.signal.aborted) return;
      if (!urls) {
        warnings.push("Chrome could not check for loading background images. Some may be missing.");
        return;
      }
      const pending = new Set(urls.filter((url) => !imageSources.has(url)));
      if (!pending.size) return;
      return new Promise((resolve) => {
        const observer = new PerformanceObserver((entries) => {
          // A previous request for the same URL does not complete this one.
          for (const entry of entries.getEntries()) if (entry.responseEnd >= start) pending.delete(entry.name);
          if (!pending.size) resolve();
        });
        imageEvents.signal.addEventListener("abort", () => observer.disconnect(), {once: true});
        observer.observe({type: "resource", buffered: true});
      });
    };
    if (globalThis.chrome?.runtime?.id) resources.push(waitForBackgroundImages());
    const loaded = await Promise.race([
      Promise.all(resources).then(() => true),
      delay(3000).then(() => false),
    ]);
    if (!loaded) warnings.push("Some images or fonts are still loading. The export contains the resources available now.");
    const clipped = globalThis.pageCopyPanel?.fit();
    if (clipped || viewport.scrollHeight > height || viewport.scrollWidth > width) warnings.push("The page grew while loading. Newly added or virtualized content may be incomplete.");
    window.scrollTo({left: 0, top: 0, behavior: "instant"});
    await delay(150);
    return {position, warnings};
  } catch (error) {
    window.scrollTo({left: position.x, top: position.y, behavior: "instant"});
    return {position, error: error.message};
  } finally {
    imageEvents.abort();
    style.remove();
  }
}

export function restorePage(position) {
  window.scrollTo({left: position.x, top: position.y, behavior: "instant"});
}

// Chrome can skip offscreen content-visibility: auto descendants even in a full-page screenshot.
export function prepareScreenshot(attribute, css) {
  // Keep the nodes in the isolated world so detached sections can also be restored.
  const marked = new Set();
  // Named form controls can mask a form's parentNode property.
  const getParent = Object.getOwnPropertyDescriptor(Node.prototype, "parentNode").get;
  const sheet = new CSSStyleSheet();
  sheet.replaceSync(css);
  const inDocument = (node) => {
    let root = node.getRootNode();
    while (root instanceof ShadowRoot && root.mode === "open") root = root.host.getRootNode();
    return root === document;
  };
  // A component may move into another document or a closed shadow tree during capture.
  const release = (all) => {
    for (const node of marked) {
      if (!all && inDocument(node)) continue;
      if (node instanceof ShadowRoot) node.adoptedStyleSheets = node.adoptedStyleSheets.filter((style) => style !== sheet);
      else node.removeAttribute(attribute);
      marked.delete(node);
    }
  };
  const scan = (subtrees) => {
    const additions = new Map();
    const covered = new Map();
    const path = [];
    for (const subtree of subtrees) {
      if (!inDocument(subtree)) continue;
      // Reuse shared ancestor paths within this delivery, including across open shadow roots.
      if (subtrees.size > 1) {
        let ancestor = getParent.call(subtree);
        while (ancestor && !subtrees.has(ancestor) && !covered.has(ancestor)) {
          path.push(ancestor);
          ancestor = ancestor instanceof ShadowRoot ? ancestor.host : getParent.call(ancestor);
        }
        const skip = ancestor !== null && (subtrees.has(ancestor) || covered.get(ancestor));
        while (path.length) covered.set(path.pop(), skip);
        if (skip) continue;
      }
      if (subtree === document || subtree instanceof ShadowRoot) observer.observe(subtree, {subtree: true, childList: true});
      const elements = document.createNodeIterator(subtree, NodeFilter.SHOW_ELEMENT);
      for (let node; (node = elements.nextNode());) {
        if (node.shadowRoot) subtrees.add(node.shadowRoot);
        // A clone can carry our marker, and the page may have hidden a previously deferred section.
        if (node.hasAttribute(attribute)) node.removeAttribute(attribute);
        const computed = getComputedStyle(node);
        if (computed.contentVisibility !== "auto" || !node.checkVisibility()) continue;
        const contain = computed.contain;
        let size = "";
        if (contain.includes("inline-size")) size = "inline-size";
        else if (contain.includes("size") || contain === "strict") size = "size";
        additions.set(node, size);
      }
    }
    // Document styles cannot reach into a component's shadow tree.
    for (const [node, size] of additions) {
      const root = node.getRootNode();
      if (root instanceof ShadowRoot && !marked.has(root)) {
        root.adoptedStyleSheets.push(sheet);
        marked.add(root);
      }
      marked.add(node);
      observer.observe(node, {attributeFilter: ["class", "style", "hidden"]});
      node.setAttribute(attribute, size);
    }
  };
  // Replacing a section between tiles need not change the document dimensions.
  const observer = new MutationObserver((records) => {
    const changed = new Set();
    let removed = false;
    for (const record of records) {
      if (record.type === "attributes") changed.add(record.target);
      for (const node of record.addedNodes) if (node.nodeType === Node.ELEMENT_NODE) changed.add(node);
      for (const node of record.removedNodes) if (node.nodeType === Node.ELEMENT_NODE) removed = true;
    }
    if (removed) release(false);
    if (changed.size) scan(changed);
  });

  const restore = () => {
    observer.disconnect();
    release(true);
    window.removeEventListener("pagehide", restore);
    delete globalThis.restorePageCopyContent;
  };
  globalThis.restorePageCopyContent = restore;
  window.addEventListener("pagehide", restore);
  scan(new Set([document]));
  return {pixelRatio: window.devicePixelRatio};
}

export function waitForPaint() {
  return new Promise((resolve) => {
    let frame;
    const done = () => { clearTimeout(timer); cancelAnimationFrame(frame); resolve(); };
    const timer = setTimeout(done, 250);
    frame = requestAnimationFrame(() => { frame = requestAnimationFrame(done); });
  });
}
