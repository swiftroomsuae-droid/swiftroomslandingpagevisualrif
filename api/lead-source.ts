/**
 * POST /api/lead-source — writes a landing-page lead's source onto its
 * contact in Leads Ops (LeadOptimizer / GHL).
 *
 * The form itself still goes to the "Website (landing page google) Form"
 * webhook exactly as before. A webhook only stores the fields someone maps by
 * hand in that workflow, so after a successful submission the browser also
 * calls this endpoint, which upserts the same contact (GHL dedupes on phone /
 * email) with the source fields as custom fields: the same fields and the
 * same two-level structure the main site (swiftrooms.ae) writes.
 *
 * SERVER-ONLY env (.env.server):
 *   LEADOPTIMIZER_PIT_TOKEN    — Private Integration token (contacts.write,
 *                                locations/customFields.readonly)
 *   LEADOPTIMIZER_LOCATION_ID  — the sub-account id
 * Not set → 501, and the lead is unaffected.
 */

import { ATTRIBUTION_KEYS, classifyLeadSource } from '../src/app/utils/leadSource.ts';

const API_BASE = 'https://services.leadconnectorhq.com';
const API_VERSION = '2021-07-28';
const MAX_BODY_BYTES = 16 * 1024;

// Lead key → contact custom field name. These fields already exist in Leads
// Ops (created by the main site); a missing one is skipped, never created here.
const FIELDS: [key: string, name: string][] = [
  ['leadId', 'Website Lead ID'],
  ['sourceOfContact', 'Source Of Contact'],
  ['nameOfSource', 'Name Of Source'],
  ['campaignName', 'Campaign Name'],
  ['leadReceivedVia', 'Lead Received Via'],
  ['utm_source', 'UTM Source'],
  ['utm_medium', 'UTM Medium'],
  ['utm_campaign', 'UTM Campaign'],
  ['utm_term', 'UTM Term'],
  ['utm_content', 'UTM Content'],
  ['utm_id', 'UTM ID'],
  ['gclid', 'Google Click ID'],
  ['gbraid', 'GBRAID'],
  ['wbraid', 'WBRAID'],
  ['fbclid', 'FBCLID'],
  ['landing_page', 'First Landing Page'],
  ['last_landing_page', 'Last Landing Page'],
  ['referrer', 'Referrer'],
  ['first_visit_time', 'First Visit Time'],
];

let fieldIds: Map<string, string> | null = null;

const clean = (v: unknown, max = 500) =>
  typeof v === 'string' ? v.replace(/[\r\n]+/g, ' ').trim().slice(0, max) : '';

const tagSlug = (v: string) => v.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

function json(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });
}

async function ghl(token: string, path: string, init: RequestInit = {}): Promise<Response> {
  return fetch(`${API_BASE}${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${token}`,
      Version: API_VERSION,
      Accept: 'application/json',
      'Content-Type': 'application/json',
    },
    signal: AbortSignal.timeout(8000),
  });
}

async function getFieldIds(token: string, locationId: string): Promise<Map<string, string>> {
  if (fieldIds) return fieldIds;
  const res = await ghl(token, `/locations/${locationId}/customFields?model=contact`);
  if (!res.ok) throw new Error(`customFields ${res.status}`);
  const data = (await res.json()) as { customFields?: { id: string; name: string }[] };
  const ids = new Map<string, string>();
  for (const f of data.customFields ?? []) ids.set(f.name.trim().toLowerCase(), f.id);
  fieldIds = ids;
  return ids;
}

/** Same rules as the main site: UAE numbers to E.164, international ones kept. */
function normalisePhone(raw: string): string {
  const c = raw.replace(/[\s()\-.]/g, '');
  if (!c) return '';
  if (c.startsWith('+')) return c;
  if (c.startsWith('00')) return `+${c.slice(2)}`;
  if (c.startsWith('971')) return `+${c}`;
  if (c.startsWith('0') && c.length >= 9) return `+971${c.slice(1)}`;
  return c;
}

export default async function handler(request: Request): Promise<Response> {
  if (request.method !== 'POST') return json({ error: 'Method Not Allowed' }, 405);

  const origin = request.headers.get('origin');
  const host = request.headers.get('host');
  if (origin && host) {
    try {
      if (new URL(origin).host !== host) return json({ error: 'Forbidden' }, 403);
    } catch {
      return json({ error: 'Forbidden' }, 403);
    }
  }

  const token = process.env.LEADOPTIMIZER_PIT_TOKEN;
  const locationId = process.env.LEADOPTIMIZER_LOCATION_ID;
  if (!token || !locationId) return json({ error: 'Not configured' }, 501);

  let body: Record<string, unknown>;
  try {
    body = JSON.parse((await request.text()).slice(0, MAX_BODY_BYTES));
  } catch {
    return json({ error: 'Invalid request' }, 400);
  }

  const phone = normalisePhone(clean(body.phone, 40));
  const rawEmail = clean(body.email, 200);
  const email = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(rawEmail) ? rawEmail : '';
  if (!phone && !email) return json({ error: 'phone or email required' }, 400);

  const lead: Record<string, string> = {};
  for (const k of ATTRIBUTION_KEYS) lead[k] = clean(body[k]);
  const source = classifyLeadSource(lead);
  lead.sourceOfContact = source.sourceOfContact;
  lead.nameOfSource = source.nameOfSource;
  lead.campaignName = source.campaign;
  lead.leadReceivedVia = 'Landing Page Form';
  lead.leadId = /^SR-[A-Z0-9]+-[A-Z0-9]+$/.test(clean(body.leadId, 40)) ? clean(body.leadId, 40) : '';

  try {
    const ids = await getFieldIds(token, locationId);
    const customFields = FIELDS.flatMap(([key, name]) => {
      const id = ids.get(name.toLowerCase());
      // Blanks are written too: every field here describes this one lead, so a
      // returning contact never keeps an older lead's campaign or UTMs.
      return id ? [{ id, field_value: lead[key] ?? '' }] : [];
    });
    const tags = [source.sourceOfContact, source.nameOfSource]
      .map(tagSlug)
      .filter((t) => t && !t.startsWith('referral-'))
      .map((t) => `source-${t}`);

    const res = await ghl(token, '/contacts/upsert', {
      method: 'POST',
      body: JSON.stringify({
        locationId,
        phone: phone || undefined,
        email: email || undefined,
        // No `tags` here: upsert REPLACES the contact's tags, which would wipe
        // tags the landing-page workflow has just added. They are added below.
        customFields,
      }),
    });
    if (!res.ok) {
      console.error('[LEAD SOURCE] upsert rejected', res.status, await res.text().catch(() => ''));
      return json({ error: 'Delivery failed' }, 502);
    }
    const contactId = ((await res.json().catch(() => ({}))) as { contact?: { id?: string } }).contact?.id;
    if (contactId) {
      const tagRes = await ghl(token, `/contacts/${contactId}/tags`, {
        method: 'POST',
        body: JSON.stringify({ tags: ['landing-page-lead', ...tags] }),
      });
      if (!tagRes.ok) console.error('[LEAD SOURCE] tags rejected', tagRes.status, await tagRes.text().catch(() => ''));
    }
    console.log('[LEAD SOURCE]', JSON.stringify({ leadId: lead.leadId, ...source }));
    return json({ ok: true }, 200);
  } catch (err) {
    console.error('[LEAD SOURCE] failed', err);
    return json({ error: 'Delivery failed' }, 502);
  }
}
