import { Hono } from 'hono';
import type { Context } from 'hono';
import { getCookie, setCookie, deleteCookie } from 'hono/cookie';
import type { AuthRequest, OAuthHelpers } from '@cloudflare/workers-oauth-provider';
import { debug } from './config.js';
import type { Env } from './types.js';
import {
  DEFAULT_OAUTH_CLIENT_ID,
  OAUTH_STATE_TTL_SECONDS,
  safeKvGet,
} from './shared.js';
import {
  beginAuthorization,
  generatePkcePair,
  submitConsent,
  toFetchResponse,
  type ConsentOptions,
  type ConsentOutcome,
  type OAuthStateStore,
  HTTP_STATUS_BAD_REQUEST,
  firstValidEndpoint,
  MESSAGE_INVALID_ENDPOINT,
  type AbsmartlyEndpoint,
  tryParseAbsmartlyEndpoint,
} from './oauth/index.js';

type OAuthBindings = Env & { OAUTH_PROVIDER: OAuthHelpers };
type OAuthContext = Context<{ Bindings: OAuthBindings }>;
type AbsmartlyAuthRequest = AuthRequest;

const AUTHORIZE_PATH = '/authorize';
const HOST_COOKIE_PREFIX = 'host';
// One cookie per upstream login, named after its state token, so parallel logins in the
// same browser don't overwrite each other's binding.
const CALLBACK_COOKIE_NAME_PREFIX = 'absmartly-oauth-cb-';
const ENDPOINT_QUERY_PARAM = 'absmartly-endpoint';
const ENDPOINT_HEADER = 'x-absmartly-endpoint';
// 0.10.x defaults completeAuthorization to revoking every other grant for the same
// user+client. A user can hold concurrent grants for the same client against different
// ABsmartly endpoints (#42 keys approvals per endpoint) or on a second device with a
// fixed-redirect-URI CIMD client; keep 0.0.5's behaviour of leaving those grants alone.
const REVOKE_EXISTING_GRANTS_ON_NEW_LOGIN = false;
// The worker is a gateway to the ABsmartly backend here: a backend failure is reported as
// 502, not 500, so it is not mistaken for a worker bug.
const HTTP_STATUS_BAD_GATEWAY = 502;
const MESSAGE_TOKEN_EXCHANGE_FAILED = 'Token exchange with ABsmartly failed';
const MESSAGE_USERINFO_FAILED = 'Failed to fetch user identity from ABsmartly';
// Bounds what an upstream error page (e.g. a WAF HTML page) adds to logs and responses.
const MAX_UPSTREAM_ERROR_CHARS = 300;
// RFC 6749 section 5.2: error and error_description are printable ASCII.
const OAUTH_ERROR_TEXT = /^[\x20-\x7e]*$/;

interface UpstreamFailure {
  status: number;
  error?: string;
  errorDescription?: string;
  bodySnippet?: string;
}

function truncate(text: string): string {
  return text.length > MAX_UPSTREAM_ERROR_CHARS ? `${text.slice(0, MAX_UPSTREAM_ERROR_CHARS)}...` : text;
}

function oauthErrorField(value: unknown): string | undefined {
  return typeof value === 'string' && OAUTH_ERROR_TEXT.test(value) ? truncate(value) : undefined;
}

// Reads a failed backend response into fields that are safe to log: the backend's OAuth
// error and description, or a bounded snippet of a non-OAuth body. The request is never
// included, so codes, verifiers and secrets cannot reach the logs.
async function describeUpstreamFailure(response: Response): Promise<UpstreamFailure> {
  const text = await response.text().catch(() => '');
  try {
    const body = JSON.parse(text) as { error?: unknown; error_description?: unknown };
    const error = oauthErrorField(body?.error);
    if (error) return { status: response.status, error, errorDescription: oauthErrorField(body.error_description) };
  } catch {
    // Not JSON: fall through to the snippet.
  }
  return { status: response.status, bodySnippet: truncate(text) };
}

function upstreamFailureMessage(message: string, failure: UpstreamFailure): string {
  const reason = failure.error
    ? `${failure.error}${failure.errorDescription ? `: ${failure.errorDescription}` : ''}`
    : `HTTP ${failure.status}`;
  return `${message} (${reason}). Please restart the connection from your MCP client.`;
}

function kvStateStore(kv: KVNamespace): OAuthStateStore {
  return {
    get: (key) => kv.get(key),
    put: (key, value, ttlSeconds) => kv.put(key, value, { expirationTtl: ttlSeconds }),
    delete: (key) => kv.delete(key),
  };
}

export class ABsmartlyOAuthHandler extends Hono<{ Bindings: OAuthBindings }> {
  // The resource parameter may repeat (RFC 8707); use the first that names an endpoint.
  private extractEndpointFromResource(resourceParam: string | string[] | null | undefined): string | null {
    const resources = Array.isArray(resourceParam) ? resourceParam : resourceParam ? [resourceParam] : [];
    for (const resource of resources) {
      try {
        const endpoint = new URL(resource).searchParams.get(ENDPOINT_QUERY_PARAM);
        if (endpoint) return endpoint;
      } catch {
        continue;
      }
    }
    return null;
  }

  private consentOptions(c: OAuthContext): ConsentOptions<AbsmartlyAuthRequest> {
    return {
      store: kvStateStore(c.env.OAUTH_KV),
      formAction: AUTHORIZE_PATH,
      lookupClient: (clientId) => c.env.OAUTH_PROVIDER.lookupClient(clientId),
      requireEndpoint: true,
      rememberApprovals: true,
      // Runs before the transaction is discarded, so a failed write leaves the
      // transaction (and its binding cookie) in place for the client to retry.
      onApprove: async (authRequest, _endpoint, parsed) => {
        // apiUrl, not the base URL: it is parsed again when read back.
        await c.env.OAUTH_KV.put(
          `oauth_endpoint:client:${authRequest.clientId}`,
          (parsed as AbsmartlyEndpoint).apiUrl,
          { expirationTtl: OAUTH_STATE_TTL_SECONDS }
        );
      },
    };
  }

  private async finishConsent(c: OAuthContext, outcome: ConsentOutcome<AbsmartlyAuthRequest>): Promise<Response> {
    if (outcome.type === 'respond') return toFetchResponse(outcome.response);
    const response = await this.redirectToAbsmartlyOAuth(c, outcome.authRequest, outcome.absmartlyEndpoint as AbsmartlyEndpoint);
    for (const cookie of outcome.setCookies) response.headers.append('Set-Cookie', cookie);
    return response;
  }

  constructor() {
    super();

    this.use('*', async (c, next) => {
      debug(`ABsmartlyOAuthHandler: ${c.req.method} ${c.req.url}`);
      await next();
    });

    this.get(AUTHORIZE_PATH, async (c) => {
      const url = new URL(c.req.url);
      let authRequest: AbsmartlyAuthRequest;
      try {
        authRequest = await c.env.OAUTH_PROVIDER.parseAuthRequest(c.req.raw);
      } catch (e) {
        debug('Failed to parse authorization request:', e);
        return c.text('Invalid authorization request', HTTP_STATUS_BAD_REQUEST);
      }

      // The first request source that parses wins; an invalid one is reported
      // (as rejected) without hiding a valid lower-priority source.
      const requested = firstValidEndpoint([
        this.extractEndpointFromResource(authRequest.resource),
        url.searchParams.get(ENDPOINT_QUERY_PARAM),
        c.req.header(ENDPOINT_HEADER),
      ]);
      // Whenever a higher-priority request source was rejected, it is passed
      // as the explicit endpoint, with the substitute (a valid lower-priority
      // source, or else the stored mapping) as the fallback: consent then
      // shows the "was ignored" notice and does not auto-approve.
      // apiUrl: beginAuthorization parses it again, and a base URL ending in
      // "/v1" would lose that segment (https://h/tenant/v1 -> https://h/tenant).
      const valid = requested.endpoint?.apiUrl ?? null;
      const substitute = valid ?? await safeKvGet(c.env.OAUTH_KV, `oauth_endpoint:client:${authRequest.clientId}`);

      const outcome = await beginAuthorization(
        {
          authRequest,
          endpoint: requested.rejected ?? valid,
          fallbackEndpoint: requested.rejected || !valid ? substitute : null,
          cookieHeader: c.req.header('Cookie'),
        },
        this.consentOptions(c),
      );
      return this.finishConsent(c, outcome);
    });

    this.post(AUTHORIZE_PATH, async (c) => {
      let formData;
      try {
        formData = await c.req.formData();
      } catch (e) {
        debug('Failed to parse form data:', e);
        return c.text('Invalid form data', HTTP_STATUS_BAD_REQUEST);
      }
      const outcome = await submitConsent<AbsmartlyAuthRequest>(
        {
          form: {
            action: formData.get('action') as string | null,
            transactionId: formData.get('transaction_id') as string | null,
            endpoint: formData.get('absmartly_endpoint') as string | null,
          },
          cookieHeader: c.req.header('Cookie'),
        },
        this.consentOptions(c),
      );
      return this.finishConsent(c, outcome);
    });

    this.get('/oauth/callback', async (c) => {
      const env = c.env;
      const url = new URL(c.req.url);

      const code = url.searchParams.get('code');
      const state = url.searchParams.get('state');
      const error = url.searchParams.get('error');

      if (error) {
        debug('OAuth callback error:', error);
        return c.text(`OAuth error: ${error}`, 400);
      }

      if (!code || !state) {
        return c.text('Missing code or state parameter', 400);
      }

      let storedState: string | null;
      try {
        storedState = await env.OAUTH_KV.get(`oauth:state:${state}`);
      } catch (e) {
        console.error('Failed to read OAuth state from KV:', e);
        return c.text('Service temporarily unavailable, please try again', 503);
      }
      if (!storedState) {
        debug('Invalid or expired state token:', state);
        return c.text('Invalid or expired state', 400);
      }

      let oauthReqInfo;
      try {
        oauthReqInfo = JSON.parse(storedState);
      } catch (e) {
        debug('Failed to parse stored state:', e);
        return c.text('Invalid state data', 400);
      }

      const callbackCookieName = `${CALLBACK_COOKIE_NAME_PREFIX}${state}`;
      const browserBinding = getCookie(c, callbackCookieName, HOST_COOKIE_PREFIX);
      if (!oauthReqInfo.browserBinding || browserBinding !== oauthReqInfo.browserBinding) {
        debug('OAuth callback browser binding mismatch');
        return c.text('This login was started in a different browser, please restart the connection from your MCP client', 400);
      }

      try {
        await env.OAUTH_KV.delete(`oauth:state:${state}`);
      } catch (e) {
        console.warn('Failed to delete OAuth state token (non-critical):', e);
      }
      deleteCookie(c, callbackCookieName, { prefix: HOST_COOKIE_PREFIX, path: '/', secure: true });

      const absmartlyEndpoint = oauthReqInfo.absmartlyEndpoint;
      if (!absmartlyEndpoint) {
        debug('No absmartlyEndpoint in stored state');
        return c.text('Missing ABsmartly endpoint in OAuth state', 400);
      }
      const parsedEndpoint = tryParseAbsmartlyEndpoint(absmartlyEndpoint);
      if (!parsedEndpoint) return c.text(MESSAGE_INVALID_ENDPOINT, HTTP_STATUS_BAD_REQUEST);
      const cleanEndpoint = parsedEndpoint.baseUrl;
      const tokenUrl = `${cleanEndpoint}/auth/oauth/token`;
      const tokenBody = new URLSearchParams({
        grant_type: 'authorization_code',
        client_id: env.ABSMARTLY_OAUTH_CLIENT_ID || DEFAULT_OAUTH_CLIENT_ID,
        code: code,
        redirect_uri: `${url.origin}/oauth/callback`,
      });

      if (oauthReqInfo.codeVerifier) {
        tokenBody.set('code_verifier', oauthReqInfo.codeVerifier);
      }

      if (env.ABSMARTLY_OAUTH_CLIENT_SECRET) {
        tokenBody.set('client_secret', env.ABSMARTLY_OAUTH_CLIENT_SECRET);
      }

      debug('Exchanging code with ABsmartly:', tokenUrl);

      let tokenResponse: Response;
      try {
        tokenResponse = await fetch(tokenUrl, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
            'Accept': 'application/json',
          },
          body: tokenBody,
        });
      } catch (e) {
        console.error('ABsmartly token exchange request failed:', { tokenUrl, error: e instanceof Error ? e.message : String(e) });
        return c.text(`${MESSAGE_TOKEN_EXCHANGE_FAILED}. Please restart the connection from your MCP client.`, HTTP_STATUS_BAD_GATEWAY);
      }

      if (!tokenResponse.ok) {
        const failure = await describeUpstreamFailure(tokenResponse);
        console.error('ABsmartly token exchange failed:', { tokenUrl, ...failure });
        return c.text(upstreamFailureMessage(MESSAGE_TOKEN_EXCHANGE_FAILED, failure), HTTP_STATUS_BAD_GATEWAY);
      }

      const tokenData = await tokenResponse.json() as { access_token: string; api_key?: string; absmartly_api_key?: string };
      debug('Token exchange successful');

      const userInfoUrl = `${cleanEndpoint}/auth/oauth/userinfo`;
      let userInfo: any;
      try {
        const userInfoResponse = await fetch(userInfoUrl, {
          method: 'GET',
          headers: {
            'Authorization': `Bearer ${tokenData.access_token}`,
            'Accept': 'application/json',
          },
        });
        if (!userInfoResponse.ok) {
          const failure = await describeUpstreamFailure(userInfoResponse);
          console.error('ABsmartly userinfo request failed:', { userInfoUrl, ...failure });
          return c.text(MESSAGE_USERINFO_FAILED, 500);
        }
        userInfo = await userInfoResponse.json();
        debug('userinfo response keys:', Object.keys(userInfo || {}));
      } catch (error) {
        console.error('ABsmartly userinfo request error:', { userInfoUrl, error: error instanceof Error ? error.message : String(error) });
        return c.text(MESSAGE_USERINFO_FAILED, 500);
      }

      const finalEmail: string = userInfo?.email || userInfo?.sub;
      const finalName: string = userInfo?.name ||
        [userInfo?.given_name, userInfo?.family_name].filter(Boolean).join(' ').trim() ||
        finalEmail;
      const finalUserId: string = userInfo?.sub ||
        (userInfo?.absmartly_user_id != null ? String(userInfo.absmartly_user_id) : '') ||
        finalEmail;

      if (!finalEmail) {
        debug('No email/sub in userinfo response:', userInfo);
        return c.text('Authentication failed: no user identity found', 400);
      }

      debug('Extracted user details:', { email: finalEmail, name: finalName, userId: finalUserId });

      const apiEndpoint = parsedEndpoint.apiUrl;

      let result;
      try {
        result = await env.OAUTH_PROVIDER.completeAuthorization({
          request: oauthReqInfo.authRequest,
          userId: finalUserId,
          metadata: {},
          scope: oauthReqInfo.authRequest.scope,
          props: {
            email: finalEmail,
            name: finalName,
            absmartly_endpoint: apiEndpoint,
            oauth_jwt: tokenData.access_token,
            user_id: finalUserId,
            absmartly_api_key: tokenData.api_key || tokenData.absmartly_api_key || undefined
          },
          revokeExistingGrants: REVOKE_EXISTING_GRANTS_ON_NEW_LOGIN
        });
      } catch (e) {
        debug('Failed to complete authorization:', e);
        return c.text('Authorization failed', 500);
      }

      return c.redirect(result.redirectTo);
    });
  }

  private async redirectToAbsmartlyOAuth(c: OAuthContext, authRequest: AbsmartlyAuthRequest, endpoint: AbsmartlyEndpoint) {
    const url = new URL(c.req.url);
    const env = c.env;

    debug(`ABsmartly endpoint for OAuth redirect: ${endpoint.baseUrl}`);

    const cleanEndpoint = endpoint.baseUrl;
    const { codeVerifier, codeChallenge } = await generatePkcePair();
    const stateToken = crypto.randomUUID();
    const browserBinding = crypto.randomUUID();
    const stateData = {
      authRequest,
      // apiUrl: the callback parses it again (see beginAuthorization).
      absmartlyEndpoint: endpoint.apiUrl,
      codeVerifier,
      browserBinding,
    };

    try {
      await env.OAUTH_KV.put(
        `oauth:state:${stateToken}`,
        JSON.stringify(stateData),
        { expirationTtl: OAUTH_STATE_TTL_SECONDS }
      );
    } catch (error) {
      console.error('Failed to store OAuth state token:', error);
      return new Response('Service temporarily unavailable', { status: 503 });
    }

    const absmartlyOAuthUrl = new URL(`${cleanEndpoint}/auth/oauth/authorize`);
    absmartlyOAuthUrl.searchParams.set('client_id', env.ABSMARTLY_OAUTH_CLIENT_ID || DEFAULT_OAUTH_CLIENT_ID);
    absmartlyOAuthUrl.searchParams.set('redirect_uri', `${url.origin}/oauth/callback`);
    absmartlyOAuthUrl.searchParams.set('scope', 'mcp:access');
    absmartlyOAuthUrl.searchParams.set('response_type', 'code');
    absmartlyOAuthUrl.searchParams.set('state', stateToken);
    absmartlyOAuthUrl.searchParams.set('code_challenge', codeChallenge);
    absmartlyOAuthUrl.searchParams.set('code_challenge_method', 'S256');

    // Set only after consent was given, so /oauth/callback can require that the browser
    // finishing the login is the one that approved it (MCP security best practices).
    setCookie(c, `${CALLBACK_COOKIE_NAME_PREFIX}${stateToken}`, browserBinding, {
      prefix: HOST_COOKIE_PREFIX,
      path: '/',
      httpOnly: true,
      secure: true,
      sameSite: 'Lax',
      maxAge: OAUTH_STATE_TTL_SECONDS
    });
    return c.redirect(absmartlyOAuthUrl.toString());
  }
}
