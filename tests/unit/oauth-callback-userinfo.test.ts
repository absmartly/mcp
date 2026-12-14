import assert from 'node:assert';
import { ABsmartlyOAuthHandler } from '../../src/absmartly-oauth-handler';

class MockKv {
  store = new Map<string, string>();
  async get(key: string): Promise<string | null> { return this.store.get(key) ?? null; }
  async put(key: string, value: string, _opts?: any): Promise<void> { this.store.set(key, value); }
  async delete(key: string): Promise<void> { this.store.delete(key); }
}

interface FetchCall {
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: string;
}

function installFetchMock(responses: Array<(call: FetchCall) => { status: number; body: any }>): {
  restore: () => void;
  calls: FetchCall[];
} {
  const calls: FetchCall[] = [];
  const original = globalThis.fetch;
  let i = 0;
  globalThis.fetch = (async (input: any, init: any = {}) => {
    const url = typeof input === 'string' ? input : input.url;
    const headers: Record<string, string> = {};
    const reqHeaders = init.headers || {};
    if (reqHeaders instanceof Headers) {
      reqHeaders.forEach((v: string, k: string) => { headers[k.toLowerCase()] = v; });
    } else {
      for (const [k, v] of Object.entries(reqHeaders)) headers[k.toLowerCase()] = String(v);
    }
    const call: FetchCall = {
      url,
      method: init.method || 'GET',
      headers,
      body: typeof init.body === 'string' ? init.body : init.body?.toString(),
    };
    calls.push(call);
    if (i >= responses.length) throw new Error(`unexpected extra fetch to ${url}`);
    const responder = responses[i++];
    const { status, body } = responder(call);
    return new Response(typeof body === 'string' ? body : JSON.stringify(body), {
      status,
      headers: { 'Content-Type': 'application/json' },
    });
  }) as any;
  return { restore: () => { globalThis.fetch = original; }, calls };
}

function makeOAuthProvider(captured: { auth?: any }) {
  return {
    parseAuthRequest: async () => ({}),
    lookupClient: async () => ({}),
    completeAuthorization: async (opts: any) => {
      captured.auth = opts;
      return { redirectTo: 'https://client.example/cb?code=worker-code' };
    },
  };
}

async function setupCallback(opts: {
  storedState: any;
  state?: string;
  code?: string;
  endpoint?: string;
}): Promise<{
  handler: ABsmartlyOAuthHandler;
  kv: MockKv;
  env: any;
  captured: { auth?: any };
  state: string;
  code: string;
}> {
  const handler = new ABsmartlyOAuthHandler();
  const kv = new MockKv();
  const captured: { auth?: any } = {};
  const state = opts.state || 'test-state';
  const code = opts.code || 'backend-auth-code';
  const browserBinding = 'test-browser-binding';
  await kv.put(`oauth:state:${state}`, JSON.stringify({ browserBinding, ...opts.storedState }));
  const env = {
    OAUTH_KV: kv,
    ABSMARTLY_OAUTH_CLIENT_ID: 'mcp-absmartly-universal',
    ABSMARTLY_OAUTH_CLIENT_SECRET: 'test-secret',
    OAUTH_PROVIDER: makeOAuthProvider(captured),
  };
  return { handler, kv, env, captured, state, code };
}

const CALLBACK_COOKIE_PREFIX = '__Host-absmartly-oauth-cb-';

function callbackRequest(state: string, code: string, browserBinding: string | null = 'test-browser-binding'): Request {
  const headers: Record<string, string> = {};
  if (browserBinding !== null) headers.Cookie = `${CALLBACK_COOKIE_PREFIX}${state}=${browserBinding}`;
  return new Request(`https://mcp.absmartly.com/oauth/callback?code=${code}&state=${state}`, { headers });
}

export default async function run() {
  let passed = 0;
  let failed = 0;
  const details: Array<{ name: string; status: string; error?: string }> = [];

  async function asyncTest(name: string, fn: () => Promise<void>) {
    try { await fn(); passed++; details.push({ name, status: 'PASS' }); }
    catch (e: any) { failed++; details.push({ name, status: 'FAIL', error: e.message }); }
  }

  await asyncTest('callback fetches /userinfo with the access_token bearer and uses the result', async () => {
    const { handler, env, captured, state, code } = await setupCallback({
      storedState: {
        authRequest: { clientId: 'cli', scope: ['mcp:access'], redirectUri: 'https://client.example/cb' },
        absmartlyEndpoint: 'https://demo.absmartly.com',
        codeVerifier: 'v'.repeat(43),
      },
      state: 's-userinfo',
      code: 'c-userinfo',
    });

    const mock = installFetchMock([
      // 1st call: token exchange
      (call) => {
        assert.ok(call.url.endsWith('/auth/oauth/token'));
        assert.strictEqual(call.method, 'POST');
        assert.ok(call.body!.includes('code_verifier=' + 'v'.repeat(43)),
          'token request must replay the stored PKCE verifier');
        return { status: 200, body: { access_token: 'opaque-or-jwt-token-no-claims' } };
      },
      // 2nd call: userinfo
      (call) => {
        assert.ok(call.url.endsWith('/auth/oauth/userinfo'),
          `expected /userinfo call, got ${call.url}`);
        assert.strictEqual(call.method, 'GET');
        assert.strictEqual(call.headers['authorization'], 'Bearer opaque-or-jwt-token-no-claims');
        return {
          status: 200,
          body: {
            sub: '42',
            email: 'alice@example.com',
            given_name: 'Alice',
            family_name: 'Smith',
            absmartly_user_id: 42,
          },
        };
      },
    ]);

    try {
      const req = callbackRequest(state, code);
      const res = await handler.fetch(req, env);
      assert.strictEqual(res.status, 302, `expected 302, got ${res.status}: ${await res.text()}`);
      assert.strictEqual(mock.calls.length, 2, 'expected exactly token + userinfo calls');
      assert.ok(captured.auth, 'completeAuthorization was not called');
      assert.strictEqual(captured.auth.userId, '42');
      assert.strictEqual(captured.auth.props.email, 'alice@example.com');
      assert.strictEqual(captured.auth.props.name, 'Alice Smith');
      assert.strictEqual(captured.auth.props.user_id, '42');
      assert.strictEqual(captured.auth.revokeExistingGrants, false,
        'a new login must not revoke this user\'s other grants for the same client (e.g. a different ABsmartly endpoint, or a second device)');
    } finally {
      mock.restore();
    }
  });

  await asyncTest('callback works when token has no JWT claims (regression: opaque tokens)', async () => {
    const { handler, env, captured, state, code } = await setupCallback({
      storedState: {
        authRequest: { clientId: 'cli', scope: ['mcp:access'], redirectUri: 'https://x/cb' },
        absmartlyEndpoint: 'https://demo.absmartly.com',
        codeVerifier: 'v'.repeat(43),
      },
      state: 's-opaque',
    });

    const mock = installFetchMock([
      () => ({ status: 200, body: { access_token: 'completely-opaque-not-a-jwt' } }),
      () => ({ status: 200, body: { sub: '7', email: 'bob@example.com' } }),
    ]);

    try {
      const req = callbackRequest(state, code);
      const res = await handler.fetch(req, env);
      assert.strictEqual(res.status, 302);
      assert.strictEqual(captured.auth.props.email, 'bob@example.com');
      assert.strictEqual(captured.auth.props.name, 'bob@example.com',
        'name falls back to email when userinfo has no given/family name');
    } finally {
      mock.restore();
    }
  });

  await asyncTest('callback returns 500 when /userinfo fails', async () => {
    const { handler, env, state, code } = await setupCallback({
      storedState: {
        authRequest: { clientId: 'cli', scope: ['mcp:access'], redirectUri: 'https://x/cb' },
        absmartlyEndpoint: 'https://demo.absmartly.com',
        codeVerifier: 'v'.repeat(43),
      },
      state: 's-userinfo-fail',
    });

    const mock = installFetchMock([
      () => ({ status: 200, body: { access_token: 'token' } }),
      () => ({ status: 401, body: { error: 'invalid_token' } }),
    ]);

    try {
      const req = callbackRequest(state, code);
      const res = await handler.fetch(req, env);
      assert.strictEqual(res.status, 500);
      assert.ok((await res.text()).toLowerCase().includes('user identity'));
    } finally {
      mock.restore();
    }
  });

  await asyncTest('callback returns 400 when /userinfo response has no email/sub', async () => {
    const { handler, env, state, code } = await setupCallback({
      storedState: {
        authRequest: { clientId: 'cli', scope: ['mcp:access'], redirectUri: 'https://x/cb' },
        absmartlyEndpoint: 'https://demo.absmartly.com',
        codeVerifier: 'v'.repeat(43),
      },
      state: 's-noemail',
    });

    const mock = installFetchMock([
      () => ({ status: 200, body: { access_token: 'token' } }),
      () => ({ status: 200, body: { absmartly_user_id: 99 } }),
    ]);

    try {
      const req = callbackRequest(state, code);
      const res = await handler.fetch(req, env);
      assert.strictEqual(res.status, 400);
    } finally {
      mock.restore();
    }
  });

  async function captureConsoleError<T>(fn: () => Promise<T>): Promise<{ result: T; logged: string }> {
    const original = console.error;
    const lines: string[] = [];
    console.error = (...args: any[]) => { lines.push(args.map((a) => typeof a === 'string' ? a : JSON.stringify(a)).join(' ')); };
    try {
      return { result: await fn(), logged: lines.join('\n') };
    } finally {
      console.error = original;
    }
  }

  const SECRET_VERIFIER = 'q'.repeat(43);

  await asyncTest('failed token exchange logs the backend OAuth error and returns 502 naming it, without leaking secrets', async () => {
    const { handler, env, captured, state, code } = await setupCallback({
      storedState: {
        authRequest: { clientId: 'cli', scope: ['mcp:access'], redirectUri: 'https://x/cb' },
        absmartlyEndpoint: 'https://demo.absmartly.com/v1',
        codeVerifier: SECRET_VERIFIER,
      },
      state: 's-token-fail',
      code: 'c-secret-code',
    });
    const mock = installFetchMock([
      () => ({ status: 401, body: { error: 'invalid_client', error_description: 'Client authentication failed' } }),
    ]);
    try {
      const { result: res, logged } = await captureConsoleError(() => handler.fetch(callbackRequest(state, code), env));
      const text = await res.text();
      assert.strictEqual(res.status, 502);
      assert.ok(text.includes('Token exchange with ABsmartly failed'), text);
      assert.ok(text.includes('invalid_client: Client authentication failed'), text);
      assert.ok(logged.includes('"status":401'), logged);
      assert.ok(logged.includes('invalid_client'), logged);
      assert.ok(logged.includes('https://demo.absmartly.com/auth/oauth/token'), logged);
      for (const secret of [code, SECRET_VERIFIER, env.ABSMARTLY_OAUTH_CLIENT_SECRET]) {
        assert.ok(!logged.includes(secret), 'logs must not contain the code, verifier or client secret');
        assert.ok(!text.includes(secret), 'the response must not contain the code, verifier or client secret');
      }
      assert.strictEqual(captured.auth, undefined, 'no MCP grant may be issued');
    } finally {
      mock.restore();
    }
  });

  await asyncTest('failed token exchange with a non-OAuth body logs a bounded snippet and reports the HTTP status', async () => {
    const { handler, env, state, code } = await setupCallback({
      storedState: {
        authRequest: { clientId: 'cli', scope: ['mcp:access'], redirectUri: 'https://x/cb' },
        absmartlyEndpoint: 'https://demo.absmartly.com',
        codeVerifier: SECRET_VERIFIER,
      },
      state: 's-token-html',
    });
    const page = `<html>${'x'.repeat(5000)}</html>`;
    const mock = installFetchMock([() => ({ status: 403, body: page })]);
    try {
      const { result: res, logged } = await captureConsoleError(() => handler.fetch(callbackRequest(state, code), env));
      const text = await res.text();
      assert.strictEqual(res.status, 502);
      assert.ok(text.includes('HTTP 403'), text);
      assert.ok(!text.includes('<html>'), 'an upstream HTML page must not be echoed to the user');
      assert.ok(logged.includes('<html>'), 'the snippet is logged for diagnosis');
      assert.ok(logged.length < 1000, `log must be bounded, got ${logged.length} chars`);
    } finally {
      mock.restore();
    }
  });

  await asyncTest('token exchange network failure returns 502 and is logged', async () => {
    const { handler, env, state, code } = await setupCallback({
      storedState: {
        authRequest: { clientId: 'cli', scope: ['mcp:access'], redirectUri: 'https://x/cb' },
        absmartlyEndpoint: 'https://demo.absmartly.com',
        codeVerifier: SECRET_VERIFIER,
      },
      state: 's-token-network',
    });
    const original = globalThis.fetch;
    globalThis.fetch = (async () => { throw new Error('connection refused'); }) as any;
    try {
      const { result: res, logged } = await captureConsoleError(() => handler.fetch(callbackRequest(state, code), env));
      assert.strictEqual(res.status, 502);
      assert.ok(logged.includes('connection refused'), logged);
    } finally {
      globalThis.fetch = original;
    }
  });

  for (const [label, cookie] of [['missing', null], ['mismatched', 'attacker-binding']] as const) {
    await asyncTest(`callback with ${label} browser binding is rejected before any backend call`, async () => {
      const { handler, env, kv, captured, state, code } = await setupCallback({
        storedState: {
          authRequest: { clientId: 'cli', scope: ['mcp:access'], redirectUri: 'https://claude.ai/api/mcp/auth_callback' },
          absmartlyEndpoint: 'https://demo.absmartly.com',
          codeVerifier: 'v'.repeat(43),
        },
        state: `s-${label}`,
      });
      const mock = installFetchMock([]);
      try {
        const res = await handler.fetch(callbackRequest(state, code, cookie), env);
        assert.strictEqual(res.status, 400);
        assert.strictEqual(mock.calls.length, 0, 'the backend code must not be exchanged');
        assert.strictEqual(captured.auth, undefined, 'no MCP grant may be issued');
        assert.ok(kv.store.has(`oauth:state:${state}`), 'the real browser must still be able to finish the login');
      } finally {
        mock.restore();
      }
    });
  }

  return {
    success: failed === 0,
    message: `${passed} passed, ${failed} failed`,
    testCount: passed + failed,
    details,
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  run().then((result) => {
    console.log(JSON.stringify(result, null, 2));
    process.exit(result.success ? 0 : 1);
  });
}
