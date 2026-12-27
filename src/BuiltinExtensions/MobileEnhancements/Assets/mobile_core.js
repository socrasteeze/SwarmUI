/**
 * MobileEnhancements core (fork extension).
 * Runs on the generate page after core scripts. Owns the cross-cutting mobile/PWA setup:
 * viewport correction, service-worker registration, and standalone-mode detection.
 * Loaded via the extension's ScriptFiles; see docs/MobilePWA-Optimization-Plan.md.
 */
class MobileEnhancements {

    /** Upper bound for the top safe-area inset, in CSS px. Same defensive reasoning as --safe-bottom's 34px
     * cap in mobile.css: iOS standalone has been observed reporting these insets in physical rather than CSS
     * pixels on this fork's target device. 64 clears the tallest real iPhone status bar (62pt, 16 Pro Max). */
    static MaxSafeTop = 64;

    /** Fallback status-bar heights in CSS px, keyed by portrait screen height, for the iOS case where the
     * browser reports a zero top inset while still laying the app out underneath the status bar. Values are
     * the devices' real status-bar heights; see measureSafeAreaTop() for when this is consulted at all. */
    static IosStatusBarHeights = { 956: 62, 932: 59, 926: 47, 896: 44, 874: 62, 852: 59, 844: 47, 812: 44, 780: 50 };

    /** Screen height at/above which a device is notch-or-island class, used only for screen sizes missing
     * from IosStatusBarHeights above (ie. hardware newer than this table). */
    static NotchClassScreenHeight = 780;

    /** Status-bar height assumed for an unrecognized notch-class device. Deliberately the high end of the
     * observed range - overshooting leaves a thin dead band, undershooting puts the top row back under the
     * clock, which is the bug this whole path exists to fix. */
    static UnknownNotchStatusBar = 59;

    /** Milliseconds to wait after a resize before re-measuring the top inset. */
    static SafeTopSettleMs = 200;

    /** localStorage key gating the first-run standalone layout-tip toast (T8, Phase 5 item 3). Set the
     * instant the toast is shown, not when it's dismissed, so it fires exactly once ever no matter how (or
     * whether) the user closes it. */
    static FirstRunToastFlag = 'mobile_firstrun_layout_toast';

    /** Milliseconds before the first-run toast auto-dismisses on its own. */
    static FirstRunToastAutoDismissMs = 10000;

    /** Construct and immediately wire up the mobile/PWA baseline. */
    constructor() {
        this.isStandalone = this.detectStandalone();
        /** Last value written to --safe-top, so repeat measurements skip the style write. */
        this.lastSafeTop = -1;
        /** Pending trailing re-measure timer, so a burst of resize events measures once. */
        this.safeTopTimer = null;
        this.fixViewport();
        this.markStandalone();
        this.applySafeAreaTop();
        this.watchSafeAreaTop();
        this.setupStatusBarScroll();
        this.registerServiceWorker();
        this.addMobileReturnLink();
        this.setupFirstRunToast();
    }

    /**
     * In the installed app only, docks a "Mobile UI" link into the genpage's top tab strip so the user can
     * get back to /simple.
     *
     * Standalone has no address bar and no browser back button, and /simple's own "Classic UI" link navigates
     * here with nothing pointing back - so a tap that was meant as a peek at the full UI stranded the user
     * until they force-quit the app. The share target has the same shape and is worse: it cold-starts at
     * /ShareTarget which redirects here, so there is no history entry to swipe back to at all.
     *
     * Only two pages ever run this script: the genpage (the extension's ScriptFiles inject through
     * WebServer.PageFooterExtra, which only Text2Image.cshtml renders - login, install and the error page
     * never load it) and /simple, which links it explicitly and is excluded below. #toptablist always
     * exists on the genpage, so there is no "no tab strip" case to fall back from; the diag page also loads
     * this and simply has no strip, which is the right outcome there.
     *
     * Deliberately standalone-only. In a normal browser tab the address bar and back gesture already solve
     * this - this exists to repair a navigation dead end, not to add an affordance.
     */
    addMobileReturnLink() {
        if (!this.isStandalone) {
            return;
        }
        if (location.pathname.toLowerCase().startsWith('/simple')) {
            return;
        }
        let add = () => {
            if (!document.body || document.querySelector('.swarm-mobile-return')) {
                return;
            }
            let tabs = document.getElementById('toptablist');
            if (!tabs) {
                return;
            }
            // Docked into the tab strip rather than floated over it. As a fixed top-right pill it sat on
            // top of whichever tab happened to be underneath, and once Genpage became installable in its
            // own right (the Classic manifest variant) that overlap was on screen for a whole session
            // instead of only for a peek from /simple. The strip already scrolls horizontally under
            // body.small-window and its items are `flex: 0 0 auto`, so one more item at the end costs no
            // layout and cannot collide with anything.
            let item = document.createElement('li');
            item.className = 'nav-item swarm-mobile-return';
            item.setAttribute('role', 'presentation');
            let tab = document.createElement('a');
            tab.className = 'nav-link';
            tab.href = '/simple';
            tab.textContent = 'Mobile UI';
            item.appendChild(tab);
            tabs.appendChild(item);
        };
        if (document.body) {
            add();
        }
        else {
            document.addEventListener('DOMContentLoaded', add);
        }
    }

    /** True on iOS/iPadOS. iPadOS can report itself as a Mac, hence the touch-point check. */
    isIos() {
        if (/iPad|iPhone|iPod/.test(navigator.userAgent)) {
            return true;
        }
        return navigator.platform == 'MacIntel' && navigator.maxTouchPoints > 1;
    }

    /** True when the current pointer is touch-like (phones/tablets), used to gate touch-only behaviors. */
    isCoarsePointer() {
        return window.matchMedia('(pointer: coarse)').matches;
    }

    /** Detect whether the app is running as an installed/standalone PWA (Android/desktop and iOS variants). */
    detectStandalone() {
        if (window.matchMedia('(display-mode: standalone)').matches) {
            return true;
        }
        if (window.matchMedia('(display-mode: fullscreen)').matches) {
            return true;
        }
        // iOS Safari exposes this non-standard flag instead of display-mode.
        if (navigator.standalone == true) {
            return true;
        }
        return false;
    }

    /**
     * Replace the server-rendered viewport meta (often pinned with maximum-scale=1.0) with a mobile-friendly
     * one: safe-area insets enabled, keyboard resizes content. Genpage keeps pinch zoom (no maximum-scale).
     *
     * /simple is special: on-device, the 16px focusable-field floor in m.css alone does not stop iOS PWA
     * focus-zoom on the prompt (audited: nothing focusable is under 16px). Restoring maximum-scale=1 here
     * is scoped to /simple only. iOS 10+ ignores scale caps for user pinch and only applies them to
     * automatic focus zoom; Android does honour them, so genpage stays uncapped for WCAG 1.4.4.
     */
    fixViewport() {
        let meta = document.querySelector('meta[name="viewport"]');
        if (!meta) {
            meta = document.createElement('meta');
            meta.setAttribute('name', 'viewport');
            document.head.appendChild(meta);
        }
        let path = location.pathname || '';
        let isSimple = path === '/simple' || path.startsWith('/simple/');
        let content = isSimple
            ? 'width=device-width, initial-scale=1.0, maximum-scale=1, viewport-fit=cover, interactive-widget=resizes-content'
            : 'width=device-width, initial-scale=1.0, viewport-fit=cover, interactive-widget=resizes-content';
        meta.setAttribute('content', content);
    }

    /** Add a body class so CSS can target installed-PWA display (safe-area padding, hidden browser affordances). */
    markStandalone() {
        if (this.isStandalone) {
            document.body.classList.add('pwa-standalone');
        }
        if (this.isCoarsePointer()) {
            document.body.classList.add('coarse-pointer');
        }
    }

    /** Relay the native status-bar gesture from the document to the app's inner scrollers. */
    setupStatusBarScroll() {
        if (!this.isStandalone || !this.isIos() || !/AppleWebKit/.test(navigator.userAgent)
            || !document.querySelector('#toptablist, .m-app')) {
            return;
        }
        document.documentElement.classList.add('ios-status-bar-scroll');
        let viewport = window.visualViewport;
        let touching = false;
        let timer = 0;
        let parkedUrl = null;
        let armed = false;
        let canPark = () => !touching && !document.hidden && (!viewport
            || (viewport.scale == 1 && Math.abs(viewport.offsetTop) <= 1 && window.innerHeight - viewport.height < 80));
        let park = () => {
            timer = 0;
            if (canPark()) {
                parkedUrl = location.href;
                window.scrollTo({ top: 1, behavior: 'instant' });
                armed = window.scrollY == 1;
            }
        };
        // Give iOS time to finish focus scrolling, keyboard animation, and scroll restoration.
        let settle = () => {
            parkedUrl = null;
            armed = false;
            clearTimeout(timer);
            timer = setTimeout(park, 300);
        };
        let onTouch = event => {
            touching = event.touches.length > 0;
            settle();
        };
        for (let event of ['touchstart', 'touchend', 'touchcancel']) {
            window.addEventListener(event, onTouch, { capture: true, passive: true });
        }
        for (let event of ['focusin', 'focusout', 'keydown', 'wheel', 'resize', 'orientationchange', 'pageshow', 'hashchange', 'popstate']) {
            window.addEventListener(event, settle, { capture: true, passive: true });
        }
        document.addEventListener('visibilitychange', () => {
            touching = false;
            settle();
        });
        let offsetTop = viewport?.offsetTop;
        viewport?.addEventListener('resize', settle);
        viewport?.addEventListener('scroll', () => {
            if (viewport.offsetTop != offsetTop) {
                offsetTop = viewport.offsetTop;
                settle();
            }
        });
        // Inner element scroll events do not bubble here; only the document's 1px return to zero counts.
        window.addEventListener('scroll', () => {
            if (window.scrollY >= 1) {
                armed = window.scrollY == 1 && parkedUrl == location.href;
                return;
            }
            if (!armed || window.scrollY != 0) {
                return;
            }
            armed = false;
            requestAnimationFrame(() => {
                if (parkedUrl == location.href && canPark() && window.scrollY == 0) {
                    this.scrollVisibleToTop();
                    park();
                }
            });
        });
        settle();
    }

    /** Check whether a scroller or overlay has a visible box on screen. */
    isStatusScrollVisible(element) {
        let rect = element.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0 && rect.bottom > 0 && rect.right > 0
            && rect.top < window.innerHeight && rect.left < window.innerWidth
            && !element.closest('[inert], [aria-hidden="true"]')
            && (element.checkVisibility ? element.checkVisibility({ opacityProperty: true, visibilityProperty: true })
                : getComputedStyle(element).visibility == 'visible');
    }

    /** Prefer the front dialog or open mobile drawer. Otherwise reset visible scrollers on the page. */
    scrollVisibleToTop() {
        let overlay = null;
        let topLayer = -Infinity;
        for (let element of document.querySelectorAll('.modal.show, [aria-modal="true"], dialog[open]')) {
            if (!this.isStatusScrollVisible(element)) {
                continue;
            }
            let layer = element.matches('dialog[open]') ? Infinity : Number(getComputedStyle(element).zIndex) || 0;
            if (layer >= topLayer) {
                topLayer = layer;
                overlay = element;
            }
        }
        let drawer = document.querySelector('.mobile-panel-left-open .input-sidebar, .mobile-panel-right-open .current_image_batch, .mobile-panel-bottom-open .t2i-bottom-bar');
        let scope = overlay || (drawer && this.isStatusScrollVisible(drawer) ? drawer : document.body);
        let behavior = window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth';
        for (let element of [scope, ...scope.querySelectorAll('*')]) {
            if (element.scrollTop > 0 && element.scrollHeight > element.clientHeight
                && /^(auto|scroll|overlay)$/.test(getComputedStyle(element).overflowY) && this.isStatusScrollVisible(element)) {
                element.scrollTo({ top: 0, behavior });
            }
        }
    }

    /**
     * Reads the browser's own top safe-area inset, in CSS px. env() is only resolvable from CSS, so this
     * measures it off a throwaway probe element rather than reading it directly.
     */
    readEnvInsetTop() {
        let probe = document.createElement('div');
        probe.style.cssText = 'position:absolute;top:0;left:0;visibility:hidden;pointer-events:none;padding-top:env(safe-area-inset-top);';
        document.body.appendChild(probe);
        let value = parseFloat(getComputedStyle(probe).paddingTop) || 0;
        probe.remove();
        return value;
    }

    /**
     * The page's requested iOS status-bar style ('black', 'default', 'black-translucent'), lowercased, or
     * 'black-translucent' when the meta is absent. The extension injects this meta on every page
     * (MobileEnhancementsExtension.StatusBarStyle), so "absent" only happens on a page that loads this
     * script without the extension's head tags - a harness - and the translucent default keeps the
     * fallback below reachable there.
     */
    statusBarStyle() {
        let meta = document.querySelector('meta[name="apple-mobile-web-app-status-bar-style"]');
        if (!meta) {
            return 'black-translucent';
        }
        return (meta.getAttribute('content') || 'black-translucent').trim().toLowerCase();
    }

    /**
     * Height of the OS status bar currently overlaying the app, in CSS px (0 when nothing overlays it).
     *
     * With the shipped 'default' status-bar style, iOS reserves the bar above the web view.
     * Return 0 for that style and for 'black' so the app does not add a second inset.
     *
     * Under translucent, the browser's reported inset is used whenever it reports one. It does not always
     * report one: iOS gives home-screen web apps a top inset of 0 in that mode, which is precisely the mode
     * that lays the content out *underneath* the status bar. So the app renders behind the clock and Dynamic
     * Island with nothing reserving that space, and the top tab strip is unreachable. A zero here is
     * therefore not evidence that there is nothing to avoid - note the BOTTOM inset does get reported on the
     * same device (that is what --safe-bottom consumes), which rules out the app simply not being in
     * standalone mode.
     *
     * The fallback is gated on proving the app really is running full-bleed. If iOS laid the web view out
     * below the status bar itself, the window is already shorter than the screen by that much, and padding
     * on top of that would double-count it.
     */
    measureSafeAreaTop() {
        if (!this.isStandalone) {
            return 0;
        }
        let isIos = this.isIos();
        // iOS reserves an opaque status bar outside the web view. An inset reported in that mode
        // would add a second band above the app.
        if (isIos && this.statusBarStyle() != 'black-translucent') {
            return 0;
        }
        let reported = this.readEnvInsetTop();
        if (reported > 0) {
            return Math.min(reported, MobileEnhancements.MaxSafeTop);
        }
        // Every other platform reports this inset correctly, so a zero there is a real zero. Substituting a
        // fallback would put a permanent dead band across the top of, for example, an Android edge-to-edge
        // portrait PWA that has nothing to avoid.
        if (!isIos) {
            return 0;
        }
        // Landscape: iOS hides the status bar outright for standalone web apps, so there is nothing to clear.
        // (The notch becomes a left/right inset there, which is reported correctly and is not this problem.)
        if (window.innerHeight <= window.innerWidth) {
            return 0;
        }
        // Pick whichever screen axis is the current portrait height - iOS has historically disagreed with
        // itself about whether screen.width/height swap on rotation.
        let screenH = Math.abs(screen.height - window.innerHeight) <= Math.abs(screen.width - window.innerHeight) ? screen.height : screen.width;
        // Only a genuinely-reserved top exempts us, and the window being shorter than the screen does NOT
        // prove that. This used to be `screenH - innerHeight >= 20 -> 0`, and it misfired on the target
        // device: the installed app there runs 62px short (894/956, per the diag table in
        // docs/MobilePWA-Optimization-Plan.md) but the shortfall is a letterboxed band at the BOTTOM - the
        // top still renders under the clock, which put the tab strip back behind the status bar. The
        // window's own screen offset is the discriminator: a webview laid out below the status bar sits at
        // screenY >= the bar height, a full-bleed one sits at 0. `|| 0` covers platforms that don't report it,
        // which fails toward padding - a thin dead band, not an unreachable tab strip.
        if ((window.screenY || 0) >= 20) {
            return 0;
        }
        let known = MobileEnhancements.IosStatusBarHeights[Math.round(screenH)];
        if (known) {
            return known;
        }
        return screenH >= MobileEnhancements.NotchClassScreenHeight ? MobileEnhancements.UnknownNotchStatusBar : 20;
    }

    /**
     * Publishes the measured top inset as --safe-top, which body.pwa-standalone consumes as its padding-top.
     * No-ops when the value is unchanged, so the resize path costs nothing in the common case.
     */
    applySafeAreaTop() {
        if (!this.isStandalone) {
            return;
        }
        let top = this.measureSafeAreaTop();
        if (top == this.lastSafeTop) {
            return;
        }
        this.lastSafeTop = top;
        document.documentElement.style.setProperty('--safe-top', `${top}px`);
        // The layout engine sizes its panels from the root div's live top offset, which this padding moves.
        // Extension ScriptFiles inject via PageFooterExtra, at the body end AFTER layout.js's own script tag
        // (Text2Image.cshtml), so genTabLayout normally already exists by the time this runs. Guarded anyway
        // for the case this method is ever called from a context where that ordering doesn't hold (a future
        // caller, a different page) - a missed reapply here is silently corrected by layout.js's own init
        // pass moments later, so failing closed here is the safe direction.
        if (typeof genTabLayout != 'undefined' && genTabLayout && genTabLayout.scheduleReapply) {
            genTabLayout.scheduleReapply();
        }
    }

    /**
     * Re-measures the top inset after rotation or any other resize. Trailing-debounced: iOS fires a stream
     * of resize events while the on-screen keyboard animates, and each measurement costs a probe insertion
     * plus a forced style read.
     */
    watchSafeAreaTop() {
        if (!this.isStandalone) {
            return;
        }
        let settle = () => {
            if (this.safeTopTimer) {
                clearTimeout(this.safeTopTimer);
            }
            this.safeTopTimer = setTimeout(() => {
                this.safeTopTimer = null;
                this.applySafeAreaTop();
            }, MobileEnhancements.SafeTopSettleMs);
        };
        window.addEventListener('resize', settle);
        window.addEventListener('orientationchange', settle);
    }

    /** Register the root-scoped service worker (served from /sw.js) for installability + offline fallback. */
    registerServiceWorker() {
        if (!('serviceWorker' in navigator)) {
            return;
        }
        // Only meaningful over https or localhost; browsers reject SW registration otherwise, so guard to avoid noise.
        let isSecure = window.isSecureContext || location.hostname == 'localhost' || location.hostname == '127.0.0.1';
        if (!isSecure) {
            return;
        }
        window.addEventListener('load', () => {
            navigator.serviceWorker.register('/sw.js', { scope: '/' }).catch(err => {
                console.log(`SwarmUI PWA service worker registration failed: ${err}`);
            });
        });
    }

    /**
     * Arranges the one-time first-run toast (T8, Phase 5 item 3 of docs/MobilePWA-Optimization-Plan.md)
     * pointing a standalone-installed phone user at the User tab's Mobile/Desktop layout dropdown. Deferred
     * to the 'load' event, not run inline from the constructor: body.small-window is set by genTabLayout's
     * own initial layout pass, which is scheduled through scheduleReapply() -> requestAnimationFrame (see
     * layout.js) and is not guaranteed to have run yet at construction time - checking it too early could
     * miss a standalone phone that starts out (briefly) unclassified and never show the tip at all.
     */
    setupFirstRunToast() {
        window.addEventListener('load', () => this.showFirstRunToast());
    }

    /**
     * The actual first-run-toast gate + display. ALL of standalone, small-window, and Genpage (never
     * `/simple`, which loads this same script but has no user-settings tab - so the element this checks for
     * is simply absent there) are required, plus the localStorage flag being unset. Sets the flag the
     * instant it decides to show, before the toast is even built, so a page unload mid-toast still counts
     * as "shown" and this never fires twice. Never changes any user setting itself - it only links to where
     * the user can.
     */
    showFirstRunToast() {
        if (!this.isStandalone || !document.body.classList.contains('small-window')) {
            return;
        }
        if (!document.getElementById('usersettingstabbutton')) {
            return;
        }
        try {
            if (localStorage.getItem(MobileEnhancements.FirstRunToastFlag) != null) {
                return;
            }
            localStorage.setItem(MobileEnhancements.FirstRunToastFlag, '1');
        }
        catch (e) {
            // localStorage inaccessible (private mode, storage disabled, etc.) - fail closed rather than
            // risk showing this on every single launch with no way to remember it was already seen.
            return;
        }
        let toast = document.createElement('div');
        toast.className = 'mobile-firstrun-toast';
        let text = document.createElement('span');
        text.textContent = 'Tip: pick Mobile or Desktop layout in the User tab.';
        let close = document.createElement('span');
        close.className = 'mobile-firstrun-toast-close';
        close.setAttribute('role', 'button');
        close.setAttribute('aria-label', 'Dismiss');
        close.textContent = '×';
        let dismissed = false;
        let dismiss = () => {
            if (dismissed) {
                return;
            }
            dismissed = true;
            toast.classList.remove('visible');
            setTimeout(() => toast.remove(), 300);
        };
        close.addEventListener('click', dismiss);
        toast.appendChild(text);
        toast.appendChild(close);
        document.body.appendChild(toast);
        requestAnimationFrame(() => toast.classList.add('visible'));
        setTimeout(dismiss, MobileEnhancements.FirstRunToastAutoDismissMs);
    }
}

let mobileEnhancements = new MobileEnhancements();
