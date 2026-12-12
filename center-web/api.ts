import {
  CenterApiError,
  createCenterApi,
  createFetchCenterTransport,
} from '../web/src/center-admin/transport.ts';
import type { SetupRequest, SetupStatus } from '../web/src/center-admin/transport.ts';
import type {
  ApiError,
  LoginRequest,
  QrLoginChallengeResponse,
  QrLoginClaimResponse,
  SessionInfo,
} from '@e-launcher/center-contract';

export const webTransport = createFetchCenterTransport();
export { CenterApiError, createFetchCenterTransport };
export type {
  LoginRequest,
  QrLoginChallengeResponse,
  QrLoginClaimResponse,
  SessionInfo,
  SetupRequest,
  SetupStatus,
};

const centerApi = createCenterApi(webTransport);

// Setup and session probes run before CSRF is available. Neither may publish
// connection events or update a token before the caller checks for stale probes.
const BOOTSTRAP_TIMEOUT_MS = 10_000;

async function bootstrapRequest<T>(path: '/api/setup' | '/api/session', method: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  const controller = new AbortController();
  const forwardAbort = () => controller.abort();
  if (signal?.aborted) controller.abort();
  else signal?.addEventListener('abort', forwardAbort);
  const timer = setTimeout(() => controller.abort(), BOOTSTRAP_TIMEOUT_MS);
  try {
    const response = await fetch(path, {
      method,
      credentials: 'same-origin',
      cache: 'no-store',
      signal: controller.signal,
      headers: body === undefined ? undefined : { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    // Only the onboarding GET is optional on older centers.
    if (path === '/api/setup' && method === 'GET' && response.status === 404) return { required: false } as T;
    if (!response.ok) {
      const payload = (await response.json().catch(() => null)) as ApiError | null;
      throw new CenterApiError(
        payload?.error?.code || 'HTTP_ERROR',
        payload?.error?.message || `请求失败 (${response.status})`,
        response.status,
        payload?.error?.details,
      );
    }
    return (await response.json()) as T;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', forwardAbort);
  }
}

export const api = {
  getSetup: (signal?: AbortSignal) => bootstrapRequest<SetupStatus>('/api/setup', 'GET', undefined, signal),
  submitSetup: (body: SetupRequest) => bootstrapRequest<{ configured: boolean }>('/api/setup', 'POST', body),
  probeSession: (signal: AbortSignal) => bootstrapRequest<SessionInfo>('/api/session', 'GET', undefined, signal),
  async session() {
    const result = await centerApi.getSession();
    webTransport.setCsrfToken(result.csrfToken);
    return result;
  },
  async login(body: LoginRequest) {
    if (!webTransport.getCsrfToken()) {
      await api.session();
    }
    const result = await centerApi.login(body);
    webTransport.setCsrfToken(result.csrfToken);
    return result;
  },
  async logout() {
    await centerApi.logout();
    webTransport.setCsrfToken(null);
  },
  createQrLogin: centerApi.createQrLogin,
  async claimQrLogin(challengeId: string, browserSecret: string) {
    const result = await centerApi.claimQrLogin(challengeId, browserSecret);
    if (result.status === 'approved' && result.csrfToken) {
      webTransport.setCsrfToken(result.csrfToken);
    }
    return result;
  },
};
