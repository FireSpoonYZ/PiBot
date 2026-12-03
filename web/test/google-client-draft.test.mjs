import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DRAFT_SCRIPT_PATH = path.resolve(
  __dirname,
  '../../desktop/src-tauri/src/google_client_draft.js',
);
const DRAFT_SOURCE = fs.readFileSync(DRAFT_SCRIPT_PATH, 'utf8');

class FakeEvent {
  constructor(type, init = {}) {
    this.type = type;
    this.bubbles = Boolean(init.bubbles);
    this.isTrusted = Boolean(init.isTrusted);
    this.target = init.target ?? null;
    this.key = init.key ?? '';
  }
}

function matchesCompound(el, compound) {
  let rest = compound.trim();
  if (!rest) return false;
  const tagMatch = /^([a-z][a-z0-9-]*)/i.exec(rest);
  if (tagMatch) {
    if (el.tagName.toLowerCase() !== tagMatch[1].toLowerCase()) return false;
    rest = rest.slice(tagMatch[0].length);
  }
  while (rest.length > 0) {
    if (rest.startsWith(':not(')) {
      const end = rest.indexOf(')');
      if (end < 0) return false;
      const inner = rest.slice(5, end).trim();
      if (matchesCompound(el, inner)) return false;
      rest = rest.slice(end + 1);
      continue;
    }
    if (rest.startsWith('.')) {
      const clsMatch = /^\.([a-z0-9_-]+)/i.exec(rest);
      if (!clsMatch) return false;
      const classes = String(el.getAttribute('class') || '')
        .split(/\s+/)
        .filter(Boolean);
      if (!classes.includes(clsMatch[1])) return false;
      rest = rest.slice(clsMatch[0].length);
      continue;
    }
    if (rest.startsWith('[')) {
      const end = rest.indexOf(']');
      if (end < 0) return false;
      const body = rest.slice(1, end).trim();
      rest = rest.slice(end + 1);
      const starIdx = body.indexOf('*=');
      const eqIdx = body.indexOf('=');
      if (starIdx >= 0) {
        const attr = body.slice(0, starIdx).trim();
        const val = body.slice(starIdx + 2).trim().replace(/^["']|["']$/g, '');
        const actual = el.getAttribute(attr);
        if (actual === null || !actual.includes(val)) return false;
      } else if (eqIdx >= 0) {
        const attr = body.slice(0, eqIdx).trim();
        const val = body.slice(eqIdx + 1).trim().replace(/^["']|["']$/g, '');
        const actual = el.getAttribute(attr);
        if (actual !== val) return false;
      } else if (body === 'hidden') {
        if (!el.hidden && !el.hasAttribute('hidden')) return false;
      } else if (body === 'disabled') {
        if (!el.disabled && !el.hasAttribute('disabled')) return false;
      } else if (!el.hasAttribute(body)) {
        return false;
      }
      continue;
    }
    return false;
  }
  return true;
}

function matchesSelector(el, selectorList) {
  return selectorList.split(',').some((part) => matchesCompound(el, part));
}

class FakeElement {
  constructor(tagName, ownerDocument, opts = {}) {
    this.nodeType = 1;
    this.tagName = tagName.toUpperCase();
    this.ownerDocument = ownerDocument;
    this.attrs = new Map();
    this.children = [];
    this.parentElement = null;
    this._text = '';
    this._value = '';
    this._checked = false;
    this.selected = false;
    this.disabled = false;
    this.hidden = false;
    this.style = { display: '', visibility: '' };
    this._listeners = new Map();
    this.scrollIntoViewCalls = [];
    this.focusCount = 0;
    this.clickCount = 0;
    this.onClick = opts.onClick ?? null;

    if (opts.attrs) {
      for (const [k, v] of Object.entries(opts.attrs)) {
        this.setAttribute(k, v);
      }
    }
    if (opts.text !== undefined) this._text = String(opts.text);
    if (opts.value !== undefined) this._value = String(opts.value);
    if (opts.checked !== undefined) this._checked = Boolean(opts.checked);
    if (opts.selected !== undefined) this.selected = Boolean(opts.selected);
    if (opts.disabled !== undefined) this.disabled = Boolean(opts.disabled);
    if (opts.hidden !== undefined) this.hidden = Boolean(opts.hidden);
  }

  get id() {
    return this.getAttribute('id') || '';
  }

  set id(v) {
    this.setAttribute('id', v);
  }

  get type() {
    return this.getAttribute('type') || '';
  }

  set type(v) {
    this.setAttribute('type', v);
  }

  get value() {
    return this._value;
  }

  set value(v) {
    this._value = String(v ?? '');
  }

  get checked() {
    return this._checked;
  }

  set checked(v) {
    this._checked = Boolean(v);
  }

  get textContent() {
    if (this.children.length === 0) return this._text;
    const parts = [];
    if (this._text) parts.push(this._text);
    for (const child of this.children) {
      const childText = child.textContent;
      if (childText) parts.push(childText);
    }
    return parts.join(' ');
  }

  set textContent(v) {
    this._text = String(v ?? '');
    this.children = [];
  }

  get options() {
    return this.querySelectorAll('option');
  }

  getAttribute(name) {
    const key = String(name).toLowerCase();
    return this.attrs.has(key) ? this.attrs.get(key) : null;
  }

  setAttribute(name, value) {
    const key = String(name).toLowerCase();
    this.attrs.set(key, String(value));
    if (key === 'disabled') this.disabled = true;
    if (key === 'hidden') this.hidden = true;
  }

  hasAttribute(name) {
    return this.attrs.has(String(name).toLowerCase());
  }

  removeAttribute(name) {
    const key = String(name).toLowerCase();
    this.attrs.delete(key);
    if (key === 'disabled') this.disabled = false;
    if (key === 'hidden') this.hidden = false;
  }

  appendChild(child) {
    if (child.parentElement) {
      child.parentElement.removeChild(child);
    }
    child.parentElement = this;
    this.children.push(child);
    return child;
  }

  removeChild(child) {
    const idx = this.children.indexOf(child);
    if (idx >= 0) {
      this.children.splice(idx, 1);
      child.parentElement = null;
    }
    return child;
  }

  contains(other) {
    let cur = other;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentElement;
    }
    return false;
  }

  matches(selector) {
    return matchesSelector(this, selector);
  }

  closest(selector) {
    let cur = this;
    while (cur && cur.nodeType === 1) {
      if (matchesSelector(cur, selector)) return cur;
      cur = cur.parentElement;
    }
    return null;
  }

  querySelectorAll(selector) {
    const out = [];
    const walk = (node) => {
      for (const child of node.children) {
        if (matchesSelector(child, selector)) out.push(child);
        walk(child);
      }
    };
    walk(this);
    return out;
  }

  querySelector(selector) {
    return this.querySelectorAll(selector)[0] ?? null;
  }

  getClientRects() {
    if (this.hidden || this.style.display === 'none' || this.style.visibility === 'hidden') {
      return [];
    }
    return [{ width: 120, height: 32 }];
  }

  focus() {
    this.focusCount += 1;
  }

  scrollIntoView(opts) {
    this.scrollIntoViewCalls.push(opts);
  }

  addEventListener(type, fn, opts) {
    const capture = typeof opts === 'boolean' ? opts : Boolean(opts?.capture);
    const list = this._listeners.get(type) ?? [];
    list.push({ fn, capture });
    this._listeners.set(type, list);
  }

  removeEventListener(type, fn, opts) {
    const capture = typeof opts === 'boolean' ? opts : Boolean(opts?.capture);
    const list = this._listeners.get(type);
    if (!list) return;
    this._listeners.set(
      type,
      list.filter((entry) => entry.fn !== fn || entry.capture !== capture),
    );
  }

  dispatchEvent(event) {
    if (!event.target) event.target = this;
    const pathNodes = [];
    let cur = this;
    while (cur) {
      pathNodes.push(cur);
      cur = cur.parentElement;
    }
    pathNodes.push(this.ownerDocument);

    for (let i = pathNodes.length - 1; i >= 0; i -= 1) {
      const node = pathNodes[i];
      const list = node._listeners?.get(event.type) ?? [];
      for (const entry of [...list]) {
        if (entry.capture) entry.fn(event);
      }
    }
    for (let i = 0; i < pathNodes.length; i += 1) {
      if (i > 0 && !event.bubbles) break;
      const node = pathNodes[i];
      const list = node._listeners?.get(event.type) ?? [];
      for (const entry of [...list]) {
        if (!entry.capture) entry.fn(event);
      }
    }
    return true;
  }

  click(eventInit = {}) {
    if (this.disabled) return;
    this.clickCount += 1;
    if (this.tagName === 'INPUT' && this.type === 'checkbox') {
      this.checked = !this.checked;
    }
    if (typeof this.onClick === 'function') {
      this.onClick(this);
    }
    this.dispatchEvent(new FakeEvent('click', { bubbles: true, ...eventInit }));
  }
}

function createDraftEnv({ url, inIframe = false, initialNow = 1_700_000_000_000 } = {}) {
  let now = initialNow;
  let nextTimerId = 1;
  const intervals = new Map();
  const storageMap = new Map();
  const winListeners = new Map();

  const currentUrl = new URL(url || 'https://console.cloud.google.com/auth/clients/create?project=pibot-proj-1');
  const locationObj = {
    get href() {
      return currentUrl.href;
    },
    get origin() {
      return currentUrl.origin;
    },
    get pathname() {
      return currentUrl.pathname;
    },
    get search() {
      return currentUrl.search;
    },
    setUrl(next) {
      const parsed = new URL(next, currentUrl.origin);
      currentUrl.href = parsed.href;
    },
  };

  const doc = {
    readyState: 'complete',
    _listeners: new Map(),
    body: null,
    createElement(tag, opts) {
      return new FakeElement(tag, doc, opts);
    },
    querySelectorAll(selector) {
      return doc.body ? doc.body.querySelectorAll(selector) : [];
    },
    querySelector(selector) {
      return doc.body ? doc.body.querySelector(selector) : null;
    },
    getElementById(id) {
      if (!doc.body) return null;
      return doc.body.querySelectorAll('*') ? null : null;
    },
    addEventListener(type, fn, opts) {
      const capture = typeof opts === 'boolean' ? opts : Boolean(opts?.capture);
      const list = doc._listeners.get(type) ?? [];
      list.push({ fn, capture });
      doc._listeners.set(type, list);
    },
    removeEventListener(type, fn, opts) {
      const capture = typeof opts === 'boolean' ? opts : Boolean(opts?.capture);
      const list = doc._listeners.get(type);
      if (!list) return;
      doc._listeners.set(
        type,
        list.filter((entry) => entry.fn !== fn || entry.capture !== capture),
      );
    },
  };
  doc.body = new FakeElement('body', doc);
  doc.getElementById = (id) => {
    const stack = [...doc.body.children];
    while (stack.length > 0) {
      const node = stack.shift();
      if (node.id === id) return node;
      stack.push(...node.children);
    }
    return null;
  };

  const sessionStorage = {
    getItem(k) {
      return storageMap.has(k) ? storageMap.get(k) : null;
    },
    setItem(k, v) {
      storageMap.set(String(k), String(v));
    },
    removeItem(k) {
      storageMap.delete(String(k));
    },
  };

  const historyObj = {
    pushState(_state, _title, nextUrl) {
      if (nextUrl) locationObj.setUrl(nextUrl);
    },
    replaceState(_state, _title, nextUrl) {
      if (nextUrl) locationObj.setUrl(nextUrl);
    },
  };

  const win = {
    document: doc,
    location: locationObj,
    sessionStorage,
    history: historyObj,
    getComputedStyle(el) {
      return el.style || { display: '', visibility: '' };
    },
    setInterval(fn, ms) {
      const id = nextTimerId++;
      intervals.set(id, { fn, ms });
      return id;
    },
    clearInterval(id) {
      intervals.delete(id);
    },
    addEventListener(type, fn) {
      const list = winListeners.get(type) ?? [];
      list.push(fn);
      winListeners.set(type, list);
    },
    removeEventListener(type, fn) {
      const list = winListeners.get(type);
      if (!list) return;
      winListeners.set(
        type,
        list.filter((entry) => entry !== fn),
      );
    },
  };
  win.window = win;
  win.top = inIframe ? {} : win;

  class FakeDate extends Date {
    static now() {
      return now;
    }
  }

  const context = vm.createContext({
    window: win,
    document: doc,
    location: locationObj,
    sessionStorage,
    history: historyObj,
    URL,
    URLSearchParams,
    Event: FakeEvent,
    HTMLInputElement: FakeElement,
    Date: FakeDate,
  });

  const runDraft = vm.runInContext(DRAFT_SOURCE, context);

  return {
    doc,
    win,
    location: locationObj,
    history: historyObj,
    sessionStorage,
    intervals,
    runDraft,
    advance(ms = 300) {
      now += ms;
      for (const entry of [...intervals.values()]) {
        entry.fn();
      }
    },
    get now() {
      return now;
    },
    setNow(v) {
      now = v;
    },
  };
}

function buildEnglishCreateForm(env, { onCreateClicked } = {}) {
  const { doc } = env;
  const form = doc.createElement('form');
  doc.body.appendChild(form);

  const appTypeField = doc.createElement('mat-form-field');
  const appTypeLabel = doc.createElement('mat-label', { text: 'Application type' });
  const appTypeCombo = doc.createElement('mat-select', {
    attrs: { role: 'combobox', 'aria-haspopup': 'listbox' },
    text: 'Select application type',
  });
  appTypeField.appendChild(appTypeLabel);
  appTypeField.appendChild(appTypeCombo);
  form.appendChild(appTypeField);

  const fieldsContainer = doc.createElement('div');
  fieldsContainer.hidden = true;
  form.appendChild(fieldsContainer);

  // AI-powered agent checkbox
  const aiLabel = doc.createElement('label', {
    attrs: { for: 'ai-agent-cb' },
    text: 'Use this client for an AI-powered agent',
  });
  const aiCheckbox = doc.createElement('input', {
    attrs: { id: 'ai-agent-cb', type: 'checkbox' },
    checked: false,
  });
  fieldsContainer.appendChild(aiCheckbox);
  fieldsContainer.appendChild(aiLabel);

  // Name input
  const nameField = doc.createElement('div');
  const nameLabel = doc.createElement('label', { attrs: { for: 'client-name' }, text: 'Name *' });
  const nameInput = doc.createElement('input', {
    attrs: { id: 'client-name', type: 'text' },
    value: 'Web client 1',
  });
  nameField.appendChild(nameLabel);
  nameField.appendChild(nameInput);
  fieldsContainer.appendChild(nameField);

  // Authorized JavaScript origins section (MUST NOT BE TOUCHED)
  const jsOriginSection = doc.createElement('section');
  jsOriginSection.appendChild(doc.createElement('h3', { text: 'Authorized JavaScript origins' }));
  const jsAddBtn = doc.createElement('button', {
    text: 'Add URI',
    onClick: () => {
      jsOriginSection.appendChild(doc.createElement('input', { attrs: { type: 'url' }, value: '' }));
    },
  });
  jsOriginSection.appendChild(jsAddBtn);
  fieldsContainer.appendChild(jsOriginSection);

  // Authorized redirect URIs section
  const redirectSection = doc.createElement('section');
  redirectSection.appendChild(doc.createElement('h3', { text: 'Authorized redirect URIs' }));
  const redirectInputs = [];
  const redirectAddBtn = doc.createElement('button', {
    text: 'Add URI',
    onClick: () => {
      const inp = doc.createElement('input', { attrs: { type: 'url' }, value: '' });
      redirectInputs.push(inp);
      redirectSection.appendChild(inp);
    },
  });
  redirectSection.appendChild(redirectAddBtn);
  fieldsContainer.appendChild(redirectSection);

  // Create button
  const createBtn = doc.createElement('button', {
    attrs: { 'aria-label': 'Create' },
    text: 'Create',
    onClick: () => {
      onCreateClicked?.();
    },
  });
  fieldsContainer.appendChild(createBtn);

  // Dropdown listbox created when combobox is clicked
  let listbox = null;
  appTypeCombo.onClick = () => {
    if (listbox) return;
    listbox = doc.createElement('div', { attrs: { role: 'listbox' } });
    const desktopOpt = doc.createElement('mat-option', {
      attrs: { role: 'option' },
      text: 'Desktop app',
    });
    const webOpt = doc.createElement('mat-option', {
      attrs: { role: 'option' },
      text: 'Web application',
      onClick: () => {
        appTypeCombo.textContent = 'Web application';
        if (listbox?.parentElement) listbox.parentElement.removeChild(listbox);
        listbox = null;
        fieldsContainer.hidden = false;
      },
    });
    listbox.appendChild(desktopOpt);
    listbox.appendChild(webOpt);
    doc.body.appendChild(listbox);
  };

  return {
    appTypeCombo,
    aiCheckbox,
    nameInput,
    jsOriginSection,
    jsAddBtn,
    redirectSection,
    redirectAddBtn,
    redirectInputs,
    createBtn,
  };
}

test('EN flow: prefills Web application, AI-powered agent checkbox, Name, Redirect URI, never clicks Create, survives trusted Create click, and auto-clicks Download JSON once', () => {
  const redirectUri = 'https://center.example.com/api/oauth/google/callback';
  const env = createDraftEnv({
    url: 'https://console.cloud.google.com/auth/clients/create?project=pibot-proj-1',
  });

  let downloadClicks = 0;
  let dialog = null;

  const form = buildEnglishCreateForm(env, {
    onCreateClicked: () => {
      dialog = env.doc.createElement('div', { attrs: { role: 'dialog' } });
      dialog.appendChild(env.doc.createElement('h2', { text: 'OAuth client created' }));
      const downloadBtn = env.doc.createElement('button', {
        attrs: { 'aria-label': 'Download JSON' },
        text: 'Download JSON',
        onClick: () => {
          downloadClicks += 1;
        },
      });
      dialog.appendChild(downloadBtn);
      env.doc.body.appendChild(dialog);
    },
  });

  const handle = env.runDraft({
    redirectUri,
    attempt: 'run-en-1',
    deadline: env.now + 60_000,
  });

  // First tick opens dropdown and selects Web application + prefills fields.
  env.advance(500);
  env.advance(500);

  assert.equal(form.appTypeCombo.textContent, 'Web application');
  assert.equal(form.aiCheckbox.checked, true);
  assert.equal(form.aiCheckbox.clickCount, 1);
  assert.equal(form.nameInput.value, 'PiBot Center');
  assert.equal(form.jsAddBtn.clickCount, 0, 'Must never touch Authorized JavaScript origins');
  assert.equal(form.redirectAddBtn.clickCount, 1);
  assert.equal(form.redirectInputs.length, 1);
  assert.equal(form.redirectInputs[0].value, redirectUri);
  assert.equal(form.createBtn.scrollIntoViewCalls.length, 1);
  assert.equal(form.createBtn.clickCount, 0, 'Must NEVER auto-click Create');
  assert.equal(downloadClicks, 0);

  // Additional ticks must keep checkbox checked (never toggle off) and never click Create.
  env.advance(500);
  assert.equal(form.aiCheckbox.checked, true);
  assert.equal(form.aiCheckbox.clickCount, 1);
  assert.equal(form.createBtn.clickCount, 0);

  // User manually clicks Create (isTrusted pointerdown + click). Phase 2 MUST survive!
  form.createBtn.dispatchEvent(new FakeEvent('pointerdown', { bubbles: true, isTrusted: true }));
  form.createBtn.click({ isTrusted: true });
  assert.equal(form.createBtn.clickCount, 1);
  assert.ok(dialog, 'Created dialog opened after manual Create click');

  // Next poll tick triggers Phase 2 auto-click on Download JSON exactly once.
  env.advance(300);
  assert.equal(downloadClicks, 1);
  assert.equal(env.sessionStorage.getItem('pibot:google-client-draft:run-en-1'), 'downloaded');
  assert.equal(env.intervals.size, 0, 'Polling stops once download is triggered');

  // Re-invoking with the same attempt MUST NOT click Download JSON a second time.
  const handle2 = env.runDraft({
    redirectUri,
    attempt: 'run-en-1',
    deadline: env.now + 60_000,
  });
  env.advance(300);
  assert.equal(downloadClicks, 1);
  handle?.stop();
  handle2?.stop();
});

test('zh-CN flow: selects Web 应用 via <select>, checks AI agent [role="checkbox"], fills redirect URI, and auto-clicks 下载 JSON once', () => {
  const redirectUri = 'https://center.example.com/api/oauth/google/callback';
  const env = createDraftEnv({
    url: 'https://console.cloud.google.com/auth/clients/create?project=cn-proj-01',
  });
  const { doc } = env;

  const form = doc.createElement('form');
  doc.body.appendChild(form);

  const select = doc.createElement('select', { attrs: { 'aria-label': '应用类型' } });
  const optEmpty = doc.createElement('option', { value: '', text: '请选择', selected: true });
  const optWeb = doc.createElement('option', { value: 'web', text: 'Web 应用' });
  select.appendChild(optEmpty);
  select.appendChild(optWeb);
  form.appendChild(select);

  // Custom role="checkbox" wrapped in mat-checkbox
  const matCheckbox = doc.createElement('mat-checkbox', { text: '将此客户端用于 AI 驱动的代理' });
  const roleCheckbox = doc.createElement('div', {
    attrs: { role: 'checkbox', 'aria-checked': 'false' },
    onClick: (el) => {
      el.setAttribute('aria-checked', el.getAttribute('aria-checked') === 'true' ? 'false' : 'true');
    },
  });
  matCheckbox.appendChild(roleCheckbox);
  form.appendChild(matCheckbox);

  const nameLabel = doc.createElement('label', { attrs: { for: 'cn-name' }, text: '名称 *' });
  const nameInput = doc.createElement('input', {
    attrs: { id: 'cn-name', type: 'text' },
    value: 'Web 客户端 1',
  });
  form.appendChild(nameLabel);
  form.appendChild(nameInput);

  const jsOrigins = doc.createElement('section');
  jsOrigins.appendChild(doc.createElement('h3', { text: '已获授权的 JavaScript 来源' }));
  const jsAdd = doc.createElement('button', { text: '添加 URI' });
  jsOrigins.appendChild(jsAdd);
  form.appendChild(jsOrigins);

  const redirectSec = doc.createElement('section');
  redirectSec.appendChild(doc.createElement('h3', { text: '已获授权的重定向 URI' }));
  const redirectInputs = [];
  const redirectAdd = doc.createElement('button', {
    text: '添加 URI',
    onClick: () => {
      const inp = doc.createElement('input', { attrs: { type: 'url' }, value: '' });
      redirectInputs.push(inp);
      redirectSec.appendChild(inp);
    },
  });
  redirectSec.appendChild(redirectAdd);
  form.appendChild(redirectSec);

  let downloadClicks = 0;
  const createBtn = doc.createElement('button', {
    text: '创建',
    onClick: () => {
      const dialog = doc.createElement('dialog', { attrs: { open: '' } });
      dialog.appendChild(doc.createElement('h2', { text: '已创建 OAuth 客户端' }));
      const dl = doc.createElement('button', {
        text: '下载 JSON',
        onClick: () => {
          downloadClicks += 1;
        },
      });
      dialog.appendChild(dl);
      doc.body.appendChild(dialog);
    },
  });
  form.appendChild(createBtn);

  const handle = env.runDraft({
    redirectUri,
    attempt: 'run-zh-1',
    deadline: env.now + 60_000,
  });

  env.advance(500);

  assert.equal(select.value, 'web');
  assert.equal(roleCheckbox.getAttribute('aria-checked'), 'true');
  assert.equal(roleCheckbox.clickCount, 1);
  assert.equal(nameInput.value, 'PiBot Center');
  assert.equal(jsAdd.clickCount, 0);
  assert.equal(redirectInputs.length, 1);
  assert.equal(redirectInputs[0].value, redirectUri);
  assert.equal(createBtn.clickCount, 0);

  // User clicks 创建 (isTrusted)
  createBtn.dispatchEvent(new FakeEvent('pointerdown', { bubbles: true, isTrusted: true }));
  createBtn.click({ isTrusted: true });

  env.advance(300);
  assert.equal(downloadClicks, 1);
  handle?.stop();
});

test('editing a form input pauses Phase 1 without overwriting user edits, while Phase 2 still auto-downloads after SPA route change to /auth/clients', () => {
  const redirectUri = 'https://center.example.com/api/oauth/google/callback';
  const env = createDraftEnv({
    url: 'https://console.cloud.google.com/auth/clients/create?project=pibot-proj-2',
  });

  let downloadClicks = 0;
  const form = buildEnglishCreateForm(env, {
    onCreateClicked: () => {
      // Simulate Google Cloud Console navigating back to /auth/clients while showing created dialog.
      env.history.pushState({}, '', '/auth/clients?project=pibot-proj-2');
      const dialog = env.doc.createElement('div', { attrs: { role: 'dialog' } });
      dialog.appendChild(env.doc.createElement('p', { text: 'OAuth client created' }));
      dialog.appendChild(
        env.doc.createElement('button', {
          text: 'Download JSON',
          onClick: () => {
            downloadClicks += 1;
          },
        }),
      );
      env.doc.body.appendChild(dialog);
    },
  });

  const handle = env.runDraft({
    redirectUri,
    attempt: 'run-edit-1',
    deadline: env.now + 60_000,
  });

  env.advance(500);
  assert.equal(form.nameInput.value, 'PiBot Center');

  // User manually edits Name to custom value (isTrusted keydown pauses Phase 1).
  form.nameInput.dispatchEvent(new FakeEvent('keydown', { bubbles: true, isTrusted: true, key: 'a' }));
  form.nameInput.value = 'Web client 9';
  env.advance(500);
  assert.equal(
    form.nameInput.value,
    'Web client 9',
    'Phase 1 must stay paused after user edits a form input',
  );

  // User clicks Create -> dialog appears -> Phase 2 MUST still fire!
  form.createBtn.dispatchEvent(new FakeEvent('pointerdown', { bubbles: true, isTrusted: true }));
  form.createBtn.click({ isTrusted: true });
  env.advance(300);
  assert.equal(downloadClicks, 1, 'Phase 2 must survive form interaction and SPA navigation');
  handle?.stop();
});

test('guards: blocks iframe, wrong origin, invalid redirectUri, mismatched project, already-checked checkbox, and expired deadline', () => {
  const validRedirect = 'https://center.example.com/api/oauth/google/callback';

  // 1. Iframe guard
  const iframeEnv = createDraftEnv({
    url: 'https://console.cloud.google.com/auth/clients/create',
    inIframe: true,
  });
  const iframeForm = buildEnglishCreateForm(iframeEnv);
  assert.equal(
    iframeEnv.runDraft({ redirectUri: validRedirect, attempt: 'a1', deadline: iframeEnv.now + 60_000 }),
    null,
  );
  assert.equal(iframeForm.appTypeCombo.clickCount, 0);

  // 2. Wrong origin guard
  const accountsEnv = createDraftEnv({
    url: 'https://accounts.google.com/auth/clients/create',
  });
  assert.equal(
    accountsEnv.runDraft({ redirectUri: validRedirect, attempt: 'a2', deadline: accountsEnv.now + 60_000 }),
    null,
  );

  // 3. Invalid / forbidden redirectUri guard (http and onorca.dev)
  const badRedirectEnv = createDraftEnv({
    url: 'https://console.cloud.google.com/auth/clients/create',
  });
  assert.equal(
    badRedirectEnv.runDraft({
      redirectUri: 'http://center.example.com/api/oauth/google/callback',
      attempt: 'a3',
      deadline: badRedirectEnv.now + 60_000,
    }),
    null,
  );
  assert.equal(
    badRedirectEnv.runDraft({
      redirectUri: 'https://app.onorca.dev/api/oauth/google/callback',
      attempt: 'a4',
      deadline: badRedirectEnv.now + 60_000,
    }),
    null,
  );

  // 4. Project filter mismatch does not mutate form
  const projectEnv = createDraftEnv({
    url: 'https://console.cloud.google.com/auth/clients/create?project=other-project-9',
  });
  const projectForm = buildEnglishCreateForm(projectEnv);
  const projectHandle = projectEnv.runDraft({
    redirectUri: validRedirect,
    project: 'expected-project-1',
    attempt: 'a5',
    deadline: projectEnv.now + 60_000,
  });
  projectEnv.advance(500);
  assert.equal(projectForm.appTypeCombo.clickCount, 0);
  projectHandle?.stop();

  // 5. Already-checked AI-powered agent checkbox is not clicked/unchecked
  const checkedEnv = createDraftEnv({
    url: 'https://console.cloud.google.com/auth/clients/create?project=pibot-proj-3',
  });
  const checkedForm = buildEnglishCreateForm(checkedEnv);
  checkedForm.aiCheckbox.checked = true;
  const checkedHandle = checkedEnv.runDraft({
    redirectUri: validRedirect,
    attempt: 'a6',
    deadline: checkedEnv.now + 60_000,
  });
  checkedEnv.advance(500);
  assert.equal(checkedForm.aiCheckbox.checked, true);
  assert.equal(checkedForm.aiCheckbox.clickCount, 0);
  checkedHandle?.stop();

  // 6. Expired deadline stops polling cleanly
  const deadlineEnv = createDraftEnv({
    url: 'https://console.cloud.google.com/auth/clients/create?project=pibot-proj-4',
  });
  buildEnglishCreateForm(deadlineEnv);
  const deadlineHandle = deadlineEnv.runDraft({
    redirectUri: validRedirect,
    attempt: 'a7',
    deadline: deadlineEnv.now + 1000,
  });
  assert.equal(deadlineEnv.intervals.size, 1);
  deadlineEnv.advance(1500);
  assert.equal(deadlineEnv.intervals.size, 0);
  deadlineHandle?.stop();
});

test('SPA route transition from /auth/overview to /auth/clients/create activates drafting without reload', () => {
  const redirectUri = 'https://center.example.com/api/oauth/google/callback';
  const env = createDraftEnv({
    url: 'https://console.cloud.google.com/auth/overview?project=spa-proj-1',
  });

  const handle = env.runDraft({
    redirectUri,
    attempt: 'run-spa-1',
    deadline: env.now + 60_000,
  });

  // While on /auth/overview, no active interval should be running.
  assert.equal(env.intervals.size, 0);

  // SPA navigates to /auth/clients/create and mounts form.
  const form = buildEnglishCreateForm(env);
  env.history.pushState({}, '', '/auth/clients/create?project=spa-proj-1');
  env.advance(500);

  assert.equal(form.appTypeCombo.textContent, 'Web application');
  assert.equal(form.aiCheckbox.checked, true);
  assert.equal(form.nameInput.value, 'PiBot Center');
  assert.equal(form.redirectInputs[0]?.value, redirectUri);
  assert.equal(form.createBtn.clickCount, 0);
  handle?.stop();
});
