/** Data about a tab within the Generate UI that can be moved to different containers. */
class MovableGenTab {
    constructor(navLink, handler) {
        this.handler = handler;
        this.navElem = navLink;
        this.id = this.navElem.getAttribute('href').substring(1);
        this.contentElem = getRequiredElementById(this.id);
        this.title = this.navElem.innerText;
        this.defaultGroup = findParentOfClass(this.navElem, 'swarm-gen-tab-subnav');
        this.currentGroup = this.defaultGroup;
        this.targetGroupId = localStorage.getItem(`tabloc_${this.id}`) || this.defaultGroup.id;
        this.priority = parseFloat(localStorage.getItem(`tabpriority_${this.id}`)) || 0;
        this.visible = true;
        this.navElem.removeAttribute('data-bs-toggle');
        this.navElem.addEventListener('click', this.clickOn.bind(this));
    }

    /** Alternate click handler for tabs, as bootstrap click handler gets confused. */
    clickOn(e) {
        e.preventDefault();
        this.setSelected();
        for (let tab of this.handler.managedTabs.filter(t => t.currentGroup.id == this.currentGroup.id && t.id != this.id)) {
            tab.setNotSelected();
        }
        setTimeout(() => {
            this.handler.reapplyPositions();
        }, 1);
    }

    /** Marks this tab as not selected, visually hiding it. */
    setNotSelected() {
        this.navElem.classList.remove('active');
        this.contentElem.classList.remove('active');
        this.contentElem.classList.remove('show');
    }

    /** Marks this tab as currently selected, visually hiding it. */
    setSelected() {
        this.navElem.classList.add('active');
        this.contentElem.classList.add('active');
        this.contentElem.classList.add('show');
    }

    /** Click a different entry in the current group, to deselect this. */
    clickOther() {
        let nextTab = this.navElem.parentElement.nextElementSibling || this.navElem.parentElement.previousElementSibling;
        if (nextTab) {
            nextTab.querySelector('.nav-link').click();
        }
    }

    /** Triggers an update, moving this to where it's meant to be. */
    update() {
        if (this.targetGroupId != this.currentGroup.id) {
            if (this.visible && this.navElem.classList.contains('active')) {
                this.clickOther();
                this.setNotSelected();
            }
            this.currentGroup = getRequiredElementById(this.targetGroupId);
            this.currentGroup.appendChild(this.navElem.parentElement);
            let newContentContainer = getRequiredElementById(this.currentGroup.dataset.content);
            newContentContainer.appendChild(this.contentElem);
            if (this.visible && [... this.currentGroup.querySelectorAll('.nav-link')].length == 1) {
                this.navElem.click();
            }
        }
        if (this.targetGroupId != this.defaultGroup.id) {
            localStorage.setItem(`tabloc_${this.id}`, this.targetGroupId);
        }
        else {
            localStorage.removeItem(`tabloc_${this.id}`);
        }
        if (this.priority != 0) {
            localStorage.setItem(`tabpriority_${this.id}`, this.priority);
        }
        else {
            localStorage.removeItem(`tabpriority_${this.id}`);
        }
        if (!this.visible && this.navElem.classList.contains('active')) {
            this.clickOther();
            this.setNotSelected();
        }
        this.navElem.style.display = this.visible ? '' : 'none';
        this.contentElem.style.display = this.visible ? '' : 'none';
    }
}

/** Central handler for generate main tab layout logic. */
class GenTabLayout {

    /** Minimum gap in ms between whole-document lazy-load scans. See scheduleLazyLoadScan(). */
    static LazyScanMs = 150;

    /** List of functions to run when the layout is reset to default. This should remove any variables in browser storage related to layout. */
    layoutResets = [];
    
    /** Whether the left section should be shut. */
    leftShut = localStorage.getItem('barspot_leftShut') == 'true';

    /** Whether the bottom section should be shut. */
    bottomShut = localStorage.getItem('barspot_midForceToBottom') == 'true';

    /** Position of the image-editor alignment bar (the split between image editor and output area). -1 if unset. */
    imageEditorBarPos = parseInt(getCookie('barspot_imageEditorSizeBar') || '-1');
    
    /** Position of the left section bar. -1 if unset. */
    leftSectionBarPos = parseInt(getCookie('barspot_pageBarTop') || '-1');

    /** Position of the right section bar. -1 if unset. */
    rightSectionBarPos = parseInt(getCookie('barspot_pageBarTop2') || '-1');

    /** Position of the bottom section bar. -1 if unset. */
    bottomSectionBarPos = parseInt(getCookie('barspot_pageBarMidPx') || '-1');

    /** Tabs to hide. */
    hideTabs = (localStorage.getItem('layout_hidetabs') || '').split(',');

    /** Layout to use as mobile/desktop/auto. */
    mobileDesktopLayout = localStorage.getItem('layout_mobileDesktop') || 'auto';

    constructor() {
        this.leftSplitBar = getRequiredElementById('t2i-top-split-bar');
        this.rightSplitBar = getRequiredElementById('t2i-top-2nd-split-bar');
        this.leftSplitBarButton = getRequiredElementById('t2i-top-split-quickbutton');
        this.bottomSplitBar = getRequiredElementById('t2i-mid-split-bar');
        this.bottomSplitBarButton = getRequiredElementById('t2i-mid-split-quickbutton');
        this.topSection = getRequiredElementById('t2i_top_bar');
        this.bottomInfoBar = getRequiredElementById('bottom_info_bar');
        this.bottomBar = getRequiredElementById('t2i_bottom_bar');
        this.bottomBarContent = getRequiredElementById('t2i_bottom_bar_content');
        this.inputSidebar = getRequiredElementById('input_sidebar');
        this.mainImageArea = getRequiredElementById('main_image_area');
        this.currentImage = getRequiredElementById('current_image');
        this.mainInputsArea = getRequiredElementById('main_inputs_area_wrapper');
        this.currentImageWrapbox = getRequiredElementById('current_image_wrapbox');
        this.currentImageBatch = getRequiredElementById('current_image_batch_wrapper');
        this.currentImageBatchCore = getRequiredElementById('current_image_batch');
        this.altRegion = getRequiredElementById('alt_prompt_region');
        this.altText = getRequiredElementById('alt_prompt_textbox');
        this.altNegText = getRequiredElementById('alt_negativeprompt_textbox');
        this.altImageRegion = getRequiredElementById('alt_prompt_extra_area');
        this.editorSizebar = getRequiredElementById('image_editor_sizebar');
        this.tabCollections = document.querySelectorAll('.swarm-gen-tab-subnav');
        this.layoutConfigArea = getRequiredElementById('layoutconfigarea');
        this.toolContainer = getRequiredElementById('tool_container');
        this.t2iRootDiv = getRequiredElementById('Text2Image');
        this.quickToolsButton = getRequiredElementById('quicktools-button');
        this.managedTabs = [...this.tabCollections].flatMap(e => [...e.querySelectorAll('.nav-link')]).map(e => new MovableGenTab(e, this));
        this.managedTabContainers = [];
        this.leftBarDrag = false;
        this.rightBarDrag = false;
        this.bottomBarDrag = false;
        this.imageEditorSizeBarDrag = false;
        this.isSmallWindow = this.mobileDesktopLayout == 'auto' ? window.innerWidth < 768 : this.mobileDesktopLayout == 'mobile';
        // The saved choice is applied above but was never shown: the selector always rendered its default
        // 'Auto', so a saved 'Mobile' looked lost on every reload.
        let layoutSelector = document.getElementById('mobile_desktop_layout_selector');
        if (layoutSelector) {
            layoutSelector.value = this.mobileDesktopLayout;
        }
        this.antiDup = false;
        this.reapplyScheduled = false;
        this.swipeStartX = -1;
        this.swipeStartY = -1;
        this.minSwipeDelta = Math.min(100, window.innerWidth * 0.4);
        /** Active follow-finger mobile panel drag target, or null. */
        this.mobileDragPanel = null;
        /** Whether a mobile panel drag has locked onto an axis. */
        this.mobileDragActive = false;
        /** Page X where the current mobile drag started. */
        this.mobileDragStartX = 0;
        /** Page Y where the current mobile drag started. */
        this.mobileDragStartY = 0;
        /** Whether the drag is opening (true) or closing (false) a panel. */
        this.mobileDragOpening = false;
        /** Scrim element behind mobile overlays. */
        this.mobileScrim = null;
        /** Ignore synthetic/ghost clicks until this timestamp (iOS tap-dismiss). */
        this.mobileIgnoreClicksUntil = 0;
        /** Left edge swipe-hint button. */
        this.mobileHintLeft = null;
        /** Right edge swipe-hint button. */
        this.mobileHintRight = null;
        /** Whether the mobile prompt textboxes currently have focus. */
        this.mobilePromptFocused = false;
        /** How many px the mobile top tab bar is currently collapsed by. */
        this.mobileTopbarCollapsePx = 0;
        /** True while a finger is driving topbar collapse. */
        this.mobileTopbarDragging = false;
        /** Collapse px when the current topbar finger-drag began. */
        this.mobileTopbarDragFrom = 0;
        /** Whether the current touch may drive topbar collapse. */
        this.mobileTopbarCanDrag = false;
        /** Cached layout measurements shared by the per-frame mobile paths, or null when stale. See refreshMobileMetrics(). */
        this.mobileMetrics = null;
        /** Pending collapse px awaiting the next frame, or null when nothing is queued. */
        this.pendingTopbarCollapse = null;
        /** Whether a coalescing frame is already booked for the pending collapse. */
        this.topbarCollapseScheduled = false;
        /** Timestamp of the last whole-document lazy-load scan. */
        this.lastLazyScan = 0;
        /** Trailing lazy-load scan timer, or null. */
        this.lazyScanTimer = null;
        if (this.isSmallWindow) {
            this.bottomShut = true;
            this.leftShut = true;
            this.rightSectionBarPos = 0;
        }
    }

    /** Height used for Generate layout geometry.
     * Body's own bottom padding is subtracted, because that padding is reserved dead space (the installed
     * PWA's home-indicator safe-area inset) rather than usable content height. Doing it here rather than at
     * each call site is deliberate: every mobile consumer - the panel height math, the topbar-collapse height
     * math, the follow-finger drag distances, and the edge-gesture trigger zones - then agrees on one
     * definition of "how tall is the content area". The desktop path does its own equivalent subtraction
     * inline, since it composes CSS calc() strings rather than pixel numbers. A phone also sets this
     * padding from --safe-bottom on body.small-window, so the home-indicator inset is reserved in Safari
     * as well as the installed app. A desktop window's inset is 0, so large-window layout is unchanged. */
    getViewportHeight() {
        return window.innerHeight - (parseFloat(getComputedStyle(document.body).paddingBottom) || 0);
    }

    /** Soft-keyboard overlap below the visual viewport, in px.
     * The formula is exact for how this value is consumed: '.mobile-keyboard-pin #alt_prompt_region' is
     * position:fixed, whose containing block is the layout viewport, so a 'bottom' of
     * innerHeight - (visualViewport.height + offsetTop) lands the bar's bottom edge flush on the visible
     * band's bottom edge. Only a rounding epsilon is discarded here, NOT a minimum keyboard size: while the
     * keyboard is up iOS scrolls the layout viewport underneath it, so offsetTop grows and the still-required
     * inset legitimately shrinks toward 0. A larger floor (this was '< 60') therefore throws away real lifts
     * mid-scroll - at offsetTop 340 of a 380px keyboard the bar still needs 40px, and dropping it un-pins the
     * bar back under the keyboard. That is the "prompt sits under the keyboard, then snaps up and sticks when
     * you scroll" report. mobilePromptFocused above is the real gate for whether a keyboard is up at all. */
    getKeyboardInset() {
        if (!this.isSmallWindow || !this.mobilePromptFocused || !window.visualViewport) {
            return 0;
        }
        let inset = Math.max(0, Math.round(window.innerHeight - (window.visualViewport.height + window.visualViewport.offsetTop)));
        if (inset < 2) {
            return 0;
        }
        return inset;
    }

    /** Syncs keyboard-related body classes and CSS vars. Returns true if the bottom peek should hide. */
    syncMobileKeyboardState() {
        let inset = this.getKeyboardInset();
        let vvShrank = window.visualViewport
            && (window.innerHeight - window.visualViewport.height) > 100;
        let hidePeek = this.isSmallWindow && (this.mobilePromptFocused || vvShrank);
        document.documentElement.style.setProperty('--mobile-keyboard-inset', `${inset}px`);
        document.body.classList.toggle('mobile-keyboard-open', hidePeek);
        document.body.classList.toggle('mobile-keyboard-pin', inset > 0);
        return hidePeek;
    }

    /** Whether the mobile left (inputs) overlay should be open. */
    isMobileLeftOpen() {
        return !this.leftShut;
    }

    /** Whether the mobile right (batch) overlay should be open. */
    isMobileRightOpen() {
        return this.rightSectionBarPos > 0;
    }

    /** Whether the mobile bottom overlay should be open. */
    isMobileBottomOpen() {
        return !this.bottomShut;
    }

    /** Whether no mobile overlays are open. */
    areAllMobilePanelsShut() {
        return this.leftShut && this.rightSectionBarPos <= 0 && this.bottomShut;
    }

    /** Returns the DOM element for a mobile panel id. */
    getMobilePanelElem(which) {
        if (which == 'left') {
            return this.inputSidebar;
        }
        if (which == 'right') {
            return this.currentImageBatch;
        }
        if (which == 'bottom') {
            return this.bottomBar;
        }
        return null;
    }

    /** Clears follow-finger inline transforms from mobile panels. */
    clearMobileDragTransforms() {
        for (let which of ['left', 'right', 'bottom']) {
            let elem = this.getMobilePanelElem(which);
            if (elem) {
                elem.style.transform = '';
            }
        }
        if (this.mobileScrim) {
            this.mobileScrim.style.opacity = '';
        }
    }

    /** Clears mobile overlay state when leaving small-window mode. */
    clearMobileInlineStyles() {
        this.clearMobileDragTransforms();
        this.altRegion.style.visibility = '';
        document.documentElement.style.removeProperty('--mobile-keyboard-inset');
        document.documentElement.style.removeProperty('--mobile-topbar-collapse');
        document.body.classList.remove('mobile-layout-ready', 'mobile-panel-left-open', 'mobile-panel-right-open', 'mobile-panel-bottom-open', 'mobile-panels-all-shut', 'mobile-panel-dragging', 'mobile-keyboard-pin', 'mobile-keyboard-open');
        this.mobileTopbarCollapsePx = 0;
        this.mobileTopbarDragging = false;
    }

    /**
     * Measures everything the per-frame mobile paths need, once, and caches it.
     *
     * setMobileTopbarCollapse() runs on every scroll event and every touchmove of a topbar drag. Measured
     * inline, each of those calls interleaved a CSS custom-property write on the document root (which
     * invalidates inherited style page-wide) with a getBoundingClientRect(), a getComputedStyle() and two
     * offsetHeight reads - so every scroll frame forced several full-document synchronous reflows. Reading
     * once per layout pass and doing pure arithmetic afterwards makes the hot path write-only.
     *
     * rootTopBase is the root div's top offset at zero collapse. The collapse is applied as a translateY
     * plus an equal negative margin-bottom on #toptablist, so the following content moves up exactly 1:1
     * with the collapse px across the whole clamped range - the live offset is recoverable by subtraction
     * and never needs re-measuring mid-gesture.
     */
    refreshMobileMetrics() {
        let tabs = getRequiredElementById('toptablist');
        let padBottom = parseFloat(getComputedStyle(document.body).paddingBottom) || 0;
        this.mobileMetrics = {
            viewH: window.innerHeight - padBottom,
            topbarMax: Math.max(0, (tabs.scrollHeight || tabs.offsetHeight) - 10),
            rootTopBase: this.t2iRootDiv.getBoundingClientRect().top + this.mobileTopbarCollapsePx,
            peek: this.getMobileBottomPeekPx(),
            altHeight: this.altRegion.style.display == 'none' || this.isMobileBottomOpen() ? 0 : this.altRegion.offsetHeight
        };
        return this.mobileMetrics;
    }

    /** Cached mobile measurements, measuring them first if the cache is cold. */
    getMobileMetrics() {
        return this.mobileMetrics || this.refreshMobileMetrics();
    }

    /** Progressive mobile top-tab collapse (0 = open). Follows finger / scroll. */
    setMobileTopbarCollapse(px) {
        if (!this.isSmallWindow) {
            px = 0;
        }
        // A direct call is authoritative - drop any value a scroll/drag frame has queued behind it, so a
        // stale scroll position cannot land on top of (for example) hideMobileTopbar().
        this.pendingTopbarCollapse = null;
        let metrics = this.getMobileMetrics();
        this.mobileTopbarCollapsePx = Math.max(0, Math.min(metrics.topbarMax, px));
        document.documentElement.style.setProperty('--mobile-topbar-collapse', `${this.mobileTopbarCollapsePx}px`);
        let rootTop = metrics.rootTopBase - this.mobileTopbarCollapsePx;
        this.quickToolsButton.style.top = `${Math.max(2, rootTop - 12)}px`;
        this.quickToolsButton.style.right = '0.5rem';
        let bottomPeek = document.body.classList.contains('mobile-keyboard-open') ? 0 : metrics.peek;
        let topHeight = Math.max(120, metrics.viewH - rootTop - bottomPeek);
        this.mainImageArea.style.height = `${topHeight}px`;
        this.topSection.style.height = `${topHeight}px`;
        this.currentImageWrapbox.style.height = `calc(${topHeight}px - ${metrics.altHeight}px)`;
        this.editorSizebar.style.height = `calc(${topHeight}px - ${metrics.altHeight}px)`;
    }

    /**
     * Queues a topbar collapse for the next animation frame, keeping only the newest value.
     * Scroll and touchmove both fire well above display rate on a phone; collapsing a burst to one write
     * per frame is invisible to the follow-finger feel and cuts the style-invalidation work proportionally.
     */
    scheduleTopbarCollapse(px) {
        this.pendingTopbarCollapse = px;
        if (this.topbarCollapseScheduled) {
            return;
        }
        this.topbarCollapseScheduled = true;
        requestAnimationFrame(() => {
            this.topbarCollapseScheduled = false;
            let target = this.pendingTopbarCollapse;
            if (target != null) {
                this.setMobileTopbarCollapse(target);
            }
        });
    }

    /**
     * Runs the whole-document lazy-load scan, at most once per LazyScanMs and always with a trailing pass.
     *
     * browserUtil.makeVisible(document) selects every '.lazyload' element in the page and reads a bounding
     * rect from each. With a model browser or the image history open that is hundreds to thousands of forced
     * layout reads, and it closed out every single reapplyPositions() - which runs once per animation frame
     * while typing a prompt, and for every event in the stream iOS emits while the keyboard animates.
     * Revealing a lazy image is a "shortly" job, not a per-frame one, so throttling costs nothing visible.
     */
    scheduleLazyLoadScan() {
        if (this.lazyScanTimer) {
            return;
        }
        let since = performance.now() - this.lastLazyScan;
        if (since >= GenTabLayout.LazyScanMs) {
            this.lastLazyScan = performance.now();
            browserUtil.makeVisible(document);
            return;
        }
        this.lazyScanTimer = setTimeout(() => {
            this.lazyScanTimer = null;
            this.lastLazyScan = performance.now();
            browserUtil.makeVisible(document);
        }, GenTabLayout.LazyScanMs - since);
    }

    /** Fully hides the mobile top tab bar (leaves the Quick Tools peek). */
    hideMobileTopbar() {
        this.setMobileTopbarCollapse(1e9);
    }

    /** Syncs body classes that drive mobile overlay CSS. */
    syncMobilePanelClasses() {
        if (!this.isSmallWindow) {
            document.body.classList.remove('mobile-panel-left-open', 'mobile-panel-right-open', 'mobile-panel-bottom-open', 'mobile-panels-all-shut', 'mobile-panel-dragging');
            return;
        }
        document.body.classList.toggle('mobile-panel-left-open', this.isMobileLeftOpen());
        document.body.classList.toggle('mobile-panel-right-open', this.isMobileRightOpen());
        document.body.classList.toggle('mobile-panel-bottom-open', this.isMobileBottomOpen());
        document.body.classList.toggle('mobile-panels-all-shut', this.areAllMobilePanelsShut());
    }

    /** Opens a mobile overlay panel, closing the others. */
    openMobilePanel(which) {
        this.hideMobileTopbar();
        if (which == 'left') {
            this.setLeftShut(false);
            this.leftSectionBarPos = window.innerWidth;
            this.rightSectionBarPos = 0;
            this.setBottomShut(true);
        }
        else if (which == 'right') {
            this.setLeftShut(true);
            this.leftSectionBarPos = 0;
            this.rightSectionBarPos = window.innerWidth;
            this.setBottomShut(true);
        }
        else if (which == 'bottom') {
            this.setLeftShut(true);
            this.leftSectionBarPos = 0;
            this.rightSectionBarPos = 0;
            this.setBottomShut(false);
            this.bottomSectionBarPos = this.getViewportHeight() + 200;
        }
        this.clearMobileDragTransforms();
        this.syncMobilePanelClasses();
        this.reapplyPositions();
    }

    /** Closes a mobile overlay panel (or all if which is null). */
    closeMobilePanel(which = null) {
        if (which == null || which == 'left') {
            this.setLeftShut(true);
            this.leftSectionBarPos = 0;
        }
        if (which == null || which == 'right') {
            this.rightSectionBarPos = 0;
        }
        if (which == null || which == 'bottom') {
            this.setBottomShut(true);
        }
        this.clearMobileDragTransforms();
        this.syncMobilePanelClasses();
        this.reapplyPositions();
    }

    /** Closes every mobile overlay panel. */
    closeAllMobilePanels() {
        this.closeMobilePanel(null);
    }

    /** Which mobile overlay is open, if any. */
    getOpenMobilePanel() {
        if (this.isMobileBottomOpen()) {
            return 'bottom';
        }
        if (this.isMobileLeftOpen()) {
            return 'left';
        }
        if (this.isMobileRightOpen()) {
            return 'right';
        }
        return null;
    }

    /** Dismiss the current mobile overlay (same path as a completed swipe-close). */
    dismissMobileOverlayFromScrim() {
        let which = this.getOpenMobilePanel();
        if (which) {
            this.closeMobilePanel(which);
        }
        else {
            this.closeAllMobilePanels();
        }
    }

    /** Applies a follow-finger transform for the active mobile drag. */
    applyMobileDragTransform(pageX, pageY) {
        let elem = this.getMobilePanelElem(this.mobileDragPanel);
        if (!elem) {
            return;
        }
        let deltaX = pageX - this.mobileDragStartX;
        let deltaY = pageY - this.mobileDragStartY;
        // Cached rather than measured: this runs on every touchmove, and the reads it used to do
        // (getComputedStyle for the viewport height, three more for the bottom peek, plus a bounding rect)
        // were interleaved with the transform/height writes below, forcing a synchronous reflow per frame
        // of every panel drag. The cache is refilled by the layout pass that starts the drag.
        let metrics = this.getMobileMetrics();
        let width = window.innerWidth;
        let height = metrics.viewH;
        let progress = 0;
        if (this.mobileDragPanel == 'left') {
            if (this.mobileDragOpening) {
                let x = Math.min(0, -width + Math.max(0, deltaX));
                elem.style.transform = `translateX(${x}px)`;
                progress = Math.min(1, Math.max(0, (deltaX) / width));
            }
            else {
                let x = Math.max(-width, Math.min(0, deltaX));
                elem.style.transform = `translateX(${x}px)`;
                progress = Math.min(1, Math.max(0, 1 + (x / width)));
            }
        }
        else if (this.mobileDragPanel == 'right') {
            if (this.mobileDragOpening) {
                let x = Math.max(0, width + Math.min(0, deltaX));
                elem.style.transform = `translateX(${x}px)`;
                progress = Math.min(1, Math.max(0, (-deltaX) / width));
            }
            else {
                let x = Math.min(width, Math.max(0, deltaX));
                elem.style.transform = `translateX(${x}px)`;
                progress = Math.min(1, Math.max(0, 1 - (x / width)));
            }
        }
        else if (this.mobileDragPanel == 'bottom') {
            let peek = metrics.peek;
            let dismissGap = Math.min(52, Math.round(height * 0.07));
            let full = Math.max(200, height - (metrics.rootTopBase - this.mobileTopbarCollapsePx) - dismissGap);
            let travel = Math.max(1, full - peek);
            let h;
            if (this.mobileDragOpening) {
                h = Math.min(full, Math.max(peek, peek - deltaY));
                progress = Math.min(1, Math.max(0, (h - peek) / travel));
            }
            else {
                h = Math.min(full, Math.max(peek, full - deltaY));
                progress = Math.min(1, Math.max(0, (h - peek) / travel));
            }
            elem.style.transform = '';
            elem.style.height = `${h}px`;
        }
        if (this.mobileScrim) {
            this.mobileScrim.style.opacity = `${Math.min(0.45, 0.15 + progress * 0.3)}`;
        }
    }

    /** Pixel height of the bottom info+tabs peek when the bottom panel is shut. */
    getMobileBottomPeekPx() {
        let infoH = this.bottomInfoBar ? this.bottomInfoBar.offsetHeight : 0;
        let tabs = getRequiredElementById('bottombartabcollection');
        let tabsH = tabs.getBoundingClientRect().height;
        if (!tabsH || tabsH < 24) {
            tabsH = 2.75 * parseFloat(getComputedStyle(document.documentElement).fontSize);
        }
        return Math.ceil(infoH + tabsH + 4);
    }

    /** True if a touch target is inside a scrollable mobile content area (not an edge gesture). */
    isMobileScrollableTouchTarget(target) {
        if (!target || !target.closest) {
            return false;
        }
        if (target.closest('textarea, input, select, button, a, .nav-link, .basic-button, .interrupt-button, .model-block, .sui-popover, .mobile-layout-scrim, .mobile-edge-hint, #image_fullview_modal, #image_compare_modal')) {
            return true;
        }
        if (target.closest('.main_inputs_area_wrapper, .current_image_batch_core, .browser-content-container, .browser_container, .scroll-within-tab')) {
            return true;
        }
        return false;
    }

    /** True if a touch is on a splitter/drag handle that must not start a panel gesture. */
    isMobileSplitterTouchTarget(target) {
        return !!(target && target.closest && target.closest('.splitter-bar, .browser-folder-tree-splitter'));
    }

    /** Determines which mobile panel gesture (if any) a touch should start. */
    getMobileGestureForTouch(startX, startY, target) {
        if (this.isMobileSplitterTouchTarget(target)) {
            return null;
        }
        let width = window.innerWidth;
        let height = this.getViewportHeight();
        let edgeX = width / 6;
        let edgeY = height / 6;
        let allShut = this.areAllMobilePanelsShut();
        let inScrollable = this.isMobileScrollableTouchTarget(target);
        if (this.isMobileLeftOpen()) {
            return { panel: 'left', opening: false };
        }
        if (this.isMobileRightOpen()) {
            return { panel: 'right', opening: false };
        }
        if (this.isMobileBottomOpen()) {
            return { panel: 'bottom', opening: false };
        }
        if (!allShut) {
            return null;
        }
        if (startX < edgeX && (!inScrollable || startX < 24)) {
            return { panel: 'left', opening: true };
        }
        if (startX > width - edgeX && (!inScrollable || startX > width - 24)) {
            return { panel: 'right', opening: true };
        }
        if (startY > height - edgeY && (!inScrollable || startY > height - 24)) {
            return { panel: 'bottom', opening: true };
        }
        return null;
    }

    /** Completes or cancels the current mobile follow-finger drag. */
    finishMobileDrag(pageX, pageY) {
        if (!this.mobileDragActive || !this.mobileDragPanel) {
            this.mobileDragActive = false;
            this.mobileDragPanel = null;
            document.body.classList.remove('mobile-panel-dragging');
            return;
        }
        let deltaX = pageX - this.mobileDragStartX;
        let deltaY = pageY - this.mobileDragStartY;
        let panel = this.mobileDragPanel;
        let opening = this.mobileDragOpening;
        let commit = false;
        if (panel == 'left') {
            commit = opening ? deltaX > this.minSwipeDelta : deltaX < -this.minSwipeDelta;
        }
        else if (panel == 'right') {
            commit = opening ? deltaX < -this.minSwipeDelta : deltaX > this.minSwipeDelta;
        }
        else if (panel == 'bottom') {
            commit = opening ? deltaY < -this.minSwipeDelta : deltaY > this.minSwipeDelta;
        }
        this.mobileDragActive = false;
        this.mobileDragPanel = null;
        document.body.classList.remove('mobile-panel-dragging');
        this.clearMobileDragTransforms();
        if (commit) {
            if (opening) {
                this.openMobilePanel(panel);
            }
            else {
                this.closeMobilePanel(panel);
            }
        }
        else {
            this.syncMobilePanelClasses();
            this.reapplyPositions();
        }
    }

    /** Builds mobile-only overlay helpers (scrim + edge hints). */
    initMobileOverlayUi() {
        let host = this.t2iRootDiv;
        this.mobileScrim = createDiv('mobile_layout_scrim', 'mobile-layout-scrim');
        this.mobileScrim.addEventListener('touchend', (e) => {
            if (!this.isSmallWindow || e.changedTouches.length != 1) {
                return;
            }
            this.mobileIgnoreClicksUntil = Date.now() + 500;
            this.swipeStartX = -1;
            this.swipeStartY = -1;
            this.mobileDragActive = false;
            this.mobileDragPanel = null;
            document.body.classList.remove('mobile-panel-dragging');
            if (e.cancelable) {
                e.preventDefault();
            }
            e.stopPropagation();
            this.dismissMobileOverlayFromScrim();
        }, { passive: false });
        this.mobileScrim.addEventListener('click', (e) => {
            if (Date.now() < this.mobileIgnoreClicksUntil) {
                e.preventDefault();
                e.stopPropagation();
                return;
            }
            this.dismissMobileOverlayFromScrim();
        });
        document.addEventListener('click', (e) => {
            if (Date.now() < this.mobileIgnoreClicksUntil) {
                e.preventDefault();
                e.stopPropagation();
                e.stopImmediatePropagation();
            }
        }, true);
        host.appendChild(this.mobileScrim);
        this.mobileHintLeft = createDiv('mobile_edge_hint_left', 'mobile-edge-hint mobile-edge-hint-left', '&#x2039;');
        this.mobileHintRight = createDiv('mobile_edge_hint_right', 'mobile-edge-hint mobile-edge-hint-right', '&#x203A;');
        this.mobileHintLeft.title = 'Swipe right for inputs';
        this.mobileHintRight.title = 'Swipe left for batch';
        this.mobileHintLeft.addEventListener('click', () => this.openMobilePanel('left'));
        this.mobileHintRight.addEventListener('click', () => this.openMobilePanel('right'));
        host.appendChild(this.mobileHintLeft);
        host.appendChild(this.mobileHintRight);
        document.addEventListener('scroll', (e) => {
            if (!this.isSmallWindow || this.mobileTopbarDragging || document.body.classList.contains('modal-open')) {
                return;
            }
            let el = e.target;
            if (!(el instanceof Element) || !el.matches('.main_inputs_area_wrapper, .current_image_batch_core, .browser-content-container, .browser_container, .scroll-within-tab')) {
                return;
            }
            this.scheduleTopbarCollapse(el.scrollTop);
        }, true);
        document.addEventListener('focusin', (e) => {
            if (!this.isSmallWindow || !e.target || !e.target.closest) {
                return;
            }
            if (e.target.closest('#toptablist')) {
                return;
            }
            if (e.target.matches('input, textarea, select') || e.target.isContentEditable) {
                this.hideMobileTopbar();
            }
        });
    }

    /** Resets the entire page layout to default, and removes all stored browser layout state info. */
    resetLayout() {
        for (let localStore of Object.keys(localStorage).filter(k => k.startsWith('barspot_'))) {
            localStorage.removeItem(localStore);
        }
        this.leftSectionBarPos = -1;
        this.rightSectionBarPos = -1;
        this.bottomSectionBarPos = -1;
        this.imageEditorBarPos = -1;
        this.bottomShut = this.isSmallWindow;
        this.leftShut = this.isSmallWindow;
        this.reapplyPositions();
        for (let runnable of this.layoutResets) {
            runnable();
        }
    }

    /** Sets whether the bottom section should be shut (does not trigger rerendering). */
    setBottomShut(val) {
        this.bottomShut = val;
        localStorage.setItem('barspot_midForceToBottom', `${this.bottomShut}`);
    }

    /** Sets whether the left section should be shut (does not trigger rerendering). */
    setLeftShut(val) {
        this.leftShut = val;
        localStorage.setItem('barspot_leftShut', `${this.leftShut}`);
    }
    
    /** Auto-size a Classic prompt while preserving its most recent desktop drag. */
    sizePromptBox(elem) {
        if (this.isSmallWindow) {
            delete elem.promptResize;
        }
        else if (elem.lastPromptHeight && elem.style.height != elem.lastPromptHeight) {
            // The native grip writes an inline height between layout passes.
            elem.promptResize = {height: elem.style.height, overflow: elem.scrollHeight - elem.clientHeight};
        }
        if (elem.promptResize) {
            let {height, overflow} = elem.promptResize;
            elem.style.height = height;
            let growth = elem.scrollHeight - elem.clientHeight - overflow;
            if (growth > 0) {
                let maxLines = parseInt(internalSiteJsGetUserSetting('ui.parameters.maxpromptlines', '10'));
                elem.style.height = `max(${height}, min(${maxLines}rem, calc(${height} + ${growth}px)))`;
            }
        }
        else {
            dynamicSizeTextBox(elem);
        }
        elem.lastPromptHeight = elem.style.height;
    }

    /** Signal a possible update to the size of the prompt box. */
    altPromptSizeHandle() {
        if (!this.isSmallWindow) {
            this.altRegion.style.top = `calc(-${this.altText.offsetHeight + this.altNegText.offsetHeight + this.altImageRegion.offsetHeight}px - 1rem - 7px)`;
        }
        if (!this.antiDup) {
            this.antiDup = true;
            this.reapplyPositions();
            setTimeout(() => {
                this.antiDup = false;
            }, 1);
        }
    }
    
    /** Does the full position update logic. */
    reapplyPositions() {
        this.isSmallWindow = this.mobileDesktopLayout == 'auto' ? window.innerWidth < 768 : this.mobileDesktopLayout == 'mobile';
        this.minSwipeDelta = Math.min(100, window.innerWidth * 0.4);
        if (this.isSmallWindow) {
            document.body.classList.add('small-window');
            document.body.classList.remove('large-window');
        }
        else {
            document.body.classList.remove('small-window');
            document.body.classList.add('large-window');
            this.clearMobileInlineStyles();
        }
        fixTabHeights();
        tweakNegativePromptBox();
        if (this.altRegion.style.display != 'none') {
            this.sizePromptBox(this.altText);
            this.sizePromptBox(this.altNegText);
            if (!this.isSmallWindow) {
                this.altRegion.style.top = `calc(-${this.altText.offsetHeight + this.altNegText.offsetHeight + this.altImageRegion.offsetHeight}px - 1rem - 7px)`;
            }
        }
        // Everything above may have moved things (tab heights, prompt box growth), so the per-frame metrics
        // cache is stale by definition here. Dropping it makes the setMobileTopbarCollapse call below the
        // single measuring pass for this frame; every later scroll/drag frame then reads from that cache.
        this.mobileMetrics = null;
        if (this.isSmallWindow) {
            this.setMobileTopbarCollapse(this.mobileTopbarCollapsePx);
        }
        let rootTop = this.t2iRootDiv.getBoundingClientRect().top;
        let bottomShut = this.bottomShut;
        let leftShut = this.leftShut;
        let viewH = this.getViewportHeight();
        if (!this.isSmallWindow) {
            this.quickToolsButton.style.top = `${rootTop - 18}px`;
            this.quickToolsButton.style.right = '';
        }
        setCookie('barspot_pageBarTop', this.leftSectionBarPos, 365);
        setCookie('barspot_pageBarTop2', this.rightSectionBarPos, 365);
        setCookie('barspot_pageBarMidPx', this.bottomSectionBarPos, 365);
        setCookie('barspot_imageEditorSizeBar', this.imageEditorBarPos, 365);
        this.toolContainer.style.minHeight = `calc(100% - ${this.toolContainer.getBoundingClientRect().top - this.toolContainer.parentElement.getBoundingClientRect().top}px - 1.5rem)`;
        this.leftSplitBarButton.innerHTML = leftShut ? '&#x21DB;' : '&#x21DA;';
        this.bottomSplitBarButton.innerHTML = bottomShut ? '&#x290A;' : '&#x290B;';
        if (this.isSmallWindow) {
            this.reapplyMobilePositions(rootTop, viewH);
        }
        else {
            this.reapplyDesktopPositions(rootTop, leftShut, bottomShut);
        }
        if (imageEditor) {
            imageEditor.resize();
        }
        alignImageDataFormat();
        for (let collection of this.tabCollections) {
            collection.style.display = [...collection.querySelectorAll('.nav-link')].length > 1 ? '' : 'none';
        }
        for (let container of this.managedTabContainers) {
            let parent = container.parentElement;
            let offset = container.getBoundingClientRect().top - parent.getBoundingClientRect().top;
            container.style.height = `calc(100% - ${offset}px)`;
        }
        this.scheduleLazyLoadScan();
    }

    /** Mobile overlay positioning path (small-window only). */
    reapplyMobilePositions(rootTop, viewH) {
        let metrics = this.getMobileMetrics();
        let hideBottomPeek = this.syncMobileKeyboardState();
        let peek = hideBottomPeek ? 0 : metrics.peek;
        let topHeight = Math.max(120, viewH - rootTop - peek);
        this.syncMobilePanelClasses();
        this.inputSidebar.style.display = '';
        this.inputSidebar.style.width = '100%';
        this.inputSidebar.style.height = '';
        this.mainImageArea.style.width = '100%';
        this.mainImageArea.style.height = `${topHeight}px`;
        this.mainImageArea.scrollTop = 0;
        this.topSection.style.height = `${topHeight}px`;
        this.currentImageBatch.style.width = '100%';
        this.currentImageBatch.style.height = '';
        let fullBottom = Math.max(200, viewH - rootTop);
        if (this.isMobileBottomOpen()) {
            fullBottom = Math.max(200, fullBottom - Math.min(52, Math.round(viewH * 0.07)));
        }
        this.bottomBar.style.height = `${this.isMobileBottomOpen() ? fullBottom : peek}px`;
        this.altRegion.style.width = '100%';
        this.altRegion.style.top = '';
        // Re-measured rather than reused from the cache above: this pass may have just switched the region
        // out of desktop widths, so its height is only trustworthy after the writes just above. This also
        // leaves the cache holding end-of-pass values, which is what the following scroll/drag frames want.
        let altHeight = this.isMobileBottomOpen() ? 0 : this.refreshMobileMetrics().altHeight;
        this.currentImageWrapbox.style.width = '100%';
        this.currentImageWrapbox.style.height = `calc(${topHeight}px - ${altHeight}px)`;
        this.editorSizebar.style.height = `calc(${topHeight}px - ${altHeight}px)`;
        if (imageEditor && imageEditor.active) {
            let imageEditorSizePercent = this.imageEditorBarPos < 0 ? 0.5 : (this.imageEditorBarPos / 100.0);
            imageEditor.inputDiv.style.width = `calc((100%) * ${imageEditorSizePercent})`;
            this.currentImage.style.width = `calc((100%) * ${(1.0 - imageEditorSizePercent)} - 6px)`;
        }
        else {
            this.currentImage.style.width = '100%';
        }
        if (this.currentImageBatchCore.offsetWidth < 425) {
            this.currentImageBatchCore.classList.add('current_image_batch_core_small');
        }
        else {
            this.currentImageBatchCore.classList.remove('current_image_batch_core_small');
        }
        if (!this.mobileDragActive) {
            this.clearMobileDragTransforms();
        }
        document.body.classList.add('mobile-layout-ready');
    }

    /** Desktop split-bar positioning path (large-window only). */
    reapplyDesktopPositions(rootTop, leftShut, bottomShut) {
        let barTopLeft = leftShut ? `0px` : this.leftSectionBarPos == -1 ? `28rem` : `${this.leftSectionBarPos}px`;
        let barTopRight = this.rightSectionBarPos == -1 ? `21rem` : `${this.rightSectionBarPos}px`;
        let curImgWidth = `100vw - ${barTopLeft} - ${barTopRight} - 10px`;
        // The 'eval()' hack reads the pixel width in advance, but its only consumer is the min-width nudge
        // below, which is gated on !isSmallWindow - so on mobile the whole computation is dead. Skip it there
        // (avoids the eval + getComputedStyle on every rAF pass while typing a prompt on a phone).
        if (!this.isSmallWindow) {
            // TODO: this 'eval()' hack to read the size in advance is a bit cursed.
            let fontRem = parseFloat(getComputedStyle(document.documentElement).fontSize);
            let curImgWidthNum = eval(curImgWidth.replace(/vw/g, `* ${window.innerWidth * 0.01}`).replace(/rem/g, `* ${fontRem}`).replace(/px/g, ''));
            if (curImgWidthNum < 400) {
                barTopRight = `${barTopRight} + ${400 - curImgWidthNum}px`;
                curImgWidth = `100vw - ${barTopLeft} - ${barTopRight} - 10px`;
            }
        }
        this.altRegion.style.visibility = '';
        this.inputSidebar.style.width = `${barTopLeft}`;
        this.inputSidebar.style.display = leftShut ? 'none' : '';
        this.altRegion.style.width = `calc(100vw - ${barTopLeft} - ${barTopRight} - 10px)`;
        this.mainImageArea.style.width = `calc(100vw - ${barTopLeft})`;
        this.mainImageArea.scrollTop = 0;
        if (imageEditor && imageEditor.active) {
            let imageEditorSizePercent = this.imageEditorBarPos < 0 ? 0.5 : (this.imageEditorBarPos / 100.0);
            imageEditor.inputDiv.style.width = `calc((${curImgWidth}) * ${imageEditorSizePercent})`;
            this.currentImage.style.width = `calc((${curImgWidth}) * ${(1.0 - imageEditorSizePercent)} - 6px)`;
        }
        else {
            this.currentImage.style.width = `calc(${curImgWidth})`;
        }
        this.currentImageWrapbox.style.width = `calc(${curImgWidth})`;
        this.currentImageBatch.style.width = `calc(${barTopRight} - 6px)`;
        if (this.currentImageBatchCore.offsetWidth < 425) {
            this.currentImageBatchCore.classList.add('current_image_batch_core_small');
        }
        else {
            this.currentImageBatchCore.classList.remove('current_image_batch_core_small');
        }
        let altHeight = this.altRegion.style.display == 'none' ? '0px' : `${this.altRegion.offsetHeight}px`;
        // The bottom safe-area inset (env(safe-area-inset-bottom), applied as body padding for installed
        // PWAs) shrinks the actually-visible content box, but every height below is otherwise computed off
        // the raw 100vh/49vh viewport. Without subtracting it, the top section + bottom bar together are
        // sized to assume more vertical space than truly exists, and body's overflow:hidden silently clips
        // that many pixels off the bottom of the bottom bar - including the always-visible current-LoRAs
        // strip inside it. rootTop already self-corrects for the top inset (measured live via
        // getBoundingClientRect), so only the bottom side needs this explicit correction.
        let safeBottom = parseFloat(getComputedStyle(document.body).paddingBottom) || 0;
        let vh = `(100vh - ${safeBottom}px)`;
        // currentImageWrapbox/editorSizebar height is "available space minus altHeight" below, with a 6rem
        // floor via max(): altHeight (the floating prompt bar's own live height - text boxes + any pasted
        // images) can grow larger than the space actually left over, especially on a short mobile viewport.
        // Without the floor that calc goes negative (clamped to 0 by the browser) and the image/batch preview
        // area - along with its "Image"/"Batch" tabs - disappears entirely, while main-image-area's own
        // overflow:hidden simultaneously clips the prompt textboxes/Generate button out of view instead of
        // growing to fit them. The floor keeps a minimum sliver of the image area visible either way.
        if (this.bottomSectionBarPos != -1 || bottomShut) {
            let bottomBarHeight = this.bottomInfoBar.offsetHeight;
            let addedHeight = '2.8rem';
            let fixed = bottomShut ? `(${rootTop}px + ${addedHeight} + ${bottomBarHeight}px)` : `${this.bottomSectionBarPos}px`;
            this.leftSplitBar.style.height = `calc(${vh} - ${fixed})`;
            this.rightSplitBar.style.height = `calc(${vh} - ${fixed} - 5px)`;
            this.inputSidebar.style.height = `calc(${vh} - ${fixed})`;
            this.mainImageArea.style.height = `calc(${vh} - ${fixed})`;
            this.currentImageWrapbox.style.height = `calc(max(6rem, ${vh} - ${fixed} - ${altHeight}))`;
            this.editorSizebar.style.height = `calc(max(6rem, ${vh} - ${fixed} - ${altHeight}))`;
            this.currentImageBatch.style.height = `calc(${vh} - ${fixed})`;
            this.topSection.style.height = `calc(${vh} - ${fixed})`;
            this.bottomBar.style.height = `calc(${fixed} - 45px)`;
        }
        else {
            this.leftSplitBar.style.height = `calc(49vh - ${safeBottom}px)`;
            this.rightSplitBar.style.height = `calc(49vh - ${safeBottom}px)`;
            this.inputSidebar.style.height = '';
            this.mainImageArea.style.height = '';
            this.currentImageWrapbox.style.height = `calc(max(6rem, 49vh - ${altHeight} + 1rem - ${safeBottom}px))`;
            this.editorSizebar.style.height = `calc(max(6rem, 49vh - ${altHeight} - ${safeBottom}px))`;
            this.currentImageBatch.style.height = '';
            this.topSection.style.height = '';
            this.bottomBar.style.height = `calc(49vh - 30px - ${safeBottom}px)`;
        }
    }

    /** Coalesces high-frequency reapplyPositions() requests into a single pass per animation frame.
     * Prompt typing fires an 'input' event per keystroke, and iOS Safari fires a stream of visualViewport
     * 'resize' events while the on-screen keyboard animates - routing those through here collapses each burst
     * to one layout pass on the next frame instead of one synchronous full relayout per event. */
    scheduleReapply() {
        if (this.reapplyScheduled) {
            return;
        }
        this.reapplyScheduled = true;
        requestAnimationFrame(() => {
            this.reapplyScheduled = false;
            this.reapplyPositions();
        });
    }

    /** Internal initialization of the generate tab. */
    init() {
        for (let tab of this.managedTabs) {
            tab.contentElem.style.height = '100%';
            tab.contentElem.style.width = '100%';
            if (!this.managedTabContainers.includes(tab.contentElem.parentElement)) {
                this.managedTabContainers.push(tab.contentElem.parentElement);
            }
            if (this.hideTabs.includes(tab.id)) {
                tab.visible = false;
            }
            tab.update();
            tab.navElem.addEventListener('click', () => {
                browserUtil.makeVisible(tab.contentElem);
            });
        }
        // No reapplyPositions() call here: altPromptSizeHandle() below (called later in this same init())
        // triggers its own reapplyPositions(), and nothing between here and there changes layout state -
        // an immediate call here would just be a redundant full layout pass on every page load.
        this.leftSplitBar.addEventListener('mousedown', (e) => {
            if (this.isSmallWindow) {
                return;
            }
            this.leftBarDrag = true;
            e.preventDefault();
        }, true);
        this.rightSplitBar.addEventListener('mousedown', (e) => {
            if (this.isSmallWindow) {
                return;
            }
            this.rightBarDrag = true;
            e.preventDefault();
        }, true);
        this.leftSplitBar.addEventListener('touchstart', (e) => {
            if (this.isSmallWindow) {
                return;
            }
            this.leftBarDrag = true;
            e.preventDefault();
        }, true);
        this.rightSplitBar.addEventListener('touchstart', (e) => {
            if (this.isSmallWindow) {
                return;
            }
            this.rightBarDrag = true;
            e.preventDefault();
        }, true);
        this.editorSizebar.addEventListener('mousedown', (e) => {
            this.imageEditorSizeBarDrag = true;
            e.preventDefault();
        }, true);
        this.editorSizebar.addEventListener('touchstart', (e) => {
            this.imageEditorSizeBarDrag = true;
            e.preventDefault();
        }, true);
        this.bottomSplitBar.addEventListener('mousedown', (e) => {
            if (this.isSmallWindow) {
                return;
            }
            if (e.target == this.bottomSplitBarButton) {
                return;
            }
            this.bottomBarDrag = true;
            this.setBottomShut(false);
            e.preventDefault();
        }, true);
        this.bottomSplitBar.addEventListener('touchstart', (e) => {
            if (this.isSmallWindow) {
                return;
            }
            if (e.target == this.bottomSplitBarButton) {
                return;
            }
            this.bottomBarDrag = true;
            this.setBottomShut(false);
            e.preventDefault();
        }, true);
        this.bottomSplitBarButton.addEventListener('click', (e) => {
            e.preventDefault();
            this.bottomBarDrag = false;
            if (this.isSmallWindow) {
                return;
            }
            this.setBottomShut(!this.bottomShut);
            this.bottomSectionBarPos = Math.max(this.bottomSectionBarPos, 400);
            this.reapplyPositions();
        }, true);
        this.leftSplitBarButton.addEventListener('click', (e) => {
            e.preventDefault();
            this.leftBarDrag = false;
            if (this.isSmallWindow) {
                return;
            }
            this.setLeftShut(!this.leftShut);
            this.leftSectionBarPos = Math.max(this.leftSectionBarPos, 400);
            this.reapplyPositions();
            triggerChangeFor(this.altText);
            triggerChangeFor(this.altNegText);
        }, true);
        let moveEvt = (e, x, y) => {
            let offX = x;
            offX = Math.min(Math.max(offX, 100), window.innerWidth - 10);
            if (this.leftBarDrag) {
                this.leftSectionBarPos = Math.min(offX - 3, 51 * 16);
                this.setLeftShut(this.leftSectionBarPos < 290);
                this.reapplyPositions();
            }
            if (this.rightBarDrag) {
                this.rightSectionBarPos = window.innerWidth - offX;
                if (this.rightSectionBarPos < 100) {
                    this.rightSectionBarPos = 22;
                }
                this.reapplyPositions();
            }
            if (this.imageEditorSizeBarDrag) {
                let maxAreaWidth = imageEditor.inputDiv.offsetWidth + this.currentImage.offsetWidth + 10;
                let imageAreaLeft = imageEditor.inputDiv.getBoundingClientRect().left;
                let val = Math.min(Math.max(offX - imageAreaLeft + 3, 200), maxAreaWidth - 200);
                this.imageEditorBarPos = Math.min(90, Math.max(10, val / maxAreaWidth * 100));
                this.reapplyPositions();
            }
            if (this.bottomBarDrag) {
                const MID_OFF = 85;
                let refY = Math.min(Math.max(e.pageY, MID_OFF), window.innerHeight - MID_OFF);
                this.setBottomShut(refY >= window.innerHeight - MID_OFF);
                this.bottomSectionBarPos = window.innerHeight - refY + this.topSection.getBoundingClientRect().top + 3;
                this.reapplyPositions();
            }
        };
        document.addEventListener('mousemove', (e) => moveEvt(e, e.pageX, e.pageY));
        document.addEventListener('touchmove', (e) => {
            if (this.isSmallWindow && this.swipeStartX != -1) {
                let touch = e.touches.item(0);
                if (!touch) {
                    return;
                }
                let deltaX = touch.pageX - this.swipeStartX;
                let deltaY = touch.pageY - this.swipeStartY;
                if (this.mobileTopbarDragging) {
                    this.scheduleTopbarCollapse(this.mobileTopbarDragFrom - deltaY);
                    if (e.cancelable) {
                        e.preventDefault();
                    }
                    return;
                }
                if (!this.mobileDragActive && this.mobileDragPanel) {
                    let absX = Math.abs(deltaX);
                    let absY = Math.abs(deltaY);
                    if (absX > 8 || absY > 8) {
                        let wantHorizontal = this.mobileDragPanel == 'left' || this.mobileDragPanel == 'right';
                        if (wantHorizontal && absX > absY) {
                            this.mobileDragActive = true;
                            if (this.mobileDragOpening) {
                                this.hideMobileTopbar();
                            }
                            document.body.classList.add('mobile-panel-dragging');
                            if (this.mobileDragOpening) {
                                if (this.mobileDragPanel == 'left') {
                                    document.body.classList.add('mobile-panel-left-open');
                                }
                                else if (this.mobileDragPanel == 'right') {
                                    document.body.classList.add('mobile-panel-right-open');
                                }
                                else if (this.mobileDragPanel == 'bottom') {
                                    document.body.classList.add('mobile-panel-bottom-open');
                                }
                                document.body.classList.remove('mobile-panels-all-shut');
                            }
                        }
                        else if (!wantHorizontal && absY > absX) {
                            this.mobileDragActive = true;
                            if (this.mobileDragOpening) {
                                this.hideMobileTopbar();
                            }
                            document.body.classList.add('mobile-panel-dragging');
                            if (this.mobileDragOpening) {
                                document.body.classList.add('mobile-panel-bottom-open');
                                document.body.classList.remove('mobile-panels-all-shut');
                            }
                        }
                        else {
                            this.mobileDragPanel = null;
                        }
                    }
                }
                if (this.mobileDragActive) {
                    this.applyMobileDragTransform(touch.pageX, touch.pageY);
                    if (e.cancelable) {
                        e.preventDefault();
                    }
                    return;
                }
                if (this.mobileTopbarCanDrag && !this.mobileDragPanel && Math.abs(deltaY) > 8 && Math.abs(deltaY) > Math.abs(deltaX)) {
                    this.mobileTopbarDragging = true;
                    this.mobileTopbarDragFrom = this.mobileTopbarCollapsePx;
                    this.scheduleTopbarCollapse(this.mobileTopbarDragFrom - deltaY);
                    if (e.cancelable) {
                        e.preventDefault();
                    }
                    return;
                }
            }
            if (e.touches.length > 0) {
                moveEvt(e, e.touches.item(0).pageX, e.touches.item(0).pageY);
            }
        }, { passive: false });
        document.addEventListener('mouseup', (e) => {
            this.leftBarDrag = false;
            this.rightBarDrag = false;
            this.bottomBarDrag = false;
            this.imageEditorSizeBarDrag = false;
        });
        document.addEventListener('touchstart', (e) => {
            this.mobileDragActive = false;
            this.mobileDragPanel = null;
            this.mobileTopbarCanDrag = false;
            this.mobileTopbarDragging = false;
            document.body.classList.remove('mobile-panel-dragging');
            if (this.isSmallWindow && (document.body.classList.contains('modal-open') || this.isMobileSplitterTouchTarget(e.target) || (this.isMobileBottomOpen() && this.bottomBarContent.contains(e.target)))) {
                this.swipeStartX = -1;
                this.swipeStartY = -1;
                return;
            }
            // Also exclude contenteditable elements, not just INPUT/TEXTAREA/SELECT by tag - a touch-start
            // inside any editable content must never be misread as a panel-swipe gesture and hijack text
            // selection (the original bug this guarded against, on the prompt textarea).
            if (e.touches.length == 1 && !['BUTTON', 'INPUT', 'SELECT', 'TEXTAREA'].includes(e.target.tagName) && !e.target.isContentEditable && !findParentOfClass(e.target, 'model-block')) {
                this.swipeStartX = e.touches.item(0).pageX;
                this.swipeStartY = e.touches.item(0).pageY;
                this.mobileDragStartX = this.swipeStartX;
                this.mobileDragStartY = this.swipeStartY;
                if (this.isSmallWindow) {
                    let gesture = this.getMobileGestureForTouch(this.swipeStartX, this.swipeStartY, e.target);
                    if (gesture) {
                        this.mobileDragPanel = gesture.panel;
                        this.mobileDragOpening = gesture.opening;
                    }
                    let onTopChrome = !!(e.target.closest && e.target.closest('#toptablist, .t2i-area-quicktools'));
                    this.mobileTopbarCanDrag = onTopChrome || (!this.isMobileScrollableTouchTarget(e.target) && this.areAllMobilePanelsShut());
                }
            }
            else {
                this.swipeStartX = -1;
                this.swipeStartY = -1;
            }
        }, { passive: true });
        document.addEventListener('touchend', (e) => {
            this.leftBarDrag = false;
            this.rightBarDrag = false;
            this.bottomBarDrag = false;
            this.imageEditorSizeBarDrag = false;
            let touch = e.changedTouches.length == 1 ? e.changedTouches.item(0) : null;
            if (this.mobileTopbarDragging) {
                this.mobileTopbarDragging = false;
                this.mobileTopbarCanDrag = false;
                this.swipeStartX = -1;
                this.swipeStartY = -1;
                this.mobileDragActive = false;
                this.mobileDragPanel = null;
                this.reapplyPositions();
                return;
            }
            if (!touch) {
                this.swipeStartX = -1;
                this.swipeStartY = -1;
                this.mobileDragActive = false;
                this.mobileDragPanel = null;
                this.mobileTopbarCanDrag = false;
                document.body.classList.remove('mobile-panel-dragging');
                return;
            }
            if (this.isSmallWindow && this.mobileDragActive) {
                this.finishMobileDrag(touch.pageX, touch.pageY);
                this.swipeStartX = -1;
                this.swipeStartY = -1;
                this.mobileTopbarCanDrag = false;
                return;
            }
            // Horizontal swipe toggles the left/right sidebars; vertical swipe toggles the bottom tool bar
            // (eg LoRAs). Horizontal swipe was previously removed here because it doubled as a false trigger
            // while selecting/highlighting prompt text - but that was a touchstart-filter gap (TEXTAREA/
            // contenteditable weren't excluded), not a reason to drop the gesture. That filter is fixed above
            // (touchstart never sets swipeStartX/Y for a touch starting in editable content), so a touch
            // reaching here by definition didn't start on editable text, and both axes are safe to handle.
            if (this.swipeStartX != -1 && this.swipeStartY != -1 && this.isSmallWindow) {
                let deltaX = touch.pageX - this.swipeStartX;
                let deltaY = touch.pageY - this.swipeStartY;
                let allShut = this.areAllMobilePanelsShut();
                if (Math.abs(deltaX) > Math.abs(deltaY)) {
                    if (Math.abs(deltaX) > this.minSwipeDelta) {
                        if (!this.leftShut && deltaX < 0) {
                            this.closeMobilePanel('left');
                        }
                        else if (this.rightSectionBarPos > 0 && deltaX > 0) {
                            this.closeMobilePanel('right');
                        }
                        else if (this.swipeStartX < window.innerWidth / 6 && deltaX > 0 && allShut) {
                            this.openMobilePanel('left');
                        }
                        else if (this.swipeStartX > window.innerWidth * 5 / 6 && deltaX < 0 && allShut) {
                            this.openMobilePanel('right');
                        }
                    }
                }
                else {
                    if (Math.abs(deltaY) > this.minSwipeDelta) {
                        if (!this.bottomShut && deltaY > 0) {
                            this.closeMobilePanel('bottom');
                        }
                        // getViewportHeight() already excludes body's bottom padding (the installed-PWA
                        // safe-area inset), so this "swipe up from the bottom edge" trigger zone stays
                        // anchored to real grabbable content rather than counting dead space below it.
                        else if (this.swipeStartY > this.getViewportHeight() * 5 / 6 && deltaY < 0 && allShut) {
                            this.openMobilePanel('bottom');
                        }
                    }
                }
            }
            this.swipeStartX = -1;
            this.swipeStartY = -1;
            this.mobileDragActive = false;
            this.mobileDragPanel = null;
            this.mobileTopbarCanDrag = false;
            document.body.classList.remove('mobile-panel-dragging');
            this.clearMobileDragTransforms();
        });
        for (let tab of getRequiredElementById('bottombartabcollection').getElementsByTagName('a')) {
            tab.addEventListener('click', (e) => {
                if (swarmHasLoaded) {
                    if (this.isSmallWindow) {
                        this.openMobilePanel('bottom');
                    }
                    else {
                        this.setBottomShut(false);
                        this.reapplyPositions();
                    }
                }
            });
        }
        this.altText.addEventListener('keydown', (e) => {
            if (e.key == 'Enter' && !e.shiftKey && internalSiteJsGetUserSetting('ui.generate.enterkeygenerates', true)) {
                this.altText.dispatchEvent(new Event('change'));
                getRequiredElementById('alt_generate_button').click();
                e.preventDefault();
                e.stopPropagation();
                return false;
            }
        });
        this.altNegText.addEventListener('keydown', (e) => {
            if (e.key == 'Enter' && !e.shiftKey && internalSiteJsGetUserSetting('ui.generate.enterkeygenerates', true)) {
                this.altNegText.dispatchEvent(new Event('change'));
                getRequiredElementById('alt_generate_button').click();
                e.preventDefault();
                e.stopPropagation();
                return false;
            }
        });
        this.altText.addEventListener('input', (e) => {
            let inputPrompt = document.getElementById('input_prompt');
            if (inputPrompt) {
                inputPrompt.value = this.altText.value;
            }
            setCookie(`lastparam_input_prompt`, this.altText.value, getParamMemoryDays());
            textPromptDoCount(this.altText, getRequiredElementById('alt_text_tokencount'));
            monitorPromptChangeForEmbed(this.altText.value, 'positive');
            setGroupAdvancedOverride('regionalprompting', this.altText.value.includes('<segment:') || this.altText.value.includes('<region:'));
        });
        this.altText.addEventListener('input', () => {
            setCookie(`lastparam_input_prompt`, this.altText.value, getParamMemoryDays());
            this.scheduleReapply();
        });
        this.altNegText.addEventListener('input', (e) => {
            let inputNegPrompt = document.getElementById('input_negativeprompt');
            if (inputNegPrompt) {
                inputNegPrompt.value = this.altNegText.value;
            }
            setCookie(`lastparam_input_negativeprompt`, this.altNegText.value, getParamMemoryDays());
            let negTokCount = getRequiredElementById('alt_negtext_tokencount');
            if (this.altNegText.value == '') {
                negTokCount.style.display = 'none';
            }
            else {
                negTokCount.style.display = '';
            }
            textPromptDoCount(this.altNegText, negTokCount, ', Neg: ');
            monitorPromptChangeForEmbed(this.altNegText.value, 'negative');
        });
        this.altNegText.addEventListener('input', () => {
            setCookie(`lastparam_input_negativeprompt`, this.altNegText.value, getParamMemoryDays());
            this.scheduleReapply();
        });
        this.altPromptSizeHandle();
        new ResizeObserver(this.altPromptSizeHandle.bind(this)).observe(this.altText);
        new ResizeObserver(this.altPromptSizeHandle.bind(this)).observe(this.altNegText);
        textPromptAddKeydownHandler(this.altText);
        textPromptAddKeydownHandler(this.altNegText);
        addEventListener("resize", this.scheduleReapply.bind(this));
        if (window.visualViewport) {
            // Routed through scheduleReapply, not reapplyPositions directly, for the same reason as the window
            // resize listener above: iOS fires a stream of visualViewport resize/scroll events while the
            // on-screen keyboard animates, and coalescing them to one rAF-scheduled layout pass avoids a
            // synchronous full relayout per event.
            let vvHandler = () => {
                if (this.isSmallWindow && this.mobilePromptFocused) {
                    this.scheduleReapply();
                }
            };
            window.visualViewport.addEventListener('resize', vvHandler);
            window.visualViewport.addEventListener('scroll', vvHandler);
        }
        let promptFocusHandler = () => {
            this.mobilePromptFocused = true;
            if (this.isSmallWindow) {
                this.scheduleReapply();
            }
        };
        let promptBlurHandler = () => {
            setTimeout(() => {
                let active = document.activeElement;
                this.mobilePromptFocused = active == this.altText || active == this.altNegText;
                if (this.isSmallWindow) {
                    this.scheduleReapply();
                }
            }, 50);
        };
        this.altText.addEventListener('focus', promptFocusHandler);
        this.altNegText.addEventListener('focus', promptFocusHandler);
        this.altText.addEventListener('blur', promptBlurHandler);
        this.altNegText.addEventListener('blur', promptBlurHandler);
        textPromptAddKeydownHandler(getRequiredElementById('edit_wildcard_contents'));
        this.initMobileOverlayUi();
        this.reapplyPositions();
        this.buildConfigArea();
    }

    saveHiddenTabs() {
        localStorage.setItem('layout_hidetabs', this.managedTabs.filter(t => !t.visible).map(t => t.id).join(','));
    }

    updateConfigFor(id) {
        let tab = this.managedTabs.find(t => t.id == id);
        if (tab) {
            tab.visible = getRequiredElementById(`tabconfig_${id}_visible`).checked;
            tab.targetGroupId = getRequiredElementById(`tabconfig_${id}_group`).value;
            let priority = getRequiredElementById(`tabconfig_${id}_priority`).valueAsNumber;
            if (Number.isFinite(priority)) {
                tab.priority = priority;
            }
            tab.update();
            this.buildConfigArea();
        }
    }

    startRowDrag(e, tab) {
        if (e.button != 0 || !e.isPrimary) {
            return;
        }
        e.preventDefault();
        e.stopPropagation();
        let area = this.layoutConfigArea;
        let row = getRequiredElementById(`tabconfig_${tab.id}_row`);
        let originalGroup = row.parentElement;
        let originalNext = row.nextElementSibling;
        let pointerId = e.pointerId;
        row.classList.add('gen-tab-layout-dragging');
        area.classList.add('gen-tab-layout-config-dragging');
        area.setPointerCapture(pointerId);
        let move = (e) => {
            if (e.pointerId != pointerId) {
                return;
            }
            let target = document.elementFromPoint(e.clientX, e.clientY);
            let group = target?.closest('.gen-tab-layout-group');
            if (!group || !area.contains(group)) {
                return;
            }
            let targetRow = target.closest('tr');
            if (targetRow == row) {
                return;
            }
            if (targetRow && targetRow.dataset.tabId) {
                let bounds = targetRow.getBoundingClientRect();
                group.insertBefore(row, e.clientY < bounds.top + bounds.height / 2 ? targetRow : targetRow.nextElementSibling);
            }
            else {
                group.insertBefore(row, group.querySelector('[data-tab-id]'));
            }
        };
        let finish = (e) => {
            if (e.pointerId != pointerId) {
                return;
            }
            if (e.type == 'pointerup') {
                move(e);
            }
            area.removeEventListener('pointermove', move);
            area.removeEventListener('pointerup', finish);
            area.removeEventListener('pointercancel', finish);
            area.removeEventListener('lostpointercapture', finish);
            row.classList.remove('gen-tab-layout-dragging');
            area.classList.remove('gen-tab-layout-config-dragging');
            if (area.hasPointerCapture(pointerId)) {
                area.releasePointerCapture(pointerId);
            }
            let group = document.elementFromPoint(e.clientX, e.clientY)?.closest('.gen-tab-layout-group');
            if (e.type == 'pointerup' && group && area.contains(group) && (row.parentElement != originalGroup || row.nextElementSibling != originalNext)) {
                tab.targetGroupId = row.parentElement.dataset.groupId;
                let rows = [...row.parentElement.querySelectorAll('[data-tab-id]')];
                for (let i = 0; i < rows.length; i++) {
                    let orderedTab = this.managedTabs.find(t => t.id == rows[i].dataset.tabId);
                    orderedTab.priority = i;
                    orderedTab.update();
                }
            }
            this.buildConfigArea();
            this.reapplyPositions();
        };
        area.addEventListener('pointermove', move);
        area.addEventListener('pointerup', finish);
        area.addEventListener('pointercancel', finish);
        area.addEventListener('lostpointercapture', finish);
    }

    /** Builds layout controls grouped in the same order as the Generate tab navigation. */
    buildConfigArea() {
        let html = '<table class="simple-table gen-tab-layout-table"><thead><tr><th class="gen-tab-layout-drag-cell"></th><th>Tab</th><th>Group</th><th>Visible</th><th>Priority</th></tr></thead>';
        let selectOptions = [...this.tabCollections].map(e => `<option value="${e.id}">${escapeHtml(e.dataset.title)}</option>`).join('\n');
        for (let collection of this.tabCollections) {
            let tabs = [...collection.querySelectorAll('.nav-link')].map(e => this.managedTabs.find(t => t.navElem == e));
            html += `<tbody class="gen-tab-layout-group" data-group-id="${collection.id}"><tr class="gen-tab-layout-group-title"><th colspan="5">${escapeHtml(collection.dataset.title)}</th></tr>`;
            for (let tab of tabs.sort((a, b) => a.priority - b.priority)) {
                collection.appendChild(tab.navElem.parentElement);
                html += `<tr id="tabconfig_${tab.id}_row" data-tab-id="${tab.id}">
                        <td class="gen-tab-layout-drag-cell"><button type="button" class="basic-button gen-tab-layout-drag-handle" id="tabconfig_${tab.id}_drag" title="Drag to reorder or move between groups" aria-label="Move ${escapeHtmlNoBr(tab.title)}">&#9776;</button></td>
                        <td><b>${escapeHtml(tab.title)}</b></td>
                        <td><select id="tabconfig_${tab.id}_group">${selectOptions}</select></td>
                        <td><input type="checkbox" id="tabconfig_${tab.id}_visible" ${tab.visible ? 'checked' : ''}></td>
                        <td><input class="auto-number-small" type="number" id="tabconfig_${tab.id}_priority" value="${tab.priority}"></td>
                    </tr>`;
            }
            html += '</tbody>';
        }
        html += '</table>';
        this.layoutConfigArea.innerHTML = html;
        for (let tab of this.managedTabs) {
            getRequiredElementById(`tabconfig_${tab.id}_group`).value = tab.targetGroupId;
            getRequiredElementById(`tabconfig_${tab.id}_visible`).addEventListener('change', () => this.updateConfigFor(tab.id));
            getRequiredElementById(`tabconfig_${tab.id}_group`).addEventListener('change', () => this.updateConfigFor(tab.id));
            getRequiredElementById(`tabconfig_${tab.id}_priority`).addEventListener('change', () => this.updateConfigFor(tab.id));
            getRequiredElementById(`tabconfig_${tab.id}_drag`).addEventListener('pointerdown', (e) => this.startRowDrag(e, tab));
        }
        this.saveHiddenTabs();
    }

    resetSubTabs() {
        if (confirm('Are you sure you want to reset the layout of the subtabs?\nThis will make all sub-tabs visible, and put them in their default locations.')) {
            for (let tab of this.managedTabs) {
                tab.targetGroupId = tab.defaultGroup.id;
                tab.visible = true;
                tab.priority = 0;
                tab.update();
                tab.defaultGroup.appendChild(tab.navElem.parentElement);
            }
            this.reapplyPositions();
            this.buildConfigArea();
        }
    }

    onMobileDesktopLayoutChange() {
        this.mobileDesktopLayout = getRequiredElementById('mobile_desktop_layout_selector').value;
        localStorage.setItem('layout_mobileDesktop', this.mobileDesktopLayout);
        if (this.mobileDesktopLayout == 'mobile' || (this.mobileDesktopLayout == 'auto' && window.innerWidth < 768)) {
            this.setLeftShut(true);
            this.setBottomShut(true);
            this.rightSectionBarPos = 0;
            this.leftSectionBarPos = 0;
        }
        this.clearMobileInlineStyles();
        this.reapplyPositions();
    }
}

/** Central handler for generate main tab layout logic. */
let genTabLayout = new GenTabLayout();
