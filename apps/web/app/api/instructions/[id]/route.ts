/**
 * BFF: POST `/api/instructions/:id` → forward to NestJS
 * `/api/instructions/:id`. The endpoint is the canonical FE→BE typed
 * dispatch surface — per-feature legacy endpoints retire as cells
 * migrate.
 *
 * Status codes pass through 1:1 so the FE client can map them to an
 * `InstructionEnvelope` (2xx → `ok: true, data`; 4xx/5xx → `ok: false,
 * error: { code, message }`). Transport-level failures (upstream down,
 * headers timeout on long LLM fan-outs such as `analyze.sector`)
 * collapse to a structured `{ code, message }` JSON body via
 * `bffErrorResponse` — the FE `ErrorBodySchema` needs those two
 * strings, while Next's default 500 page is non-JSON and surfaces as
 * "unrecognised error body".
 */

import { TRACE_HEADER, newTraceId } from '@quant/shared';

import { bffErrorResponse, nestProxy } from '../../_lib/proxy.js';

interface RouteContext {
  params: Promise<{ id: string }>;
}

export async function POST(request: Request, ctx: RouteContext): Promise<Response> {
  const { id } = await ctx.params;
  const traceId = request.headers.get(TRACE_HEADER) ?? newTraceId();
  const init: { method: 'POST'; body?: unknown } = { method: 'POST' };
  try {
    const text = await request.text();
    if (text.length > 0) {
      const parsed: unknown = JSON.parse(text);
      init.body = parsed;
    } else {
      init.body = {};
    }
  } catch {
    init.body = {};
  }
  try {
    return await nestProxy(request, `/api/instructions/${encodeURIComponent(id)}`, init);
  } catch (err) {
    return bffErrorResponse(err, traceId);
  }
}
