// `lookup_product` — resolves an identifier (UPC/EAN/ISBN/walmart item_id)
// into a normalized product summary suitable for the model.

import type { ToolDefinition } from './types.js';
import type { RetailerApiClient } from '../client.js';

interface LookupProductArgs {
  identifier?: unknown;
  identifier_type?: unknown;
  include_cross_retailer?: unknown;
  include_seller_context?: unknown;
  retailer?: unknown;
  force_refresh?: unknown;
  include_price_series?: unknown;
}

interface SellerContext {
  referral_fee_usd?: number | null;
  wfs_fee_usd?: number | null;
  /** Walmart cell only. No longer sent by the API since December 2026 (a Walmart fee is never estimated
   *  from another store's weight or size); earlier 'estimated_from_other_retailer'. Kept so an older answer
   *  still types. */
  wfs_fee_usd_basis?: 'estimated_from_other_retailer';
  /** class: ip_or_trademark | prohibited_product | prohibited_or_special_documentation | null; reason is generic. */
  restricted?: { flag: boolean; class?: string | null; reason: string | null } | null;
  wfs_eligibility?: { enabled: boolean; reason: string | null } | null;
}

interface CrossRetailerCell {
  retailer: string;
  status: 'ok' | 'indexing' | 'stale' | 'not_found' | 'blocked' | 'error';
  price?: number | null;
  url?: string | null;
  in_stock?: boolean | null;
  unavailable?: boolean | null;
  sold_tag?: string | null;
  estimated_sales?: number | null;
  is_best_seller?: boolean | null;
  pack_count?: number | null;
  hazmat?: boolean | null;
  seller_context?: SellerContext | null;
  /** Was this store read, and when. A store not read is never out of stock. */
  read?: {
    state: 'read_now' | 'read_earlier' | 'not_read';
    read_at: string | null;
    reason: 'not_checked_yet' | 'no_listing_found' | 'identity_mismatch' | 'no_price_or_stock' | 'blocked' | 'timed_out' | 'fetch_failed' | null;
  } | null;
}

interface RetailerLink {
  retailer: string;
  url: string;
  found_via?: string;
}

/** Did an ASIN lookup return the ASIN that was asked for?
 *
 *  On a SUCCESSFUL lookup `state` is only `exact` or `unknown`. A substitution
 *  is refused by the fetcher and by the cache gate alike, so it never rides a
 *  200 — it arrives as a 404 with code `identity_mismatch`. `unknown` is the
 *  one to guard against here: the source carried no ASIN, so nothing was
 *  checked, and that is not a pass. */
export interface AsinMatch {
  state: string;
  matched_asin: string | null;
}

/** Inches, as the API's normalizer emits them. */
export interface ProductDimensions {
  height_in?: number | null;
  width_in?: number | null;
  length_in?: number | null;
}

/**
 * Public product facts on the API's base answer (the GPT OpenAPI `Product`
 * schema). Each one is forwarded ONLY when the API sent it with the documented
 * type: an absent fact stays absent, and the API's own null ("we hold no value")
 * stays null. Nothing is defaulted or derived here. Bucket-1 facts and the fees
 * are Walmart-only on the API side (normalize.ts gates them on a Walmart record),
 * so they are absent on other retailers' answers.
 */
export interface ProductFacts {
  upc?: string | null;
  ean?: string | null;
  isbn?: string | null;
  gtin?: string | null;
  asin?: string | null;
  mpn?: string | null;
  model?: string | null;
  in_stock?: boolean | null;
  /** How `in_stock` was decided, when the API says: 'price_only' = the store showed a buyable price but no stock
   *  signal, so in_stock is inferred from the price (a Target answer, today). null or absent = read from the page. */
  in_stock_basis?: 'price_only' | null;
  condition?: string | null;
  description?: string | null;
  msrp?: number | null;
  categories?: string[] | null;
  sold_tag?: string | null;
  estimated_sales?: number | null;
  is_best_seller?: boolean | null;
  pack_count?: number | null;
  hazmat?: boolean | null;
  weight_lbs?: number | null;
  weight_assembled_lbs?: number | null;
  weight_package_lbs?: number | null;
  dimensions?: ProductDimensions | null;
  dimensions_assembled?: ProductDimensions | null;
  dimensions_package?: ProductDimensions | null;
  referral_fee_usd?: number | null;
  wfs_fee_usd?: number | null;
}

const STRING_FACTS = ['upc', 'ean', 'isbn', 'gtin', 'asin', 'mpn', 'model', 'condition', 'description', 'sold_tag'] as const;
const NUMBER_FACTS = [
  'msrp',
  'estimated_sales',
  'pack_count',
  'weight_lbs',
  'weight_assembled_lbs',
  'weight_package_lbs',
  'referral_fee_usd',
  'wfs_fee_usd',
] as const;
const BOOLEAN_FACTS = ['in_stock', 'is_best_seller', 'hazmat'] as const;
const DIMENSION_FACTS = ['dimensions', 'dimensions_assembled', 'dimensions_package'] as const;
const DIMENSION_KEYS = ['height_in', 'width_in', 'length_in'] as const;

const isFiniteNumber = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

/** The public facts in `d`, by explicit allowlist. Internal and provenance
 *  fields (`_meta`, `data_quality_score`, anything unlisted) never ride along. */
function pickProductFacts(d: Record<string, unknown>): ProductFacts {
  const out: Record<string, unknown> = {};
  for (const k of STRING_FACTS) {
    const v = d[k];
    if (v === null || typeof v === 'string') out[k] = v;
  }
  for (const k of NUMBER_FACTS) {
    const v = d[k];
    if (v === null || isFiniteNumber(v)) out[k] = v;
  }
  for (const k of BOOLEAN_FACTS) {
    const v = d[k];
    if (v === null || typeof v === 'boolean') out[k] = v;
  }
  // Only the documented values ride along: 'price_only' or null (docs: /api/products, in_stock_basis).
  if (d.in_stock_basis === null || d.in_stock_basis === 'price_only') out.in_stock_basis = d.in_stock_basis;
  const cats = d.categories;
  if (cats === null || (Array.isArray(cats) && cats.every((c) => typeof c === 'string'))) out.categories = cats;
  for (const k of DIMENSION_FACTS) {
    const v = d[k];
    if (v === null) {
      out[k] = null;
    } else if (v && typeof v === 'object' && !Array.isArray(v)) {
      // Only the three measurements, never anything else the object carries.
      const dims: Record<string, number | null> = {};
      for (const m of DIMENSION_KEYS) {
        const x = (v as Record<string, unknown>)[m];
        if (x === null || isFiniteNumber(x)) dims[m] = x;
      }
      out[k] = Object.keys(dims).length > 0 ? dims : null;
    }
  }
  return out as ProductFacts;
}

/** T7 (2026-09-20). Top-level identity for the primary body — same shape and
 *  states as `cross_retailer.<retailer>.identity`, but for THIS record, not a
 *  cross_retailer cell. `confirmed` means this record ties back to the
 *  identifier you searched (a keyed catalog lookup, or an echoed page
 *  barcode). An item_id/ASIN/URL search is always `unconfirmed`/`null` — see
 *  `AsinMatch` for the precise signal on an ASIN lookup instead.
 *
 *  This TOOL does not (yet) expose the REST API's `?identifier_match=confirmed`
 *  filter as its own parameter — `identifier_match` is absent from
 *  `LookupProductArgs`/`inputSchema` below, so this field is read-only signal
 *  for the caller to branch on, not something this tool can request. A
 *  direct REST call CAN request it and gets `404 identifier_unconfirmed`
 *  instead of a non-confirmed body — see `RetailerApiError.identity` in
 *  `client.ts` for how that error surfaces here if a future version adds
 *  the passthrough. */
export interface Identity {
  state: string;
  method: string | null;
  page_barcode: string | null;
  checked_at: string | null;
}

/** How fresh one part of the response is (the API's `freshness.sources.<part>`). */
export interface FreshnessSource {
  state: 'live' | 'cached' | 'unknown';
  as_of: string | null;
  age_seconds: number | null;
}

/** How fresh the data in this response is, on every API answer (Q2). `live` = captured at most 120 seconds before
 *  the answer, `cached` = older (read age_seconds), `unknown` = no capture time, never fresh. The top level is the
 *  LEAST fresh part; `sources.price` covers the price and stock, `sources.offers` a served seller list. */
export interface Freshness extends FreshnessSource {
  sources: Record<string, FreshnessSource>;
}

/** `wfs_fee_usd_basis` plus the retailer(s) it names, only when the API marked the WFS fee estimated
 *  from another retailer's listing of the same product. Nothing else from `_meta` rides along. */
function estimatedFeeFacts(meta: unknown): {
  wfs_fee_usd_basis?: 'estimated_from_other_retailer';
  weight_lbs_source?: string;
  dimensions_source?: string;
} {
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return {};
  const m = meta as Record<string, unknown>;
  if (m.wfs_fee_usd_basis !== 'estimated_from_other_retailer') return {};
  return {
    wfs_fee_usd_basis: 'estimated_from_other_retailer',
    ...(typeof m.weight_lbs_source === 'string' ? { weight_lbs_source: m.weight_lbs_source } : {}),
    ...(typeof m.dimensions_source === 'string' ? { dimensions_source: m.dimensions_source } : {}),
  };
}

/** One field of `_meta.alternative_weight_and_dimensions` (retailerapi T7 gap fill C, December 2026). */
export interface AlternativeSpec {
  value: unknown;
  source: string;
  captured_at: string | null;
  identity: 'confirmed';
}
/** Another store's confirmed weight or size for a field Walmart lacks: the API puts it in `_meta`, which
 *  this summary otherwise drops, so it is lifted out by name. Only entries the API marked `confirmed`, with
 *  a store and a value, are carried; anything else is left out. */
function alternativeSpecsFacts(meta: unknown): { alternative_weight_and_dimensions?: Record<string, AlternativeSpec> } {
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return {};
  const alt = (meta as Record<string, unknown>).alternative_weight_and_dimensions;
  if (!alt || typeof alt !== 'object' || Array.isArray(alt)) return {};
  const out: Record<string, AlternativeSpec> = {};
  for (const [field, raw] of Object.entries(alt as Record<string, unknown>)) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const a = raw as Record<string, unknown>;
    if (a.identity !== 'confirmed' || typeof a.source !== 'string' || a.value == null) continue;
    out[field] = {
      value: a.value,
      source: a.source,
      captured_at: typeof a.captured_at === 'string' ? a.captured_at : null,
      identity: 'confirmed',
    };
  }
  return Object.keys(out).length > 0 ? { alternative_weight_and_dimensions: out } : {};
}

/** The labels of a borrowed price (retailerapi T7, 2026-11-18): when a plain barcode lookup with no
 *  Walmart price answers with another store's price for the same barcode, the API names that store
 *  and the date it was read in `_meta`. This summary otherwise drops `_meta`, so without these an
 *  agent would read `current_price` as Walmart's. Lifted only when `_meta.borrowed_price` is present. */
export interface BorrowedPriceFacts {
  price_source?: string;
  price_type?: string;
  borrowed_price?: { source: string; captured_at: string; identity: string; title_similarity: number | null };
}
function borrowedPriceFacts(meta: unknown): BorrowedPriceFacts {
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return {};
  const m = meta as Record<string, unknown>;
  const bp = m.borrowed_price;
  if (!bp || typeof bp !== 'object' || Array.isArray(bp)) return {};
  const b = bp as Record<string, unknown>;
  if (typeof b.source !== 'string' || typeof b.captured_at !== 'string') return {};
  return {
    ...(typeof m.price_source === 'string' ? { price_source: m.price_source } : {}),
    ...(typeof m.price_type === 'string' ? { price_type: m.price_type } : {}),
    borrowed_price: {
      source: b.source,
      captured_at: b.captured_at,
      identity: typeof b.identity === 'string' ? b.identity : 'confirmed',
      title_similarity: typeof b.title_similarity === 'number' ? b.title_similarity : null,
    },
  };
}

export interface UpstreamProduct {
  item_id?: string | number;
  title?: string;
  brand?: string;
  image?: string;
  image_url?: string;
  primary_image?: string;
  current_price?: number | string | null;
  buybox_price?: number | string | null;
  walmart_url?: string;
  url?: string;
  offers?: unknown[];
  current_offers?: unknown[];
  num_offers?: number;
  offers_count?: number | null;
  total_offers?: number | null;
  retailer_links?: RetailerLink[];
  cross_retailer?: Record<string, CrossRetailerCell>;
  identity?: Identity;
  seller_context?: {
    restricted?: { any: boolean; retailers: string[]; primary_reason: string | null } | null;
  } | null;
  [k: string]: unknown;
}

/** One trailing window of price aggregates. `days_covered` is the honesty
 *  field: it says how much evidence is actually behind the numbers. */
export interface PriceWindow {
  low: number | null;
  high: number | null;
  average: number | null;
  days_covered: number;
  observation_count: number;
}
export interface PriceStats {
  current_price?: number | null;
  /** Keyed 30d / 60d / 90d / 180d. A window with no bars is null. */
  windows?: Record<string, PriceWindow | null>;
  /** Walmart purchase-badge demand signals over the last 30 UTC days of daily
   *  bars. Badges are thresholds, so every number is a floor. Absent when no
   *  bars fall in the window. */
  demand_30d?: {
    observed_days_30d: number;
    badge_days_30d: number;
    badge_floor_units_30d: number;
    monthly_badge_floor_max_30d: number | null;
    last_badge_date: string | null;
  };
  /** Walmart category rank history over the last 30 UTC days of daily bars,
   *  one entry per best-seller listing the item holds a rank in. A rank is a
   *  position, so lower is better; compare a listing only with itself. A rank
   *  is recorded only on days we checked the listing, so days_seen_* is the
   *  evidence behind every figure. Windows cover today and the 29 (or 6) UTC
   *  dates before it, like demand_30d. Absent when no bar in the window holds a rank. */
  rank_history?: {
    nodes_tracked: number;
    nodes: Array<{
      listing: string;
      node: string | null;
      path: string | null;
      latest_rank: number;
      latest_date: string;
      best_7d: number | null;
      median_7d: number | null;
      days_seen_7d: number;
      best_30d: number;
      median_30d: number;
      days_seen_30d: number;
    }>;
  };
}
/** One calendar day of price activity. */
export interface PriceBar {
  date: string;
  open: number | null;
  close: number | null;
  low: number | null;
  high: number | null;
  observations: number | null;
}
export interface PriceHistory {
  first_observed_date?: string | null;
  last_observed_date?: string | null;
  days_covered?: number;
  series?: PriceBar[];
}

export const lookupProduct: ToolDefinition = {
  name: 'lookup_product',
  description:
    'Look up a product by UPC, EAN, ISBN, GTIN, ASIN, Walmart item_id, Best Buy SKU or Best Buy product id, OR any retailer PDP URL. URL submission works on: the 7 vetted retailers with dedicated parsers (Amazon /dp/, Walmart /ip/, Target /p/, Home Depot /p/, Lowe\'s /pd/, Best Buy /product/, eBay /itm/), every Shopify-hosted store globally via the public /products/<handle>.json endpoint, and any other retailer that ships Product JSON-LD or OpenGraph product tags in its initial HTML. Base call (1 token) returns title, brand, image, current price, offers_count (the API\'s offer count) + total_offers (true seller count), identifiers (upc, ean, isbn, gtin, asin, mpn, model), in_stock, condition, description, msrp, categories, weight and dimensions (weight_lbs/dimensions plus the assembled and package values), retailer_links (other retailers carrying this product, URLs only), Bucket-1 facts (sold_tag, estimated_sales, is_best_seller, pack_count, hazmat; Walmart), computed marketplace fees (referral_fee_usd, wfs_fee_usd; Walmart; computed from Walmart\'s own weight and size only, never another store\'s; the earlier wfs_fee_usd_basis = estimated_from_other_retailer is no longer sent), alternative_weight_and_dimensions (Walmart: for a weight or size Walmart lacks, another store\'s value from a listing our barcode check confirmed is the same product, per field value, source, captured_at and identity = confirmed; report it as that store\'s value, never as Walmart\'s), a borrowed price (a barcode lookup without retailer whose Walmart record has no price may answer with another store\'s price for the same barcode, read within 30 days: then price_source names that store, price_type says retail or marketplace, and borrowed_price gives source, captured_at, identity and title_similarity; report it as that store\'s price on that date, never as Walmart\'s; a lookup with retailer=<slug> never gets one), and price_stats — real 30/60/90/180-day low/high/average drawn from our daily price archive, each window stamped with days_covered so you can tell how much history is actually behind it. A fact the source does not carry is absent; null means the source holds no value for it. Add include_price_series=true (+10 tokens, Walmart) for the raw day-by-day bars behind those aggregates. Add include_cross_retailer=true (+2 tokens) for the cross_retailer block — per-retailer cells from our cache, plus in-call reads of missing stores when fewer than three hold an answer (each cell\'s read field says which). Add include_seller_context=true (+3 tokens) for live seller-side state (is_restricted, WFS eligibility) on marketplace retailers. To force fresh data for a specific retailer, call with retailer=<slug> and force_refresh=true. Without retailer, force_refresh=true is accepted only for a Walmart item_id or walmart.com product URL, or a product URL from another store; an Amazon /dp/ URL, an ASIN or a barcode needs retailer=<slug>. The flag is passed through as given and the API answers 400 when it cannot tell which retailer to refresh. Marketplace fees are FREE in base call (Keepa parity).',
  inputSchema: {
    type: 'object',
    properties: {
      identifier: {
        type: 'string',
        description: 'The product identifier — UPC, EAN, ISBN, GTIN, Amazon ASIN (B0XXXXXXXX), Walmart item_id, Best Buy SKU (7-8 digits) or Best Buy product id (10 chars, e.g. JXJVXGFQKQ), OR any retailer PDP URL. A Best Buy SKU is tried only after the Walmart catalog misses, since the two id spaces overlap. If that Best Buy lookup cannot be completed the answer is a retryable 503 retailer_unavailable with retry_after_seconds, never not_found. Best Buy identifiers must be passed BARE: they are not accepted with retailer=<slug>, so they cannot be combined with force_refresh either. Use a Best Buy PDP URL for a forced refresh. URLs work on all 7 vetted retailers (Amazon, Walmart, Target, Home Depot, Lowe\'s, Best Buy, eBay), every Shopify store (via /products/<handle>.json), and any other storefront with Product JSON-LD or OpenGraph product tags. Cost is 1 token regardless of input type.',
        minLength: 1,
      },
      identifier_type: {
        type: 'string',
        enum: ['UPC', 'EAN', 'ISBN', 'GTIN', 'ASIN', 'item_id'],
        description:
          'Optional type hint. If omitted, the server auto-detects. Set explicitly when the input could be ambiguous (e.g. a 12-digit number that is both a valid UPC and a valid item_id). ASIN inputs route through the Amazon-first path; include_offers_reviews returns the full Amazon per-seller offer list (AOD) for ASIN and ?retailer=amazon lookups. get_offers with an asin returns the Amazon seller list and, with include_offers_history, its seller-offer history.',
      },
      include_cross_retailer: {
        type: 'boolean',
        description:
          'Include the cross_retailer block — a map keyed by retailer slug of cached per-retailer cells (price, in_stock, Bucket-1 fields) for every retailer we have for this UPC. Each cell has a status: "ok" (data current), "stale" (older than retailer TTL), "indexing" (no data yet), "not_found" (no listing found by this identifier — not the same as out of stock). Each cell also has read: {state: read_now | read_earlier | not_read, read_at, reason}. When fewer than three stores hold an answer, the call reads the missing stores itself within its time budget. A store that was not read is never an out-of-stock answer. +2 tokens. To force a fresh scrape of a specific retailer, call with retailer=<slug> and force_refresh=true.',
      },
      include_seller_context: {
        type: 'boolean',
        description:
          'Include live seller-side state under cross_retailer.<retailer>.seller_context.restricted and .wfs_eligibility, plus top-level seller_context.restricted aggregation. +3 tokens. Marketplace fees (referral_fee_usd, wfs_fee_usd) are already free in the base call — this flag adds the live-state fields (is_restricted, restriction reason, WFS eligibility) that require a richer upstream pull. Applies to marketplace retailers only.',
      },
      retailer: {
        type: 'string',
        pattern: '^[a-z0-9_]{2,30}$',
        description:
          "Anchor the response to a specific retailer's data. Slug format: lowercase letters and digits, plus underscore for multi-word names (ace_hardware), 2-30 chars, no TLD or hyphens (homedepot not 'home-depot' or 'homedepot.com'). Vetted retailers have custom parsers; any other slug routes through a self-extending WebFetch waterfall against <slug>.com. Cost: 1 token flat. 404 codes: not_found (retailer doesn't carry) | retailer_unavailable (waterfall exhausted) | retailer_pending (bot-blocked, extension coming soon).",
      },
      force_refresh: {
        type: 'boolean',
        description:
          "Bypass cache and force a fresh scrape. Pair it with `retailer`. Without `retailer` the API accepts it only for a Walmart item_id or walmart.com product URL, or a product URL from another store; an Amazon /dp/ URL, an ASIN or a barcode needs `retailer`. The flag is sent to the API exactly as given, never dropped: when the API cannot tell which retailer to refresh, it answers 400 and says so. Forced recheck: +10 tokens when that store's live read answers; not charged when it fails, times out or is answered from a stored read.",
      },
      include_price_series: {
        type: 'boolean',
        description:
          'Include the raw day-by-day price bars (price_series) — one bar per day with open/close/low/high. +10 tokens, Walmart only. You usually do NOT need this: the 30/60/90/180-day aggregates (price_stats) already ride the base call for free, and answer "is this a good price right now?" on their own. Ask for the series only when you need to chart or analyse the shape of the movement.',
      },
    },
    required: ['identifier'],
    additionalProperties: false,
  },
  async handler(rawArgs, client) {
    const args = rawArgs as LookupProductArgs;
    if (typeof args?.identifier !== 'string' || !args.identifier.trim()) {
      throw new Error('`identifier` is required and must be a non-empty string.');
    }
    const id = args.identifier.trim();
    const idType = typeof args?.identifier_type === 'string' ? args.identifier_type : undefined;
    const includeCrossRetailer = args?.include_cross_retailer === true;
    const includeSellerContext = args?.include_seller_context === true;
    const retailer = typeof args?.retailer === 'string' ? args.retailer.toLowerCase().trim() : undefined;
    const forceRefresh = args?.force_refresh === true;
    const includePriceSeries = args?.include_price_series === true;

    const data = await client.get<UpstreamProduct>(`/products/${encodeURIComponent(id)}`, {
      format: idType,
      include_cross_retailer: includeCrossRetailer ? 'true' : undefined,
      include_seller_context: includeSellerContext ? 'true' : undefined,
      include_price_series: includePriceSeries ? 'true' : undefined,
      retailer,
      // Forwarded exactly as the caller set it. It used to be dropped unless
      // `retailer` was also set, which silently turned an explicit refresh into
      // a cached lookup — including on a retailer PDP URL, the very input the
      // identifier description recommends for a forced refresh. The API owns
      // the rule (it answers 400 when it cannot tell what to refresh); the MCP
      // does not second-guess it, retry without the flag or infer a retailer.
      force_refresh: forceRefresh ? 'true' : undefined,
    });

    return summarizeProduct(data, id, client, includeCrossRetailer, includeSellerContext);
  },
};

/** Exported for lookup_products (the batch tool), which summarizes each answered entry the same way. */
export function summarizeProduct(
  d: UpstreamProduct,
  queriedId: string,
  client: RetailerApiClient,
  includeCrossRetailer: boolean,
  includeSellerContext: boolean,
): ProductFacts & {
  item_id: string | undefined;
  title: string | undefined;
  brand: string | undefined;
  image: string | undefined;
  current_price: number | null;
  buybox_price: number | null;
  offers_count: number | null;
  total_offers: number | null;
  walmart_url: string | undefined;
  queried_identifier: string;
  asin_match?: AsinMatch;
  identity?: Identity;
  alternative_weight_and_dimensions?: Record<string, AlternativeSpec>;
  freshness?: Freshness;
  wfs_fee_usd_basis?: 'estimated_from_other_retailer';
  weight_lbs_source?: string;
  dimensions_source?: string;
  price_source?: string;
  price_type?: string;
  borrowed_price?: BorrowedPriceFacts['borrowed_price'];
  retailer_links?: RetailerLink[];
  cross_retailer?: Record<string, CrossRetailerCell>;
  seller_context?: { restricted?: { any: boolean; retailers: string[]; primary_reason: string | null } | null } | null;
  price_stats?: PriceStats;
  price_series?: PriceBar[];
  price_history_coverage?: { first_observed_date: string | null; last_observed_date: string | null; days_covered: number };
} {
  void client; // reserved — may use for follow-up calls in future
  const item_id =
    d.item_id !== undefined && d.item_id !== null ? String(d.item_id) : undefined;
  const offersArr = Array.isArray(d.offers)
    ? d.offers
    : Array.isArray(d.current_offers)
      ? d.current_offers
      : undefined;
  // The API's own offers_count first. A base call carries no offers[] rows, so
  // the old num_offers / array-length chain answered 0 for every base lookup
  // while the API said, say, 6. The legacy chain stays for older answers.
  const offers_count =
    d.offers_count === null || (typeof d.offers_count === 'number' && Number.isSafeInteger(d.offers_count) && d.offers_count >= 0)
      ? d.offers_count
      : typeof d.num_offers === 'number'
        ? d.num_offers
        : offersArr
          ? offersArr.length
          : 0;
  // True total seller count — prefer the API's total_offers (Walmart returns
  // only the buy box in offers[], so offers_count understates the competition).
  // The API's explicit null ("no count known") stays null: offers_count is a
  // row count, never a seller total.
  const total_offers =
    d.total_offers === null || typeof d.total_offers === 'number'
      ? d.total_offers
      : typeof d.num_offers === 'number'
        ? d.num_offers
        : offersArr
          ? offersArr.length
          : null;
  return {
    item_id,
    title: typeof d.title === 'string' ? d.title : undefined,
    brand: typeof d.brand === 'string' ? d.brand : undefined,
    image:
      typeof d.image === 'string'
        ? d.image
        : typeof d.image_url === 'string'
          ? d.image_url
          : typeof d.primary_image === 'string'
            ? d.primary_image
            : undefined,
    current_price: toNumber(d.current_price),
    buybox_price: toNumber(d.buybox_price),
    offers_count,
    total_offers,
    walmart_url:
      typeof d.walmart_url === 'string'
        ? d.walmart_url
        : typeof d.url === 'string'
          ? d.url
          : item_id
            ? `https://www.walmart.com/ip/${item_id}`
            : undefined,
    queried_identifier: queriedId,
    // ASIN lookups only. This summarizer is an explicit whitelist, so a field
    // the API and the GPT spec both publish is INVISIBLE to MCP consumers
    // unless it is listed here — which is what happened to asin_match on its
    // first pass. `asin` is echoed from the request, so without this an agent
    // cannot tell an exact hit from a cached substituted row.
    asin_match:
      d.asin_match && typeof d.asin_match === 'object' && !Array.isArray(d.asin_match)
        ? (d.asin_match as AsinMatch)
        : undefined,
    // Identifiers, stock, condition, description, MSRP, categories, weight and
    // dimensions, Bucket-1 facts and the computed fees. The tool text promised
    // them on the base call while this whitelist dropped every one (the
    // Bucket-1 five reached the API's base answer on 2026-11-09 and still
    // stopped here). Same lesson as asin_match above.
    ...pickProductFacts(d),
    // T7: present on every response. Same whitelist trap as asin_match above —
    // list it explicitly or it is invisible to MCP consumers regardless of
    // what the REST API and GPT spec publish.
    identity:
      d.identity && typeof d.identity === 'object' && !Array.isArray(d.identity)
        ? (d.identity as Identity)
        : undefined,
    // Q2: how fresh this answer's data is. Same whitelist trap: unlisted, an agent never sees it.
    freshness:
      d.freshness && typeof d.freshness === 'object' && !Array.isArray(d.freshness)
        ? (d.freshness as Freshness)
        : undefined,
    // Another store's confirmed weight or size for a field Walmart lacks (T7 gap fill C, December 2026).
    ...alternativeSpecsFacts(d._meta),
    // The earlier estimated-fee labels (T2). The API no longer sends them on a Walmart answer since
    // December 2026; still lifted if present, so nothing an older answer carried is dropped.
    ...estimatedFeeFacts(d._meta),
    // A price borrowed from another store (T7) carries that store, its kind and its date here too.
    ...borrowedPriceFacts(d._meta),
    retailer_links: Array.isArray(d.retailer_links) && d.retailer_links.length ? d.retailer_links : undefined,
    // cross_retailer is a map keyed by retailer slug. Only present when the
    // caller set include_cross_retailer=true (+2 tokens). Cache plus in-call
    // reads of missing stores (each cell's `read`) — to force a fresh scrape of a specific retailer, use
    // retailer=<slug> + force_refresh=true.
    cross_retailer:
      d.cross_retailer && typeof d.cross_retailer === 'object' && !Array.isArray(d.cross_retailer)
        ? d.cross_retailer
        : undefined,
    seller_context: includeSellerContext && d.seller_context ? d.seller_context : undefined,
    // Free in the base call, and the single most useful thing for answering
    // "is this a good price right now?" — so it always rides the summary.
    // Each window carries days_covered, so an agent can tell a 180-day low
    // backed by 180 days from one backed by 29.
    price_stats: d.stats && typeof d.stats === 'object' ? (d.stats as PriceStats) : undefined,
    // Only when the caller asked (and paid) for it.
    price_series: Array.isArray((d.price_history as { series?: unknown })?.series)
      ? ((d.price_history as { series: unknown[] }).series as PriceBar[])
      : undefined,
    // The window the aggregates are drawn from, so depth is never assumed.
    price_history_coverage: d.price_history && typeof d.price_history === 'object'
      ? {
          first_observed_date: (d.price_history as PriceHistory).first_observed_date ?? null,
          last_observed_date: (d.price_history as PriceHistory).last_observed_date ?? null,
          days_covered: (d.price_history as PriceHistory).days_covered ?? 0,
        }
      : undefined,
  };
}

function toNumber(v: unknown): number | null {
  if (v === null || v === undefined || v === '') return null;
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? n : null;
}
