(function googleClientDraft(config) {
  'use strict';
  if (!config || typeof config !== 'object') return null;
  if (typeof window === 'undefined' || typeof document === 'undefined' || typeof location === 'undefined') {
    return null;
  }
  if (window !== window.top) return null;
  if (location.origin !== 'https://console.cloud.google.com') return null;

  const redirectUri = typeof config.redirectUri === 'string' ? config.redirectUri.trim() : '';
  if (!redirectUri) return null;
  try {
    const parsedRedirect = new URL(redirectUri);
    if (
      parsedRedirect.protocol !== 'https:' ||
      !parsedRedirect.pathname.endsWith('/api/oauth/google/callback') ||
      parsedRedirect.search ||
      parsedRedirect.hash ||
      /(?:^|\.)onorca\.dev$/i.test(parsedRedirect.hostname)
    ) {
      return null;
    }
  } catch {
    return null;
  }

  const attempt =
    typeof config.attempt === 'string' && config.attempt.trim() ? config.attempt.trim() : 'default';
  const expectedProject = typeof config.project === 'string' ? config.project.trim() : '';
  const deadline =
    typeof config.deadline === 'number' && Number.isFinite(config.deadline)
      ? config.deadline
      : Date.now() + 30 * 60 * 1000;
  const pollMs =
    typeof config.pollMs === 'number' && Number.isFinite(config.pollMs) && config.pollMs >= 20
      ? Math.min(config.pollMs, 2000)
      : 250;

  const attemptKey = 'pibot:google-client-draft:' + attempt;

  const APP_TYPE_LABEL_RE = /application type|应用(?:程序)?类型|應用程式類型/i;
  const WEB_APP_RE = /web application|web\s*应用(?:程序)?|網頁應用程式/i;
  const WEB_APP_EXACT_RE = /^(?:web application|web\s*应用(?:程序)?|網頁應用程式)$/i;
  const AI_AGENT_RE =
    /use this client for an ai-powered agent|for an ai[\s-]*powered agent|将此客户端用于\s*ai|使用此客户端作为\s*ai|用於\s*ai\s*驅動/i;
  const NAME_LABEL_RE = /(?:^|\b)name(?:\b|$)|名称|名稱/i;
  const NON_NAME_LABEL_RE = /uri|url|origin|redirect|重定向|重新導向|来源|來源|project|项目|專案/i;
  const DEFAULT_CLIENT_NAME_RE = /^(?:web\s*client\s*\d+|web\s*客户端\s*\d+|網頁用戶端\s*\d+)$/i;
  const REDIRECT_SECTION_RE =
    /authorized redirect uris?|已获授权的重定向\s*uri|已授權的重新導向\s*uri/i;
  const JS_ORIGIN_SECTION_RE =
    /authorized javascript origins?|已获授权的\s*javascript\s*来源|已授權的\s*javascript\s*來源/i;
  const ADD_URI_RE = /add\s*uri|添加\s*uri|新增\s*uri/i;
  const CREATE_BTN_RE = /^(?:create|创建|建立)$/i;
  const CREATED_DIALOG_RE =
    /oauth client created|已创建\s*oauth\s*客户端|oauth\s*客户端已创建|已建立\s*oauth\s*用戶端/i;
  const DOWNLOAD_JSON_RE = /download\s*json|下载\s*json|下載\s*json/i;

  const FORM_CONTROL_SELECTOR =
    'input, textarea, select, [role="combobox"], [role="listbox"], [role="option"], [role="checkbox"], mat-select, mat-option, mat-checkbox, mwc-checkbox, cfc-select, label';
  const CLIENT_NAME_VALUE = 'PiBot Center';

  let stopped = false;
  let draftingPaused = false;
  let downloadedInMemory = false;
  let scrolledCreate = false;
  let lastComboOpenAt = 0;
  let lastAddUriClickAt = 0;
  let addUriClicks = 0;
  let lastCheckboxClickAt = 0;
  let pollTimer = null;
  let routeHooksInstalled = false;
  let origPushState = null;
  let origReplaceState = null;

  if (typeof window.__pibotGoogleClientDraftStop === 'function') {
    try {
      window.__pibotGoogleClientDraftStop();
    } catch {
      // ignore cleanup from previous instance
    }
  }

  function norm(value) {
    return String(value || '')
      .replace(/\s+/g, ' ')
      .trim()
      .toLowerCase();
  }

  function hasDownloaded() {
    if (downloadedInMemory) return true;
    try {
      return typeof sessionStorage !== 'undefined' && sessionStorage.getItem(attemptKey) === 'downloaded';
    } catch {
      return downloadedInMemory;
    }
  }

  function markDownloaded() {
    downloadedInMemory = true;
    try {
      if (typeof sessionStorage !== 'undefined') {
        sessionStorage.setItem(attemptKey, 'downloaded');
      }
    } catch {
      // ignore storage errors
    }
  }

  function isClientsPath() {
    const pathname = String(location.pathname || '');
    return pathname === '/auth/clients' || pathname.startsWith('/auth/clients/');
  }

  function isClientCreatePath() {
    const pathname = String(location.pathname || '');
    return pathname === '/auth/clients/create' || pathname.startsWith('/auth/clients/create/');
  }

  function matchesProject() {
    if (!expectedProject) return true;
    try {
      const params = new URLSearchParams(location.search || '');
      const current = (params.get('project') || '').trim();
      return !current || current === expectedProject;
    } catch {
      return true;
    }
  }

  function isVisible(el) {
    if (!el || el.nodeType !== 1) return false;
    if (el.hidden || (typeof el.getAttribute === 'function' && el.getAttribute('aria-hidden') === 'true')) {
      return false;
    }
    if (typeof el.closest === 'function' && el.closest('[hidden], [aria-hidden="true"]')) {
      return false;
    }
    if (typeof window.getComputedStyle === 'function') {
      const style = window.getComputedStyle(el);
      if (style && (style.display === 'none' || style.visibility === 'hidden')) {
        return false;
      }
    }
    if (typeof el.getClientRects === 'function') {
      const rects = el.getClientRects();
      if (rects && rects.length === 0) return false;
    }
    return true;
  }

  function isDisabled(el) {
    if (!el) return true;
    if (el.disabled === true) return true;
    if (typeof el.getAttribute === 'function' && el.getAttribute('aria-disabled') === 'true') {
      return true;
    }
    if (typeof el.hasAttribute === 'function' && el.hasAttribute('disabled')) {
      return true;
    }
    return false;
  }

  function labelTextOf(el) {
    if (!el) return '';
    const parts = [];
    if (typeof el.getAttribute === 'function') {
      const ariaLabel = el.getAttribute('aria-label');
      if (ariaLabel) parts.push(ariaLabel);
      const labelledBy = el.getAttribute('aria-labelledby');
      if (labelledBy && typeof document.getElementById === 'function') {
        for (const id of labelledBy.split(/\s+/)) {
          const ref = id && document.getElementById(id);
          if (ref && ref.textContent) parts.push(ref.textContent);
        }
      }
      const placeholder = el.getAttribute('placeholder');
      if (placeholder) parts.push(placeholder);
      const title = el.getAttribute('title');
      if (title) parts.push(title);
    }
    if (el.id && typeof document.querySelectorAll === 'function') {
      const labels = document.querySelectorAll('label[for]');
      for (const label of labels) {
        if (label.getAttribute('for') === el.id && label.textContent) {
          parts.push(label.textContent);
        }
      }
    }
    if (typeof el.closest === 'function') {
      const wrappingLabel = el.closest('label');
      if (wrappingLabel && wrappingLabel.textContent) parts.push(wrappingLabel.textContent);
      const formField = el.closest('mat-form-field, cfc-form-field, .mat-mdc-form-field, .cfc-form-field');
      if (formField && typeof formField.querySelector === 'function') {
        const fieldLabel = formField.querySelector('label, mat-label, .mat-mdc-floating-label');
        if (fieldLabel && fieldLabel.textContent) parts.push(fieldLabel.textContent);
      }
    }
    if (el.textContent) parts.push(el.textContent);
    return norm(parts.join(' '));
  }

  function labelCandidatesOf(el) {
    if (!el) return [];
    const candidates = [];
    if (el.textContent) {
      const text = norm(el.textContent);
      if (text) candidates.push(text);
    }
    if (typeof el.getAttribute === 'function') {
      const ariaLabel = norm(el.getAttribute('aria-label'));
      if (ariaLabel) candidates.push(ariaLabel);
      const title = norm(el.getAttribute('title'));
      if (title) candidates.push(title);
    }
    return candidates;
  }

  function matchesButtonLabel(el, regex) {
    const candidates = labelCandidatesOf(el);
    for (const candidate of candidates) {
      if (regex.test(candidate)) return true;
    }
    return false;
  }

  function dispatchInputEvents(el) {
    if (!el || typeof el.dispatchEvent !== 'function') return;
    const EventCtor = typeof Event !== 'undefined' ? Event : null;
    if (!EventCtor) return;
    el.dispatchEvent(new EventCtor('input', { bubbles: true }));
    el.dispatchEvent(new EventCtor('change', { bubbles: true }));
  }

  function setInputValue(input, nextValue) {
    if (!input) return false;
    if (String(input.value || '') === nextValue) return false;
    if (typeof input.focus === 'function') input.focus();
    const proto = typeof HTMLInputElement !== 'undefined' ? HTMLInputElement.prototype : null;
    const desc = proto ? Object.getOwnPropertyDescriptor(proto, 'value') : null;
    if (desc && typeof desc.set === 'function') {
      try {
        desc.set.call(input, nextValue);
      } catch {
        input.value = nextValue;
      }
    } else {
      input.value = nextValue;
    }
    dispatchInputEvents(input);
    return true;
  }

  function findCreatedDialog() {
    const candidates = document.querySelectorAll(
      '[role="dialog"], dialog[open], mat-dialog-container, .cdk-overlay-pane',
    );
    for (const el of candidates) {
      if (!isVisible(el)) continue;
      if (CREATED_DIALOG_RE.test(norm(el.textContent || ''))) {
        return el;
      }
    }
    return null;
  }

  function findDownloadButton(dialog) {
    if (!dialog || typeof dialog.querySelectorAll !== 'function') return null;
    const buttons = dialog.querySelectorAll('button, a, [role="button"]');
    for (const btn of buttons) {
      if (!isVisible(btn) || isDisabled(btn)) continue;
      if (matchesButtonLabel(btn, DOWNLOAD_JSON_RE)) {
        return btn;
      }
    }
    return null;
  }

  function isInsideCreateButton(el) {
    if (!el || typeof el.closest !== 'function') return false;
    const btn = el.closest('button, [role="button"]');
    if (!btn) return false;
    return matchesButtonLabel(btn, CREATE_BTN_RE);
  }

  function isInsideDownloadButton(el) {
    if (!el || typeof el.closest !== 'function') return false;
    const dialog = el.closest('[role="dialog"], dialog[open], mat-dialog-container, .cdk-overlay-pane');
    if (!dialog || !CREATED_DIALOG_RE.test(norm(dialog.textContent || ''))) return false;
    const btn = el.closest('button, a, [role="button"]');
    if (!btn) return false;
    return matchesButtonLabel(btn, DOWNLOAD_JSON_RE);
  }

  function onUserInteraction(event) {
    if (stopped || !event || event.isTrusted !== true) return;
    if (!isClientsPath()) return;
    const rawTarget = event.target;
    const el =
      rawTarget && rawTarget.nodeType === 1
        ? rawTarget
        : rawTarget && rawTarget.parentElement
          ? rawTarget.parentElement
          : null;
    if (!el) return;
    // Never let clicking Create (or interacting with the created dialog) kill Phase 2.
    if (isInsideCreateButton(el)) return;
    if (isInsideDownloadButton(el)) {
      markDownloaded();
      cleanup();
      return;
    }
    if (typeof el.closest === 'function' && el.closest(FORM_CONTROL_SELECTOR)) {
      draftingPaused = true;
    }
  }

  function ensureWebApplication() {
    // 1. Native <select>
    const selects = document.querySelectorAll('select');
    for (const sel of selects) {
      if (!isVisible(sel) || isDisabled(sel)) continue;
      const options = sel.options ? Array.from(sel.options) : Array.from(sel.querySelectorAll('option'));
      const webOpt = options.find((opt) => WEB_APP_RE.test(norm(opt.textContent || opt.label || opt.value)));
      if (!webOpt && !APP_TYPE_LABEL_RE.test(labelTextOf(sel))) continue;
      if (!webOpt) continue;
      const selectedOpt =
        options.find((opt) => opt.value === sel.value) ||
        options.find((opt) => opt.selected);
      if (selectedOpt && WEB_APP_RE.test(norm(selectedOpt.textContent || selectedOpt.label || selectedOpt.value))) {
        return true;
      }
      for (const opt of options) {
        opt.selected = opt === webOpt;
      }
      sel.value = webOpt.value;
      dispatchInputEvents(sel);
      return true;
    }

    // 2. If a custom listbox option for Web application is currently open, click it.
    const openOptions = document.querySelectorAll('[role="option"], mat-option');
    for (const opt of openOptions) {
      if (!isVisible(opt) || isDisabled(opt)) continue;
      if (matchesButtonLabel(opt, WEB_APP_EXACT_RE) || matchesButtonLabel(opt, WEB_APP_RE)) {
        opt.click();
        return true;
      }
    }

    // 3. Find Application type combobox / mat-select / cfc-select
    const combos = document.querySelectorAll(
      '[role="combobox"], mat-select, cfc-select, button[aria-haspopup="listbox"], [aria-haspopup="listbox"]',
    );
    let targetCombo = null;
    for (const combo of combos) {
      if (!isVisible(combo) || isDisabled(combo)) continue;
      const label = labelTextOf(combo);
      if (WEB_APP_RE.test(norm(combo.textContent || '')) || WEB_APP_RE.test(label)) {
        return true;
      }
      if (APP_TYPE_LABEL_RE.test(label)) {
        targetCombo = combo;
        break;
      }
    }
    if (!targetCombo) {
      // Application type selector may not be mounted yet or form is already on Web application fields.
      return Boolean(findAiAgentCheckboxTarget() || findRedirectSection());
    }
    const now = Date.now();
    if (now - lastComboOpenAt >= 400) {
      lastComboOpenAt = now;
      targetCombo.click();
      // Check immediately in case options opened synchronously.
      const syncOptions = document.querySelectorAll('[role="option"], mat-option');
      for (const opt of syncOptions) {
        if (!isVisible(opt) || isDisabled(opt)) continue;
        if (matchesButtonLabel(opt, WEB_APP_EXACT_RE) || matchesButtonLabel(opt, WEB_APP_RE)) {
          opt.click();
          return true;
        }
      }
    }
    return false;
  }

  function isCheckboxUnchecked(control, wrapper) {
    if (control && control.tagName && control.tagName.toLowerCase() === 'input' && control.type === 'checkbox') {
      if (control.checked === true) return false;
      if (typeof control.getAttribute === 'function' && control.getAttribute('aria-checked') === 'true') {
        return false;
      }
      return control.checked === false;
    }
    const ariaControl =
      control && typeof control.getAttribute === 'function' ? control.getAttribute('aria-checked') : null;
    const ariaWrapper =
      wrapper && typeof wrapper.getAttribute === 'function' ? wrapper.getAttribute('aria-checked') : null;
    const aria = ariaControl || ariaWrapper;
    if (aria === 'true') return false;
    if (aria === 'false') return true;
    if (control && typeof control.checked === 'boolean') return control.checked === false;
    if (wrapper && typeof wrapper.checked === 'boolean') return wrapper.checked === false;
    return false;
  }

  function findAiAgentCheckboxTarget() {
    const controls = document.querySelectorAll(
      'input[type="checkbox"], [role="checkbox"], mat-checkbox, mwc-checkbox',
    );
    for (const el of controls) {
      const tag = el.tagName ? el.tagName.toLowerCase() : '';
      const wrapper =
        typeof el.closest === 'function'
          ? el.closest('mat-checkbox, mwc-checkbox, .mdc-form-field, .mat-checkbox-layout, label')
          : null;
      const visible = isVisible(el) || (wrapper ? isVisible(wrapper) : false);
      if (!visible) continue;
      const innerInput =
        (tag === 'mat-checkbox' || tag === 'mwc-checkbox') && typeof el.querySelector === 'function'
          ? el.querySelector('input[type="checkbox"], [role="checkbox"]')
          : null;
      const stateControl = innerInput || el;
      if (isDisabled(stateControl) || (wrapper && isDisabled(wrapper))) continue;
      const descriptorParts = [labelTextOf(el)];
      if (wrapper && wrapper.textContent) descriptorParts.push(wrapper.textContent);
      if (innerInput) descriptorParts.push(labelTextOf(innerInput));
      if (AI_AGENT_RE.test(norm(descriptorParts.join(' ')))) {
        const clickTarget = isVisible(stateControl) ? stateControl : wrapper || el;
        return { control: stateControl, wrapper: wrapper || el, clickTarget };
      }
    }

    const labels = document.querySelectorAll('label');
    for (const label of labels) {
      if (!isVisible(label)) continue;
      if (!AI_AGENT_RE.test(norm(label.textContent || ''))) continue;
      const forId = typeof label.getAttribute === 'function' ? label.getAttribute('for') : null;
      let control =
        forId && typeof document.getElementById === 'function' ? document.getElementById(forId) : null;
      if (!control && typeof label.querySelector === 'function') {
        control = label.querySelector('input[type="checkbox"], [role="checkbox"], mat-checkbox, mwc-checkbox');
      }
      if (!control && label.parentElement && typeof label.parentElement.querySelector === 'function') {
        control = label.parentElement.querySelector(
          'input[type="checkbox"], [role="checkbox"], mat-checkbox, mwc-checkbox',
        );
      }
      if (!control || isDisabled(control)) continue;
      return { control, wrapper: label, clickTarget: isVisible(control) ? control : label };
    }
    return null;
  }

  function ensureAiAgentChecked() {
    const found = findAiAgentCheckboxTarget();
    if (!found) return;
    if (!isCheckboxUnchecked(found.control, found.wrapper)) return;
    const now = Date.now();
    if (now - lastCheckboxClickAt < 300) return;
    lastCheckboxClickAt = now;
    found.clickTarget.click();
  }

  function containsHeadingMatching(container, regex) {
    if (!container || typeof container.querySelectorAll !== 'function') return false;
    const nodes = container.querySelectorAll('h1, h2, h3, h4, h5, h6, legend, label, div, span, p');
    for (const node of nodes) {
      if (!isVisible(node)) continue;
      const text = norm(node.textContent || '');
      if (text.length > 0 && text.length <= 160 && regex.test(text)) {
        return true;
      }
    }
    return false;
  }

  function isInsideJsOrigins(el) {
    let cur = el;
    while (cur && cur.nodeType === 1) {
      if (
        containsHeadingMatching(cur, JS_ORIGIN_SECTION_RE) &&
        !containsHeadingMatching(cur, REDIRECT_SECTION_RE)
      ) {
        return true;
      }
      cur = cur.parentElement;
    }
    return false;
  }

  function findRedirectSection() {
    const headings = document.querySelectorAll('h1, h2, h3, h4, h5, h6, legend, label, div, span, p');
    const matched = [];
    for (const node of headings) {
      if (!isVisible(node)) continue;
      const text = norm(node.textContent || '');
      if (!text || text.length > 140) continue;
      if (REDIRECT_SECTION_RE.test(text) && !JS_ORIGIN_SECTION_RE.test(text)) {
        matched.push(node);
      }
    }
    // Prefer the deepest heading node first so we walk up to the tightest section container.
    matched.reverse();
    for (const heading of matched) {
      let cur = heading.parentElement;
      let depth = 0;
      while (cur && cur.nodeType === 1 && depth < 8) {
        if (containsHeadingMatching(cur, JS_ORIGIN_SECTION_RE)) break;
        const hasInput = Boolean(
          cur.querySelector && cur.querySelector('input[type="url"], input[type="text"], input:not([type])'),
        );
        const hasAddBtn = Array.from(cur.querySelectorAll('button, [role="button"]')).some(
          (btn) => isVisible(btn) && matchesButtonLabel(btn, ADD_URI_RE),
        );
        if (hasInput || hasAddBtn) {
          return cur;
        }
        cur = cur.parentElement;
        depth += 1;
      }
    }
    return null;
  }

  function ensureClientName() {
    const redirectSection = findRedirectSection();
    const inputs = document.querySelectorAll('input:not([type]), input[type="text"]');
    for (const input of inputs) {
      if (!isVisible(input) || isDisabled(input)) continue;
      if (redirectSection && typeof redirectSection.contains === 'function' && redirectSection.contains(input)) {
        continue;
      }
      if (isInsideJsOrigins(input)) continue;
      const label = labelTextOf(input);
      if (!NAME_LABEL_RE.test(label) || NON_NAME_LABEL_RE.test(label)) continue;
      const current = String(input.value || '').trim();
      if (current === '' || DEFAULT_CLIENT_NAME_RE.test(current)) {
        setInputValue(input, CLIENT_NAME_VALUE);
      }
      return;
    }
  }

  function ensureRedirectUri() {
    const section = findRedirectSection();
    if (section) {
      const inputs = Array.from(
        section.querySelectorAll('input[type="url"], input[type="text"], input:not([type])'),
      ).filter((inp) => isVisible(inp) && !isDisabled(inp));
      if (inputs.some((inp) => String(inp.value || '').trim() === redirectUri)) {
        return;
      }
      const empty = inputs.find((inp) => String(inp.value || '').trim() === '');
      if (empty) {
        setInputValue(empty, redirectUri);
        return;
      }
      const buttons = section.querySelectorAll('button, [role="button"]');
      for (const btn of buttons) {
        if (!isVisible(btn) || isDisabled(btn)) continue;
        if (!matchesButtonLabel(btn, ADD_URI_RE)) continue;
        const now = Date.now();
        if (addUriClicks < 3 && now - lastAddUriClickAt >= 400) {
          lastAddUriClickAt = now;
          addUriClicks += 1;
          btn.click();
          // Fill synchronously if the new input mounted immediately.
          const afterInputs = Array.from(
            section.querySelectorAll('input[type="url"], input[type="text"], input:not([type])'),
          ).filter((inp) => isVisible(inp) && !isDisabled(inp));
          const freshEmpty = afterInputs.find((inp) => String(inp.value || '').trim() === '');
          if (freshEmpty) {
            setInputValue(freshEmpty, redirectUri);
          }
        }
        return;
      }
      return;
    }

    // Fallback: flat input labeled specifically as redirect URI (never JS origins)
    const fallbackInputs = document.querySelectorAll('input[type="url"], input[type="text"], input:not([type])');
    for (const inp of fallbackInputs) {
      if (!isVisible(inp) || isDisabled(inp) || isInsideJsOrigins(inp)) continue;
      const label = labelTextOf(inp);
      if (/redirect\s*uri|重定向\s*uri|重新導向\s*uri/i.test(label) && !JS_ORIGIN_SECTION_RE.test(label)) {
        const cur = String(inp.value || '').trim();
        if (cur === '' || cur === redirectUri) {
          setInputValue(inp, redirectUri);
        }
        return;
      }
    }
  }

  function scrollCreateIntoView() {
    if (scrolledCreate) return;
    const buttons = document.querySelectorAll('button, [role="button"]');
    for (const btn of buttons) {
      if (!isVisible(btn)) continue;
      if (
        typeof btn.closest === 'function' &&
        btn.closest('[role="dialog"], dialog[open], mat-dialog-container')
      ) {
        continue;
      }
      if (matchesButtonLabel(btn, CREATE_BTN_RE)) {
        scrolledCreate = true;
        if (typeof btn.scrollIntoView === 'function') {
          btn.scrollIntoView({ block: 'nearest' });
        }
        // NEVER click Create; the user reviews and clicks Create manually.
        return;
      }
    }
  }

  function runPhase2() {
    const dialog = findCreatedDialog();
    if (!dialog) return false;
    if (hasDownloaded()) {
      cleanup();
      return true;
    }
    const downloadBtn = findDownloadButton(dialog);
    if (downloadBtn) {
      markDownloaded();
      downloadBtn.click();
      cleanup();
    }
    return true;
  }

  function runPhase1() {
    if (draftingPaused || !isClientCreatePath()) return;
    if (!ensureWebApplication()) return;
    ensureAiAgentChecked();
    ensureClientName();
    ensureRedirectUri();
    scrollCreateIntoView();
  }

  function tick() {
    if (stopped) return;
    if (Date.now() > deadline) {
      cleanup();
      return;
    }
    if (!isClientsPath()) return;
    if (!matchesProject()) return;
    if (hasDownloaded()) {
      cleanup();
      return;
    }
    // Phase 2 ALWAYS runs even if draftingPaused is true (e.g. after user edited fields or clicked Create).
    if (runPhase2()) return;
    runPhase1();
  }

  function startPollingIfOnClients() {
    if (stopped || pollTimer !== null) return;
    if (!isClientsPath()) return;
    if (Date.now() > deadline || hasDownloaded()) {
      cleanup();
      return;
    }
    tick();
    if (!stopped && pollTimer === null) {
      pollTimer = window.setInterval(tick, pollMs);
    }
  }

  function onRouteChange() {
    if (stopped) return;
    if (Date.now() > deadline) {
      cleanup();
      return;
    }
    if (isClientsPath()) {
      startPollingIfOnClients();
      tick();
    }
  }

  function installRouteHooks() {
    if (routeHooksInstalled) return;
    routeHooksInstalled = true;
    if (typeof window.addEventListener === 'function') {
      window.addEventListener('popstate', onRouteChange);
      window.addEventListener('pagehide', cleanup);
    }
    if (typeof history !== 'undefined' && history) {
      if (typeof history.pushState === 'function') {
        origPushState = history.pushState;
        history.pushState = function patchedPushState() {
          const result = origPushState.apply(this, arguments);
          onRouteChange();
          return result;
        };
      }
      if (typeof history.replaceState === 'function') {
        origReplaceState = history.replaceState;
        history.replaceState = function patchedReplaceState() {
          const result = origReplaceState.apply(this, arguments);
          onRouteChange();
          return result;
        };
      }
    }
  }

  function cleanup() {
    if (stopped) return;
    stopped = true;
    if (pollTimer !== null) {
      window.clearInterval(pollTimer);
      pollTimer = null;
    }
    if (typeof document.removeEventListener === 'function') {
      document.removeEventListener('pointerdown', onUserInteraction, true);
      document.removeEventListener('keydown', onUserInteraction, true);
      document.removeEventListener('DOMContentLoaded', onRouteChange);
    }
    if (typeof window.removeEventListener === 'function') {
      window.removeEventListener('popstate', onRouteChange);
      window.removeEventListener('pagehide', cleanup);
    }
    if (routeHooksInstalled && typeof history !== 'undefined' && history) {
      if (origPushState) history.pushState = origPushState;
      if (origReplaceState) history.replaceState = origReplaceState;
      origPushState = null;
      origReplaceState = null;
      routeHooksInstalled = false;
    }
    if (window.__pibotGoogleClientDraftStop === cleanup) {
      delete window.__pibotGoogleClientDraftStop;
    }
  }

  if (Date.now() > deadline || hasDownloaded()) {
    return { stop: cleanup, tick };
  }

  window.__pibotGoogleClientDraftStop = cleanup;
  if (typeof document.addEventListener === 'function') {
    document.addEventListener('pointerdown', onUserInteraction, { capture: true, passive: true });
    document.addEventListener('keydown', onUserInteraction, { capture: true, passive: true });
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', onRouteChange);
    }
  }
  installRouteHooks();
  startPollingIfOnClients();

  return { stop: cleanup, tick };
})
