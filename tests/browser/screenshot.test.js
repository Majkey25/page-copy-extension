import assert from "node:assert/strict";
import {createServer} from "node:http";
import {mkdir, mkdtemp, readFile, rm, writeFile} from "node:fs/promises";
import {resolve, sep} from "node:path";
import {setTimeout as delay} from "node:timers/promises";
import test, {before, after} from "node:test";
import {chromium} from "playwright";
import {unzipSync} from "fflate";
import {FORMATS} from "../../formats.js";
import {preparePage, readPage, restorePage} from "../../capture.js";
import {readExport} from "../../page-data.js";
import {pathToFileURL} from "node:url";

const root = resolve(import.meta.dirname, "../..");
const extension = resolve(root, "dist/page-copy-extension");
const temporary = resolve(root, ".reference/tmp");

async function waitFor(read, timeout = 60_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const result = await read();
    if (result) return result;
    await delay(100);
  }
  throw new Error("Timed out waiting for the real browser workflow.");
}

async function verifyExport(context, source, bytes, format, origin, partial, filename) {
  const text = bytes.toString("utf8");
  if (format === "md") {
    assert.match(text, /## Export tools/);
    assert.ok(text.includes(`[source link](${origin}/details?example=1)`));
    assert.match(text, /Visible child/);
    assert.match(text, /Visible summary/);
    assert.match(text, /\| Item \| Value \|/);
    assert.match(text, /```js\r?\nconst greeting/);
    assert.ok(!text.includes("HIDDEN TEXT MUST NOT LEAK"));
    assert.ok(!text.includes("exportScriptRan"));
  } else if (format === "json") {
    const page = JSON.parse(text);
    assert.equal(page.schemaVersion, 1);
    assert.equal(page.url, `${origin}/fixture`);
    assert.ok(page.headings.some((heading) => heading.level === 2 && heading.text === "Export tools"));
    assert.ok(page.links.some((link) => link.url === `${origin}/details?example=1`));
    assert.ok(page.links.some((link) => link.url === `${origin}/vector-link`));
    assert.deepEqual(page.tables[0].rows, [["Item", "Value"], ["Žluťoučký", "1.25"]]);
    assert.ok(!text.includes("HIDDEN TEXT MUST NOT LEAK"));
  } else if (format === "html") {
    assert.match(text, /^<!doctype html>/);
    assert.match(text, /Content-Security-Policy/);
    assert.match(text, /default-src 'none'/);
    assert.match(text, /window.exportScriptRan = true/);
    assert.ok(text.includes(`<base href="${origin}/fixture">`));
  } else if (format === "mhtml") {
    assert.match(text, /Content-Type: multipart\/related/);
    assert.match(text, /Content-Type: image\/svg\+xml/);
    assert.match(text, /Content-Type: text\/css/);
  } else {
    const entries = unzipSync(bytes);
    const manifest = JSON.parse(new TextDecoder().decode(entries["manifest.json"]));
    assert.deepEqual(manifest.files.map((file) => file.name).sort(), Object.keys(entries).filter((name) => name !== "manifest.json").sort());
    for (const file of manifest.files) assert.equal(entries[file.name].length, file.bytes);
    if (partial === "svg") assert.equal(entries["svg/svg-001.svg"], undefined);
    else {
      const svg = new TextDecoder().decode(entries["svg/svg-001.svg"]);
      assert.match(svg, /<svg[^>]+xmlns="http:\/\/www.w3.org\/2000\/svg"/);
      assert.match(svg, /<path[^>]+fill="#123456"/);
      assert.doesNotMatch(svg, /<script|onload=|svgScriptRan|svgEventRan/);
      assert.equal(await source.evaluate((svg) => new DOMParser().parseFromString(svg, "image/svg+xml").querySelector("parsererror")?.textContent, svg), undefined);
    }
    if (format === "bundle") {
      assert.equal(manifest.source, `${origin}/fixture`);
      for (const type of ["md", "json", "html", "mhtml"]) await verifyExport(context, source, Buffer.from(entries[`page.${type}`]), type, origin);
      assert.match(new TextDecoder().decode(entries["page.txt"]), /FINAL PIXEL/);
      assert.equal(Buffer.from(entries["page.pdf"]).subarray(0, 5).toString(), "%PDF-");
      if (partial === "resize") assert.ok(manifest.warnings.some((warning) => warning.format === "png" && /kept growing/.test(warning.reason)));
      else if (partial === "loading") assert.ok(manifest.warnings.some((warning) => warning.format === "preparation" && /images.*load/i.test(warning.reason)));
      else if (partial === "svg") assert.ok(manifest.warnings.some((warning) => warning.format === "svg" && /128/.test(warning.reason)));
      else assert.deepEqual(manifest.warnings, []);
      const manifestTiles = JSON.parse(new TextDecoder().decode(entries["tiles.json"]));
      if (partial === "resize") assert.equal(manifestTiles.height, await source.evaluate(() => document.body.scrollHeight - 300));
      for (const tile of manifestTiles.tiles) {
        assert.equal(Buffer.from(entries[tile.name]).readUInt32BE(16), tile.width);
        assert.equal(Buffer.from(entries[tile.name]).readUInt32BE(20), tile.height);
      }
    }
  }
  if (filename && ["html", "mhtml"].includes(format)) {
    const offline = await context.newPage();
    try {
      if (format === "mhtml") await context.setOffline(true);
      await offline.goto(pathToFileURL(filename).href);
      assert.match(await offline.locator("body").innerText(), /FINAL PIXEL/);
      if (format === "html") assert.deepEqual(await offline.evaluate(() => [window.exportScriptRan, window.headOrderScriptRan, window.svgScriptRan, window.svgEventRan]), [undefined, undefined, undefined, undefined], "Saved HTML must not execute source scripts or handlers, including markup before <head>.");
      if (format === "mhtml") {
        assert.equal(await offline.locator("h2").evaluate((node) => getComputedStyle(node).color), "rgb(12, 34, 56)");
        assert.equal(await offline.locator("#lazy").evaluate((image) => image.complete && image.naturalWidth), 128);
      }
    } finally { await context.setOffline(false); await offline.close(); await source.bringToFront(); }
  }
}

async function assertNativePixels(page, outputs, tiles, {tiled = false, hiddenShadow = false, lateImage = false} = {}) {
  assert.ok(tiles.length > 0, "Compare against the actual PNGs returned by Chrome.");
  const {mismatch, deferred, shadow, logo} = await page.evaluate(async ({outputs, tiles, tiled, lateImage}) => {
    const decode = async (url) => {
      const blob = url ? await (await fetch(url)).blob() : await (await navigator.clipboard.read())[0].getType("image/png");
      const image = await createImageBitmap(blob);
      const canvas = new OffscreenCanvas(image.width, image.height);
      canvas.getContext("2d").drawImage(image, 0, 0);
      image.close();
      return canvas.getContext("2d");
    };
    let deferred, shadow, logo;
    for (const [index, output] of (outputs || [{x: 0, y: 0}]).entries()) {
      const actual = await decode(output.url);
      const pixel = (x, y) => {
        x = Math.floor(x * devicePixelRatio) - output.x;
        y = Math.floor(y * devicePixelRatio) - output.y;
        if (x >= 0 && y >= 0 && x < actual.canvas.width && y < actual.canvas.height) return [...actual.getImageData(x, y, 1, 1).data];
      };
      deferred ??= pixel(170, 4010);
      shadow ??= pixel(110, 4050);
      if (lateImage) logo = pixel(310, document.querySelector("footer").offsetTop + 10);
      for (const tile of tiled ? [tiles[index]] : tiles) {
        const expected = await decode(`data:image/png;base64,${tile.data}`);
        const {x, y, width, height} = tile.destination;
        const before = expected.getImageData(0, 0, width, height).data;
        const after = actual.getImageData(x - output.x, y - output.y, width, height).data;
        const difference = before.findIndex((value, index) => value !== after[index]);
        if (difference !== -1) return {mismatch: {x, y, difference, expected: before[difference], actual: after[difference]}};
      }
    }
    return {mismatch: null, deferred, shadow, logo};
  }, {outputs, tiles, tiled, lateImage});
  assert.equal(mismatch, null, `Every captured pixel, including seams and padding edges, must survive export: ${JSON.stringify(mismatch)}`);
  if (lateImage) assert.deepEqual(logo, [180, 20, 200, 255], "The saved PNG must include the late logo over the blue footer.");
  assert.deepEqual(deferred, [0, 0, 255, 255], "The offscreen auto section must paint its positioned blue child and keep the red child hidden.");
  if (hiddenShadow) assert.deepEqual(shadow, [20, 180, 40, 255], "Hiding the section and its clone must leave only the green background.");
  else assert.deepEqual(shadow, [0, 255, 255, 255], "Nested open shadow roots must paint the cyan child and keep the red child hidden.");
}

// Toolbar popups are CDP targets, but are not exposed as Playwright pages.
async function openPopup(context, source, extensionId) {
  await source.bringToFront();
  const protocol = await context.browser().newBrowserCDPSession();
  const {targetInfos} = await protocol.send("Target.getTargets", {filter: [{type: "tab"}]});
  const tab = targetInfos.find((target) => target.url === source.url());
  assert.ok(tab, "The source must be a real browser tab.");
  const previous = new Set((await protocol.send("Target.getTargets")).targetInfos.map((target) => target.targetId));
  await protocol.send("Extensions.triggerAction", {id: extensionId, targetId: tab.targetId});
  const popup = await waitFor(async () => {
    const targets = await protocol.send("Target.getTargets");
    return targets.targetInfos.find((target) => !previous.has(target.targetId) && target.url === `chrome-extension://${extensionId}/popup.html`);
  }, 5000);
  const {sessionId} = await protocol.send("Target.attachToTarget", {targetId: popup.targetId, flatten: false});
  const pending = new Map();
  const errors = [];
  let nextId = 0;
  const receive = (event) => {
    if (event.sessionId !== sessionId) return;
    const message = JSON.parse(event.message);
    const request = pending.get(message.id);
    if (request) {
      clearTimeout(request.timer);
      pending.delete(message.id);
      if (message.error) request.reject(new Error(message.error.message));
      else request.resolve(message.result);
    }
    if (message.method === "Runtime.exceptionThrown") errors.push(message.params.exceptionDetails.text);
  };
  protocol.on("Target.receivedMessageFromTarget", receive);
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++nextId;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`Popup command timed out: ${method}`)); }, 15_000);
    pending.set(id, {resolve, reject, timer});
    protocol.send("Target.sendMessageToTarget", {sessionId, message: JSON.stringify({id, method, params})}).catch((error) => {
      clearTimeout(timer);
      pending.delete(id);
      reject(error);
    });
  });
  const evaluate = async (expression) => {
    const result = await send("Runtime.evaluate", {expression, returnByValue: true, awaitPromise: true});
    assert.equal(result.exceptionDetails, undefined, JSON.stringify(result.exceptionDetails));
    return result.result.value;
  };
  await send("Runtime.enable");
  await waitFor(() => evaluate('document.readyState === "complete" && document.querySelectorAll(".actions > button").length === 3 && document.querySelector("#save-format").options.length === 10'), 5000);
  return {
    errors, evaluate,
    async click(action) {
      assert.ok(["copy", "save", "text"].includes(action));
      const point = await evaluate(`(() => {const button = document.querySelector("#${action}-button"); button.scrollIntoView({block: "center"}); const r = button.getBoundingClientRect(); return {x: r.x + r.width / 2, y: r.y + r.height / 2};})()`);
      await send("Input.dispatchMouseEvent", {type: "mousePressed", button: "left", clickCount: 1, ...point});
      await send("Input.dispatchMouseEvent", {type: "mouseReleased", button: "left", clickCount: 1, ...point});
    },
    close: () => protocol.send("Target.closeTarget", {targetId: popup.targetId}),
    dispose() {
      protocol.off("Target.receivedMessageFromTarget", receive);
      for (const request of pending.values()) {
        clearTimeout(request.timer);
        request.reject(new Error("Popup disposed."));
      }
      pending.clear();
    },
  };
}

async function scenario(origin, {width = 1200, height = 9831, rtl = false, dpr = 1, zoom = 1, action = "copy", format = "png", noiseHeight = 0, closePopup = false, resize = false, replaceSection = false, headed = false, slowImage = false, lateImage = false, slowFont = false, growOnScroll = false, nativeFailure = false, navigate = false, malformedHead = false, excessSvg = false, repeatedSvg = false}) {
  let ratio = dpr * zoom;
  await mkdir(temporary, {recursive: true});
  const profile = await mkdtemp(resolve(temporary, "chromium-"));
  let context;
  let popup;
  try {
    context = await chromium.launchPersistentContext(profile, {
      // Viewport emulation shares CDP state with capture; use native display scale.
      channel: "chromium", headless: !headed, viewport: null,
      args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`, `--force-device-scale-factor=${dpr}`, "--window-size=1200,800", "--enable-unsafe-extension-debugging"],
      acceptDownloads: true,
    });
    const worker = context.serviceWorkers()[0] || await context.waitForEvent("serviceworker");
    const extensionId = worker.url().split("/")[2];
    const source = context.pages()[0];
    await source.goto(`${origin}/fixture`);
    if (malformedHead) await source.evaluate(() => {
      const script = document.createElement("script");
      script.textContent = "window.headOrderScriptRan = true;";
      document.documentElement.insertBefore(script, document.head);
    });
    if (excessSvg) await source.evaluate(() => {
      for (let index = 0; index < 128; index++) {
        const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
        svg.setAttribute("viewBox", `0 0 ${index + 1} 1`);
        document.body.append(svg);
      }
    });
    if (repeatedSvg) await source.evaluate(() => { for (let index = 0; index < 256; index++) document.body.append(document.querySelector("svg").cloneNode(true)); });
    if (zoom !== 1) await worker.evaluate(async (zoom) => {
      const [tab] = await chrome.tabs.query({active: true, currentWindow: true});
      await chrome.tabs.setZoom(tab.id, zoom);
    }, zoom);
    await source.evaluate(({width, height, noiseHeight, rtl}) => {
      document.body.style.width = `${width}px`;
      document.body.style.height = `${height}px`;
      if (rtl) {
        document.body.dir = "rtl";
        const lazy = document.querySelector("#lazy");
        lazy.removeAttribute("src");
        const observer = new IntersectionObserver(([entry]) => {
          if (!entry.isIntersecting) return;
          observer.disconnect();
          lazy.src = "/lazy.svg?observed";
        });
        observer.observe(lazy);
        const panel = document.querySelector("section");
        Object.assign(panel.style, {width: "100px", height: "100px", overflow: "auto"});
        panel.scrollTo(-20, 50);
      }
      if (noiseHeight) {
        const canvas = document.createElement("canvas");
        canvas.width = 1200;
        canvas.height = noiseHeight;
        canvas.style.cssText = "position:absolute;top:1000px;left:0";
        document.body.append(canvas);
        const drawing = canvas.getContext("2d");
        const data = drawing.createImageData(canvas.width, canvas.height);
        let seed = 123456789;
        for (let index = 0; index < data.data.length; index += 4) {
          seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5;
          data.data[index] = seed & 255;
          data.data[index + 1] = (seed >>> 8) & 255;
          data.data[index + 2] = (seed >>> 16) & 255;
          data.data[index + 3] = 255;
        }
        drawing.putImageData(data, 0, 0);
      }
      window.scrollTo({left: rtl ? -400 : 0, top: 1370, behavior: "instant"});
    }, {width, height, noiseHeight, rtl});
    assert.ok(Math.abs(await source.evaluate(() => devicePixelRatio) - ratio) < 0.001);
    ratio = await source.evaluate(() => devicePixelRatio);
    const originalScroll = await source.evaluate(() => scrollY);
    const scrollOffsets = () => source.locator("section").evaluate((panel) => ({x: scrollX, left: panel.scrollLeft, top: panel.scrollTop}));
    const originalOffsets = rtl ? await scrollOffsets() : null;
    if (rtl) assert.ok(originalOffsets.x < 0 && originalOffsets.left < 0 && originalOffsets.top > 0, "Both RTL scroll areas must start away from the origin.");
    if (growOnScroll) await source.evaluate(() => window.addEventListener("scroll", () => { document.body.style.height = `${document.body.scrollHeight + 1000}px`; }));
    if (nativeFailure) await worker.evaluate(() => {
      const send = chrome.debugger.sendCommand.bind(chrome.debugger);
      let fail = true;
      chrome.debugger.sendCommand = (target, method, params) => {
        if (method === "Page.captureSnapshot" && fail) { fail = false; return Promise.reject(new Error("Injected native capture failure")); }
        return send(target, method, params);
      };
    });
    const verifyPixels = !noiseHeight && (!resize || resize === "always") && !closePopup && !navigate && ["png", "zip"].includes(format);
    if (verifyPixels) await worker.evaluate((replaceSection) => {
      const send = chrome.runtime.sendMessage.bind(chrome.runtime);
      globalThis.captureTiles = [];
      chrome.runtime.sendMessage = async (message, ...args) => {
        if (message.target === "offscreen" && message.action === "start") globalThis.captureTiles = [];
        if (message.target === "offscreen" && message.action === "tile" && globalThis.captureTiles.length < 256) {
          globalThis.captureTiles.push({data: message.data, destination: message.destination});
          if (replaceSection && globalThis.captureTiles.length === 1) {
            const [tab] = await chrome.tabs.query({active: true, currentWindow: true});
            await chrome.scripting.executeScript({target: {tabId: tab.id}, func: () => {
              const section = document.querySelector(".deferred");
              const replacement = document.createElement("div");
              replacement.className = section.className;
              replacement.append(...section.children);
              section.replaceWith(replacement);
              globalThis.detachedSection = section;
              const root = document.querySelector("#component").shadowRoot.firstElementChild.shadowRoot;
              const original = root.firstElementChild;
              const clone = original.cloneNode(true);
              clone.style.marginTop = "-40px";
              clone.style.contentVisibility = "hidden";
              original.style.contentVisibility = "hidden";
              original.after(clone);
            }});
          }
        }
        return send(message, ...args);
      };
    }, replaceSection);
    let expectedScroll = originalScroll;
    if (action === "save") {
      const protocol = await context.browser().newBrowserCDPSession();
      await protocol.send("Browser.setDownloadBehavior", {behavior: "allow", downloadPath: profile});
    }
    popup = await openPopup(context, source, extensionId);
    // A previous request must not count as completion of the CSS image loaded during capture.
    if (lateImage === "background" && format === "mhtml") await source.evaluate(async () => {
      await fetch("/lazy.svg?late", {method: "HEAD", cache: "no-store"});
    });
    let logoRequests = 0;
    if (lateImage) source.on("request", (request) => {
      if (request.url() === `${origin}/lazy.svg?late`) logoRequests++;
    });
    if (lateImage) await source.evaluate((kind) => {
      const host = document.createElement("div");
      host.style.cssText = "position: absolute; left: 300px; top: 0";
      document.querySelector("footer").append(host);
      const inner = document.createElement("div");
      if (kind === "shadow") host.attachShadow({mode: "open"}).append(inner);
      const root = kind === "shadow" ? inner.attachShadow({mode: "open"}) : host;
      const logo = new Image(40, 40);
      const hidden = document.createElement("div");
      hidden.style.contentVisibility = "hidden";
      const stalled = new Image(40, 40);
      stalled.src = "/never.svg";
      hidden.append(stalled);
      root.append(logo, hidden);
      // Like a lazy loader, cancel an unfinished request when its image leaves the viewport.
      const observer = new IntersectionObserver(([entry]) => {
        const url = location.origin + "/lazy.svg?late";
        if (kind === "background") {
          if (entry.isIntersecting) host.style.backgroundImage = `url("${url}")`;
          else if (host.style.backgroundImage) {
            observer.disconnect();
            if (!performance.getEntriesByName(url, "resource").some((entry) => entry.initiatorType === "css")) host.style.backgroundImage = "";
          }
        } else if (entry.isIntersecting) logo.src = url;
        else if (logo.hasAttribute("src")) {
          observer.disconnect();
          if (!logo.complete) logo.removeAttribute("src");
        }
      });
      observer.observe(logo);
      getSelection().selectAllChildren(document.querySelector("h1"));
    }, lateImage);
    if (slowImage === "background") await source.evaluate(() => {
      document.querySelector("footer").style.backgroundImage = "url(/never.svg)";
    });
    else if (slowImage) await source.evaluate(() => {
      const image = new Image();
      image.id = "slow";
      image.src = "/never.svg";
      document.body.append(image);
      const paragraph = document.createElement("p");
      paragraph.textContent = "malformed \ud800";
      document.body.append(paragraph);
    });
    if (slowFont) await source.evaluate(() => {
      const font = new FontFace("Stalled", "url(/never.woff2)", {display: "swap"});
      document.fonts.add(font);
      font.load().catch(() => {});
      document.body.style.fontFamily = "Stalled, Arial";
    });
    if (["always", "shrink"].includes(resize)) await popup.evaluate(`(() => {
      new MutationObserver(() => {
        if (/^Capturing 1 \\//.test(document.querySelector("#status").textContent)) {
          chrome.tabs.query({active: true, currentWindow: true}).then(([tab]) => chrome.scripting.executeScript({target: {tabId: tab.id}, func: () => {
            document.body.style.height = (document.body.scrollHeight + ${resize === "shrink" ? -300 : 300}) + "px";
            document.body.dataset.captureGrowthCount = String(Number(document.body.dataset.captureGrowthCount || 0) + 1);
            if (document.body.dataset.captureGrowthCount === "1") {
              const section = document.querySelector(".deferred");
              const replacement = document.createElement("div");
              replacement.className = section.className;
              replacement.append(...section.children);
              section.replaceWith(replacement);
            }
          }}));
        }
      }).observe(document.querySelector("#status"), {childList: true});
    })()`);
    await popup.evaluate(`document.querySelector("#save-format").value = ${JSON.stringify(format)}; document.querySelector("#save-format").dispatchEvent(new Event("change"))`);
    await popup.click(action);
    if (resize === true) {
      await waitFor(async () => /Capturing/.test(await popup.evaluate('document.querySelector("#status").textContent')));
      await source.evaluate(() => {
        document.body.style.height = `${document.body.scrollHeight + 300}px`;
      });
      height += 300;
    }
    if (navigate) {
      await waitFor(async () => /Capturing/.test(await popup.evaluate('document.querySelector("#status").textContent')));
      await source.goto(`${origin}/replacement`);
      await source.evaluate(() => window.scrollTo({top: 300, behavior: "instant"}));
      expectedScroll = await source.evaluate(() => scrollY);
    }
    if (closePopup) {
      await waitFor(async () => await source.evaluate(() => scrollY) !== originalScroll);
      await popup.close();
      await waitFor(async () => await source.evaluate(() => scrollY) === originalScroll);
    } else if (navigate) {
      await waitFor(async () => (await worker.evaluate(() => chrome.runtime.getContexts({contextTypes: ["OFFSCREEN_DOCUMENT"]}))).length === 0);
    } else {
      const finished = () => waitFor(async () => {
        const value = await popup.evaluate('({busy: document.querySelector("#save-button").disabled, status: document.querySelector("#status").textContent})');
        return !value.busy && value;
      });
      let state = await finished();
      if (nativeFailure) {
        assert.match(state.status, /Injected native capture failure/);
        await worker.evaluate(async () => {
          const [tab] = await chrome.tabs.query({active: true, currentWindow: true});
          await chrome.debugger.attach({tabId: tab.id}, "1.3");
          await chrome.debugger.detach({tabId: tab.id});
        });
        assert.equal(await source.evaluate(() => scrollY), originalScroll);
        await popup.click(action);
        state = await finished();
      }
      if (["mhtml", "pdf", "png", "bundle"].includes(format) && (slowImage || slowFont)) assert.match(state.status, format === "bundle" ? /archive notice/ : /images or fonts are still loading/);
      if (growOnScroll) assert.match(state.status, /page grew/);
      if (width === 20000 && format === "mhtml") assert.match(state.status, /Lazy loading stopped after 20 seconds/);
      // Fractional display scales can make the viewport wider than the fixture body.
      const metricsSession = await context.newCDPSession(source);
      const {cssContentSize} = await metricsSession.send("Page.getLayoutMetrics");
      await metricsSession.detach();
      const expectedWidth = Math.ceil(cssContentSize.width * ratio);
      const expectedHeight = Math.ceil((resize === "always" ? height + 600 : cssContentSize.height) * ratio);
      if (resize === "always") {
        assert.match(state.status, format === "bundle" ? /archive notice/ : /page kept growing/);
        assert.equal(await source.evaluate(() => document.body.dataset.captureGrowthCount), "3");
      }
      if (resize === "shrink") {
        assert.match(state.status, /kept changing size after 3 capture attempts/);
        assert.equal(await source.evaluate(() => document.body.dataset.captureGrowthCount), "3");
      } else if (noiseHeight === 12000) {
        assert.match(state.status, /PNG exceeds/);
      } else if (format === "png" && Math.ceil(height * ratio) > 32767) {
        assert.match(state.status, /too large for one lossless PNG/);
      } else if (action === "save") {
        assert.match(state.status, /Save dialog opened/);
        const download = await waitFor(async () => {
          const [item] = await worker.evaluate(() => chrome.downloads.search({limit: 1, orderBy: ["-startTime"]}));
          return item?.state === "complete" && item;
        });
        const file = await readFile(download.filename);
        if (lateImage) {
          assert.equal(logoRequests, 1, "The page must load the logo only once.");
          if (format === "mhtml") assert.ok(file.includes(`Content-Location: ${origin}/lazy.svg?late`), "The offline page must include the background image.");
        }
        // Automated Windows downloads can use the equivalent MIME extension aliases.
        const extensions = format === "html" ? [".html", ".htm"] : format === "mhtml" ? [".mhtml", ".mht"] : [`.${FORMATS[format].extension}`];
        assert.ok(extensions.some((extension) => download.filename.endsWith(extension)), download.filename);
        if (format === "png") {
          if (noiseHeight) assert.ok(file.length > 2_000_000, "Verify the real download path with a large image.");
          assert.equal(file.readUInt32BE(16), expectedWidth);
          assert.equal(file.readUInt32BE(20), expectedHeight);
          if (verifyPixels) {
            const tiles = await worker.evaluate(() => globalThis.captureTiles);
            await assertNativePixels(source, [{x: 0, y: 0, url: `data:image/png;base64,${file.toString("base64")}`}], tiles, {hiddenShadow: replaceSection, lateImage});
            if (lateImage) {
              assert.doesNotMatch(state.status, /images or fonts are still loading/);
              assert.equal(await source.evaluate(() => getSelection().toString()), "Full-page capture fixture");
            }
          }
        } else if (format === "zip") {
          const entries = unzipSync(file);
          assert.match(new TextDecoder().decode(entries["page.txt"]), /Příliš žluťoučký kůň/);
          const manifest = JSON.parse(new TextDecoder().decode(entries["tiles.json"]));
          if (resize === "always") assert.ok(manifest.warnings.some((warning) => /kept growing/.test(warning.reason)));
          assert.equal(manifest.width, expectedWidth);
          assert.equal(manifest.height, expectedHeight);
          assert.equal(manifest.pixelRatio, ratio);
          for (const tile of manifest.tiles) {
            const png = Buffer.from(entries[tile.name]);
            assert.equal(png.readUInt32BE(16), tile.width);
            assert.equal(png.readUInt32BE(20), tile.height);
            assert.ok(tile.width <= 1536 && tile.height <= 1536);
          }
          const last = manifest.tiles.at(-1);
          assert.equal(last.y + last.height, expectedHeight);
          const tile = manifest.tiles.find((tile) => tile.x === 0 && tile.y <= 2040 * ratio && tile.y + tile.height >= 2104 * ratio);
          assert.ok(tile, "The overlap must keep the small text together in an AI tile.");
          const tiles = await worker.evaluate(() => globalThis.captureTiles);
          const outputs = manifest.tiles.map(({name, x, y}) => ({x, y, url: `data:image/png;base64,${Buffer.from(entries[name]).toString("base64")}`}));
          assert.equal(outputs.length, tiles.length);
          await assertNativePixels(source, outputs, tiles, {tiled: true});
        } else if (["md", "json", "html", "mhtml", "svg", "bundle"].includes(format)) {
          await verifyExport(context, source, file, format, origin, resize === "always" ? "resize" : slowImage ? "loading" : excessSvg ? "svg" : undefined, download.filename);
        } else if (format === "txt") {
          assert.match(file.toString("utf8"), /Příliš žluťoučký kůň/);
          assert.match(file.toString("utf8"), /FINAL PIXEL/);
          assert.ok(!file.toString("utf8").includes("HIDDEN TEXT MUST NOT LEAK"));
          if (slowImage) {
            assert.match(file.toString("utf8"), /malformed \ufffd/);
            assert.equal(await source.evaluate(() => document.querySelector("#slow").complete), false);
          }
        } else {
          assert.equal(file.subarray(0, 5).toString(), "%PDF-");
          assert.match(file.toString("latin1"), /\/Type\s*\/Page\b/);
          assert.match(file.toString("latin1"), /\/Font\b/);
        }
      } else if (action === "text") {
        assert.match(state.status, /Copied page text/);
        await context.grantPermissions(["clipboard-read"], {origin});
        await source.bringToFront();
        const text = await source.evaluate(() => navigator.clipboard.readText());
        assert.match(text, /Příliš žluťoučký kůň/);
        assert.match(text, /FINAL PIXEL/);
        assert.ok(!text.includes("HIDDEN TEXT MUST NOT LEAK"));
      } else if (format !== "png") {
        assert.match(state.status, /Copied/);
        await context.grantPermissions(["clipboard-read"], {origin});
        await source.bringToFront();
        const text = await source.evaluate(() => navigator.clipboard.readText());
        if (format === "svg") {
          assert.match(text, /<svg[\s>]/);
          assert.doesNotMatch(text, /<script|onload=|svgScriptRan|svgEventRan/);
        }
        else await verifyExport(context, source, Buffer.from(text), format, origin);
      } else {
        assert.match(state.status, /Copied/);
        await context.grantPermissions(["clipboard-read"], {origin});
        await source.bringToFront();
        const image = await source.evaluate(async ({width, height, dpr}) => {
          const [item] = await navigator.clipboard.read();
          const bitmap = await createImageBitmap(await item.getType("image/png"));
          const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
          const drawing = canvas.getContext("2d");
          drawing.drawImage(bitmap, 0, 0);
          const pixel = (x, y) => [...drawing.getImageData(Math.floor(x * dpr), Math.floor(y * dpr), 1, 1).data].slice(0, 3);
          const text = drawing.getImageData(Math.round(20 * dpr), Math.round(2040 * dpr), Math.round(400 * dpr), Math.round(64 * dpr)).data;
          const headerX = Math.min(1100, window.innerWidth - 1);
          const result = {width: bitmap.width, height: bitmap.height, textInk: text.filter((value) => value < 128).length, top: pixel(headerX, 10), middle: pixel(110, 4010), lazy: pixel(310, 7010), last: pixel(width - 1, height - 1), seam: pixel(headerX, 2050)};
          bitmap.close();
          return result;
        }, {width, height, dpr: ratio});
        assert.equal(image.width, expectedWidth);
        assert.equal(image.height, expectedHeight);
        assert.ok(image.textInk > 100, "The nine-pixel text must be present.");
        if (verifyPixels) await assertNativePixels(source, null, await worker.evaluate(() => globalThis.captureTiles));
        try {
          assert.deepEqual(image.top, [220, 30, 30]);
          assert.deepEqual(image.middle, [20, 180, 40], JSON.stringify(image));
          assert.deepEqual(image.lazy, [180, 20, 200]);
          if (resize !== "always") assert.deepEqual(image.last, [20, 60, 210]);
          assert.notDeepEqual(image.seam, image.top, "The fixed header must not repeat at tile boundaries.");
        } catch (error) {
          try {
            const directory = resolve(temporary, "capture-failures", `scale-${dpr}-zoom-${zoom}-headed-${headed}`);
            await mkdir(directory, {recursive: true});
            const encoded = await source.evaluate(async () => {
              const blob = await (await navigator.clipboard.read())[0].getType("image/png");
              return new Promise((resolve, reject) => {
                const reader = new FileReader();
                reader.onload = () => resolve(reader.result.split(",")[1]);
                reader.onerror = () => reject(reader.error);
                reader.readAsDataURL(blob);
              });
            });
            await writeFile(resolve(directory, "clipboard.png"), Buffer.from(encoded, "base64"));
            await writeFile(resolve(directory, "pixels.json"), JSON.stringify(image, null, 2));
            for (const [index, tile] of (await worker.evaluate(() => globalThis.captureTiles)).entries()) await writeFile(resolve(directory, `raw-${index}.png`), Buffer.from(tile.data, "base64"));
          } catch (diagnosticError) { console.error("Could not save capture diagnostics:", diagnosticError.message); }
          throw error;
        }
      }
    }
    assert.equal(await source.evaluate(() => scrollY), expectedScroll);
    if (rtl) assert.deepEqual(await scrollOffsets(), originalOffsets);
    if (!navigate) {
      const section = await source.locator(".deferred").evaluate((node) => [getComputedStyle(node).contentVisibility, node.getAttributeNames()]);
      assert.deepEqual(section, ["auto", ["class"]], "Capture must restore the section's visibility and attributes.");
      const shadow = await source.locator("#component").evaluate((host) => {
        const root = host.shadowRoot.firstElementChild.shadowRoot;
        return [root.adoptedStyleSheets.length, ...[...root.children].map((node) => [getComputedStyle(node).contentVisibility, node.getAttributeNames()])];
      });
      assert.deepEqual(shadow, replaceSection ? [0, ["hidden", ["style"]], ["hidden", ["style"]]] : [0, ["auto", ["style"]]]);
      if (replaceSection) {
        const detached = await worker.evaluate(async () => {
          const [tab] = await chrome.tabs.query({active: true, currentWindow: true});
          const [node] = await chrome.scripting.executeScript({target: {tabId: tab.id}, func: () => globalThis.detachedSection.getAttributeNames()});
          return node.result;
        });
        assert.deepEqual(detached, ["class"]);
      }
    }
    await waitFor(async () => (await worker.evaluate(() => chrome.runtime.getContexts({contextTypes: ["OFFSCREEN_DOCUMENT"]}))).length === 0);
    await worker.evaluate(async () => {
      const [tab] = await chrome.tabs.query({active: true, currentWindow: true});
      await chrome.debugger.attach({tabId: tab.id}, "1.3");
      await chrome.debugger.detach({tabId: tab.id});
    });
    assert.deepEqual(popup.errors, []);
    if (action === "save" && slowImage && ["mhtml", "pdf", "png", "bundle"].includes(format)) {
      await popup.close().catch((error) => assert.match(error.message, /No target with given id found/));
      popup.dispose();
      popup = await openPopup(context, source, extensionId);
      assert.match(await popup.evaluate('document.querySelector("#status").textContent'), /Last export:.*images or fonts are still loading/);
    }
  } finally {
    popup?.dispose();
    await context?.close();
    assert.ok(profile.startsWith(`${temporary}${sep}`));
    await rm(profile, {recursive: true, force: true, maxRetries: 5, retryDelay: 200});
  }
}

// Each page scrolls a panel while its document stays one screen tall. Marks span the panel's 3,000 px of content.
// The document page scrolls normally, so its small panel must stay closed.
const marks = '<i id="first"></i><img id="lazy" loading="lazy" src="/lazy.svg?panel"><i id="last"></i>';
const panelStyle = `<!doctype html><meta charset="utf-8"><title>Panel</title><style>
  * { box-sizing: border-box; }
  html { --scroll: auto; --motion: all 300ms; }
  html, body { height: 100%; margin: 0; }
  aside { width: 200px; background: rgb(240, 200, 40); }
  header, footer { height: 60px; flex: none; background: rgb(220, 30, 30); }
  #panel { overflow-y: auto; background: rgb(250, 250, 250); }
  .content { position: relative; height: 3000px; }
  .content > * { position: absolute; left: 0; width: 100px; height: 40px; }
  #first { top: 0; background: rgb(20, 180, 40); }
  #lazy { top: 2000px; }
  #last { bottom: 0; background: rgb(20, 60, 210); }
</style>`;
const panels = {
  flex: `${panelStyle}<body style="display:flex;overflow:hidden"><aside></aside><div style="flex:1;display:flex;flex-direction:column;min-height:0">
    <header></header><main id="panel" style="flex:1 1 0;min-height:0;overflow:var(--scroll);transition:var(--motion)"><div class="content">${marks}</div></main><footer></footer></div></body>`,
  grid: `${panelStyle}<body style="overflow:hidden"><div style="height:100vh;display:grid;grid-template:60px minmax(0,1fr) / 200px 1fr"><header style="grid-column:1/3"></header>
    <aside style="overflow:auto"><div style="height:1600px"></div></aside><main id="panel"><div class="content">${marks}</div></main></div></body>`,
  fixed: `${panelStyle}<body style="position:relative;margin:20px"><div style="position:fixed;inset:0;display:flex"><main id="panel" style="flex:1"><div class="content">${marks}</div></main></div></body>`,
  body: `${panelStyle}<style>html { overflow: hidden; } body { overflow: auto; }</style><body id="panel"><div class="content">${marks}</div></body>`,
  quirks: `${panelStyle.replace("<!doctype html>", "")}<body style="overflow:hidden"><main id="panel" style="height:100%"><div class="content">${marks}</div></main></body>`,
  document: `${panelStyle}<body style="height:auto"><div class="content">${marks}</div><div id="panel" style="height:100px"><div style="height:5000px"></div></div></body>`,
  nested: `${panelStyle}<body style="overflow:hidden"><form style="height:100vh;overflow:auto;margin:0"><input name="style" hidden><header></header><main id="panel" style="height:calc(100vh - 40px)"><div class="content">${marks}</div></main></form></body>`,
  neighbor: `${panelStyle}<body style="display:flex;overflow:hidden"><main id="panel" style="width:60%"><pre style="height:420px;margin:0;overflow:auto"><div style="height:700px"></div></pre><div class="content">${marks}</div></main>
    <nav style="width:40%;overflow:auto"><div style="height:1200px"></div></nav></body>`,
  split: `${panelStyle}<body style="overflow:hidden"><div style="height:100vh;overflow:auto"><header></header><div style="display:flex;height:100vh">
    <nav style="width:40%;overflow:auto"><div style="height:1200px"></div></nav><main id="panel" style="width:60%"><div class="content">${marks}</div></main></div></div></body>`,
  growing: `${panelStyle}<body><main id="panel" style="height:100vh;overflow:var(--scroll)"><div class="content">${marks}</div></main></body>`,
  snap: `${panelStyle}<style>section { position: relative; height: 100%; } section > * { position: absolute; left: 0; width: 100px; height: 40px; }</style>
    <body><main id="panel" style="height:100vh;scroll-snap-type:y proximity;scroll-behavior:smooth;transition:all 1s"><section><i id="first"></i></section><section></section>
    <section><img id="lazy" style="top:0" loading="lazy" src="/lazy.svg?panel"></section><section><i id="last"></i></section></main></body>`,
  shadow: `${panelStyle}<body style="overflow:hidden"><app-shell><template shadowrootmode="open"><div id="panel" style="height:100vh;overflow-y:auto"><slot></slot></div></template><div class="content">${marks}</div></app-shell></body>`,
  deferred: `${panelStyle}<body><main id="panel" style="height:100vh"><div style="content-visibility:auto;contain-intrinsic-height:50px"><div style="height:700px"></div></div>
    <div style="content-visibility:auto;contain-intrinsic-height:4000px"><div style="height:500px"></div></div><div class="content">${marks}</div></main></body>`,
};

let server;
let origin;
before(async () => {
  const fixture = await readFile(new URL("fixture.html", import.meta.url));
  server = createServer(async (request, response) => {
    if (request.url === "/never.svg") {
      response.writeHead(200, {"Content-Type": "image/svg+xml"});
      response.write("<svg");
    } else if (request.url === "/never.woff2") {
      response.writeHead(200, {"Content-Type": "font/woff2"});
      response.write("wOF2");
    } else if (request.url === "/fixture.css") {
      response.setHeader("Content-Type", "text/css");
      response.end("h2 { color: rgb(12, 34, 56); }");
    } else if (request.url.startsWith("/lazy.svg")) {
      // Simulate network latency within the shared three-second image and font budget.
      if (request.url === "/lazy.svg?late" && request.method !== "HEAD") await delay(1500);
      response.setHeader("Content-Type", "image/svg+xml");
      response.end('<svg xmlns="http://www.w3.org/2000/svg" width="128" height="128"><rect width="128" height="128" fill="rgb(180,20,200)"/></svg>');
    } else if (["/fixture", "/replacement"].includes(request.url)) {
      response.setHeader("Content-Type", "text/html; charset=utf-8");
      response.end(fixture);
    } else if (Object.hasOwn(panels, request.url.slice("/panel/".length))) {
      response.setHeader("Content-Type", "text/html; charset=utf-8");
      response.end(panels[request.url.slice("/panel/".length)]);
    } else { response.writeHead(404); response.end(); }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${server.address().port}`;
});

after(() => new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve())));

const scenarios = [
  ["clipboard pixels, lazy content, hidden images, and fixed header", {}],
  ["PNG paints offscreen content-visibility auto sections and restores the page", {action: "save"}],
  ["PNG waits for a late logo in the main document", {action: "save", lateImage: "document"}],
  ["PNG waits for a late logo inside nested open shadow roots", {action: "save", lateImage: "shadow"}],
  ["PNG waits for a late CSS background without reloading it", {action: "save", lateImage: "background"}],
  ["MHTML includes a late CSS background after an earlier request for the same URL", {action: "save", format: "mhtml", lateImage: "background"}],
  ["PNG paints a same-size replacement between tiles and restores detached sections", {action: "save", replaceSection: true}],
  ["HiDPI capture preserves the final row", {dpr: 2}],
  ["HiDPI capture preserves pixels in a headed browser", {dpr: 2, headed: process.platform === "win32"}],
  ["fractional HiDPI keeps native text pixels", {dpr: 1.25}],
  ["150% display scale preserves clipped edge pixels", {dpr: 1.5}],
  ["175% display scale saves PNG without losing pixels", {dpr: 1.75, action: "save"}],
  ["175% display scale and 90% zoom export exact AI tiles", {dpr: 1.75, zoom: 0.9, action: "save", format: "zip"}],
  ["browser page zoom preserves native text pixels", {zoom: 1.25}],
  ["50,000-pixel PNG refuses silent shrinking", {height: 50000}],
  ["50,000-pixel page exports native AI tiles and text", {height: 50000, action: "save", format: "zip"}],
  ["HiDPI AI tiles keep original text pixels", {dpr: 1.25, action: "save", format: "zip"}],
  ["copy text for AI preserves Czech and excludes hidden text", {action: "text"}],
  ["save UTF-8 page text", {action: "save", format: "txt"}],
  ["save Markdown with headings, code, absolute links, and tables", {action: "save", format: "md"}],
  ["copy Markdown code for AI", {format: "md"}],
  ["save structured JSON without hidden text", {action: "save", format: "json"}],
  ["copy structured JSON", {format: "json"}],
  ["save current HTML code with scripts blocked", {action: "save", format: "html"}],
  ["saved HTML blocks scripts inserted before the original head", {action: "save", format: "html", malformedHead: true}],
  ["copy current HTML code", {format: "html"}],
  ["save and reopen MHTML offline with its loaded resources", {action: "save", format: "mhtml"}],
  ["RTL MHTML loads the far left image and restores document and nested scroll positions", {action: "save", format: "mhtml", width: 2900, rtl: true, dpr: 1.75, zoom: 0.9}],
  ["copy MHTML source text", {format: "mhtml"}],
  ["100,000-pixel finite page saves MHTML without a preparation error", {height: 100000, action: "save", format: "mhtml"}],
  ["save MHTML with a stalled image", {action: "save", format: "mhtml", slowImage: true}],
  ["save MHTML with a stalled CSS background and a loading notice", {action: "save", format: "mhtml", slowImage: "background"}],
  ["copy MHTML with a stalled image", {format: "mhtml", slowImage: true}],
  ["MHTML finishes on a page that grows with every scroll", {action: "save", format: "mhtml", growOnScroll: true}],
  ["MHTML saves a wide document when the loading budget expires", {width: 20000, height: 20000, action: "save", format: "mhtml"}],
  ["MHTML saves with a stalled font", {action: "save", format: "mhtml", slowFont: true}],
  ["MHTML native failure cleans up and permits a successful retry", {action: "save", format: "mhtml", nativeFailure: true}],
  ["PDF saves with a stalled image", {action: "save", format: "pdf", slowImage: true}],
  ["PDF saves with a stalled font", {action: "save", format: "pdf", slowFont: true}],
  ["PNG captures available native pixels with an explicit stalled-image notice", {slowImage: true}],
  ["save native SVG graphics as a ZIP", {action: "save", format: "svg"}],
  ["copy native SVG code", {format: "svg"}],
  ["SVG exports repeated page icons once instead of failing its unique-asset limit", {action: "save", format: "svg", repeatedSvg: true}],
  ["complete archive contains page representations and native visuals", {action: "save", format: "bundle"}],
  ["complete archive preserves other formats when screenshot resizing never stops", {action: "save", format: "bundle", resize: "always"}],
  ["complete archive retains other formats when SVG extraction exceeds its limit", {action: "save", format: "bundle", excessSvg: true}],
  ["complete archive retains other formats when images never finish loading", {action: "save", format: "bundle", slowImage: true}],
  ["text export works with stalled images and malformed Unicode", {action: "save", format: "txt", slowImage: true}],
  ["save PDF with native text fonts in a headed browser", {action: "save", format: "pdf", headed: process.platform === "win32"}],
  ["page growth during capture retries with the complete new height", {resize: true}],
  ["a continuously growing page returns native pixels with an explicit area notice after three attempts", {resize: "always"}],
  ["AI tile ZIP records the captured area and notice on a continuously growing page", {resize: "always", action: "save", format: "zip"}],
  ["a continuously shrinking page rejects unstable geometry after three attempts", {resize: "shrink"}],
  ["horizontal overflow is included", {width: 4301}],
  ["Save as downloads a real PNG above 2 MB", {action: "save", noiseHeight: 3200}],
  ["oversized PNG fails cleanly", {height: 15000, noiseHeight: 12000}],
  ["closing the popup does not leave page or debugger changed", {closePopup: true}],
  ["navigation during capture never scrolls the replacement document", {navigate: true}],
];
for (const [name, options] of scenarios) test(name, {timeout: 120_000}, () => scenario(origin, options));

for (const name of Object.keys(panels)) test(`PNG includes everything inside a scrolling panel (${name}) and restores it`, {timeout: 120_000}, async () => {
  await mkdir(temporary, {recursive: true});
  const profile = await mkdtemp(resolve(temporary, "chromium-"));
  let context;
  let popup;
  try {
    context = await chromium.launchPersistentContext(profile, {
      channel: "chromium", headless: true, viewport: null, ignoreDefaultArgs: ["--hide-scrollbars"],
      args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`, "--force-device-scale-factor=1", "--window-size=1200,800", "--enable-unsafe-extension-debugging"],
    });
    const worker = context.serviceWorkers()[0] || await context.waitForEvent("serviceworker");
    const source = context.pages()[0];
    await source.goto(`${origin}/panel/${name}`);
    const state = () => source.evaluate(() => {
      const panel = document.querySelector("#panel") || document.querySelector("app-shell").shadowRoot.querySelector("#panel");
      const {get} = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "style");
      const style = (node) => node.hasAttribute("style") ? get.call(node).cssText.split("; ").map((value) => value.replace(/;$/, "")).sort() : null;
      const styles = [];
      for (let node = panel; node; node = node.parentElement || node.getRootNode().host) styles.push(style(node));
      return {top: panel.scrollTop, sidebar: document.querySelector("aside")?.scrollTop, scrolls: panel.scrollHeight > panel.clientHeight, styles, children: [...panel.children].map(style)};
    });
    // Read where every mark appears when the user scrolls to it.
    const expected = await source.evaluate(async (top) => {
      const panel = document.querySelector("#panel") || document.querySelector("app-shell").shadowRoot.querySelector("#panel");
      const offset = (id) => document.getElementById(id).getBoundingClientRect().top;
      const start = offset("first");
      const result = {first: start, lazy: offset("lazy"), last: offset("last"), left: document.getElementById("first").getBoundingClientRect().left};
      panel.scrollTo({top, behavior: "instant"});
      document.querySelector("aside")?.scrollTo(0, 500);
      return result;
    }, name === "neighbor" ? 0 : 300);
    const before = await state();
    if (name === "grid") assert.equal(before.sidebar, 500);
    if (name === "growing") await worker.evaluate(() => {
      const send = chrome.debugger.sendCommand.bind(chrome.debugger);
      let grown = false;
      chrome.debugger.sendCommand = async (target, method, params) => {
        const result = await send(target, method, params);
        if (method === "Page.captureScreenshot" && !grown) {
          grown = true;
          await chrome.scripting.executeScript({target, func: () => {
            document.styleSheets[0].insertRule(".content { height: 4000px !important; }");
            document.querySelector("#panel").style.setProperty("--page", "1");
          }});
        }
        return result;
      };
    });
    popup = await openPopup(context, source, worker.url().split("/")[2]);
    if (name === "flex") {
      const protocol = await context.browser().newBrowserCDPSession();
      await protocol.send("Browser.setDownloadBehavior", {behavior: "allow", downloadPath: profile});
      await popup.evaluate('document.querySelector("#save-format").value = "bundle"; document.querySelector("#save-format").dispatchEvent(new Event("change"))');
      await popup.click("save");
      const download = await waitFor(async () => (await worker.evaluate(() => chrome.downloads.search({state: "complete"})))[0]);
      const entries = unzipSync(await readFile(download.filename));
      const read = (name) => new TextDecoder().decode(entries[name]);
      assert.equal(JSON.parse(read("tiles.json")).height, 3120);
      assert.doesNotMatch(read("page.html"), /!important/, "The archived HTML must not contain temporary capture styles.");
      assert.deepEqual(await state(), before);
      await waitFor(() => popup.evaluate('!document.querySelector("#save-button").disabled'));
      await popup.evaluate('document.querySelector("#save-format").value = "png"; document.querySelector("#save-format").dispatchEvent(new Event("change"))');
    }
    await popup.click("copy");
    const status = await waitFor(() => popup.evaluate('!document.querySelector("#save-button").disabled && document.querySelector("#status").textContent'));
    assert.match(status, /^Copied/);
    await context.grantPermissions(["clipboard-read"], {origin});
    await source.bringToFront();
    const image = await source.evaluate(async () => {
      const bitmap = await createImageBitmap(await (await navigator.clipboard.read())[0].getType("image/png"));
      const drawing = new OffscreenCanvas(bitmap.width, bitmap.height).getContext("2d");
      drawing.drawImage(bitmap, 0, 0);
      const find = (color, x) => {
        const {data} = drawing.getImageData(x, 0, 1, bitmap.height);
        for (let y = 0; y < bitmap.height; y++) if (color.every((value, index) => data[y * 4 + index] === value)) return y;
      };
      const x = document.getElementById("first").getBoundingClientRect().left + 10;
      return {width: bitmap.width, height: bitmap.height, first: find([20, 180, 40], x), lazy: find([180, 20, 200], x), last: find([20, 60, 210], x)};
    });
    // Deferred sections reach their real size only while they are captured.
    if (name === "deferred") Object.assign(expected, {first: 1200, lazy: 3200, last: 4160});
    // The panel grows by 1,000 px after the first tile, so the capture must start again.
    if (name === "growing") expected.last = 3960;
    // Its own style change must survive the capture.
    if (name === "growing") before.styles[0].unshift("--page: 1");
    // The nested code block opens before the main content.
    if (name === "neighbor") for (const mark of ["first", "lazy", "last"]) expected[mark] += 280;
    // Four sections stay one screen tall. The debugger banner shortens that screen during capture.
    if (name === "snap") {
      assert.ok(image.height > 4 * 600 && image.height < 4 * 800, JSON.stringify(image));
      Object.assign(expected, {lazy: image.height / 2, last: image.height - 40});
    }
    assert.deepEqual([image.first, image.lazy, image.last], [expected.first, expected.lazy, expected.last], JSON.stringify({image, expected, status}));
    assert.ok(image.height - image.last <= 200, `No blank area may follow the content: ${JSON.stringify({image, expected})}`);
    assert.deepEqual(await state(), before, "Capture must restore the panel's position and styles.");
    assert.doesNotMatch(status, /grew/);
    assert.deepEqual(popup.errors, []);
  } finally {
    popup?.dispose();
    await context?.close();
    await rm(profile, {recursive: true, force: true, maxRetries: 5, retryDelay: 200});
  }
});

test("lazy loading visits all four corners and restores the viewport in every writing mode", async () => {
  const browser = await chromium.launch({channel: "chromium", ignoreDefaultArgs: ["--hide-scrollbars"]});
  try {
    const page = await browser.newPage({viewport: {width: 800, height: 500}});
    const state = () => page.evaluate(() => [scrollX, scrollY, document.documentElement.scrollWidth, document.documentElement.scrollHeight]);
    for (const mode of ["horizontal-tb", "vertical-lr", "vertical-rl", "sideways-lr", "sideways-rl"]) {
      // Sideways text can scroll upwards even without horizontal overflow or RTL.
      const width = mode === "sideways-lr" ? "100%" : "1200px";
      for (const direction of ["ltr", "rtl"]) {
        await page.setContent(`<!doctype html><style>
          body { position: relative; margin: 0; width: ${width}; height: 900px; writing-mode: ${mode}; direction: ${direction}; }
          div { position: absolute; width: 5px; height: 5px; }
        </style>
        <div style="left:0;top:0"></div><div style="right:0;top:0"></div>
        <div style="left:0;bottom:0"></div><div style="right:0;bottom:0"></div>`);
        await page.evaluate(() => new Promise((resolve) => {
          window.scrollTo(-1200, -900);
          window.scrollBy(200, 200);
          const observer = new IntersectionObserver((entries) => {
            for (const entry of entries) if (entry.isIntersecting) entry.target.dataset.loaded = "true";
            resolve();
          });
          for (const corner of document.querySelectorAll("div")) observer.observe(corner);
        }));
        const original = await state();
        if (mode === "sideways-lr" && direction === "ltr") assert.ok(original[0] === 0 && original[1] < 0);
        const {position, warnings} = await page.evaluate(preparePage);
        await page.evaluate(restorePage, position);
        assert.deepEqual(await state(), original);
        assert.deepEqual(warnings, []);
        assert.equal(await page.locator("[data-loaded]").count(), 4, `${mode} ${direction}`);
      }
    }
  } finally { await browser.close(); }
});

test("text exports exclude a hidden body or root without dropping display-contents text", async () => {
  const browser = await chromium.launch({channel: "chromium"});
  try {
    const page = await browser.newPage();
    await page.setContent('<title>Text fixture</title><body>Visible text<p hidden>HIDDEN TEXT MUST NOT LEAK</p><script type="application/json">{"private":"source data"}</script></body>');
    await page.addScriptTag({path: resolve(root, "node_modules/turndown/dist/turndown.js")});
    await page.addScriptTag({path: resolve(root, "node_modules/turndown-plugin-gfm/dist/turndown-plugin-gfm.js")});
    for (const target of ["body", "html", "contents", "visible"]) {
      await page.evaluate((target) => {
        document.documentElement.style.display = target === "html" ? "none" : "";
        document.body.style.display = target === "body" ? "none" : target === "contents" ? "contents" : "";
      }, target);
      const expected = ["body", "html"].includes(target) ? "" : "Visible text";
      const captured = await page.evaluate(readPage);
      assert.equal(captured.text.split("\n\n").slice(1).join("\n\n"), expected);
      const txt = await page.evaluate(readExport, "txt");
      assert.equal(txt.files[0].text, captured.text);
      const json = await page.evaluate(readExport, "json");
      assert.equal(JSON.parse(json.files[0].text).text, expected);
      const md = await page.evaluate(readExport, "md");
      assert.equal(md.files[0].text, `Text fixture\n\nSource: about:blank\n\n${expected}\n`);
    }
  } finally { await browser.close(); }
});
