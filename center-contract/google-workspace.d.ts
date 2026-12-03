export declare const GOOGLE_WORKSPACE_INSTALLATION_ID: 'builtin.google-workspace';
export declare const GOOGLE_WORKSPACE_DATA_BOUNDARY: 'google-workspace';
export declare const GOOGLE_WORKSPACE_RULE_SOURCE_TYPE: 'google-workspace-rule';
export declare const GOOGLE_WORKSPACE_ASSISTANT_SOURCE_TYPE: 'google-workspace-assistant';
export declare const GOOGLE_WORKSPACE_DESENSITIZED_PREVIEW: string;

export declare const GOOGLE_ASSISTANT_POLL_HEADER: 'x-pibot-google-assistant';
export declare const GOOGLE_ASSISTANT_POLL_VALUE: 'batch-v1';
export declare const GOOGLE_ASSISTANT_BOARD_RESULT_KIND: 'proactive-google';
export declare const GOOGLE_ASSISTANT_DESENSITIZED_PREVIEW: string;
export declare const GOOGLE_ASSISTANT_DESENSITIZED_BOARD_SUMMARY: string;
export declare const GOOGLE_APPROVAL_PRESENTATION_KIND: 'google-approval';
export declare const GOOGLE_APPROVAL_ACTION: 'respondGoogleApproval';
export declare const GOOGLE_SETUP_INSTALLATION_ID: 'host.google-setup';
export declare const GOOGLE_SETUP_PRESENTATION_KIND: 'google-setup';

export declare const GOOGLE_MCP_PROTOCOL_VERSION: '2026-07-28';

export type GoogleProduct = 'gmail' | 'calendar' | 'drive' | 'docs' | 'sheets' | 'contacts';
export type GoogleService = GoogleProduct;
export type GoogleServiceChoice = 'gmail' | 'calendar' | 'files' | 'contacts';
export type GoogleServiceReadinessState =
  | 'ready'
  | 'needs-permission'
  | 'api-disabled'
  | 'blocked-by-admin'
  | 'invalid-client'
  | 'error';

export interface GoogleProductInfo {
  readonly id: GoogleProduct;
  readonly label: string;
  readonly origin: string;
  readonly interactivePath: '/mcp/v1';
  readonly selfPath: '/mcp/v1self' | null;
  readonly mcpApi: string | null;
  readonly baseApi: string;
  readonly scopes: readonly string[];
  readonly acceptedScopes: readonly string[];
}

export declare const GOOGLE_PRODUCTS: readonly GoogleProduct[];
export declare const GOOGLE_SERVICES: readonly GoogleService[];
export declare const GOOGLE_SERVICE_CHOICES: readonly GoogleServiceChoice[];
export declare const GOOGLE_CHOICE_SERVICES: Readonly<Record<GoogleServiceChoice, readonly GoogleProduct[]>>;
export declare const GOOGLE_PRODUCT_INFO: Readonly<Record<GoogleProduct, GoogleProductInfo>>;
export declare const GOOGLE_SERVICE_INFO: Readonly<Record<GoogleService, GoogleProductInfo>>;
export declare const GOOGLE_BASE_SCOPES: readonly string[];

export declare const GOOGLE_TOOL_SEPARATOR: '__';
export declare const GOOGLE_BLOCKED_UPSTREAM_TOOLS: readonly string[];
export declare const GOOGLE_PEOPLE_ALLOWED_TOOLS: readonly string[];
export declare const GOOGLE_ASSISTANT_ALLOWED_TOOLS: readonly string[];
export declare const DEFAULT_GOOGLE_ASSISTANT_SOUL: string;

export declare function formatGoogleToolName(product: GoogleProduct, upstreamName: string): string;
export declare function parseGoogleToolName(name: string): { product: GoogleProduct; upstreamName: string } | null;
export declare function googleChoices(choices: Iterable<string>): GoogleServiceChoice[];
export declare function googleChoiceServices(choices: Iterable<string>): GoogleProduct[];
export declare function googleSignInScopes(choices: Iterable<string>): string[];
export declare function grantedGoogleProducts(grantedScopes: Iterable<string>): GoogleProduct[];
export declare function grantedGoogleChoices(grantedScopes: Iterable<string>): GoogleServiceChoice[];
export declare function googleMcpEndpointUrl(product: GoogleProduct, mode?: 'interactive' | 'self'): string | null;
export declare function googleConsoleApiIds(choices: Iterable<string>): string[];
export declare function googleEnableApisUrl(choices: Iterable<string>, projectId?: string): string;
export declare function googleOAuthClientsUrl(projectId?: string): string;
export declare function googleApiEnableUrl(product: GoogleProduct, projectId?: string): string;
