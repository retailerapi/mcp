// `get_offers` — list current sellers on a Walmart item (item_id) or an Amazon
// product (asin). Pulls the product detail (which carries the offers array
// post-normalize) and projects the seller-facing fields the model needs.

import type { ToolDefinition } from './types.js';

interface GetOffersArgs {
  item_id?: unknown;
  asin?: unknown;
  include_offers_history?: unknown;
}

interface HistoricalOffer {
  observed_at?: string | null;
  seller_id?: string | null;
  seller_id_hex?: string | null;
  seller_name?: string | null;
  price?: number | null;
  was_price?: number | null;
  [k: string]: unknown;
}

interface NormalizedOffer {
  seller_id?: string | null;
  seller_id_hex?: string | null;
  seller_name?: string | null;
  price?: number | null;
  is_buy_box?: boolean;
  in_stock?: boolean | null;
  wfs?: boolean | null;
  fba?: boolean | null;
  fulfilled_by_marketplace?: boolean | null;
  pro_seller?: boolean | null;
  shipping_cost?: number | null;
  delivery_date?: string | null;
  seller_type?: string | null;
  offer_id?: string | null;
  max_delivery_date?: string | null;
  max_order_quantity?: number | null;
  fulfillment_type?: string | null;
  returnable?: boolean | null;
  return_window_days?: number | null;
  free_returns?: boolean | null;
  condition?: string | null;
  quantity_available?: number | null;
  [k: string]: unknown;
}

interface ProductWithOffers {
  item_id?: string | number;
  offers?: NormalizedOffer[];
  offers_history?: HistoricalOffer[];
  offers_history_count?: number | null;
  seller_id?: string | null;
  total_offers?: number | null;
  [k: string]: unknown;
}

export const getOffers: ToolDefinition = {
  name: 'get_offers',
  description:
    'List the current sellers on a Walmart product (item_id) or an Amazon product (asin). Returns the full live seller list — each offer with seller_id (numeric, linkable seller-page id), seller_id_hex, seller_name, price, in_stock, wfs, pro_seller, shipping_cost, delivery_date, seller_type (1p/3p), offer_id, max_delivery_date, max_order_quantity, fulfillment_type, returnable, return_window_days, free_returns, condition, quantity_available, and an is_buy_box flag — plus total_offers (the number of competing sellers, equal to the list length). Set include_offers_history=true (+5 tokens) to also return offers_history — the Keepa-style price/seller archive for the item (each entry stamped with observed_at + was_price). Use to compare seller prices, gauge competition, find the buy-box holder, or chart historical pricing.',
  inputSchema: {
    type: 'object',
    properties: {
      item_id: {
        type: 'string',
        description: 'Walmart item_id. Give this or `asin`, not both. Use `lookup_product` first if you only have a UPC.',
        minLength: 1,
      },
      asin: {
        type: 'string',
        description: 'Amazon ASIN (10 characters). Give this or `item_id`, not both. Use `lookup_product` first if you only have a UPC.',
        minLength: 1,
      },
      include_offers_history: {
        type: 'boolean',
        description:
          'Also return offers_history — the historical marketplace-offer archive (price/seller snapshots over time, each with observed_at + was_price), plus offers_history_count. +5 tokens, billed only when the answer carries offers_history (an empty array counts). Walmart and Amazon. Empty array when we have no archive for the item yet. Separate from price history.',
      },
    },
    additionalProperties: false,
  },
  async handler(rawArgs, client) {
    const args = rawArgs as GetOffersArgs;
    const itemId = typeof args?.item_id === 'string' ? args.item_id.trim() : '';
    const asin = typeof args?.asin === 'string' ? args.asin.trim() : '';
    if (args?.item_id !== undefined && !itemId) throw new Error('`item_id` must be a non-empty string.');
    if (args?.asin !== undefined && !asin) throw new Error('`asin` must be a non-empty string.');
    if (!itemId && !asin) throw new Error('Give `item_id` (Walmart) or `asin` (Amazon).');
    if (itemId && asin) throw new Error('Give `item_id` (Walmart) or `asin` (Amazon), not both.');
    const id = asin || itemId;
    const includeOffersHistory = args?.include_offers_history === true;

    const data = await client.get<ProductWithOffers>(`/products/${encodeURIComponent(id)}`, {
      format: asin ? 'ASIN' : 'item_id',
      include_history: 'false',
      include_stats: 'false',
      include_offers_reviews: 'true',
      include_offers_history: includeOffersHistory ? 'true' : undefined,
    });

    const offers = Array.isArray(data?.offers) ? data.offers : [];
    const buyBoxSellerId = typeof data?.seller_id === 'string' ? data.seller_id : null;

    const projected = offers.map((o) => ({
      seller_id: o.seller_id ?? null,
      seller_id_hex: o.seller_id_hex ?? null,
      seller_name: o.seller_name ?? null,
      price: typeof o.price === 'number' ? o.price : null,
      in_stock: typeof o.in_stock === 'boolean' ? o.in_stock : null,
      wfs: typeof o.wfs === 'boolean' ? o.wfs : null,
      fba: typeof o.fba === 'boolean' ? o.fba : null,
      fulfilled_by_marketplace: typeof o.fulfilled_by_marketplace === 'boolean' ? o.fulfilled_by_marketplace : null,
      pro_seller: typeof o.pro_seller === 'boolean' ? o.pro_seller : null,
      shipping_cost: typeof o.shipping_cost === 'number' ? o.shipping_cost : null,
      delivery_date: typeof o.delivery_date === 'string' ? o.delivery_date : null,
      seller_type: typeof o.seller_type === 'string' ? o.seller_type : null,
      offer_id: typeof o.offer_id === 'string' ? o.offer_id : null,
      max_delivery_date: typeof o.max_delivery_date === 'string' ? o.max_delivery_date : null,
      max_order_quantity: typeof o.max_order_quantity === 'number' ? o.max_order_quantity : null,
      fulfillment_type: typeof o.fulfillment_type === 'string' ? o.fulfillment_type : null,
      returnable: typeof o.returnable === 'boolean' ? o.returnable : null,
      return_window_days: typeof o.return_window_days === 'number' ? o.return_window_days : null,
      free_returns: typeof o.free_returns === 'boolean' ? o.free_returns : null,
      condition: typeof o.condition === 'string' ? o.condition : null,
      quantity_available: typeof o.quantity_available === 'number' ? o.quantity_available : null,
      is_buy_box:
        typeof o.is_buy_box === 'boolean'
          ? o.is_buy_box
          // product-level seller_id is the hex GUID, so compare against seller_id_hex.
          : buyBoxSellerId !== null && o.seller_id_hex === buyBoxSellerId,
    }));

    return {
      ...(asin ? { asin } : { item_id: id }),
      offer_count: projected.length,
      // Total seller count on the listing. When the full live seller list is
      // returned, this equals offer_count; on a buy-box-only response total_offers
      // can exceed it. Falls back to the returned count.
      total_offers: typeof data?.total_offers === 'number' ? data.total_offers : projected.length,
      buy_box_seller_id: buyBoxSellerId,
      offers: projected,
      // Historical offer archive — only when include_offers_history=true. Passed
      // through verbatim (already normalized to public field names by the API).
      ...(includeOffersHistory
        ? {
            offers_history: Array.isArray(data?.offers_history) ? data.offers_history : [],
            offers_history_count:
              typeof data?.offers_history_count === 'number'
                ? data.offers_history_count
                : Array.isArray(data?.offers_history)
                  ? data.offers_history.length
                  : 0,
          }
        : {}),
    };
  },
};
