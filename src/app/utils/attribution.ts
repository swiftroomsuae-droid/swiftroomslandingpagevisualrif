// Browser-side capture of where a visitor came from — the same approach used
// on theindusclub.com. Values are kept for 90 days in localStorage with a
// cookie fallback, so a visitor who clicks an ad today and enquires next week
// is still credited to that ad.
//
//   first touch (kept):   landing_page, referrer, first_visit_time
//   latest campaign:      click IDs and UTM tags, replaced whenever a new
//                         tagged link brings the visitor back
//   always current:       last_landing_page
//
// Client-only: every export is a no-op on the server.
// Kept in step with src/lib/attribution.ts in the main-site repo.

import { ATTRIBUTION_KEYS, type Attribution, type AttributionKey } from "./leadSource";

const PREFIX = "sr_attr_";
const MAX_AGE_DAYS = 90;
const CAMPAIGN_KEYS: AttributionKey[] = [
  "gclid",
  "gbraid",
  "wbraid",
  "fbclid",
  "utm_source",
  "utm_medium",
  "utm_campaign",
  "utm_term",
  "utm_content",
  "utm_id",
];

const isBrowser = () => typeof window !== "undefined";

function readCookie(name: string): string {
  const hit = document.cookie.split("; ").find((p) => p.startsWith(`${name}=`));
  if (!hit) return "";
  try {
    return decodeURIComponent(hit.slice(name.length + 1));
  } catch {
    return "";
  }
}

function get(key: AttributionKey): string {
  let value = "";
  try {
    value = localStorage.getItem(PREFIX + key) ?? "";
  } catch {}
  return value || readCookie(PREFIX + key);
}

function set(key: AttributionKey, value: string) {
  if (!value) return;
  const clipped = value.slice(0, 500);
  try {
    localStorage.setItem(PREFIX + key, clipped);
  } catch {}
  document.cookie = `${PREFIX}${key}=${encodeURIComponent(clipped)}; max-age=${MAX_AGE_DAYS * 86400}; path=/; SameSite=Lax`;
}

function clear(key: AttributionKey) {
  try {
    localStorage.removeItem(PREFIX + key);
  } catch {}
  document.cookie = `${PREFIX}${key}=; max-age=0; path=/; SameSite=Lax`;
}

/** Record this page view. Safe to call on every navigation. */
export function captureAttribution() {
  if (!isBrowser()) return;
  const params = new URLSearchParams(window.location.search);
  const href = window.location.href;

  if (!get("first_visit_time")) set("first_visit_time", new Date().toISOString());
  if (!get("landing_page")) set("landing_page", href);
  if (!get("referrer")) {
    const ref = document.referrer;
    // Ignore our own pages as a referrer.
    if (ref && !ref.startsWith(window.location.origin)) set("referrer", ref);
  }
  set("last_landing_page", href);

  // A new tagged visit replaces the whole previous campaign, so a fresh
  // Google click does not inherit an old Meta utm_campaign.
  if (CAMPAIGN_KEYS.some((k) => params.get(k))) {
    for (const k of CAMPAIGN_KEYS) {
      const v = params.get(k);
      if (v) set(k, v);
      else clear(k);
    }
  }
}

/** Every captured value, flat, ready to spread into a form payload. */
export function getAttribution(): Attribution {
  if (!isBrowser()) return {};
  captureAttribution();
  const out: Attribution = {};
  for (const k of ATTRIBUTION_KEYS) {
    const v = get(k);
    if (v) out[k] = v;
  }
  out.last_landing_page = window.location.href;
  return out;
}

type DataLayerWindow = Window & { dataLayer?: Record<string, unknown>[] };

/** Push an event for GTM. Never include names, emails or phones. */
export function pushDataLayer(event: Record<string, unknown>) {
  if (!isBrowser()) return;
  const w = window as DataLayerWindow;
  w.dataLayer = w.dataLayer || [];
  w.dataLayer.push(event);
}
