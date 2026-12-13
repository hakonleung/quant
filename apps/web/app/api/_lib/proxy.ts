/**
 * Server-side helper for the Next.js BFF (anti-corruption layer).
 *
 * The frontend talks only to same-origin Next routes; those routes
 * forward to the NestJS gateway running at `QUANT_API_BASE`
 * (default `http://127.0.0.1:3001`). The hop is intentional:
 *
 *   - browser only sees `/api/...` (no CORS, no env var leaks)
 *   - the BFF reshapes / masks Nest's response without touching the
 *     gateway code (CLAUDE.md §2.5 — UI plumbing belongs in `lib/`)
 *   - server-side `getSession()` resolves the user and the BFF mints
 *     `Authorization: Bearer <jwt>` for the downstream Nest hop
 *
 * Trace IDs are forwarded both ways so log lines stay correlated.
 */

import { Agent, setGlobalDispatcher } from 'undici';

import { TRACE_HEADER, newTraceId } from '@quant/shared';

import { getSession } from '../../../lib/auth/session.js';

const DEFAULT_NEST_BASE = 'http://127.0.0.1:3001';

function nestBase(): string {
  return process.env['QUANT_API_BASE'] ?? DEFAULT_NEST_BASE;
}

/**
 * undici's default 300s `headersTimeout` killed long-running upstream
 * calls (e.g. `/api/instructions/analyze.sector` fans out per-stock LLM
 * web-search passes and only returns headers when the whole pipeline
 * finishes — observed at 429s → `UND_ERR_HEADERS_TIMEOUT` → opaque
 * non-JSON 500 at the FE). Node's built-in fetch shares the global
 * dispatcher with the npm undici package, so raising it once at module
 * load covers every BFF hop. Tunable via env for ops.
 */
const DEFAULT_UPSTREAM_HEADERS_TIMEOUT_MS = 900_000;
const DEFAULT_UPSTREAM_BODY_TIMEOUT_MS = 900_000;

function envTimeoutMs(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.length === 0) return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

setGlobalDispatcher(
  new Agent({
    headersTimeout: envTimeoutMs(
      'BFF_UPSTREAM_HEADERS_TIMEOUT_MS',
      DEFAULT_UPSTREAM_HEADERS_TIMEOUT_MS,
    ),
    bodyTimeout: envTimeoutMs('BFF_UPSTREAM_BODY_TIMEOUT_MS', DEFAULT_UPSTREAM_BODY_TIMEOUT_MS),
  }),
);

interface ProxyInit {
  readonly method?: 'GET' | 'POST' | 'PUT' | 'DELETE' | 'PATCH';
  readonly body?: unknown;
}

async function authHeader(): Promise<Record<string, string>> {
  const session = await getSession();
  if (session === null) throw new BffUpstreamError(401, 'unauthenticated');
  if (session.token === null) return {};
  return { authorization: `Bearer ${session.token}` };
}

export async function nestProxy(
  request: Request,
  upstreamPath: string,
  init: ProxyInit = {},
): Promise<Response> {
  const headers = new Headers();
  const trace = request.headers.get(TRACE_HEADER) ?? newTraceId();
  headers.set(TRACE_HEADER, trace);
  if (init.body !== undefined) headers.set('content-type', 'application/json');
  for (const [k, v] of Object.entries(await authHeader())) headers.set(k, v);

  const fetchInit: RequestInit = {
    method: init.method ?? 'GET',
    headers,
  };
  if (init.body !== undefined) fetchInit.body = JSON.stringify(init.body);
  const upstream = await fetch(`${nestBase()}${upstreamPath}`, fetchInit);

  const out = new Headers(upstream.headers);
  out.delete('content-encoding');
  out.delete('content-length');
  out.set(TRACE_HEADER, trace);
  return new Response(upstream.body, { status: upstream.status, headers: out });
}

export async function nestJson<T>(
  request: Request,
  upstreamPath: string,
  parse: (raw: unknown) => T,
  init: ProxyInit = {},
): Promise<T> {
  const headers: Record<string, string> = {};
  const trace = request.headers.get(TRACE_HEADER) ?? newTraceId();
  headers[TRACE_HEADER] = trace;
  if (init.body !== undefined) headers['content-type'] = 'application/json';
  Object.assign(headers, await authHeader());

  const fetchInit: RequestInit = {
    method: init.method ?? 'GET',
    headers,
  };
  if (init.body !== undefined) fetchInit.body = JSON.stringify(init.body);
  const upstream = await fetch(`${nestBase()}${upstreamPath}`, fetchInit);

  if (!upstream.ok) {
    const body = await upstream.text();
    throw new BffUpstreamError(upstream.status, body);
  }
  const raw: unknown = await upstream.json();
  return parse(raw);
}

export class BffUpstreamError extends Error {
  constructor(
    public readonly status: number,
    public readonly body: string,
  ) {
    super(`upstream ${String(status)}: ${body.slice(0, 200)}`);
    this.name = 'BffUpstreamError';
  }
}

export function bffErrorResponse(err: unknown, traceId: string): Response {
  if (err instanceof BffUpstreamError) {
    return Response.json(
      {
        code: 'UPSTREAM_ERROR',
        message: err.message,
        trace_id: traceId,
        details: { status: err.status },
      },
      { status: err.status >= 500 ? 502 : err.status, headers: { [TRACE_HEADER]: traceId } },
    );
  }
  const message = describeError(err);
  return Response.json(
    { code: 'INTERNAL', message, trace_id: traceId, details: {} },
    { status: 500, headers: { [TRACE_HEADER]: traceId } },
  );
}

/**
 * undici transport failures surface as a bare `TypeError: fetch failed`
 * whose real cause (`UND_ERR_HEADERS_TIMEOUT`, `ECONNREFUSED`, …) lives
 * on `err.cause` — unwrap one level so the FE cell error text is
 * actionable.
 */
function describeError(err: unknown): string {
  if (!(err instanceof Error)) return String(err);
  if (!hasCause(err)) return err.message;
  const cause = err.cause;
  return `${err.message} (${describeCause(cause)})`;
}

function describeCause(cause: unknown): string {
  if (cause instanceof Error) {
    const code = errorCodeOf(cause);
    return code === null ? `${cause.name}: ${cause.message}` : `${cause.message} [${code}]`;
  }
  if (typeof cause === 'object' && cause !== null) return cause.constructor.name;
  return String(cause);
}

function hasCause(err: Error): err is Error & { cause: unknown } {
  return 'cause' in err && err.cause !== undefined && err.cause !== null;
}

function errorCodeOf(err: Error): string | null {
  if (!('code' in err)) return null;
  const maybe: unknown = err.code;
  return typeof maybe === 'string' && maybe.length > 0 ? maybe : null;
}

export function readTrace(req: Request): string {
  return req.headers.get(TRACE_HEADER) ?? newTraceId();
}
