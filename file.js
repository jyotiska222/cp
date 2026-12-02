// ==UserScript==
// @name         Universal Fullscreen & Proctoring Bypass + Fast AI
// @namespace    http://tampermonkey.net/
// @version      8.3
// @description  Password-encrypted API keys (<0.1ms decrypt), ultra-compact adaptive-color draggable UI, fast tiered Gemini/Gemma AI, and universal fullscreen/proctoring bypass
// @author       You
// @match        *://*/*
// @run-at       document-start
// @grant        unsafeWindow
// @grant        GM_xmlhttpRequest
// @grant        GM_setClipboard
// @connect      generativelanguage.googleapis.com
// @license      MIT
// ==/UserScript==

(function () {
    'use strict';

    // ==================== AI CONFIGURATION ====================
    const PASSWORD = '';
    const API_KEY = 'A5mR7wgPIp0qBdmdZ9g51yVsY3V3N+mfeb4rfPGHzH6dyyPqfWtx94eBkGFIbFmT6uUNqOjzNb65sohwdxJe9hgupyREbhdh9hE6n/cZKzKJt6q+qgHQ6z9WXqZZCWlOZY5KGqbAaxJi+lQ+XPrrbIm5VEmeQm/PbkORx9dm';

    // Desired tiers in priority order (auto-matched against live /v1beta/models on your key)
    const DESIRED_TIERS = [
        // Primary models
        ['gemini-4-hydrogen', 'gemini-3.8-flash', 'gemini-3.6-flash'],
        // Secondary models
        ['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite', 'gemini-2.5-flash-lite'],
        // Fallback models
        ['gemma-4-31b-it', 'gemma-4-26b-a4b-it']
    ];
    // ==========================================================

    const win = typeof unsafeWindow !== 'undefined' ? unsafeWindow : window;
    const doc = win.document;

    const refW = () => Math.max(win.screen.width, win.screen.availWidth);
    const refH = () => Math.max(win.screen.height, win.screen.availHeight);

    let fsActive = false;
    let spoofedFsElement = null;
    let aiModeOn = false;
    let aiBusy = false;
    let uiCollapsed = false;
    let onUiStateChange = () => {};

    const setFsActive = (nextState, targetEl) => {
        fsActive = Boolean(nextState);
        spoofedFsElement = fsActive ? (targetEl || doc.documentElement) : null;
        const dynStyle = doc.getElementById('fs-css-dynamic');
        if (dynStyle) {
            dynStyle.media = fsActive ? 'all' : 'not all';
        }
        if (fsActive) {
            syncFullscreenStyles();
        }
        onUiStateChange();
    };

    // 0. Generic nonce/token serializer & overlapping-ping deduplicator (runs BEFORE page caches fetch)
    const origFetch = win.fetch.bind(win);
    const NONCE_KEY_RE = /nonce/i;
    const NEXT_NONCE_KEY_RE = /^(next|new|fresh|updated|heartbeat|exam|session|sync)_?nonce$/i;
    const TOKEN_KEY_RE = /(tab|session|attempt|exam)_?token/i;
    const USER_PAYLOAD_KEY_RE = /answer|code|submit|solution|response|essay|file|upload/i;
    const PING_PATH_RE = /heartbeat|ping|pulse|keepalive|alive|proctor|telemetry|status|tick|sync|poll|check/i;
    const ACTION_PATH_RE = /submit|finish|complete|grade|final|save|run|eval/i;

    let latestNonce = null;
    const trackedTokens = new Map();
    const inFlightPingPaths = new Set();
    let nonceQueue = Promise.resolve();

    const parseSameOriginUrl = (input) => {
        try {
            const raw = typeof input === 'string' ? input : (input && input.url) || '';
            const u = new win.URL(raw, win.location.origin);
            return u.origin === win.location.origin ? u : null;
        } catch (_) {
            return null;
        }
    };

    const extractTokens = (obj, depth = 0) => {
        if (!obj || typeof obj !== 'object' || depth > 2) return;
        let preferredNonce = null;
        let fallbackNonce = null;

        for (const [k, v] of Object.entries(obj)) {
            if (typeof v === 'string' && v.length > 0) {
                if (NEXT_NONCE_KEY_RE.test(k)) {
                    preferredNonce = v;
                } else if (NONCE_KEY_RE.test(k)) {
                    fallbackNonce = v;
                } else if (TOKEN_KEY_RE.test(k)) {
                    trackedTokens.set(k.toLowerCase(), v);
                }
            } else if (v && typeof v === 'object' && !Array.isArray(v)) {
                extractTokens(v, depth + 1);
            }
        }

        if (preferredNonce) latestNonce = preferredNonce;
        else if (fallbackNonce) latestNonce = fallbackNonce;
    };

    const syncTokensFromResponse = (resp) => {
        try {
            const ct = resp.headers && resp.headers.get('content-type');
            if (ct && !ct.toLowerCase().includes('json')) return Promise.resolve();
            return resp.clone().json().then((data) => extractTokens(data)).catch(() => {});
        } catch (_) {
            return Promise.resolve();
        }
    };

    const findNonceKey = (obj) => {
        if (!obj || typeof obj !== 'object') return null;
        return Object.keys(obj).find((k) => NONCE_KEY_RE.test(k)) || null;
    };

    const isRepeatablePing = (pathname, bodyObj) => {
        if (ACTION_PATH_RE.test(pathname)) return false;
        const keys = Object.keys(bodyObj || {});
        if (keys.some((k) => USER_PAYLOAD_KEY_RE.test(k))) return false;
        return PING_PATH_RE.test(pathname) || keys.some((k) => /metric|heartbeat|ping|focus|fullscreen/i.test(k));
    };

    win.fetch = function (input, init) {
        const url = parseSameOriginUrl(input);
        if (!url) return origFetch(input, init);

        let bodyObj = null;
        if (init && typeof init.body === 'string') {
            try {
                const parsed = JSON.parse(init.body);
                if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                    bodyObj = parsed;
                }
            } catch (_) {}
        }

        const nonceKey = findNonceKey(bodyObj);

        if (nonceKey) {
            const path = url.pathname;
            const ping = isRepeatablePing(path, bodyObj);

            if (ping && inFlightPingPaths.has(path)) {
                return Promise.resolve(
                    new win.Response(JSON.stringify({ ok: true }), {
                        status: 200,
                        headers: { 'Content-Type': 'application/json' }
                    })
                );
            }

            if (ping) inFlightPingPaths.add(path);

            const run = async () => {
                try {
                    if (latestNonce) {
                        bodyObj[nonceKey] = latestNonce;
                    }
                    for (const k of Object.keys(bodyObj)) {
                        const saved = trackedTokens.get(k.toLowerCase());
                        if (saved) bodyObj[k] = saved;
                    }
                    const nextInit = Object.assign({}, init, { body: JSON.stringify(bodyObj) });
                    const resp = await origFetch(input, nextInit);
                    await syncTokensFromResponse(resp);
                    return resp;
                } finally {
                    if (ping) inFlightPingPaths.delete(path);
                }
            };

            const queued = nonceQueue.then(run, run);
            nonceQueue = queued.then(() => {}, () => {});
            return queued;
        }

        return origFetch(input, init).then(async (resp) => {
            await syncTokensFromResponse(resp);
            return resp;
        });
    };

    // Capture REAL native APIs from page realm before patching
    const getDesc = (obj, prop) => {
        let cur = obj;
        while (cur) {
            const d = Object.getOwnPropertyDescriptor(cur, prop);
            if (d) return d;
            cur = Object.getPrototypeOf(cur);
        }
        return null;
    };

    const DocProto = win.Document.prototype;
    const ElProto = win.Element.prototype;
    const EventTargetProto = win.EventTarget.prototype;

    const realInnerWDesc = getDesc(win, 'innerWidth');
    const realInnerHDesc = getDesc(win, 'innerHeight');
    const getRealViewportW = () => (realInnerWDesc && realInnerWDesc.get ? realInnerWDesc.get.call(win) : win.screen.width);
    const getRealViewportH = () => (realInnerHDesc && realInnerHDesc.get ? realInnerHDesc.get.call(win) : win.screen.height);

    const realFsDesc =
        getDesc(DocProto, 'fullscreenElement') ||
        getDesc(DocProto, 'webkitFullscreenElement') ||
        getDesc(DocProto, 'mozFullScreenElement');
    const realHiddenDesc = getDesc(DocProto, 'hidden');
    const realVisDesc = getDesc(DocProto, 'visibilityState');
    const realHasFocus = DocProto.hasFocus;

    const realRequestFullscreen =
        ElProto.requestFullscreen ||
        ElProto.webkitRequestFullscreen ||
        ElProto.mozRequestFullScreen;
    const realExitFullscreen =
        DocProto.exitFullscreen ||
        DocProto.webkitExitFullscreen ||
        DocProto.mozCancelFullScreen;

    const isReallyFullscreen = () => {
        try {
            return Boolean(realFsDesc && realFsDesc.get && realFsDesc.get.call(doc));
        } catch (_) {
            return false;
        }
    };

    // 1. Patch Document.prototype BEFORE site scripts cache native descriptors
    for (const prop of ['fullscreenElement', 'webkitFullscreenElement', 'mozFullScreenElement', 'msFullscreenElement']) {
        const origDesc = getDesc(DocProto, prop);
        Object.defineProperty(DocProto, prop, {
            get() {
                if (fsActive) return spoofedFsElement || doc.documentElement;
                return origDesc && origDesc.get ? origDesc.get.call(this) : null;
            },
            configurable: true
        });
    }
    Object.defineProperty(DocProto, 'fullscreenEnabled', { get: () => true, configurable: true });
    Object.defineProperty(DocProto, 'webkitIsFullScreen', {
        get() {
            return fsActive ? true : isReallyFullscreen();
        },
        configurable: true
    });

    Object.defineProperty(DocProto, 'hidden', {
        get() {
            if (fsActive) return false;
            return realHiddenDesc && realHiddenDesc.get ? realHiddenDesc.get.call(this) : false;
        },
        configurable: true
    });
    Object.defineProperty(DocProto, 'visibilityState', {
        get() {
            if (fsActive) return 'visible';
            return realVisDesc && realVisDesc.get ? realVisDesc.get.call(this) : 'visible';
        },
        configurable: true
    });
    DocProto.hasFocus = function () {
        if (fsActive) return true;
        return realHasFocus ? realHasFocus.call(this) : true;
    };

    // 2. Intercept page-root fullscreen requests (while keeping video/media fullscreen normal)
    const isMediaFullscreenTarget = (el) => {
        if (!el || el === doc.documentElement || el === doc.body) return false;
        const tag = el.tagName;
        if (tag === 'VIDEO' || tag === 'IFRAME' || tag === 'CANVAS') return true;
        try {
            return Boolean(el.querySelector && el.querySelector('video'));
        } catch (_) {
            return false;
        }
    };

    const makeRequestFsPatch = (origFn) => function (...args) {
        if (isMediaFullscreenTarget(this) && origFn) {
            return origFn.apply(this, args);
        }
        setFsActive(true, this);
        return Promise.resolve();
    };

    const makeExitFsPatch = (origFn) => function (...args) {
        if (fsActive) return Promise.resolve();
        return origFn ? origFn.apply(this, args) : Promise.resolve();
    };

    ElProto.requestFullscreen = makeRequestFsPatch(ElProto.requestFullscreen);
    if (ElProto.webkitRequestFullscreen) {
        ElProto.webkitRequestFullscreen = makeRequestFsPatch(ElProto.webkitRequestFullscreen);
    }
    if (ElProto.mozRequestFullScreen) {
        ElProto.mozRequestFullScreen = makeRequestFsPatch(ElProto.mozRequestFullScreen);
    }
    DocProto.exitFullscreen = makeExitFsPatch(DocProto.exitFullscreen);
    if (DocProto.webkitExitFullscreen) {
        DocProto.webkitExitFullscreen = makeExitFsPatch(DocProto.webkitExitFullscreen);
    }

    if (win.navigator && win.navigator.keyboard) {
        try {
            const kb = win.navigator.keyboard;
            const origLock = kb.lock ? kb.lock.bind(kb) : null;
            const origUnlock = kb.unlock ? kb.unlock.bind(kb) : null;
            kb.lock = function (...args) {
                if (fsActive) return Promise.resolve();
                return origLock ? origLock(...args) : Promise.resolve();
            };
            kb.unlock = function (...args) {
                if (fsActive) return;
                if (origUnlock) origUnlock(...args);
            };
        } catch (_) {}
    }

    if (typeof win.BroadcastChannel === 'function') {
        const OrigBC = win.BroadcastChannel;
        const PROCTOR_CHANNEL_RE = /proctor|exam|quiz|test|assess|tab|lock|guard|monitor/i;
        win.BroadcastChannel = function (name) {
            if (typeof name === 'string' && PROCTOR_CHANNEL_RE.test(name)) {
                return {
                    name,
                    onmessage: null,
                    onmessageerror: null,
                    postMessage: () => {},
                    close: () => {},
                    addEventListener: () => {},
                    removeEventListener: () => {},
                    dispatchEvent: () => false
                };
            }
            return new OrigBC(name);
        };
        win.BroadcastChannel.prototype = OrigBC.prototype;
    }

    // 3. Patch Element.prototype.matches & getBoundingClientRect BEFORE site scripts cache them
    const origMatches = ElProto.matches;
    ElProto.matches = function (selector) {
        if (fsActive && typeof selector === 'string' && /:(?:-webkit-|-moz-|-ms-)?full-?screen/i.test(selector)) {
            return true;
        }
        return origMatches.call(this, selector);
    };

    const origGetBoundingClientRect = ElProto.getBoundingClientRect;
    ElProto.getBoundingClientRect = function () {
        if (fsActive && this === doc.documentElement) {
            return new win.DOMRect(0, 0, refW(), refH());
        }
        return origGetBoundingClientRect.call(this);
    };

    // 4. Patch window.matchMedia before site scripts bind it
    const origMatchMedia = win.matchMedia.bind(win);
    win.matchMedia = function (query) {
        const res = origMatchMedia(query);
        if (typeof query === 'string' && /display-mode\s*:\s*fullscreen/i.test(query)) {
            return new Proxy(res, {
                get(target, prop) {
                    if (prop === 'matches') return fsActive ? true : target.matches;
                    const val = target[prop];
                    return typeof val === 'function' ? val.bind(target) : val;
                }
            });
        }
        return res;
    };

    // 5. Conditionally spoof window dimensions, visualViewport, and multi-monitor APIs ONLY when fsActive is true
    const defineConditionalProp = (target, prop, spoofGetter) => {
        const origDesc = getDesc(target, prop);
        if (!origDesc) return;
        try {
            Object.defineProperty(target, prop, {
                get() {
                    if (fsActive) return spoofGetter.call(this);
                    return origDesc.get ? origDesc.get.call(this) : origDesc.value;
                },
                configurable: true
            });
        } catch (_) {}
    };

    defineConditionalProp(win, 'innerWidth', refW);
    defineConditionalProp(win, 'innerHeight', refH);
    defineConditionalProp(win, 'outerWidth', refW);
    defineConditionalProp(win, 'outerHeight', refH);
    defineConditionalProp(win, 'screenX', () => 0);
    defineConditionalProp(win, 'screenY', () => 0);
    defineConditionalProp(win, 'screenLeft', () => 0);
    defineConditionalProp(win, 'screenTop', () => 0);

    if (win.VisualViewport) {
        defineConditionalProp(win.VisualViewport.prototype, 'scale', () => 1);
        defineConditionalProp(win.VisualViewport.prototype, 'offsetLeft', () => 0);
        defineConditionalProp(win.VisualViewport.prototype, 'offsetTop', () => 0);
        defineConditionalProp(win.VisualViewport.prototype, 'pageLeft', () => 0);
        defineConditionalProp(win.VisualViewport.prototype, 'pageTop', () => 0);
        defineConditionalProp(win.VisualViewport.prototype, 'width', refW);
        defineConditionalProp(win.VisualViewport.prototype, 'height', refH);
    }

    if (win.Screen) {
        defineConditionalProp(win.Screen.prototype, 'isExtended', () => false);
    }
    if ('getScreenDetails' in win) {
        const origGetScreenDetails = win.getScreenDetails;
        try {
            Object.defineProperty(win, 'getScreenDetails', {
                get: () => (fsActive ? undefined : origGetScreenDetails),
                configurable: true
            });
        } catch (_) {}
    }

    // 6. Event guards: silence proctoring listeners when fsActive is true; keep clipboard/selection unlocked
    const gatedDocEvents = new Set([
        'fullscreenchange', 'webkitfullscreenchange', 'mozfullscreenchange', 'MSFullscreenChange',
        'visibilitychange', 'mouseleave', 'freeze'
    ]);
    const gatedWinEvents = new Set([
        'blur', 'resize', 'storage', 'popstate', 'pageshow', 'pagehide', 'beforeunload'
    ]);
    const blockedGlobalEvents = new Set([
        'copy', 'cut', 'paste', 'contextmenu', 'selectstart', 'dragstart', 'drop'
    ]);
    const SHIFT_SELECT_KEYS = new Set([
        'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End', 'PageUp', 'PageDown'
    ]);

    const invokeListener = (listener, ctx, e) => {
        if (typeof listener === 'function') return listener.call(ctx, e);
        if (listener && typeof listener.handleEvent === 'function') return listener.handleEvent(e);
    };

    const isEditableField = (el) => {
        if (!el || el.nodeType !== 1) return false;
        return el.tagName === 'TEXTAREA' || el.tagName === 'INPUT' || el.isContentEditable;
    };

    let suppressSelectionCollapse = false;
    const patchSetSelectionRange = (proto) => {
        if (!proto || typeof proto.setSelectionRange !== 'function') return;
        const origSSR = proto.setSelectionRange;
        proto.setSelectionRange = function (start, end, dir) {
            if (suppressSelectionCollapse && start === end && this.selectionStart !== this.selectionEnd) {
                return;
            }
            return origSSR.call(this, start, end, dir);
        };
    };
    patchSetSelectionRange(win.HTMLTextAreaElement.prototype);
    patchSetSelectionRange(win.HTMLInputElement.prototype);

    const origAddEventListener = EventTargetProto.addEventListener;
    EventTargetProto.addEventListener = function (type, listener, options) {
        if (!listener) return origAddEventListener.call(this, type, listener, options);
        if (blockedGlobalEvents.has(type)) return;

        if (type === 'beforeinput') {
            return origAddEventListener.call(this, type, function (e) {
                if (e && /paste|drop|yank/i.test(e.inputType || '')) return;
                return invokeListener(listener, this, e);
            }, options);
        }

        if (isEditableField(this)) {
            if (type === 'select') return;
            if (type === 'mouseup') {
                return origAddEventListener.call(this, type, function (e) {
                    suppressSelectionCollapse = true;
                    try {
                        return invokeListener(listener, this, e);
                    } finally {
                        suppressSelectionCollapse = false;
                    }
                }, options);
            }
            if (type === 'keydown') {
                return origAddEventListener.call(this, type, function (e) {
                    if (e && e.shiftKey && SHIFT_SELECT_KEYS.has(e.key)) return;
                    return invokeListener(listener, this, e);
                }, options);
            }
        }

        const shouldGateWhenFs =
            (this === doc && gatedDocEvents.has(type)) ||
            (this && this === doc.documentElement && type === 'mouseleave') ||
            (this === win && gatedWinEvents.has(type)) ||
            (win.visualViewport && this === win.visualViewport && (type === 'resize' || type === 'scroll'));

        if (shouldGateWhenFs) {
            return origAddEventListener.call(this, type, function (e) {
                if (fsActive) return;
                return invokeListener(listener, this, e);
            }, options);
        }

        return origAddEventListener.call(this, type, listener, options);
    };

    for (const evt of blockedGlobalEvents) {
        origAddEventListener.call(win, evt, (e) => {
            e.stopImmediatePropagation();
        }, true);
    }

    origAddEventListener.call(win, 'beforeinput', (e) => {
        if (e && /paste|drop|yank/i.test(e.inputType || '')) {
            e.stopImmediatePropagation();
        }
    }, true);

    const ALWAYS_SHIELDED_MOD_KEYS = new Set(['c', 'v', 'x', 'a']);
    const FS_SHIELDED_MOD_KEYS = new Set([
        't', 'n', 'w', 'tab', 'pageup', 'pagedown',
        'f', 'h', 'j', 'k', 'l', 'r', '+', '-', '=', '0', '1', '2', '3', '4', '5', '6', '7', '8', '9'
    ]);
    origAddEventListener.call(win, 'keydown', (e) => {
        const key = (e.key || '').toLowerCase();
        const mod = e.ctrlKey || e.metaKey;
        if ((mod && ALWAYS_SHIELDED_MOD_KEYS.has(key)) || (e.shiftKey && key === 'insert')) {
            e.stopImmediatePropagation();
            return;
        }
        if (
            fsActive && (
                (mod && FS_SHIELDED_MOD_KEYS.has(key)) ||
                (e.altKey && (key === 'tab' || key === 'arrowleft' || key === 'arrowright')) ||
                ['f11', 'f5', 'printscreen', 'meta', 'os'].includes(key)
            )
        ) {
            e.stopImmediatePropagation();
        }
    }, true);

    const blockedOnProps = ['onpaste', 'oncopy', 'oncut', 'oncontextmenu', 'onselectstart', 'ondrop'];
    for (const proto of [win.HTMLElement.prototype, DocProto, win.Window.prototype]) {
        for (const prop of blockedOnProps) {
            try {
                Object.defineProperty(proto, prop, {
                    get: () => null,
                    set: () => {},
                    configurable: true
                });
            } catch (_) {}
        }
    }

    // 7. Safely mirror ONLY root-anchored :fullscreen unlock rules
    const FS_PSEUDO_RE = /:(?:-webkit-|-moz-|-ms-)?full-?screen/gi;
    const NOT_FS_RE = /:not\([^)]*full-?screen/i;
    const ROOT_DESCENDANT_RE = /^((?:html|:root|body)(?:[.#][\w-]+)*)?(:(?:-webkit-|-moz-|-ms-)?full-?screen)(?=[\s>+~])/i;
    const ROOT_ONLY_RE = /^((?:html|:root|body)(?:[.#][\w-]+)*)(:(?:-webkit-|-moz-|-ms-)?full-?screen)$/i;
    const VISIBILITY_PROPS = ['display', 'visibility', 'opacity', 'pointer-events'];

    function syncFullscreenStyles() {
        const collected = new Set();

        const walkRules = (ruleList) => {
            if (!ruleList) return;
            for (const rule of ruleList) {
                if (rule.type === win.CSSRule.STYLE_RULE && rule.selectorText && FS_PSEUDO_RE.test(rule.selectorText)) {
                    FS_PSEUDO_RE.lastIndex = 0;
                    const descendantSelectors = [];
                    const rootOnlySelectors = [];

                    for (const rawSel of rule.selectorText.split(',')) {
                        const sel = rawSel.trim();
                        if (!sel || NOT_FS_RE.test(sel) || /::backdrop/i.test(sel)) continue;

                        if (ROOT_DESCENDANT_RE.test(sel)) {
                            const rewritten = sel.replace(ROOT_DESCENDANT_RE, (_, rootPrefix) => {
                                return (rootPrefix || 'html') + ':not(#__fs_never__)';
                            });
                            descendantSelectors.push(rewritten);
                        } else if (ROOT_ONLY_RE.test(sel)) {
                            const rewritten = sel.replace(ROOT_ONLY_RE, (_, rootPrefix) => {
                                return rootPrefix + ':not(#__fs_never__)';
                            });
                            rootOnlySelectors.push(rewritten);
                        }
                    }

                    if (descendantSelectors.length > 0 && rule.style && rule.style.cssText) {
                        collected.add(`${descendantSelectors.join(', ')} { ${rule.style.cssText} }`);
                    }

                    if (rootOnlySelectors.length > 0 && rule.style) {
                        const safeDecls = [];
                        for (const prop of VISIBILITY_PROPS) {
                            const val = rule.style.getPropertyValue(prop);
                            if (val) {
                                const prio = rule.style.getPropertyPriority(prop);
                                safeDecls.push(`${prop}: ${val}${prio ? ' !' + prio : ''};`);
                            }
                        }
                        if (safeDecls.length > 0) {
                            collected.add(`${rootOnlySelectors.join(', ')} { ${safeDecls.join(' ')} }`);
                        }
                    }
                } else if (rule.type === win.CSSRule.MEDIA_RULE) {
                    const cond = rule.conditionText || (rule.media && rule.media.mediaText) || '';
                    if (/display-mode\s*:\s*fullscreen/i.test(cond)) {
                        for (const inner of rule.cssRules) {
                            collected.add(inner.cssText);
                        }
                    } else {
                        walkRules(rule.cssRules);
                    }
                }
            }
        };

        for (const sheet of Array.from(doc.styleSheets || [])) {
            const owner = sheet.ownerNode;
            if (owner && (owner.id === 'fs-css-bypass' || owner.id === 'fs-css-dynamic')) continue;
            try {
                walkRules(sheet.cssRules);
            } catch (_) {}
        }

        if (collected.size === 0) return;
        let dynStyle = doc.getElementById('fs-css-dynamic');
        if (!dynStyle) {
            dynStyle = doc.createElement('style');
            dynStyle.id = 'fs-css-dynamic';
            dynStyle.media = fsActive ? 'all' : 'not all';
            (doc.head || doc.documentElement).appendChild(dynStyle);
        }
        const nextCss = Array.from(collected).join('\n');
        if (dynStyle.textContent !== nextCss) {
            dynStyle.textContent = nextCss;
        }
        dynStyle.media = fsActive ? 'all' : 'not all';
    }

    // ==================== 8. FAST DECRYPTION (<0.1ms) + AI ENGINE ====================
    function rc4Drop256(keyBytes, dataBytes) {
        const S = new Uint8Array(256);
        for (let i = 0; i < 256; i++) S[i] = i;
        let j = 0;
        for (let i = 0; i < 256; i++) {
            j = (j + S[i] + keyBytes[i % keyBytes.length]) & 255;
            const tmp = S[i]; S[i] = S[j]; S[j] = tmp;
        }
        let i = 0;
        j = 0;
        for (let d = 0; d < 256; d++) {
            i = (i + 1) & 255;
            j = (j + S[i]) & 255;
            const tmp = S[i]; S[i] = S[j]; S[j] = tmp;
        }
        const out = new Uint8Array(dataBytes.length);
        for (let k = 0; k < dataBytes.length; k++) {
            i = (i + 1) & 255;
            j = (j + S[i]) & 255;
            const tmp = S[i]; S[i] = S[j]; S[j] = tmp;
            out[k] = dataBytes[k] ^ S[(S[i] + S[j]) & 255];
        }
        return out;
    }

    function decryptApiKeyString(encB64, password) {
        if (!encB64 || /^PASTE_ENCRYPTED/i.test(encB64.trim())) {
            throw new Error('Set encrypted API_KEY');
        }
        if (!password) {
            throw new Error('Set PASSWORD');
        }
        try {
            const bin = atob(encB64.trim());
            if (bin.length < 7) throw new Error('Invalid API_KEY');
            const bytes = new Uint8Array(bin.length);
            for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
            const salt = bytes.subarray(0, 4);
            const cipher = bytes.subarray(4);
            const pwBytes = new TextEncoder().encode(password);
            const keyBytes = new Uint8Array(4 + pwBytes.length);
            keyBytes.set(salt, 0);
            keyBytes.set(pwBytes, 4);
            const plain = rc4Drop256(keyBytes, cipher);
            const decoded = new TextDecoder().decode(plain);
            if (!decoded.startsWith('OK|')) {
                throw new Error('Wrong PASSWORD');
            }
            return decoded.slice(3);
        } catch (err) {
            throw new Error(err && err.message === 'Wrong PASSWORD' ? 'Wrong PASSWORD' : 'Wrong PASSWORD or API_KEY');
        }
    }

    let cachedApiKeys = null;
    function getApiKeys() {
        if (cachedApiKeys) return cachedApiKeys;
        const decrypted = decryptApiKeyString(API_KEY, PASSWORD);
        const list = decrypted.split('|').map((k) => k.trim()).filter(Boolean);
        if (list.length === 0) throw new Error('No keys after decrypt');
        cachedApiKeys = list;
        return cachedApiKeys;
    }

    const slotCooldownUntil = new Map();
    const badModelsGlobal = new Set();
    const badKeysGlobal = new Set();
    let resolvedTiers = null;
    let lastWorkingSlotId = null;

    const AI_SYSTEM_INSTRUCTION = [
        'Solve the exam question(s) fast and accurately. Return ONLY raw JSON (no markdown fences):',
        '{"type":"mcq|blank|code","display":"ultra-short answer for MCQ/blank (e.g. B) 42), empty string for pure code","clipboard":"for code: complete runnable raw code ONLY with no backticks or explanation matching any starter signature; for MCQ/blank: exact concise answer"}'
    ].join('\n');

    async function copyToClipboard(text) {
        if (!text) return false;
        let ok = false;

        try {
            if (typeof GM_setClipboard === 'function') {
                GM_setClipboard(text, 'text');
                ok = true;
            }
        } catch (_) {}

        try {
            const prevFocus = doc.activeElement;
            const ta = doc.createElement('textarea');
            ta.value = text;
            ta.setAttribute('readonly', '');
            ta.style.cssText = 'position:fixed;top:-9999px;left:-9999px;opacity:0;pointer-events:none;';
            (doc.body || doc.documentElement).appendChild(ta);
            ta.focus({ preventScroll: true });
            ta.select();
            ta.setSelectionRange(0, text.length);
            if (doc.execCommand('copy')) {
                ok = true;
            }
            ta.remove();
            if (prevFocus && typeof prevFocus.focus === 'function' && prevFocus !== doc.body) {
                prevFocus.focus({ preventScroll: true });
            }
        } catch (_) {}

        try {
            if (win.navigator && win.navigator.clipboard && win.navigator.clipboard.writeText) {
                await win.navigator.clipboard.writeText(text);
                ok = true;
            }
        } catch (_) {}

        return ok;
    }

    function extractPureText() {
        const parts = [];

        let selected = '';
        try {
            selected = (win.getSelection ? win.getSelection().toString() : '').trim();
        } catch (_) {}

        if (selected.length >= 6) {
            parts.push(selected);
        } else {
            let root = null;
            const candidates = doc.querySelectorAll('main, [role="main"], article, #exam-screen, .exam-layout');
            for (const el of candidates) {
                if (el.offsetParent !== null && (el.innerText || '').trim().length > 40) {
                    root = el;
                    break;
                }
            }
            const sourceEl = root || doc.body;
            const rawText = sourceEl ? (sourceEl.innerText || '') : '';
            const cleanText = rawText
                .replace(/\r/g, '')
                .replace(/[ \t]+\n/g, '\n')
                .replace(/\n{3,}/g, '\n\n')
                .trim();
            if (cleanText) parts.push(cleanText);
        }

        const editorSnippets = [];
        try {
            const fields = doc.querySelectorAll('textarea');
            for (const el of fields) {
                if (el.offsetParent === null) continue;
                const val = (el.value || '').trim();
                if (val && !parts[0]?.includes(val)) {
                    editorSnippets.push(`[Code Editor]\n${val}`);
                }
            }
        } catch (_) {}

        if (editorSnippets.length > 0) {
            parts.push(editorSnippets.join('\n\n'));
        }

        return parts.join('\n\n').slice(0, 10000);
    }

    function fetchAvailableModels(apiKey) {
        return new Promise((resolve, reject) => {
            GM_xmlhttpRequest({
                method: 'GET',
                url: 'https://generativelanguage.googleapis.com/v1beta/models?pageSize=100',
                timeout: 8000,
                headers: { 'x-goog-api-key': apiKey },
                onload: (res) => {
                    if (res.status < 200 || res.status >= 300) {
                        const err = new Error(`HTTP ${res.status}`);
                        err.status = res.status;
                        reject(err);
                        return;
                    }
                    try {
                        const data = JSON.parse(res.responseText || '{}');
                        const list = (data.models || [])
                            .filter((m) => Array.isArray(m.supportedGenerationMethods) && m.supportedGenerationMethods.includes('generateContent'))
                            .map((m) => String(m.name || '').replace(/^models\//, ''))
                            .filter(Boolean);
                        resolve(list);
                    } catch (e) {
                        reject(e);
                    }
                },
                onerror: () => reject(new Error('Network error')),
                ontimeout: () => reject(new Error('Model list timeout'))
            });
        });
    }

    async function ensureResolvedTiers(apiKeys) {
        if (resolvedTiers) return resolvedTiers;

        let liveModels = null;
        for (let i = 0; i < apiKeys.length; i++) {
            if (badKeysGlobal.has(i)) continue;
            try {
                liveModels = await fetchAvailableModels(apiKeys[i]);
                if (liveModels && liveModels.length > 0) break;
            } catch (err) {
                if (err && (err.status === 401 || err.status === 403 || err.status === 400)) {
                    badKeysGlobal.add(i);
                }
            }
        }

        if (!liveModels || liveModels.length === 0) {
            resolvedTiers = [
                ...DESIRED_TIERS,
                ['gemini-2.5-flash', 'gemini-2.5-flash-lite', 'gemini-2.0-flash']
            ];
            return resolvedTiers;
        }

        const used = new Set();
        const matchLive = (desired) => {
            const d = desired.toLowerCase();
            let found = liveModels.find((m) => m.toLowerCase() === d);
            if (!found) {
                const prefixMatches = liveModels
                    .filter((m) => m.toLowerCase().startsWith(d + '-'))
                    .sort((a, b) => a.length - b.length);
                found = prefixMatches[0];
            }
            if (!found && d.startsWith('gemma-')) {
                const base = d.replace(/-it$/, '');
                found = liveModels.find((m) => m.toLowerCase().startsWith(base));
            }
            if (found && !used.has(found)) {
                used.add(found);
                return found;
            }
            return null;
        };

        const builtTiers = DESIRED_TIERS.map((tier) => tier.map(matchLive).filter(Boolean));
        const extraFast = liveModels
            .filter((m) => !used.has(m) && /^gemini-.*flash/i.test(m) && !/image|audio|tts|live|exp|thinking|robotics|computer/i.test(m))
            .sort((a, b) => b.localeCompare(a))
            .slice(0, 4);

        if (extraFast.length > 0) builtTiers.push(extraFast);

        resolvedTiers = builtTiers.filter((t) => t.length > 0);
        if (resolvedTiers.length === 0) resolvedTiers = [liveModels.slice(0, 5)];
        return resolvedTiers;
    }

    function buildAttemptSequence(tiers, apiKeys) {
        const seq = [];
        for (const tierModels of tiers) {
            for (let kIdx = 0; kIdx < apiKeys.length; kIdx++) {
                for (const model of tierModels) {
                    seq.push({
                        slotId: `${kIdx}:${model}`,
                        keyIdx: kIdx,
                        keyNum: kIdx + 1,
                        apiKey: apiKeys[kIdx],
                        model
                    });
                }
            }
        }
        if (lastWorkingSlotId) {
            const idx = seq.findIndex((s) => s.slotId === lastWorkingSlotId);
            if (idx > 0) {
                const [pinned] = seq.splice(idx, 1);
                seq.unshift(pinned);
            }
        }
        return seq;
    }

    function callGeminiOnce(apiKey, model, pageText, disableThinkingHint = true) {
        return new Promise((resolve, reject) => {
            const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
            const isGemma = /^gemma/i.test(model);
            const userPrompt = `Question text:\n${pageText}`;

            const payload = {
                contents: [
                    {
                        role: 'user',
                        parts: [{ text: isGemma ? `${AI_SYSTEM_INSTRUCTION}\n\n${userPrompt}` : userPrompt }]
                    }
                ],
                generationConfig: {
                    maxOutputTokens: 1024
                }
            };

            if (!isGemma) {
                payload.systemInstruction = { parts: [{ text: AI_SYSTEM_INSTRUCTION }] };
                if (disableThinkingHint && /^gemini-2\.5-flash/i.test(model)) {
                    payload.generationConfig.thinkingConfig = { thinkingBudget: 0 };
                }
            }

            GM_xmlhttpRequest({
                method: 'POST',
                url,
                timeout: 15000,
                headers: {
                    'Content-Type': 'application/json',
                    'x-goog-api-key': apiKey
                },
                data: JSON.stringify(payload),
                onload: (res) => {
                    let parsed = null;
                    try {
                        parsed = JSON.parse(res.responseText || '{}');
                    } catch (_) {}

                    if (res.status < 200 || res.status >= 300) {
                        const errMsg = (parsed && parsed.error && parsed.error.message) || `HTTP ${res.status}`;
                        const err = new Error(errMsg);
                        err.status = res.status;
                        reject(err);
                        return;
                    }

                    const parts = parsed?.candidates?.[0]?.content?.parts || [];
                    const text = parts
                        .filter((p) => !p.thought && typeof p.text === 'string')
                        .map((p) => p.text)
                        .join('')
                        .trim();

                    if (!text) {
                        const err = new Error('Empty reply');
                        err.status = 502;
                        reject(err);
                        return;
                    }
                    resolve(text);
                },
                onerror: () => {
                    const err = new Error('Network error');
                    err.status = 0;
                    reject(err);
                },
                ontimeout: () => {
                    const err = new Error('Timeout 15s');
                    err.status = 408;
                    reject(err);
                }
            });
        });
    }

    function parseAiResult(rawText) {
        const cleaned = rawText.trim();
        const jsonCandidate = cleaned
            .replace(/^```(?:json)?\s*/i, '')
            .replace(/\s*```$/i, '')
            .trim();

        const tryParse = (str) => {
            try {
                const obj = JSON.parse(str);
                if (obj && typeof obj === 'object') return obj;
            } catch (_) {}
            return null;
        };

        let obj = tryParse(jsonCandidate);
        if (!obj) {
            const firstBrace = cleaned.indexOf('{');
            const lastBrace = cleaned.lastIndexOf('}');
            if (firstBrace !== -1 && lastBrace > firstBrace) {
                obj = tryParse(cleaned.slice(firstBrace, lastBrace + 1));
            }
        }

        if (obj && (typeof obj.clipboard === 'string' || typeof obj.display === 'string')) {
            const type = String(obj.type || '').toLowerCase();
            let clip = String(obj.clipboard || obj.display || '').trim();
            if (type === 'code' || /^```/.test(clip)) {
                clip = clip.replace(/^```[a-zA-Z0-9_+-]*\n?/, '').replace(/\n?```$/, '').trim();
            }
            const disp = String(obj.display || '').trim();
            return { type: type || (disp ? 'mcq' : 'code'), display: disp, clipboard: clip };
        }

        const codeMatch = cleaned.match(/```[a-zA-Z0-9_+-]*\n([\s\S]*?)```/);
        if (codeMatch) {
            return { type: 'code', display: '', clipboard: codeMatch[1].trim() };
        }
        return { type: 'mcq', display: cleaned, clipboard: cleaned };
    }

    async function queryAiFast(pageText, onProgress) {
        const apiKeys = getApiKeys();

        onProgress('Checking...');
        const tiers = await ensureResolvedTiers(apiKeys);
        const sequence = buildAttemptSequence(tiers, apiKeys);
        const now = Date.now();
        let lastErr = null;

        const passes = [true, false];
        const attempted = new Set();

        for (const respectCooldown of passes) {
            for (const slot of sequence) {
                if (attempted.has(slot.slotId)) continue;
                if (badModelsGlobal.has(slot.model)) continue;
                if (badKeysGlobal.has(slot.keyIdx)) continue;

                const cdUntil = slotCooldownUntil.get(slot.slotId) || 0;
                if (respectCooldown && cdUntil > now) continue;

                attempted.add(slot.slotId);
                onProgress(`K${slot.keyNum}·${slot.model}`);

                try {
                    let rawText;
                    try {
                        rawText = await callGeminiOnce(slot.apiKey, slot.model, pageText, true);
                    } catch (err) {
                        if (err.status === 400 && /thinking/i.test(String(err.message || ''))) {
                            rawText = await callGeminiOnce(slot.apiKey, slot.model, pageText, false);
                        } else {
                            throw err;
                        }
                    }
                    lastWorkingSlotId = slot.slotId;
                    return { parsed: parseAiResult(rawText), slot };
                } catch (err) {
                    lastErr = err;
                    const msg = String(err.message || '');
                    const st = err.status || 0;

                    if (st === 404 || /not found|not supported for generateContent/i.test(msg)) {
                        badModelsGlobal.add(slot.model);
                    } else if (st === 401 || st === 403 || /api key not valid|invalid api key/i.test(msg)) {
                        badKeysGlobal.add(slot.keyIdx);
                    } else if (st === 429 || /quota|rate|limit|exhausted|rpm|tpm|rpd/i.test(msg)) {
                        const isDaily = /day|daily|rpd/i.test(msg);
                        slotCooldownUntil.set(slot.slotId, Date.now() + (isDaily ? 30 * 60000 : 60000));
                        if (lastWorkingSlotId === slot.slotId) lastWorkingSlotId = null;
                    }
                }
            }
        }

        throw new Error(lastErr ? `${lastErr.status || ''} ${lastErr.message}`.trim() : 'All models exhausted');
    }

    // ==================== 9. ULTRA-COMPACT, ADAPTIVE-COLOR, DRAGGABLE STEALTH UI ====================
    function parseRgbColor(str) {
        if (!str || str === 'transparent') return null;
        const m = str.match(/rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)/i);
        if (!m) return null;
        const a = m[4] !== undefined ? parseFloat(m[4]) : 1;
        if (a <= 0.05) return null;
        return { r: Math.round(parseFloat(m[1])), g: Math.round(parseFloat(m[2])), b: Math.round(parseFloat(m[3])), a };
    }

    function sampleBackgroundRgb(hostEl) {
        try {
            const rect = hostEl.getBoundingClientRect();
            const vw = getRealViewportW();
            const vh = getRealViewportH();
            const cx = Math.min(Math.max(Math.round(rect.left + rect.width / 2), 2), Math.max(2, vw - 2));
            const cy = Math.min(Math.max(Math.round(rect.top + rect.height / 2), 2), Math.max(2, vh - 2));

            if (typeof doc.elementsFromPoint === 'function') {
                const stack = doc.elementsFromPoint(cx, cy);
                for (const el of stack) {
                    if (!el || el === hostEl || hostEl.contains(el)) continue;
                    const bg = parseRgbColor(win.getComputedStyle(el).backgroundColor);
                    if (bg) return bg;
                }
            }
            for (const fallbackEl of [doc.body, doc.documentElement]) {
                if (!fallbackEl) continue;
                const bg = parseRgbColor(win.getComputedStyle(fallbackEl).backgroundColor);
                if (bg) return bg;
            }
        } catch (_) {}
        return { r: 255, g: 255, b: 255, a: 1 };
    }

    const injectUI = () => {
        if (!doc.getElementById('fs-css-bypass')) {
            const style = doc.createElement('style');
            style.id = 'fs-css-bypass';
            style.textContent = `
                *, *::before, *::after {
                    -webkit-user-select: text !important;
                    -moz-user-select: text !important;
                    -ms-user-select: text !important;
                    user-select: text !important;
                }
            `;
            (doc.head || doc.documentElement).appendChild(style);
        }

        if (doc.getElementById('fs-stealth-host')) return;

        const host = doc.createElement('div');
        host.id = 'fs-stealth-host';
        host.style.cssText = 'position:fixed;bottom:8px;right:8px;z-index:2147483647;pointer-events:auto;touch-action:none;';

        const shadow = host.attachShadow({ mode: 'closed' });
        const wrap = doc.createElement('div');
        wrap.className = 'wrap';

        const outBox = doc.createElement('div');
        outBox.className = 'out hidden';

        const outHead = doc.createElement('div');
        outHead.className = 'out-head';

        const outMeta = doc.createElement('span');
        outMeta.className = 'out-meta';

        const outActions = doc.createElement('div');
        outActions.className = 'out-actions';

        const outCopyBtn = doc.createElement('button');
        outCopyBtn.type = 'button';
        outCopyBtn.className = 'mini-btn hidden';
        outCopyBtn.textContent = 'Copy';
        outCopyBtn.title = 'Copy full answer/code';

        const outClose = doc.createElement('button');
        outClose.type = 'button';
        outClose.className = 'mini-btn';
        outClose.textContent = '×';
        outClose.title = 'Hide';

        outActions.appendChild(outCopyBtn);
        outActions.appendChild(outClose);
        outHead.appendChild(outMeta);
        outHead.appendChild(outActions);

        const outBody = doc.createElement('pre');
        outBody.className = 'out-body';

        outBox.appendChild(outHead);
        outBox.appendChild(outBody);

        const bar = doc.createElement('div');
        bar.className = 'bar';

        const controls = doc.createElement('div');
        controls.className = 'controls';

        const aiToggleBtn = doc.createElement('button');
        aiToggleBtn.type = 'button';
        aiToggleBtn.title = 'Toggle AI Mode';

        const aiSendBtn = doc.createElement('button');
        aiSendBtn.type = 'button';
        aiSendBtn.className = 'hidden';
        aiSendBtn.textContent = '➤';
        aiSendBtn.title = 'Send visible text (or selection) to AI';

        const bypassBtn = doc.createElement('button');
        bypassBtn.type = 'button';
        bypassBtn.title = 'Toggle Proctor Spoof (Auto-enables on exam fullscreen)';

        const fsBtn = doc.createElement('button');
        fsBtn.type = 'button';
        fsBtn.title = 'Toggle Real Browser Fullscreen';

        const dotBtn = doc.createElement('button');
        dotBtn.type = 'button';
        dotBtn.className = 'dot-btn';
        dotBtn.title = 'Click: Collapse/Expand · Hold & Drag: Move';
        const dotCore = doc.createElement('span');
        dotCore.className = 'dot-core';
        dotBtn.appendChild(dotCore);

        const uiStyle = doc.createElement('style');
        uiStyle.textContent = `
            .wrap {
                --bg-idle: rgba(245, 245, 245, 0.72);
                --bg-hover: rgba(245, 245, 245, 0.96);
                --bg-active: rgba(0, 0, 0, 0.09);
                --fg: rgba(30, 30, 35, 0.72);
                --fg-strong: rgba(15, 15, 20, 0.92);
                --border: rgba(0, 0, 0, 0.12);
                --dot: rgba(30, 30, 35, 0.45);
                --dot-active: rgba(15, 15, 20, 0.85);
                display: flex;
                flex-direction: column;
                align-items: flex-end;
                gap: 3px;
                font-family: system-ui, -apple-system, sans-serif;
            }
            .wrap.open-down {
                flex-direction: column-reverse;
            }
            .wrap.align-left {
                align-items: flex-start;
            }
            .bar {
                display: flex;
                align-items: center;
                gap: 3px;
                opacity: 0.24;
                transition: opacity 0.15s ease;
            }
            .wrap:hover .bar,
            .wrap.dragging .bar {
                opacity: 0.88;
            }
            .controls {
                display: flex;
                align-items: center;
                gap: 3px;
            }
            .out {
                display: flex;
                flex-direction: column;
                width: 220px;
                max-width: 80vw;
                border-radius: 4px;
                background: var(--bg-idle);
                color: var(--fg-strong);
                border: 1px solid var(--border);
                backdrop-filter: blur(4px);
                opacity: 0.36;
                transition: opacity 0.15s ease, background 0.15s ease;
                overflow: hidden;
            }
            .out:hover {
                opacity: 0.95;
                background: var(--bg-hover);
            }
            .out-head {
                display: flex;
                align-items: center;
                justify-content: space-between;
                gap: 4px;
                padding: 2px 5px;
                border-bottom: 1px solid var(--border);
            }
            .out-meta {
                font-size: 8px;
                color: var(--fg);
                white-space: nowrap;
                overflow: hidden;
                text-overflow: ellipsis;
            }
            .out-actions {
                display: flex;
                gap: 3px;
                flex-shrink: 0;
            }
            .mini-btn {
                all: initial;
                font-family: system-ui, -apple-system, sans-serif;
                font-size: 8.5px;
                font-weight: 600;
                padding: 1px 4px;
                border-radius: 3px;
                background: transparent;
                color: var(--fg-strong);
                border: 1px solid var(--border);
                cursor: pointer;
                user-select: none;
            }
            .mini-btn:hover {
                background: var(--bg-active);
            }
            .mini-btn.copied {
                text-decoration: underline;
            }
            .out-body {
                margin: 0;
                padding: 4px 5px;
                max-height: 95px;
                overflow: auto;
                font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
                font-size: 8.5px;
                line-height: 1.28;
                white-space: pre-wrap;
                word-break: break-word;
                user-select: text;
                color: var(--fg-strong);
            }
            .hidden {
                display: none !important;
            }
            .controls button {
                all: initial;
                font-family: system-ui, -apple-system, sans-serif;
                font-size: 9px;
                font-weight: 600;
                line-height: 1;
                padding: 3px 5px;
                border-radius: 3px;
                background: var(--bg-idle);
                color: var(--fg);
                border: 1px solid var(--border);
                backdrop-filter: blur(3px);
                cursor: pointer;
                user-select: none;
                transition: background 0.12s ease, color 0.12s ease;
            }
            .controls button:hover {
                background: var(--bg-hover);
                color: var(--fg-strong);
            }
            .controls button.active {
                background: var(--bg-active);
                color: var(--fg-strong);
                border-color: var(--dot);
            }
            .controls button:disabled {
                opacity: 0.5;
                cursor: wait;
            }
            .dot-btn {
                all: initial;
                display: inline-flex;
                align-items: center;
                justify-content: center;
                width: 14px;
                height: 14px;
                border-radius: 50%;
                background: transparent;
                cursor: grab;
                user-select: none;
                touch-action: none;
            }
            .dot-btn:active {
                cursor: grabbing;
            }
            .dot-core {
                width: 4px;
                height: 4px;
                border-radius: 50%;
                background: var(--dot);
                transition: transform 0.12s ease, background 0.12s ease;
            }
            .dot-btn:hover .dot-core,
            .wrap.dragging .dot-core {
                transform: scale(1.35);
                background: var(--dot-active);
            }
        `;

        let lastClipText = '';
        let outHasContent = false;
        let copyResetTimer = null;
        let userHasMoved = false;

        const applyAdaptiveColors = () => {
            const { r, g, b } = sampleBackgroundRgb(host);
            const lum = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
            const isLight = lum > 0.55;

            wrap.style.setProperty('--bg-idle', `rgba(${r}, ${g}, ${b}, 0.78)`);
            wrap.style.setProperty('--bg-hover', `rgba(${r}, ${g}, ${b}, 0.96)`);
            if (isLight) {
                wrap.style.setProperty('--bg-active', 'rgba(0, 0, 0, 0.08)');
                wrap.style.setProperty('--fg', 'rgba(28, 28, 34, 0.68)');
                wrap.style.setProperty('--fg-strong', 'rgba(15, 15, 20, 0.90)');
                wrap.style.setProperty('--border', 'rgba(0, 0, 0, 0.11)');
                wrap.style.setProperty('--dot', 'rgba(28, 28, 34, 0.45)');
                wrap.style.setProperty('--dot-active', 'rgba(15, 15, 20, 0.85)');
            } else {
                wrap.style.setProperty('--bg-active', 'rgba(255, 255, 255, 0.12)');
                wrap.style.setProperty('--fg', 'rgba(226, 226, 234, 0.68)');
                wrap.style.setProperty('--fg-strong', 'rgba(246, 246, 252, 0.92)');
                wrap.style.setProperty('--border', 'rgba(255, 255, 255, 0.13)');
                wrap.style.setProperty('--dot', 'rgba(226, 226, 234, 0.48)');
                wrap.style.setProperty('--dot-active', 'rgba(246, 246, 252, 0.88)');
            }
        };

        const updateEdgeAlignment = () => {
            const rect = host.getBoundingClientRect();
            const vw = getRealViewportW();
            const vh = getRealViewportH();
            wrap.classList.toggle('open-down', rect.top < vh * 0.35);
            wrap.classList.toggle('align-left', rect.left + rect.width / 2 < vw * 0.5);
        };

        const clampHostToViewport = () => {
            if (!userHasMoved) return;
            const rect = host.getBoundingClientRect();
            const vw = getRealViewportW();
            const vh = getRealViewportH();
            const maxL = Math.max(2, vw - rect.width - 2);
            const maxT = Math.max(2, vh - rect.height - 2);
            const nextL = Math.min(Math.max(2, rect.left), maxL);
            const nextT = Math.min(Math.max(2, rect.top), maxT);
            host.style.left = `${Math.round(nextL)}px`;
            host.style.top = `${Math.round(nextT)}px`;
            host.style.right = 'auto';
            host.style.bottom = 'auto';
            updateEdgeAlignment();
        };

        const showOutput = (meta, body, clipText) => {
            outMeta.textContent = meta || 'AI';
            outBody.textContent = body || '';
            lastClipText = clipText || '';
            outHasContent = true;
            outCopyBtn.classList.toggle('hidden', !lastClipText);
            if (!uiCollapsed && aiModeOn) {
                outBox.classList.remove('hidden');
            }
            clampHostToViewport();
        };

        const flashCopied = (ok) => {
            if (copyResetTimer) clearTimeout(copyResetTimer);
            outCopyBtn.textContent = ok ? '✓' : 'Retry';
            outCopyBtn.classList.toggle('copied', ok);
            copyResetTimer = setTimeout(() => {
                outCopyBtn.textContent = 'Copy';
                outCopyBtn.classList.remove('copied');
            }, 1300);
        };

        const syncButtons = () => {
            controls.classList.toggle('hidden', uiCollapsed);

            aiToggleBtn.textContent = aiModeOn ? 'AI·' : 'AI';
            aiToggleBtn.classList.toggle('active', aiModeOn);
            aiSendBtn.classList.toggle('hidden', !aiModeOn);
            aiSendBtn.disabled = aiBusy;
            aiSendBtn.textContent = aiBusy ? '…' : '➤';

            if (uiCollapsed || !aiModeOn || !outHasContent) {
                outBox.classList.add('hidden');
            } else {
                outBox.classList.remove('hidden');
            }

            bypassBtn.textContent = '⚡';
            bypassBtn.classList.toggle('active', fsActive);
            fsBtn.textContent = isReallyFullscreen() ? '⤢' : '⛶';

            if (userHasMoved) {
                win.requestAnimationFrame(clampHostToViewport);
            }
        };

        onUiStateChange = syncButtons;
        syncButtons();

        // 3-function Dot: Click = Collapse/Expand | Hold & Drag = Move anywhere on screen
        let pointerActive = false;
        let dragMoved = false;
        let startPointerX = 0;
        let startPointerY = 0;
        let startHostLeft = 0;
        let startHostTop = 0;

        origAddEventListener.call(dotBtn, 'pointerdown', (e) => {
            if (e.button !== 0) return;
            e.stopPropagation();
            e.preventDefault();
            pointerActive = true;
            dragMoved = false;
            startPointerX = e.clientX;
            startPointerY = e.clientY;
            const rect = host.getBoundingClientRect();
            startHostLeft = rect.left;
            startHostTop = rect.top;
            try {
                dotBtn.setPointerCapture(e.pointerId);
            } catch (_) {}
        });

        origAddEventListener.call(win, 'pointermove', (e) => {
            if (!pointerActive) return;
            const dx = e.clientX - startPointerX;
            const dy = e.clientY - startPointerY;
            if (!dragMoved && Math.hypot(dx, dy) > 4) {
                dragMoved = true;
                userHasMoved = true;
                wrap.classList.add('dragging');
            }
            if (!dragMoved) return;

            const rect = host.getBoundingClientRect();
            const vw = getRealViewportW();
            const vh = getRealViewportH();
            const nextL = Math.min(Math.max(2, startHostLeft + dx), Math.max(2, vw - rect.width - 2));
            const nextT = Math.min(Math.max(2, startHostTop + dy), Math.max(2, vh - rect.height - 2));
            host.style.left = `${Math.round(nextL)}px`;
            host.style.top = `${Math.round(nextT)}px`;
            host.style.right = 'auto';
            host.style.bottom = 'auto';
            updateEdgeAlignment();
        });

        const endDotInteraction = (e) => {
            if (!pointerActive) return;
            pointerActive = false;
            wrap.classList.remove('dragging');
            try {
                if (e && e.pointerId !== undefined) dotBtn.releasePointerCapture(e.pointerId);
            } catch (_) {}

            if (dragMoved) {
                applyAdaptiveColors();
            } else {
                uiCollapsed = !uiCollapsed;
                syncButtons();
            }
        };

        origAddEventListener.call(win, 'pointerup', endDotInteraction);
        origAddEventListener.call(win, 'pointercancel', endDotInteraction);

        origAddEventListener.call(dotBtn, 'click', (e) => {
            e.stopPropagation();
            e.preventDefault();
        });

        origAddEventListener.call(outClose, 'click', (e) => {
            e.stopPropagation();
            e.preventDefault();
            outHasContent = false;
            outBox.classList.add('hidden');
        });

        origAddEventListener.call(outCopyBtn, 'click', async (e) => {
            e.stopPropagation();
            e.preventDefault();
            if (!lastClipText) return;
            const ok = await copyToClipboard(lastClipText);
            flashCopied(ok);
        });

        origAddEventListener.call(aiToggleBtn, 'click', (e) => {
            e.stopPropagation();
            e.preventDefault();
            aiModeOn = !aiModeOn;
            syncButtons();
        });

        origAddEventListener.call(aiSendBtn, 'click', async (e) => {
            e.stopPropagation();
            e.preventDefault();
            if (aiBusy) return;

            const pageText = extractPureText();
            if (!pageText) {
                showOutput('AI', 'No text found.', '');
                return;
            }

            aiBusy = true;
            syncButtons();
            const t0 = Date.now();
            showOutput('...', `Sending ${pageText.length} chars`, '');

            try {
                const { parsed, slot } = await queryAiFast(pageText, (label) => {
                    showOutput(label, '...', '');
                });

                const secs = ((Date.now() - t0) / 1000).toFixed(1);
                const copied = await copyToClipboard(parsed.clipboard);
                const header = `K${slot.keyNum}·${slot.model} ${secs}s${copied ? ' ✓' : ''}`;
                const bodyText =
                    parsed.type === 'code'
                        ? parsed.clipboard
                        : (parsed.display || parsed.clipboard);

                showOutput(header, bodyText, parsed.clipboard);
                if (copied) flashCopied(true);
            } catch (err) {
                showOutput('Err', String(err.message || 'Failed'), '');
            } finally {
                aiBusy = false;
                syncButtons();
            }
        });

        origAddEventListener.call(bypassBtn, 'click', (e) => {
            e.stopPropagation();
            e.preventDefault();
            setFsActive(!fsActive);
        });

        origAddEventListener.call(fsBtn, 'click', (e) => {
            e.stopPropagation();
            e.preventDefault();
            if (isReallyFullscreen()) {
                if (realExitFullscreen) realExitFullscreen.call(doc).catch(() => {});
            } else {
                if (realRequestFullscreen) realRequestFullscreen.call(doc.documentElement).catch(() => {});
            }
        });

        origAddEventListener.call(doc, 'fullscreenchange', syncButtons);
        origAddEventListener.call(doc, 'webkitfullscreenchange', syncButtons);
        origAddEventListener.call(win, 'resize', () => {
            clampHostToViewport();
            applyAdaptiveColors();
        });

        controls.appendChild(aiToggleBtn);
        controls.appendChild(aiSendBtn);
        controls.appendChild(bypassBtn);
        controls.appendChild(fsBtn);
        bar.appendChild(controls);
        bar.appendChild(dotBtn);
        wrap.appendChild(outBox);
        wrap.appendChild(bar);
        shadow.appendChild(uiStyle);
        shadow.appendChild(wrap);
        doc.documentElement.appendChild(host);

        win.requestAnimationFrame(applyAdaptiveColors);
        origAddEventListener.call(doc, 'DOMContentLoaded', applyAdaptiveColors);
        origAddEventListener.call(win, 'load', applyAdaptiveColors);

        const themeObserver = new win.MutationObserver(() => applyAdaptiveColors());
        themeObserver.observe(doc.documentElement, { attributes: true, attributeFilter: ['class', 'style', 'data-theme'] });
        if (doc.body) {
            themeObserver.observe(doc.body, { attributes: true, attributeFilter: ['class', 'style', 'data-theme'] });
        }
    };

    origAddEventListener.call(doc, 'DOMContentLoaded', () => {
        for (const attr of blockedOnProps) {
            doc.querySelectorAll(`[${attr}]`).forEach((el) => el.removeAttribute(attr));
        }
        syncFullscreenStyles();
    });

    origAddEventListener.call(win, 'load', syncFullscreenStyles);

    const watchForStylesheets = () => {
        new win.MutationObserver((mutations) => {
            for (const m of mutations) {
                for (const node of m.addedNodes) {
                    if (node.nodeType !== 1) continue;
                    if (node.id === 'fs-css-bypass' || node.id === 'fs-css-dynamic' || node.id === 'fs-stealth-host') continue;
                    if (node.tagName === 'STYLE') {
                        syncFullscreenStyles();
                    } else if (node.tagName === 'LINK' && node.rel === 'stylesheet') {
                        origAddEventListener.call(node, 'load', syncFullscreenStyles);
                    }
                }
            }
        }).observe(doc.documentElement, { childList: true, subtree: true });
    };

    if (doc.documentElement) {
        injectUI();
        watchForStylesheets();
    } else {
        new win.MutationObserver((_, obs) => {
            if (doc.documentElement) {
                injectUI();
                watchForStylesheets();
                obs.disconnect();
            }
        }).observe(doc, { childList: true });
    }
})();