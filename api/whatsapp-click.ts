/**
 * POST /api/whatsapp-click — logs every landing-page WhatsApp click with its
 * Ref and source. A WhatsApp tap gives the page no phone number, so there is
 * no contact to update yet; the Ref in the visitor's first message links the
 * chat back to this log line (PM2 log of swiftrooms-landing).
 */

import { ATTRIBUTION_KEYS, classifyLeadSource } from '../src/app/utils/leadSource.ts';

const clean = (v: unknown) =>
  typeof v === 'string' ? v.replace(/[\r\n]+/g, ' ').trim().slice(0, 500) : '';

export default async function handler(request: Request): Promise<Response> {
  if (request.method !== 'POST') return new Response(null, { status: 405 });
  try {
    const body = JSON.parse((await request.text()).slice(0, 16 * 1024)) as Record<string, unknown>;
    const ref = clean(body.ref);
    if (!/^SR-[A-Z0-9]+-[A-Z0-9]+$/.test(ref)) return new Response(null, { status: 400 });

    const attribution: Record<string, string> = {};
    for (const k of ATTRIBUTION_KEYS) {
      const v = clean(body[k]);
      if (v) attribution[k] = v;
    }
    const source = classifyLeadSource(attribution);
    console.log(
      '[SWIFTROOMS WHATSAPP CLICK]',
      JSON.stringify({
        timestamp: new Date().toISOString(),
        ref,
        placement: clean(body.placement),
        page: clean(body.page),
        sourceOfContact: source.sourceOfContact,
        nameOfSource: source.nameOfSource,
        campaign: source.campaign,
        ...attribution,
      }),
    );
    return new Response(null, { status: 204 });
  } catch {
    return new Response(null, { status: 400 });
  }
}
