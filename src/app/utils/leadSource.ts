// Kept identical to src/lib/leadSource.ts in the main-site repo.
// Lead source classification, shared by the browser (WhatsApp reference text)
// and the server (CRM fields). No browser or Node APIs here.
//
// Mirrors the two-level structure signed off for The Indus Club's CRM:
//   Source Of Contact  → the broad bucket used in reports
//   Name Of Source     → the specific channel inside that bucket
//   Campaign Name      → utm_campaign, when the link carried one
// Every value is decided from the visitor's own click IDs, UTM tags and
// referrer, so the sales team never has to guess where a lead came from.

/** Raw values captured in the browser and posted with every form. */
export const ATTRIBUTION_KEYS = [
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
  "landing_page",
  "last_landing_page",
  "referrer",
  "first_visit_time",
] as const;

export type AttributionKey = (typeof ATTRIBUTION_KEYS)[number];
export type Attribution = Partial<Record<AttributionKey, string>>;

export type LeadSource = {
  /** Paid Ads, Social Media, Website, Email */
  sourceOfContact: string;
  /** Google Ads, Meta Ads, Instagram, SEO (Organic Search), Direct, … */
  nameOfSource: string;
  campaign: string;
};

const PAID_MEDIUMS = /^(cpc|ppc|paid|paidsocial|paid_social|paid-social|display|cpm|banner|ads?|sem)$/i;
const SEARCH_ENGINES = /(^|\.)(google|bing|yahoo|duckduckgo|yandex|ecosia|baidu|brave|startpage)\./i;
const AI_ASSISTANTS = /(^|\.)(chatgpt\.com|openai\.com|perplexity\.ai|gemini\.google\.com|copilot\.microsoft\.com|claude\.ai|you\.com)$/i;
// ChatGPT and others tag their links (utm_source=chatgpt.com), so the tag has to
// be recognised as well as the referrer.
const AI_SOURCES = /^(chatgpt|openai|perplexity|gemini|copilot|claude)(\.(com|ai))?$|^chat\.openai\.com$/i;
const WEBMAIL = /^(mail\.google\.com|com\.google\.android\.gm|outlook\.(live|office|office365)\.com|mail\.yahoo\.com)$/i;
// Meta's {{placement}} macro, e.g. Facebook_Mobile_Feed: only ads can fill it in.
const META_PLACEMENT = /^(facebook|instagram|messenger|threads|audience_network|an)_\w+$/i;
const AI_SEARCH = "AI Search (ChatGPT, Gemini etc.)";

const SOCIAL: [RegExp, string][] = [
  [/instagram|^ig$/i, "Instagram"],
  [/facebook|^fb$|^meta$|fb\.com|fb\.me/i, "Facebook"],
  [/linkedin|lnkd\.in/i, "LinkedIn"],
  [/youtube|youtu\.be/i, "YouTube"],
  [/tiktok/i, "TikTok"],
  [/pinterest|pin\.it/i, "Pinterest"],
  [/twitter|^x$|(^|\.)(t\.co|x\.com)$/i, "X (Twitter)"],
  [/whatsapp|(^|\.)(wa\.me|wl\.co)$/i, "WhatsApp"],
];

function socialName(value: string): string {
  for (const [re, name] of SOCIAL) if (re.test(value)) return name;
  return "";
}

function hostOf(url?: string): string {
  if (!url) return "";
  try {
    return new URL(url).hostname.replace(/^www\./, "").toLowerCase();
  } catch {
    return "";
  }
}

const title = (s: string) => s.replace(/[_-]+/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());

/**
 * Decide the source of a lead. Click IDs win over UTM tags (they are added by
 * the ad platform and cannot be mistyped), UTM tags win over the referrer, and
 * a visit with none of them is Direct.
 */
export function classifyLeadSource(a: Attribution, ownHost = "swiftrooms.ae"): LeadSource {
  const src = (a.utm_source ?? "").trim();
  const medium = (a.utm_medium ?? "").trim();
  const campaign = (a.utm_campaign ?? "").trim();
  const paidMedium = PAID_MEDIUMS.test(medium) || META_PLACEMENT.test(medium);
  const result = (sourceOfContact: string, nameOfSource: string): LeadSource => ({
    sourceOfContact,
    nameOfSource,
    campaign,
  });

  // 1. Google Ads auto-tagging.
  if (a.gclid || a.gbraid || a.wbraid) return result("Paid Ads", "Google Ads");

  // 2. Tagged links.
  if (src) {
    const social = socialName(src);
    if (paidMedium) {
      if (/google|adwords/i.test(src)) return result("Paid Ads", "Google Ads");
      if (social === "Facebook" || social === "Instagram") return result("Paid Ads", "Meta Ads");
      if (social) return result("Paid Ads", `${social} Ads`);
      return result("Paid Ads", title(src));
    }
    if (/^e-?mail|newsletter$/i.test(medium) || /mailchimp|newsletter/i.test(src)) {
      return result("Email", title(src));
    }
    if (AI_SOURCES.test(src)) return result("Website", AI_SEARCH);
    if (social) return result("Social Media", social);
    if (/google|bing/i.test(src) && /organic/i.test(medium)) return result("Website", "SEO (Organic Search)");
    return result("Website", `Referral: ${src}`);
  }

  // 3. Facebook/Instagram add fbclid to every outbound link, paid or not.
  //    Without a paid medium tag we can only say it came from Meta's apps.
  if (a.fbclid) return result("Social Media", socialName(hostOf(a.referrer)) || "Facebook");

  // 4. Referrer.
  const host = hostOf(a.referrer);
  if (!host || host === ownHost || host.endsWith(`.${ownHost}`)) return result("Website", "Direct");
  if (AI_ASSISTANTS.test(host)) return result("Website", AI_SEARCH);
  if (WEBMAIL.test(host)) return result("Email", "Email Link");
  if (SEARCH_ENGINES.test(`${host}.`) || SEARCH_ENGINES.test(host)) return result("Website", "SEO (Organic Search)");
  const social = socialName(host);
  if (social) return result("Social Media", social);
  return result("Website", `Referral: ${host}`);
}

/** Short label used inside WhatsApp reference text, e.g. "Google Ads". */
export function shortSourceLabel(s: LeadSource): string {
  if (s.nameOfSource === "Direct") return "Website";
  if (s.nameOfSource.startsWith("Referral: ")) return "Website";
  if (s.nameOfSource.startsWith("AI Search")) return "AI Search";
  if (s.nameOfSource.startsWith("SEO")) return "Google Search";
  return s.nameOfSource;
}

/** A short, human-readable ID, e.g. SR-M4X7K2-9QF. */
export function makeLeadId(): string {
  const time = Date.now().toString(36).toUpperCase().slice(-6);
  const rand = Math.random().toString(36).slice(2, 5).toUpperCase();
  return `SR-${time}-${rand}`;
}
