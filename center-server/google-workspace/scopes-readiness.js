import {
  GOOGLE_PRODUCTS,
  GOOGLE_PRODUCT_INFO,
  googleApiEnableUrl,
  googleChoiceServices,
  googleMcpEndpointUrl,
  grantedGoogleProducts,
} from '../../center-contract/google-workspace.js';
import { listGoogleMcpTools } from './google-mcp-http.js';

export {
  GOOGLE_BASE_SCOPES,
  GOOGLE_CHOICE_SERVICES,
  GOOGLE_PRODUCTS,
  GOOGLE_PRODUCT_INFO,
  GOOGLE_SERVICES,
  GOOGLE_SERVICE_CHOICES,
  GOOGLE_SERVICE_INFO,
  googleApiEnableUrl,
  googleChoiceServices,
  googleChoices,
  googleSignInScopes,
  grantedGoogleChoices,
  grantedGoogleProducts,
} from '../../center-contract/google-workspace.js';

export async function checkGoogleServices({ http, accessToken, getAccessToken, grantedScopes, choices, projectId, signal }) {
  const granted = new Set(grantedGoogleProducts(grantedScopes));
  const selected = new Set(googleChoiceServices(choices));
  const probeSignal = AbortSignal.any([AbortSignal.timeout(10_000), ...(signal ? [signal] : [])]);
  return Promise.all(GOOGLE_PRODUCTS.filter(service => selected.has(service) || granted.has(service)).map(async service => {
    const label = GOOGLE_PRODUCT_INFO[service].label;
    if (!granted.has(service)) {
      return { service, state: 'needs-permission', detail: `This account hasn't granted ${label} access.` };
    }
    try {
      const { tools } = await listGoogleMcpTools({
        url: googleMcpEndpointUrl(service), product: service, accessToken, getAccessToken,
        fetchImpl: http, elicitationForm: service !== 'contacts', signal: probeSignal,
      });
      return {
        service, state: 'ready',
        detail: tools.length
          ? `${label} MCP tools are discoverable. Google still checks permissions and policy for each action.`
          : `${label} MCP is reachable, but Google did not list any tools for this grant.`,
      };
    } catch (error) {
      switch (error?.code) {
        case 'GOOGLE_API_DISABLED':
          return { service, state: 'api-disabled', detail: `Google reports an API required by ${label} MCP is disabled for this project.`, enableUrl: googleApiEnableUrl(service, projectId) };
        case 'GOOGLE_ADMIN_BLOCKED':
          return { service, state: 'blocked-by-admin', detail: `Google reports that an administrator blocked ${label} access.` };
        case 'GOOGLE_SCOPE_DENIED':
          return { service, state: 'needs-permission', detail: `Google did not accept the granted permissions for ${label} MCP.` };
        case 'GOOGLE_INVALID_CLIENT':
          return {
            service,
            state: 'invalid-client',
            detail: 'Google rejected this OAuth client for MCP access. Create a Web application OAuth client with "Use this client for an AI-powered agent" enabled and import it in Center.',
          };
        case 'GOOGLE_FORBIDDEN':
          return {
            service,
            state: 'error',
            detail: `Google rejected ${label} MCP discovery (HTTP 403). Verify that the Web OAuth client was created with "Use this client for an AI-powered agent" checked and both the MCP API and base API are enabled in the same Google Cloud project.`,
          };
        case 'GOOGLE_RATE_LIMITED':
          return { service, state: 'error', detail: 'Google limited discovery requests. Check again later.' };
        default:
          return { service, state: 'error', detail: `Couldn't verify ${label} MCP discovery${error?.status ? ` (HTTP ${error.status})` : ''}.` };
      }
    }
  }));
}
