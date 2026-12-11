# @retailerapi/mcp

Model Context Protocol server for [retailerapi.com](https://retailerapi.com) — a unified product-data API covering major US retailers. Two tools your AI agent can call directly: product lookups and live offers.

Works with **Claude Desktop**, **Claude Code**, **Cursor**, and any other MCP-compatible client over stdio.

Covered retailers: Walmart, Amazon, eBay, Target, Best Buy, Lowe's, Home Depot. Set `include_cross_retailer=true` on a product lookup to surface cached cells for every retailer we have for that UPC.

## Quick start

### 1. Get an API key

Sign in at [app.retailerapi.com](https://app.retailerapi.com) and create a key on the [API Keys](https://app.retailerapi.com/app/keys) page. Keys look like `rk_live_…`. Free tier is 1,000 lookups/month — no card.

### 2. Add the server to your MCP client

#### Claude Desktop

Edit `claude_desktop_config.json` (macOS: `~/Library/Application Support/Claude/claude_desktop_config.json`, Windows: `%APPDATA%\Claude\claude_desktop_config.json`) and add:

```json
{
  "mcpServers": {
    "retailerapi": {
      "command": "npx",
      "args": ["-y", "@retailerapi/mcp"],
      "env": {
        "RETAILERAPI_KEY": "rk_live_your_key_here"
      }
    }
  }
}
```

Restart Claude Desktop. The retailerapi tools will appear in the tool picker.

#### Claude Code

```bash
claude mcp add retailerapi npx -y @retailerapi/mcp \
  --env RETAILERAPI_KEY=rk_live_your_key_here
```

#### Cursor

Add to `~/.cursor/mcp.json` (or the project-level `.cursor/mcp.json`):

```json
{
  "mcpServers": {
    "retailerapi": {
      "command": "npx",
      "args": ["-y", "@retailerapi/mcp"],
      "env": {
        "RETAILERAPI_KEY": "rk_live_your_key_here"
      }
    }
  }
}
```

#### Generic stdio

```bash
RETAILERAPI_KEY=rk_live_your_key_here npx @retailerapi/mcp
```

The process speaks MCP over stdio (newline-delimited JSON-RPC on stdin/stdout). Logs go to stderr.

## Tools

### `lookup_product`

Resolve any identifier (UPC / EAN / ISBN / GTIN / Amazon ASIN / retailer `item_id`) into a normalized product summary. **Base call (1 token)** returns: title, brand, image, current price, `offers_count` + `total_offers`, identifiers (`upc`, `ean`, `isbn`, `gtin`, `asin`, `mpn`, `model`), `in_stock`, `condition`, description, MSRP, categories, weight and dimensions, aggregated price stats, `retailer_links` (free 'where to find it'), **Bucket-1 facts** (sold_tag, estimated_sales, is_best_seller, pack_count, hazmat; Walmart), and **computed marketplace fees** (referral_fee_usd, wfs_fee_usd; Walmart). Fees are FREE in base call — Keepa parity. A fact the source does not carry is absent; `null` means the source holds no value for it, and `false` / `0` come through as sent.

`offers_count` is the API's own count, also on a base call that returns no offer rows. A `0` there can mean no seller list was read rather than no sellers; the REST API's `_meta.data_quality.undetermined` says which. `total_offers` is the true seller count on the listing, `null` when unknown; it is never filled in from `offers_count`.

Set `include_cross_retailer=true` to add the `cross_retailer` block — a map keyed by retailer slug of cached per-retailer cells (price, in_stock, Bucket-1 fields) for every retailer we have for this UPC (+2 tokens). Served from our cache; when fewer than three stores hold an answer the call also reads the missing stores itself, and each cell's `read` says whether that store was read now, earlier, or not at all and why. Set `include_seller_context=true` to add live seller-side state (is_restricted, WFS eligibility) on marketplace retailers (+3 tokens).

To force a fresh scrape of a specific retailer (bypassing cache), call with `retailer=<slug>` and `force_refresh=true`. Without `retailer`, `force_refresh=true` is accepted only for a Walmart `item_id` or walmart.com product URL, or a product URL from another store; an Amazon `/dp/` URL, an ASIN or a barcode needs `retailer=<slug>`. The flag is sent to the API exactly as you set it. When the API cannot tell which retailer to refresh, it answers 400 and says so.

The summary is an explicit list of public fields. The API's diagnostic fields (`_meta`, `data_quality_score`) are not part of it; call the REST API directly when you need them. That includes `_meta.data_quality` (how old the seller list is: without `force_refresh` a stored seller list is returned at any age, days or weeks old included, and read live only when none is stored; whether a full seller-list request was answered with the buy-box offer only, and which fields hold a stand-in such as an `offers_count` of `0` with no seller list read): `get_offers` does not return it, so a repricer that needs the age of the list it acts on should call the REST API.

**When a fee is estimated.** When Walmart's listing has no usable weight, or not all three dimensions, the missing value may come from another retailer's listing of the same product (same barcode, a matching title and pack count), and `wfs_fee_usd` is computed from it. The fee is then estimated from another retailer's listing of the same product, and the summary says so: `wfs_fee_usd_basis` is `estimated_from_other_retailer` (the same key appears on `cross_retailer.walmart.seller_context`), and `weight_lbs_source` / `dimensions_source` name the retailer (for example `amazon` or `homedepot`). These three are carried only on an estimated fee. No `wfs_fee_usd_basis` key means the fee came from Walmart's own listing. With no weight from anywhere the fee stays `null`, never `0` (the REST API's `_meta.wfs_fee_reason` then says `weight_unknown`). Report an estimated fee as an estimate.

**When the price is another store's.** A barcode lookup without `retailer` whose Walmart record has no price may answer with another store's price for the same barcode (the store's listing published that barcode, its title and pack size match, it is new, and we read it within the last 30 days). The summary then carries `price_source` (the store, for example `homedepot` or `ebay`), `price_type` (`retail`, or `marketplace` for a resale listing such as eBay's) and `borrowed_price` (`source`, `captured_at` = when we read that price, `identity` = `confirmed`, `title_similarity` from 0 to 1). `buybox_price` stays `null`. Report it as that store's price on that date, never as Walmart's. These keys appear only on such an answer, and a lookup with `retailer=<slug>` never gets one.

**How fresh the data is.** The summary carries the API's `freshness` block: `state` is `live` (captured at most 120 seconds before the answer), `cached` (older: read `age_seconds`, which can be days or weeks) or `unknown` (we cannot tell when it was captured; never treat it as fresh), with `as_of` (when it was captured, or `null`) and `age_seconds`. `sources.price` covers the price and stock; `sources.offers` is there when the answer serves a seller list, dated by that list's own read time, which can be far behind the price. The top level is the least fresh part, never the best, and any `unknown` part makes it `unknown`. Example: a price read 40 seconds ago beside a seller list read 20 hours ago reads `{ "state": "cached", "age_seconds": 72000 }` at the top, with `sources.price.state` `live`. It is free and comes from the times the answer already carries. To ask for a fresh read, call with `retailer=<slug>` and `force_refresh=true`, then check `freshness`: a forced call can also be answered by a read from the last few minutes.

**Package vs assembled.** Retailers that distinguish boxed-for-shipping weight from product weight populate `weight_assembled_lbs` + `weight_package_lbs` (and parallel `dimensions_assembled` + `dimensions_package`). Top-level `weight_lbs` / `dimensions` are the derived "best available" — assembled wins, package fills in, plain weight is the last resort. Retailers exposing only one weight populate `weight_lbs` and leave the explicit pair as `null`.

| Field                    | Type     |
| ------------------------ | -------- |
| `identifier`             | string (required) |
| `identifier_type`        | `"UPC" \| "EAN" \| "ISBN" \| "GTIN" \| "ASIN" \| "item_id"` (optional — auto-detect if omitted) |
| `include_cross_retailer` | boolean (optional — default `false`) — +2 tokens, read-only |
| `include_seller_context` | boolean (optional — default `false`) — +3 tokens |
| `retailer`               | string (optional) — anchor to a specific retailer slug |
| `force_refresh`          | boolean (optional — default `false`) — bypass cache + force fresh scrape (forced recheck: +10 tokens when that store's live read answers; not charged when it fails, times out or is answered from a stored read); use with `retailer`; without it, accepted only for a Walmart `item_id` or walmart.com URL, or a product URL from another store (an Amazon `/dp/` URL, ASIN or barcode needs `retailer`); sent as given, and the API answers 400 when it cannot tell which retailer to refresh |
| `include_price_series`   | boolean (optional — default `false`) — +10 tokens, Walmart; adds the raw day-by-day price bars |

**Price history.** Every base call returns `price_stats.windows` — real 30/60/90/180-day `low` / `high` / `average` computed from our daily price archive, free. Each window also carries `days_covered`, so a "180d low" backed by 29 days of data is visibly different from one backed by 180. A window we hold no bars for is `null`, never a filled-in guess. Set `include_price_series=true` (+10 tokens, Walmart) to also get `price_series` — one bar per day with `open` / `close` / `low` / `high` — when you need to chart or analyse the movement rather than just judge the current price.

**Demand signals (Walmart).** `price_stats.demand_30d` (free) folds the purchase badges Walmart showed over the last 30 UTC days of daily bars: `badge_days_30d` (days with an "N+ bought since yesterday" badge, out of `observed_days_30d` days we hold a bar for), `badge_floor_units_30d` (the sum of those daily thresholds), `monthly_badge_floor_max_30d` (the highest "N+ bought in past month" threshold seen, or null) and `last_badge_date`. Badges are thresholds, so every number is a floor; a day without a badge means "not shown when we looked", never zero sales.

**Rank history (Walmart).** `price_stats.rank_history` (free) lists, per Walmart best-seller category listing the item holds a rank in (up to 10, most days seen first), `latest_rank` / `latest_date`, `best_7d` / `best_30d`, `median_7d` / `median_30d` and `days_seen_7d` / `days_seen_30d`. A rank is a position, so lower is better, and it is only comparable within the same listing. A rank is recorded only on days we checked the listing, so `days_seen_*` is the evidence behind every figure; a day without a rank means "no reading", not "it dropped out". Windows count bars dated today and the 29 (or 6) dates before it, like `demand_30d`, so a day count never exceeds its label. Absent when no bar in the last 30 days holds a rank. On a Walmart answer (top level on the base call, and on the Walmart cell), `sold_tag` is the purchase badge Walmart currently shows ("1K+ bought since yesterday"; a floor, not a count) and `is_best_seller` is true when the "Best seller" badge is on the product; both are null when we hold no badge information.

**Example prompts:**
- "Look up UPC 045496590161 — what's the brand, price, and Walmart referral fee?"
- "Find UPC 194629116676 across every retailer — who has it cheapest?"
- "What's the WFS fee on this product? Are there any seller restrictions on Amazon?"
- "Is Walmart item 833426806 cheap right now compared to its 90-day average?"

### `get_offers`

List current marketplace sellers on a Walmart product (`item_id`) or an Amazon product (`asin`), including price, in-stock state, and which seller owns the buy box. Set `include_offers_history=true` (+5 tokens, Walmart and Amazon, billed only when `offers_history` is in the answer; an empty array counts) to also return `offers_history`, the price/seller archive (each snapshot stamped with `observed_at` + `was_price`).

| Field                    | Type   |
| ------------------------ | ------ |
| `item_id`                | string — Walmart item_id; give this or `asin` |
| `asin`                   | string — Amazon ASIN; give this or `item_id` |
| `include_offers_history` | boolean (optional — default `false`) — +5 tokens, Walmart and Amazon, billed only when `offers_history` is in the answer (an empty array counts); adds the historical offer archive |

**Example prompts:**
- "Who has the buy box on item 1689065034 and what's the next-cheapest seller?"
- "Chart the historical sellers + prices for Walmart item 1689065034."

### `lookup_products`

Look up between 1 and 25 identifiers in one call, instead of calling `lookup_product` once per identifier. Each identifier is answered exactly as `lookup_product` would answer it and **costs exactly what `lookup_product` costs** with the same options (no batch discount; an identifier that fails is not charged). The options apply to every identifier. Every entry in `results` has its own `status`: a 2xx entry carries the `product` summary, any other entry its `error` (`message`, `code`, `retryable`), so one bad identifier never fails the call. The batch counts one call per identifier against your per-minute limit; a batch that does not fit is refused whole as rate limited, with nothing charged.

| Field                    | Type   |
| ------------------------ | ------ |
| `identifiers`            | string[] (required) — 1 to 25 identifiers or retailer PDP URLs |
| `identifier_type`        | string (optional) — applied to every identifier; leave out for a mixed list |
| `include_cross_retailer` | boolean (optional) — +2 tokens per identifier |
| `include_seller_context` | boolean (optional) — +3 tokens per identifier |
| `retailer`               | string (optional) — anchors every lookup to this retailer |
| `force_refresh`          | boolean (optional) — pair with `retailer` |

**Example prompts:**
- "Look up these 20 UPCs and tell me which are cheapest at Walmart."
- "For this basket of barcodes, which items are out of stock?"

## Errors

Tool calls return structured JSON errors instead of crashing the agent. When the API answers with an error, `error` is the API's own code and `retryable` is set when the API said so; only an answer with no code falls back to a code for its status (`unauthorized`, `not_found`, `rate_limited`, `upstream_error`, `request_error`). The common ones:

| Status   | Error code        | Meaning                                                              |
| -------- | ----------------- | -------------------------------------------------------------------- |
| 400      | `bad_request` or a specific code (`invalid_retailer_slug`, `retailer_not_supported`, ...) | The request was refused; `message` says why. |
| 401      | `unauthorized`    | API key invalid or revoked. Check `RETAILERAPI_KEY`.                 |
| 403      | `forbidden`       | The key lacks the scope for this call.                               |
| 404      | `not_found`       | Product or item_id not found. Free, except a repeat lookup answered from our recent stored not-found verdict (no new retailer read): 1 token, shown in `tokens_consumed`. |
| 404      | `identity_mismatch` | The listing resolves to a different product (`asin_match` names it). Nothing is known about the one asked for. |
| 429      | `rate_limited`    | Quota or burst limit hit. Includes `retry_after_seconds`.            |
| 503      | `offers_unavailable` | Live offers momentarily unavailable (Walmart, `get_offers`). Wait `retry_after_seconds` and retry; not billed. |
| 503      | `service_unavailable` | A dependency was briefly unavailable. Wait `retry_after_seconds` and retry. |
| 503      | `retailer_unavailable` | A bare 7-8 digit Best Buy SKU lookup (no `retailer`) could not be completed (a 10-character Best Buy product id is not covered). Not a statement that Best Buy lacks the product. `retryable` is true; wait `retry_after_seconds` (from about 60 seconds up to one day, for a monthly spending limit on our side) and retry; not billed. With `retailer` set, a failed lookup is still a 404 `retailer_unavailable`. |
| 5xx      | the API's code, or `upstream_error` | Backend issue. Retry shortly.                              |
| —        | `request_timeout` | No answer within 75 seconds. The request was cancelled on our side; whether the API finished it is unknown. Not a product verdict. |
| —        | `transport_error` | The connection failed before a full answer arrived; whether the API finished the request is unknown. Not a product verdict. |
| —        | `missing_api_key` | `RETAILERAPI_KEY` env var not set. Pointer to docs included.     |

Each API request has one 75-second deadline covering the response headers and the whole body (the API's own routes finish within 60 seconds, a forced refresh included). The server never retries a request on its own: the API may have completed it even when the answer was lost, so decide yourself whether to call again.

## Environment

| Variable               | Required | Default                          |
| ---------------------- | -------- | -------------------------------- |
| `RETAILERAPI_KEY`  | yes      | —                                |
| `RETAILERAPI_BASE_URL` | no       | `https://api.retailerapi.com/v1` |

## Develop locally

```bash
pnpm install
pnpm --filter @retailerapi/mcp build
RETAILERAPI_KEY=rk_live_… node packages/mcp/dist/index.js
```

The MCP Inspector (`npx @modelcontextprotocol/inspector`) is the easiest way to exercise the tools manually.

## License

MIT
