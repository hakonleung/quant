/**
 * `bffErrorResponse` is the BFF's last line of defence for keeping
 * `{code,message}` JSON bodies — the FE instruction client rejects
 * anything else as "unrecognised error body". Covers: upstream passthrough
 * mapping, 5xx→502, and the undici timeout `cause` unwrap.
 */

import { TRACE_HEADER } from '@quant/shared';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../lib/auth/session.js', () => ({
  getSession: vi.fn(() => Promise.resolve(null)),
}));

import { BffUpstreamError, bffErrorResponse } from '../../../app/api/_lib/proxy.js';

const TRACE = 'trace-test-123';

describe('bffErrorResponse', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('maps BffUpstreamError below 500 to a passthrough JSON body', async () => {
    const res = bffErrorResponse(new BffUpstreamError(404, 'no cached sentiment'), TRACE);
    expect(res.status).toBe(404);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body['code']).toBe('UPSTREAM_ERROR');
    expect(String(body['message'])).toContain('upstream 404');
    expect(body['trace_id']).toBe(TRACE);
    expect(res.headers.get(TRACE_HEADER)).toBe(TRACE);
  });

  it('maps upstream 5xx to 502 so the FE does not mistake it for a Nest JSON error', async () => {
    const res = bffErrorResponse(new BffUpstreamError(500, '<html>oops</html>'), TRACE);
    expect(res.status).toBe(502);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body['code']).toBe('UPSTREAM_ERROR');
  });

  it('unwraps the undici timeout cause into the INTERNAL message', async () => {
    const err = new TypeError('fetch failed');
    err.cause = Object.assign(new Error('Headers Timeout Error'), {
      code: 'UND_ERR_HEADERS_TIMEOUT',
    });
    const res = bffErrorResponse(err, TRACE);
    expect(res.status).toBe(500);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body['code']).toBe('INTERNAL');
    expect(String(body['message'])).toContain('fetch failed');
    expect(String(body['message'])).toContain('UND_ERR_HEADERS_TIMEOUT');
  });

  it('describes a non-Error throw without crashing', async () => {
    const res = bffErrorResponse('boom', TRACE);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body['message']).toBe('boom');
  });

  it('returns the bare message when there is no cause', async () => {
    const res = bffErrorResponse(new Error('plain failure'), TRACE);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body['message']).toBe('plain failure');
  });
});
