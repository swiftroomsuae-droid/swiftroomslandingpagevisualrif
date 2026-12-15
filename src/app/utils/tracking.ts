// Thin dataLayer helpers for GTM event tracking on the landing page.
// See swiftrooms_landing_page_tracking_fix — GTM/GA4/Google Ads attribution
// needs these events pushed at the right moments; GTM triggers/tags are
// configured against these exact event names in the GTM container.

import { getAttribution } from './attribution';
import { classifyLeadSource, makeLeadId, shortSourceLabel } from './leadSource';

declare global {
  interface Window {
    dataLayer?: Record<string, unknown>[];
  }
}

function pushToDataLayer(event: Record<string, unknown>) {
  if (typeof window === 'undefined') return;
  window.dataLayer = window.dataLayer || [];
  window.dataLayer.push(event);
}

export function trackLeadFormSubmit() {
  pushToDataLayer({
    event: 'lead_form_submit',
    lead_source: 'landing-page',
    lead_type: 'quote_request',
  });
}

export function trackThankYouPageView() {
  pushToDataLayer({
    event: 'thank_you_page_view',
    lead_source: 'landing-page',
  });
}

/**
 * Called from every WhatsApp link's onClick. Appends a reference and the
 * visitor's source to the pre-filled message ("Ref: SR-… · Google Ads") so the
 * chat can be matched to its source in Leads Ops, logs the click server-side
 * with the full attribution, and pushes the GTM event.
 */
export function trackWhatsAppClick(e?: { currentTarget: EventTarget | null }) {
  const link = e?.currentTarget instanceof HTMLAnchorElement ? e.currentTarget : null;
  const attribution = getAttribution();
  const source = classifyLeadSource(attribution);
  const ref = makeLeadId();

  if (link) {
    try {
      const url = new URL(link.href);
      // Replace the Ref from an earlier click on the same link, so the message
      // always carries the Ref that is logged for this click.
      const text = (url.searchParams.get('text') ?? '').replace(/\n\nRef: SR-.*$/s, '');
      const tagged = `${text}\n\nRef: ${ref} · ${shortSourceLabel(source)}`;
      // encodeURIComponent (%20), not URLSearchParams (+), matching wa.me's own links.
      // The browser follows the href as it is after the click handlers run.
      link.href = `${url.origin}${url.pathname}?text=${encodeURIComponent(tagged)}`;
    } catch {}
  }

  pushToDataLayer({
    event: 'whatsapp_click',
    whatsapp_number: '447466754555',
    lead_source: 'landing-page',
    event_id: ref,
    source_of_contact: source.sourceOfContact,
    name_of_source: source.nameOfSource,
    campaign_name: source.campaign,
  });

  const body = JSON.stringify({ ref, placement: 'landing-page', page: window.location.href, ...attribution });
  try {
    if (!navigator.sendBeacon?.('/api/whatsapp-click', new Blob([body], { type: 'application/json' }))) {
      fetch('/api/whatsapp-click', { method: 'POST', body, keepalive: true, headers: { 'Content-Type': 'application/json' } }).catch(() => {});
    }
  } catch {}
}
