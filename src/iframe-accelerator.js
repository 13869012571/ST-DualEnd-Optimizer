/**
 * Smart TavernHelper Message-Iframe Accelerator (`src/iframe-accelerator.js` - v1.3.0)
 *
 * Root cause addressed:
 * `JS-Slash-Runner v4.13.0` (`src/panel/render/iframe.ts:84-110` + `third_party_message.html:1-8`)
 * unconditionally injects 9 blocking `<head>` resources into EVERY `<iframe id="TH-message--*">` `srcdoc`:
 *   - `/scripts/extensions/third-party/JS-Slash-Runner/lib/tailwindcss.min.js` (`254 KB` Play CDN JIT compiler + live DOM observer)
 *   - 8 unpinned `https://testingcf.jsdelivr.net/...` tags (`fontawesome/all.min.css`, `jquery`, `jquery-ui`,
 *     `jquery-ui/theme.min.css`, `jquery-ui-touch-punch`, `vue`, `vue-router`, `N0VI028/.../log.js`).
 * When presets + status bars spawn 7~8 message iframes per floor, every card open blocks on dozens of cross-border
 * CDN validations and hundreds of megabytes of unused Tailwind JIT / Vue / jQuery-UI parsing.
 *
 * Safeguards & Contracts (Su Baizhou v1.3 v2 Approved):
 * 1. Strictly scoped to HTML strings bearing BOTH `JS-Slash-Runner` message-iframe markers
 *    (`N0VI028/JS-Slash-Runner/src/iframe/node_modules/log.js` AND `/JS-Slash-Runner/lib/tailwindcss.min.js`),
 *    never touching `TH-script--*` background module iframes, non-TavernHelper iframes, or iframes with `[src]`.
 * 2. Splits at the FIRST `</head>` (outer wrapper head only), never mutating user `<body>` markup/scripts,
 *    and strips `data:...;base64,...` blobs only on a scratch copy during feature detection.
 * 3. Preserves 100% authentic jQuery API (`adjust_viewport.js` `$('html').css(...)`, `predefine.js`, `log.js`,
 *    `adjust_iframe_height.js`, and user scripts) by pre-warming SillyTavern's own same-origin `jquery-*.min.js`
 *    into a single in-memory `blob:` URL (subpath-safe via live parent `document` discovery).
 * 4. Synchronous direct `srcdoc` write (zero `_deferredMap` withholding, zero `about:blank` double-`load`, zero scroll jump).
 * 5. Stack-safe `HTMLIFrameElement.prototype` (`srcdoc` + `setAttribute`) teardown with `5000ms` `.unref()` grace revocation.
 */

const JSR_LOG_MARKER = 'N0VI028/JS-Slash-Runner/src/iframe/node_modules/log.js';
const JSR_TAILWIND_MARKER = '/JS-Slash-Runner/lib/tailwindcss.min.js';

const DATA_URI_BASE64_RE = /data:[a-zA-Z0-9/+.-]+;base64,[A-Za-z0-9+/=\s]+/g;
const EXT_SCRIPT_SRC_RE = /<script\b[^>]*\bsrc\s*=/i;
const EXT_LINK_HREF_RE = /<link\b[^>]*\bhref\s*=/i;

const TW_UTILITY_RE = /(?:^|[\s"'`])(?:sm:|md:|lg:|xl:|2xl:|dark:|hover:|focus:|active:|group-hover:|flex-(?:col|row|1|wrap|nowrap|none)|items-(?:center|start|end|stretch|baseline)|justify-(?:center|between|around|evenly|start|end)|space-[xy]-\d|p[xytblr]?-\d|m[xytblr]?-\d|w-(?:full|screen|\d+\/\d+|\d+|\[)|h-(?:full|screen|\d+|\[)|min-[wh]-|max-[wh]-|text-(?:xs|sm|base|lg|xl|\dxl|slate-|gray-|zinc-|neutral-|stone-|red-|orange-|amber-|yellow-|lime-|green-|emerald-|teal-|cyan-|sky-|blue-|indigo-|violet-|purple-|fuchsia-|pink-|rose-)|bg-(?:gradient-|slate-|gray-|zinc-|neutral-|stone-|red-|orange-|amber-|yellow-|lime-|green-|emerald-|teal-|cyan-|sky-|blue-|indigo-|violet-|purple-|fuchsia-|pink-|rose-|\[)|border-(?:\d|t-|b-|l-|r-|slate-|gray-|zinc-|red-|amber-|emerald-|sky-|blue-|indigo-|purple-|pink-|\[)|rounded-(?:none|sm|md|lg|xl|2xl|3xl|full)|shadow-(?:sm|md|lg|xl|2xl|inner|none)|backdrop-blur|grid-cols-\d|col-span-\d|transition-(?:all|colors|opacity|transform)|duration-\d+)(?=[\s"'`>])/;

const VUE_FEATURE_RE = /\b(?:Vue|createApp|defineComponent|VueRouter|createRouter)\b|\bv-(?:if|else|else-if|for|model|show|bind|on|html|text|cloak|slot)\b|@(?:click|change|input|submit|keydown|keyup)\s*=/;
const VUE_ROUTER_RE = /\b(?:VueRouter|createRouter|createWebHashHistory|createMemoryHistory|useRouter|useRoute)\b|<router-(?:view|link)\b/i;
const JQUERY_UI_RE = /\b(?:jquery-ui|ui-widget|ui-dialog|ui-slider|ui-sortable|ui-draggable|ui-resizable|touch-punch)\b|\.(?:draggable|droppable|resizable|selectable|sortable|accordion|autocomplete|datepicker|dialog|progressbar|selectmenu|slider|spinner|tabs|tooltip)\s*\(/i;
const FA_ANY_RE = /\bfa-[a-z0-9-]+|\b(?:fas|far|fab|fal|fad)\b|\bFont\s*Awesome\b|fontawesome/i;
const FA_EXTENDED_WEIGHT_RE = /\bfa-(?:regular|light|thin|duotone|sharp)\b|\b(?:far|fal|fad)\b/i;

/**
 * Exact 22-line console forwarding logic from `JS-Slash-Runner/src/iframe/node_modules/log.js`
 * with defensive symbol presence check so Toolbox Logger works with zero `testingcf.jsdelivr.net` request.
 */
export const LOCAL_TH_LOG_SCRIPT = `(function () {
  if (typeof getIframeName !== 'function' || typeof _th_impl === 'undefined' || !_th_impl) return;
  const iframe_name = getIframeName();
  _th_impl._init(iframe_name);
  function override(level) {
    const original = console[level];
    console[level] = (...args) => {
      try { _th_impl._log(iframe_name, level, ...args); } catch {}
      if (typeof original === 'function') original.apply(console, args);
    };
  }
  override('log');
  override('debug');
  override('info');
  override('warn');
  override('error');
  window.addEventListener('pagehide', () => {
    try { _th_impl._clearLog(iframe_name); } catch {}
  });
})();`;

const TAG_PATTERNS = Object.freeze({
  tailwind: /<script\b[^>]*\/JS-Slash-Runner\/lib\/tailwindcss\.min\.js["'][^>]*>\s*<\/script>\s*/i,
  fontawesome: /<link\b[^>]*testingcf\.jsdelivr\.net\/npm\/@fortawesome\/fontawesome-free\/css\/all\.min\.css["'][^>]*\/?>\s*/i,
  jquery: /<script\b[^>]*testingcf\.jsdelivr\.net\/npm\/jquery\/dist\/jquery\.min\.js["'][^>]*>\s*<\/script>/i,
  jqueryUiJs: /<script\b[^>]*testingcf\.jsdelivr\.net\/npm\/jquery-ui\/dist\/jquery-ui\.min\.js["'][^>]*>\s*<\/script>\s*/i,
  jqueryUiCss: /<link\b[^>]*testingcf\.jsdelivr\.net\/npm\/jquery-ui\/themes\/base\/theme\.min\.css["'][^>]*\/?>\s*/i,
  touchPunch: /<script\b[^>]*testingcf\.jsdelivr\.net\/npm\/jquery-ui-touch-punch["'][^>]*>\s*<\/script>\s*/i,
  vue: /<script\b[^>]*testingcf\.jsdelivr\.net\/npm\/vue\/dist\/vue\.runtime\.global\.prod\.min\.js["'][^>]*>\s*<\/script>\s*/i,
  vueRouter: /<script\b[^>]*testingcf\.jsdelivr\.net\/npm\/vue-router\/dist\/vue-router\.global\.prod\.min\.js["'][^>]*>\s*<\/script>\s*/i,
  thLog: /<script\b[^>]*testingcf\.jsdelivr\.net\/gh\/N0VI028\/JS-Slash-Runner\/src\/iframe\/node_modules\/log\.js["'][^>]*>\s*<\/script>/i,
});

/**
 * Check whether an HTML string is a `JS-Slash-Runner` message iframe (`createSrcContent` output).
 * @param {any} html
 * @returns {boolean}
 */
export function isTavernHelperMessageSrcdoc(html) {
  return (
    typeof html === 'string' &&
    html.length > 250 &&
    html.includes(JSR_LOG_MARKER) &&
    html.includes(JSR_TAILWIND_MARKER) &&
    html.includes('</head>')
  );
}

/**
 * Discover already-loaded same-origin library/stylesheet URLs from the parent SillyTavern `document`.
 * Dynamically resolves full `.src` / `.href` so reverse-proxy subpaths and future version bumps work automatically.
 * @param {Document | null | undefined} [doc]
 */
export function discoverLocalHostAssets(doc = globalThis.document) {
  const result = {
    jqueryUrl: '',
    jqueryUiUrl: '',
    touchPunchUrl: '',
    jqueryUiCssUrl: '',
    fontAwesomeCssUrls: /** @type {string[]} */ ([]),
    hasCompleteLocalFa: false,
  };
  if (!doc || typeof doc.querySelectorAll !== 'function') {
    return result;
  }

  const scripts = Array.from(doc.querySelectorAll('script[src]'));
  for (const s of scripts) {
    const src = String(/** @type {HTMLScriptElement} */ (s).src || s.getAttribute('src') || '');
    if (!src) continue;
    if (
      !result.jqueryUrl &&
      /\/jquery(?:-[\d.]+)?(?:\.min)?\.js(?:\?|$)/i.test(src) &&
      !/jquery-(?:ui|cookie|cropper)|touch-punch|transit|izoomify/i.test(src)
    ) {
      result.jqueryUrl = src;
    } else if (!result.jqueryUiUrl && /\/jquery-ui(?:\.min)?\.js(?:\?|$)/i.test(src)) {
      result.jqueryUiUrl = src;
    } else if (!result.touchPunchUrl && /touch-punch(?:\.min)?\.js(?:\?|$)/i.test(src)) {
      result.touchPunchUrl = src;
    }
  }

  let hasFaCore = false;
  let hasFaSolid = false;
  let hasFaBrands = false;
  const links = Array.from(doc.querySelectorAll('link[rel="stylesheet"][href]'));
  for (const l of links) {
    const href = String(/** @type {HTMLLinkElement} */ (l).href || l.getAttribute('href') || '');
    if (!href) continue;
    if (!result.jqueryUiCssUrl && /\/jquery-ui(?:\.min)?\.css(?:\?|$)/i.test(href)) {
      result.jqueryUiCssUrl = href;
    }
    if (/\/fontawesome(?:\.min)?\.css(?:\?|$)/i.test(href)) {
      hasFaCore = true;
      result.fontAwesomeCssUrls.push(href);
    } else if (/\/solid(?:\.min)?\.css(?:\?|$)/i.test(href)) {
      hasFaSolid = true;
      result.fontAwesomeCssUrls.push(href);
    } else if (/\/brands(?:\.min)?\.css(?:\?|$)/i.test(href)) {
      hasFaBrands = true;
      result.fontAwesomeCssUrls.push(href);
    }
  }

  result.hasCompleteLocalFa = hasFaCore && hasFaSolid && hasFaBrands;
  return result;
}

/**
 * Conservatively detect which optional libraries are needed by a user's message-iframe `<body>` HTML.
 * Base64 data URIs are scrubbed on a scratch copy so embedded images never cause false matches.
 * @param {string} userBodyHtml
 */
export function analyzeMessageBodyFeatures(userBodyHtml) {
  const clean = String(userBodyHtml || '').replace(DATA_URI_BASE64_RE, 'data:blocked;base64,');
  const hasExtScript = EXT_SCRIPT_SRC_RE.test(clean);
  const hasExtLink = EXT_LINK_HREF_RE.test(clean);

  const needsTailwind =
    hasExtScript ||
    /tailwind/i.test(clean) ||
    (!/<style\b/i.test(clean) && /\bclass\s*=/i.test(clean)) ||
    TW_UTILITY_RE.test(clean);

  const needsVueRouter = hasExtScript || VUE_ROUTER_RE.test(clean);
  const needsVue = hasExtScript || needsVueRouter || VUE_FEATURE_RE.test(clean);
  const needsJqueryUi = hasExtScript || JQUERY_UI_RE.test(clean);
  const needsFontAwesome = hasExtScript || hasExtLink || FA_ANY_RE.test(clean);
  const needsFullFontAwesomeCdn = hasExtScript || hasExtLink || FA_EXTENDED_WEIGHT_RE.test(clean);

  return {
    hasExtScript,
    hasExtLink,
    needsTailwind,
    needsVue,
    needsVueRouter,
    needsJqueryUi,
    needsFontAwesome,
    needsFullFontAwesomeCdn,
  };
}

/**
 * Pure transformation function: rewrites ONLY the outer `JS-Slash-Runner` `<head>` wrapper
 * while leaving everything from the first `</head>` onward byte-for-byte untouched.
 *
 * @param {string} rawSrcdoc
 * @param {{
 *   jqueryReplacementUrl?: string,
 *   logBlobUrl?: string,
 *   jqueryUiUrl?: string,
 *   jqueryUiCssUrl?: string,
 *   touchPunchUrl?: string,
 *   fontAwesomeCssUrls?: string[],
 *   hasCompleteLocalFa?: boolean,
 * }} assets
 * @returns {{ html: string, changed: boolean, strippedTailwind: boolean, cdnRemovedCount: number, bytesSavedEstimate: number }}
 */
export function transformTavernHelperMessageSrcdoc(rawSrcdoc, assets = {}) {
  if (!isTavernHelperMessageSrcdoc(rawSrcdoc)) {
    return {
      html: rawSrcdoc,
      changed: false,
      strippedTailwind: false,
      cdnRemovedCount: 0,
      bytesSavedEstimate: 0,
    };
  }

  // Split strictly at the FIRST `</head>` (outer JS-Slash-Runner wrapper head), never touching nested user `<head>`!
  const outerHeadEnd = rawSrcdoc.indexOf('</head>');
  if (outerHeadEnd === -1) {
    return {
      html: rawSrcdoc,
      changed: false,
      strippedTailwind: false,
      cdnRemovedCount: 0,
      bytesSavedEstimate: 0,
    };
  }

  let head = rawSrcdoc.slice(0, outerHeadEnd);
  const rest = rawSrcdoc.slice(outerHeadEnd);
  const feats = analyzeMessageBodyFeatures(rest);

  let strippedTailwind = false;
  let cdnRemovedCount = 0;
  let bytesSavedEstimate = 0;

  // 1. Tailwind Play CDN JIT compiler (`254 KB` minified / ~800 KB JIT runtime)
  if (!feats.needsTailwind && TAG_PATTERNS.tailwind.test(head)) {
    head = head.replace(TAG_PATTERNS.tailwind, '');
    strippedTailwind = true;
    bytesSavedEstimate += 254 * 1024;
  }

  // 2. FontAwesome CSS (`101 KB` remote CDN) -> strip if unused; localize if solid/brands only; keep CDN if `fa-regular`/`far` (`[P2]`)
  if (TAG_PATTERNS.fontawesome.test(head)) {
    if (!feats.needsFontAwesome) {
      head = head.replace(TAG_PATTERNS.fontawesome, '');
      cdnRemovedCount += 1;
      bytesSavedEstimate += 101 * 1024;
    } else if (
      !feats.needsFullFontAwesomeCdn &&
      assets.hasCompleteLocalFa &&
      Array.isArray(assets.fontAwesomeCssUrls) &&
      assets.fontAwesomeCssUrls.length > 0
    ) {
      const localLinks = assets.fontAwesomeCssUrls
        .map((u) => `<link rel="stylesheet" href="${u}" />`)
        .join('\n');
      head = head.replace(TAG_PATTERNS.fontawesome, `${localLinks}\n`);
      cdnRemovedCount += 1;
    }
  }

  // 3. Authentic full jQuery (`[P0]`: 100% API parity for `adjust_viewport.js` `$('html').css(...)` + user scripts)
  if (assets.jqueryReplacementUrl && TAG_PATTERNS.jquery.test(head)) {
    head = head.replace(TAG_PATTERNS.jquery, `<script src="${assets.jqueryReplacementUrl}"></script>`);
    cdnRemovedCount += 1;
  }

  // 4. jQuery-UI (`249 KB`) + theme CSS (`38 KB`) + touch-punch (`8 KB`)
  if (!feats.needsJqueryUi) {
    if (TAG_PATTERNS.jqueryUiJs.test(head)) {
      head = head.replace(TAG_PATTERNS.jqueryUiJs, '');
      cdnRemovedCount += 1;
      bytesSavedEstimate += 249 * 1024;
    }
    if (TAG_PATTERNS.jqueryUiCss.test(head)) {
      head = head.replace(TAG_PATTERNS.jqueryUiCss, '');
      cdnRemovedCount += 1;
      bytesSavedEstimate += 38 * 1024;
    }
    if (TAG_PATTERNS.touchPunch.test(head)) {
      head = head.replace(TAG_PATTERNS.touchPunch, '');
      cdnRemovedCount += 1;
      bytesSavedEstimate += 8 * 1024;
    }
  } else {
    if (assets.jqueryUiUrl && TAG_PATTERNS.jqueryUiJs.test(head)) {
      head = head.replace(TAG_PATTERNS.jqueryUiJs, `<script src="${assets.jqueryUiUrl}"></script>\n`);
      cdnRemovedCount += 1;
    }
    if (assets.jqueryUiCssUrl && TAG_PATTERNS.jqueryUiCss.test(head)) {
      head = head.replace(TAG_PATTERNS.jqueryUiCss, `<link rel="stylesheet" href="${assets.jqueryUiCssUrl}" />\n`);
      cdnRemovedCount += 1;
    }
    if (assets.touchPunchUrl && TAG_PATTERNS.touchPunch.test(head)) {
      head = head.replace(TAG_PATTERNS.touchPunch, `<script src="${assets.touchPunchUrl}"></script>\n`);
      cdnRemovedCount += 1;
    }
  }

  // 5. Vue 3 runtime (`162 KB`) & Vue-Router (`36 KB`)
  if (!feats.needsVue && TAG_PATTERNS.vue.test(head)) {
    head = head.replace(TAG_PATTERNS.vue, '');
    cdnRemovedCount += 1;
    bytesSavedEstimate += 162 * 1024;
  }
  if (!feats.needsVueRouter && TAG_PATTERNS.vueRouter.test(head)) {
    head = head.replace(TAG_PATTERNS.vueRouter, '');
    cdnRemovedCount += 1;
    bytesSavedEstimate += 36 * 1024;
  }

  // 6. `N0VI028/JS-Slash-Runner/src/iframe/node_modules/log.js` -> local in-memory `blob:` URL
  if (assets.logBlobUrl && TAG_PATTERNS.thLog.test(head)) {
    head = head.replace(TAG_PATTERNS.thLog, `<script src="${assets.logBlobUrl}"></script>`);
    cdnRemovedCount += 1;
  }

  const outHtml = head + rest;
  return {
    html: outHtml,
    changed: outHtml !== rawSrcdoc,
    strippedTailwind,
    cdnRemovedCount,
    bytesSavedEstimate,
  };
}

export class SmartIframeAccelerator {
  /**
   * @param {() => any} getSettingsFn
   * @param {{
   *   iframeProto?: any,
   *   doc?: Document,
   *   fetchFn?: typeof fetch,
   *   urlApi?: typeof URL,
   * }} [env]
   */
  constructor(getSettingsFn, env = {}) {
    this._getSettings = getSettingsFn;
    this._iframeProto =
      env.iframeProto ||
      (typeof HTMLIFrameElement !== 'undefined' ? HTMLIFrameElement.prototype : null);
    this._doc = env.doc || (typeof document !== 'undefined' ? document : null);
    this._fetchFn =
      env.fetchFn || (typeof globalThis.fetch === 'function' ? globalThis.fetch.bind(globalThis) : null);
    this._urlApi = env.urlApi || (typeof URL !== 'undefined' ? URL : null);

    this._active = false;
    this._hookEpoch = 0;
    this._origSrcdocDesc = null;
    this._wrappedSetter = null;
    this._origSetAttribute = null;
    this._wrappedSetAttribute = null;

    this._discoveredAssets = {
      jqueryUrl: '',
      jqueryUiUrl: '',
      touchPunchUrl: '',
      jqueryUiCssUrl: '',
      fontAwesomeCssUrls: [],
      hasCompleteLocalFa: false,
    };
    this._localJqBlobUrl = '';
    this._localLogBlobUrl = '';

    this.stats = {
      acceleratedFrames: 0,
      strippedTailwindFrames: 0,
      eliminatedCdnRequests: 0,
      estimatedBytesSaved: 0,
    };
  }

  /**
   * Install stack-safe `HTMLIFrameElement.prototype` `srcdoc` & `setAttribute` hooks and pre-warm local `blob:` scripts.
   * @param {import('./cleanup.js').CleanupRegistry} cleanup
   */
  install(cleanup) {
    const proto = this._iframeProto;
    if (!proto) return;

    const myEpoch = ++this._hookEpoch;
    this._active = true;
    this._discoveredAssets = discoverLocalHostAssets(this._doc);

    if (this._urlApi && typeof this._urlApi.createObjectURL === 'function' && typeof Blob === 'function') {
      if (!this._localLogBlobUrl) {
        try {
          this._localLogBlobUrl = this._urlApi.createObjectURL(
            new Blob([LOCAL_TH_LOG_SCRIPT], { type: 'application/javascript' })
          );
        } catch {
          this._localLogBlobUrl = '';
        }
      }

      if (!this._localJqBlobUrl && this._discoveredAssets.jqueryUrl && this._fetchFn) {
        this._warmLocalJqueryBlob(this._discoveredAssets.jqueryUrl, myEpoch);
      }
    }

    if (!this._wrappedSetter) {
      const desc = Object.getOwnPropertyDescriptor(proto, 'srcdoc');
      if (desc && typeof desc.set === 'function' && desc.configurable !== false) {
        this._origSrcdocDesc = desc;
        const self = this;
        const wrappedSetter = function (val) {
          const nextVal = self._maybeTransformForElement(this, val);
          return desc.set.call(this, nextVal);
        };
        this._wrappedSetter = wrappedSetter;
        Object.defineProperty(proto, 'srcdoc', {
          configurable: true,
          enumerable: desc.enumerable ?? true,
          get: desc.get,
          set: wrappedSetter,
        });
      }
    }

    if (!this._wrappedSetAttribute && typeof proto.setAttribute === 'function') {
      const origSetAttr = proto.setAttribute;
      this._origSetAttribute = origSetAttr;
      const self = this;
      const wrappedSetAttr = function (name, value) {
        if (typeof name === 'string' && name.toLowerCase() === 'srcdoc') {
          const nextVal = self._maybeTransformForElement(this, value);
          return origSetAttr.call(this, name, nextVal);
        }
        return origSetAttr.call(this, name, value);
      };
      this._wrappedSetAttribute = wrappedSetAttr;
      proto.setAttribute = wrappedSetAttr;
    }

    cleanup?.add('uninstall-smart-iframe-accelerator', () => this.uninstall());
  }

  async _warmLocalJqueryBlob(jqueryUrl, expectedEpoch) {
    try {
      const res = await this._fetchFn(jqueryUrl, { method: 'GET', cache: 'force-cache' });
      if (!res || !res.ok || !this._active || this._hookEpoch !== expectedEpoch) return;
      const code = await res.text();
      if (!code || code.length < 1000 || !this._active || this._hookEpoch !== expectedEpoch) return;
      if (this._urlApi && typeof this._urlApi.createObjectURL === 'function') {
        this._localJqBlobUrl = this._urlApi.createObjectURL(
          new Blob([code], { type: 'application/javascript' })
        );
      }
    } catch {
      // Gracefully fall back to `this._discoveredAssets.jqueryUrl`
    }
  }

  _maybeTransformForElement(iframeEl, rawVal) {
    if (!this._active || typeof rawVal !== 'string') {
      return rawVal;
    }
    const cfg = this._getSettings?.() || {};
    if (!cfg.enabled || cfg.enableIframeAccelerator === false) {
      return rawVal;
    }
    // `[P2]` Never touch an iframe that already carries a `[src]` attribute (`use_blob_url` safety)
    if (iframeEl && typeof iframeEl.hasAttribute === 'function' && iframeEl.hasAttribute('src')) {
      return rawVal;
    }
    if (!isTavernHelperMessageSrcdoc(rawVal)) {
      return rawVal;
    }

    const res = transformTavernHelperMessageSrcdoc(rawVal, {
      jqueryReplacementUrl: this._localJqBlobUrl || this._discoveredAssets.jqueryUrl,
      logBlobUrl: this._localLogBlobUrl,
      jqueryUiUrl: this._discoveredAssets.jqueryUiUrl,
      jqueryUiCssUrl: this._discoveredAssets.jqueryUiCssUrl,
      touchPunchUrl: this._discoveredAssets.touchPunchUrl,
      fontAwesomeCssUrls: this._discoveredAssets.fontAwesomeCssUrls,
      hasCompleteLocalFa: this._discoveredAssets.hasCompleteLocalFa,
    });

    if (res.changed) {
      this.stats.acceleratedFrames += 1;
      if (res.strippedTailwind) {
        this.stats.strippedTailwindFrames += 1;
      }
      this.stats.eliminatedCdnRequests += res.cdnRemovedCount;
      this.stats.estimatedBytesSaved += res.bytesSavedEstimate;
    }
    return res.html;
  }

  /**
   * Stack-safe prototype restoration + `5000ms` grace timer before `URL.revokeObjectURL` so in-flight
   * parsing iframes never fail loading `blob:` scripts during teardown.
   */
  uninstall() {
    this._active = false;
    this._hookEpoch += 1;
    const proto = this._iframeProto;

    if (proto && this._origSrcdocDesc && this._wrappedSetter) {
      const currentDesc = Object.getOwnPropertyDescriptor(proto, 'srcdoc');
      if (currentDesc && currentDesc.set === this._wrappedSetter) {
        Object.defineProperty(proto, 'srcdoc', this._origSrcdocDesc);
      }
      this._origSrcdocDesc = null;
      this._wrappedSetter = null;
    }

    if (proto && this._origSetAttribute && this._wrappedSetAttribute) {
      if (proto.setAttribute === this._wrappedSetAttribute) {
        proto.setAttribute = this._origSetAttribute;
      }
      this._origSetAttribute = null;
      this._wrappedSetAttribute = null;
    }

    const blobsToRevoke = [this._localJqBlobUrl, this._localLogBlobUrl].filter(Boolean);
    this._localJqBlobUrl = '';
    this._localLogBlobUrl = '';

    if (blobsToRevoke.length > 0 && this._urlApi && typeof this._urlApi.revokeObjectURL === 'function') {
      const urlApi = this._urlApi;
      const timer = setTimeout(() => {
        for (const u of blobsToRevoke) {
          try {
            urlApi.revokeObjectURL(u);
          } catch {
            // Ignore revocation errors
          }
        }
      }, 5000);
      if (timer && typeof /** @type {any} */ (timer).unref === 'function') {
        /** @type {any} */ (timer).unref();
      }
    }
  }
}
