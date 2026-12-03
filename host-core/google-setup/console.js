// Pure Google Cloud Console URL builders and passive address-bar progress parser.
// Never reads page content, never stores raw URLs or query parameters, and never
// handles client secrets, tokens, or OAuth authorization codes.

import {
  GOOGLE_SERVICE_CHOICES,
  GOOGLE_PRODUCTS,
  googleChoices,
  googleChoiceServices,
  googleEnableApisUrl,
  googleOAuthClientsUrl,
  googleApiEnableUrl,
} from '../../center-contract/google-workspace.js';

export {
  GOOGLE_SERVICE_CHOICES,
  GOOGLE_PRODUCTS,
  googleChoices,
  googleChoiceServices,
  googleEnableApisUrl,
  googleOAuthClientsUrl,
  googleApiEnableUrl,
};

export const GOOGLE_CONSOLE_ORIGIN = 'https://console.cloud.google.com';
export const GOOGLE_SETUP_STEPS = Object.freeze(['project', 'apis', 'auth_platform', 'client', 'connect']);

export const GOOGLE_CONSOLE_PAGES = Object.freeze([
  'project-create',
  'enable-flow',
  'apis',
  'branding-wizard',
  'branding-overview',
  'audience',
  'client-create',
  'clients',
  'sign-in-refused',
  'other',
]);

const GOOGLE_PROJECT_ID_RE = /^[a-z][a-z0-9-]{4,61}[a-z0-9]$/;
const ONORCA_HOST_RE = /(?:^|\.)onorca\.dev$/i;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const GOOGLE_CONSOLE_PAGE_SET = new Set(GOOGLE_CONSOLE_PAGES);

const PROJECT_PROOF_PAGES = new Set([
  'enable-flow',
  'apis',
  'branding-wizard',
  'branding-overview',
  'audience',
  'client-create',
  'clients',
]);

const API_COMPLETION_PAGES = new Set([
  'apis',
  'branding-wizard',
  'branding-overview',
  'audience',
  'client-create',
  'clients',
]);

const AUTH_COMPLETION_PAGES = new Set([
  'branding-overview',
  'client-create',
  'clients',
]);

function pathMatches(pathname, prefix) {
  return pathname === prefix || pathname.startsWith(`${prefix}/`);
}

function consolePathUrl(path, projectId) {
  const url = new URL(path, GOOGLE_CONSOLE_ORIGIN);
  if (projectId) url.searchParams.set('project', projectId);
  return url.toString();
}

export function isValidGoogleProjectId(id) {
  return typeof id === 'string' && GOOGLE_PROJECT_ID_RE.test(id);
}

export function deriveCenterBrandingLinks(publicUrl) {
  if (typeof publicUrl !== 'string') return null;
  const trimmed = publicUrl.trim();
  if (!trimmed) return null;
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
  if (parsed.username || parsed.password) return null;
  const authorizedDomain = parsed.hostname.replace(/\.+$/, '').toLowerCase();
  if (!authorizedDomain || ONORCA_HOST_RE.test(authorizedDomain)) return null;
  const origin = parsed.origin;
  return {
    origin,
    isHttps: parsed.protocol === 'https:',
    homePage: origin,
    privacyPolicy: `${origin}/privacy`,
    authorizedDomain,
    redirectUri: `${origin}/api/oauth/google/callback`,
  };
}

export function withGoogleAccount(url, account) {
  if (typeof url !== 'string' || !url.trim()) return url;
  const trimmed = typeof account === 'string' ? account.trim() : '';
  if (!trimmed || !EMAIL_RE.test(trimmed)) return url;
  try {
    const parsed = new URL(url);
    parsed.searchParams.set('authuser', trimmed);
    return parsed.toString();
  } catch {
    return url;
  }
}

export function buildGoogleStepUrls({ choices = ['gmail', 'calendar'], projectId, account } = {}) {
  // Normalize requested choices for contract consistency; always enable all five
  // Google Workspace MCP APIs, their base APIs, and People API in one shot so
  // users do not have to revisit Cloud API setup when expanding services later.
  void googleChoices(Array.isArray(choices) ? choices : ['gmail', 'calendar']);
  const validProjectId = isValidGoogleProjectId(projectId) ? projectId : undefined;
  return {
    project: withGoogleAccount(`${GOOGLE_CONSOLE_ORIGIN}/projectcreate`, account),
    apis: withGoogleAccount(googleEnableApisUrl(GOOGLE_SERVICE_CHOICES, validProjectId), account),
    auth_platform: withGoogleAccount(consolePathUrl('/auth/overview', validProjectId), account),
    audience: withGoogleAccount(consolePathUrl('/auth/audience', validProjectId), account),
    client: withGoogleAccount(googleOAuthClientsUrl(validProjectId), account),
  };
}

export function readGoogleConsoleAddress(address) {
  if (typeof address !== 'string') return { projectId: null, page: 'other' };
  const trimmed = address.trim();
  if (!trimmed) return { projectId: null, page: 'other' };
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { projectId: null, page: 'other' };
  }
  if (parsed.protocol !== 'https:') return { projectId: null, page: 'other' };

  const host = parsed.hostname.toLowerCase();
  const pathname = parsed.pathname.replace(/\/+$/, '').toLowerCase() || '/';

  if (host === 'accounts.google.com') {
    const searchLower = parsed.search.toLowerCase();
    const refused =
      pathname.includes('/signin/rejected') ||
      pathname.includes('disallowed_useragent') ||
      searchLower.includes('disallowed_useragent');
    return { projectId: null, page: refused ? 'sign-in-refused' : 'other' };
  }

  if (host !== 'console.cloud.google.com') {
    return { projectId: null, page: 'other' };
  }

  const rawProject = parsed.searchParams.get('project');
  const projectId = isValidGoogleProjectId(rawProject) ? rawProject : null;

  if (pathMatches(pathname, '/projectcreate')) {
    return { projectId, page: 'project-create' };
  }
  if (pathMatches(pathname, '/flows/enableapi') || pathMatches(pathname, '/apis/enableflow')) {
    return { projectId, page: 'enable-flow' };
  }
  if (pathMatches(pathname, '/auth/clients/create')) {
    return { projectId, page: 'client-create' };
  }
  if (pathMatches(pathname, '/auth/clients')) {
    return { projectId, page: 'clients' };
  }
  if (pathMatches(pathname, '/auth/audience')) {
    return { projectId, page: 'audience' };
  }
  if (
    pathMatches(pathname, '/auth/overview/create') ||
    pathMatches(pathname, '/auth/branding') ||
    pathMatches(pathname, '/apis/credentials/consent')
  ) {
    return { projectId, page: 'branding-wizard' };
  }
  if (pathMatches(pathname, '/auth/overview')) {
    return { projectId, page: 'branding-overview' };
  }
  if (pathMatches(pathname, '/apis')) {
    return { projectId, page: 'apis' };
  }
  return { projectId, page: 'other' };
}

export function advanceGoogleConsole(progress, address) {
  const doneSet = new Set();
  if (progress?.done && typeof progress.done[Symbol.iterator] === 'function') {
    for (const step of progress.done) {
      if (GOOGLE_SETUP_STEPS.includes(step)) doneSet.add(step);
    }
  }

  const seen = [];
  const seenSet = new Set();
  if (progress?.seen && typeof progress.seen[Symbol.iterator] === 'function') {
    for (const item of progress.seen) {
      if (typeof item === 'string' && GOOGLE_CONSOLE_PAGE_SET.has(item) && item !== 'other' && !seenSet.has(item)) {
        seenSet.add(item);
        seen.push(item);
      }
    }
  }

  const prevProjectId = isValidGoogleProjectId(progress?.projectId) ? progress.projectId : null;
  let signInRefused = Boolean(progress?.signInRefused);

  const parsed = readGoogleConsoleAddress(address);
  const { page } = parsed;

  let isConsoleHost = false;
  if (typeof address === 'string' && address.trim()) {
    try {
      const parsedUrl = new URL(address.trim());
      isConsoleHost = parsedUrl.protocol === 'https:' && parsedUrl.hostname.toLowerCase() === 'console.cloud.google.com';
    } catch {
      isConsoleHost = false;
    }
  }

  if (page === 'sign-in-refused') {
    signInRefused = true;
  } else if (isConsoleHost) {
    signInRefused = false;
  }

  // On `/projectcreate`, Google may carry an older `?project=` in the address bar;
  // only adopt `projectId` once the user is on a non-project-create page.
  const projectId =
    page !== 'project-create' && parsed.projectId
      ? parsed.projectId
      : prevProjectId;

  if (
    page !== 'project-create' &&
    Boolean(parsed.projectId) &&
    (seenSet.has('project-create') || PROJECT_PROOF_PAGES.has(page))
  ) {
    doneSet.add('project');
  }

  if (seenSet.has('enable-flow') && API_COMPLETION_PAGES.has(page)) {
    doneSet.add('apis');
  }

  if ((seenSet.has('branding-wizard') || seenSet.has('audience')) && AUTH_COMPLETION_PAGES.has(page)) {
    doneSet.add('auth_platform');
  }

  if (page !== 'other' && !seenSet.has(page)) {
    seenSet.add(page);
    seen.push(page);
  }

  return {
    done: GOOGLE_SETUP_STEPS.filter((step) => doneSet.has(step)),
    projectId,
    seen,
    signInRefused,
  };
}
