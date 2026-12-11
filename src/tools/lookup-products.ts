// `lookup_products` — up to 25 identifiers in one call (POST /products/batch). Each identifier is answered as
// lookup_product would answer it alone, billed the same, and summarized the same way; a failed identifier carries
// its own status and error instead of failing the whole call.

import type { ToolDefinition } from './types.js';
import { summarizeProduct, type UpstreamProduct } from './lookup-product.js';

export const MAX_BATCH_IDENTIFIERS = 25;

interface LookupProductsArgs {
  identifiers?: unknown;
  identifier_type?: unknown;
  include_cross_retailer?: unknown;
  include_seller_context?: unknown;
  retailer?: unknown;
  force_refresh?: unknown;
}

interface BatchEntry {
  identifier: string;
  status: number;
  body?: UpstreamProduct;
  error?: { error?: string; code?: string; retryable?: boolean } | null;
}

interface BatchAnswer {
  count: number;
  succeeded: number;
  failed: number;
  tokens_consumed: number;
  tokens_remaining?: number | null;
  results: BatchEntry[];
}

export const lookupProducts: ToolDefinition = {
  name: 'lookup_products',
  description:
    'Look up between 1 and 25 products in ONE call: use this instead of calling lookup_product repeatedly for a list of identifiers. ' +
    'Accepts the same identifiers as lookup_product (UPC, EAN, ISBN, GTIN, ASIN, Walmart item_id, Best Buy SKU or product id, retailer PDP URL), mixed freely. ' +
    'Each identifier is answered exactly as lookup_product would answer it and costs exactly what lookup_product would cost with the same options (1 token base, +2 include_cross_retailer, +3 include_seller_context, +10 force_refresh when the live read made for it answers); there is no batch discount and a failed identifier is not charged. ' +
    'The options apply to every identifier. Returns one entry per identifier, in order, each with its own status: a 2xx entry carries the product summary, any other entry its error (code not_found means the listing is gone; a 503 code is retryable). ' +
    'The batch counts one call per identifier against the per-minute limit; a batch that does not fit is refused whole (rate limited, nothing charged): retry after the stated seconds or send fewer identifiers.',
  inputSchema: {
    type: 'object',
    properties: {
      identifiers: {
        type: 'array',
        items: { type: 'string', minLength: 1 },
        minItems: 1,
        maxItems: MAX_BATCH_IDENTIFIERS,
        description: 'Between 1 and 25 product identifiers or retailer PDP URLs. A repeated identifier is answered, and charged, each time.',
      },
      identifier_type: {
        type: 'string',
        enum: ['UPC', 'EAN', 'ISBN', 'GTIN', 'ASIN', 'item_id'],
        description: 'Optional type hint applied to EVERY identifier. Leave it out for a mixed list; the server auto-detects each one.',
      },
      include_cross_retailer: { type: 'boolean', description: 'Include each product\'s cross_retailer block (+2 tokens per identifier). Same as lookup_product.' },
      include_seller_context: { type: 'boolean', description: 'Include live seller-side state (+3 tokens per identifier). Same as lookup_product.' },
      retailer: { type: 'string', pattern: '^[a-z0-9_]{2,30}$', description: 'Anchor every lookup to this retailer slug. Same as lookup_product.' },
      force_refresh: { type: 'boolean', description: 'Force a fresh read for every identifier; pair it with retailer. Same rules as lookup_product.' },
    },
    required: ['identifiers'],
    additionalProperties: false,
  },
  async handler(rawArgs, client) {
    const args = rawArgs as LookupProductsArgs;
    const list = args?.identifiers;
    if (!Array.isArray(list) || list.length === 0) {
      throw new Error('`identifiers` is required: an array of 1 to 25 identifier strings.');
    }
    if (list.length > MAX_BATCH_IDENTIFIERS) {
      throw new Error(`At most ${MAX_BATCH_IDENTIFIERS} identifiers per call; got ${list.length}. Split the list.`);
    }
    const identifiers = list.map((v, i) => {
      if (typeof v !== 'string' || !v.trim()) throw new Error(`identifiers[${i}] must be a non-empty string.`);
      return v.trim();
    });
    const includeCrossRetailer = args?.include_cross_retailer === true;
    const includeSellerContext = args?.include_seller_context === true;
    const answer = await client.post<BatchAnswer>('/products/batch', { identifiers }, {
      format: typeof args?.identifier_type === 'string' ? args.identifier_type : undefined,
      include_cross_retailer: includeCrossRetailer ? 'true' : undefined,
      include_seller_context: includeSellerContext ? 'true' : undefined,
      retailer: typeof args?.retailer === 'string' ? args.retailer.toLowerCase().trim() : undefined,
      force_refresh: args?.force_refresh === true ? 'true' : undefined,
    });
    const results = Array.isArray(answer?.results) ? answer.results : [];
    return {
      count: answer?.count ?? results.length,
      succeeded: answer?.succeeded ?? 0,
      failed: answer?.failed ?? 0,
      tokens_consumed: answer?.tokens_consumed ?? 0,
      tokens_remaining: answer?.tokens_remaining ?? null,
      results: results.map((e) => (e.status >= 200 && e.status < 300 && e.body
        ? { identifier: e.identifier, status: e.status, product: summarizeProduct(e.body, e.identifier, client, includeCrossRetailer, includeSellerContext) }
        : {
            identifier: e.identifier,
            status: e.status,
            // Only the API's own error string, code and retryable: never raw text.
            error: { message: e.error?.error ?? `HTTP ${e.status}`, code: e.error?.code ?? null, retryable: e.error?.retryable ?? null },
          })),
    };
  },
};
