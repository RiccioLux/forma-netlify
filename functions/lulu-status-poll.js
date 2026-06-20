/**
 * Forma — Lulu Status Poller
 * Phase 3 · netlify/functions/lulu-status-poll.js
 *
 * Runs every 12 hours via Netlify Scheduled Functions.
 * Checks all unfulfilled Lulu jobs, updates Shopify when shipped,
 * and records tracking information.
 *
 * netlify.toml schedule config (add to your netlify.toml):
 *   [functions."lulu-status-poll"]
 *     schedule = "0 */12 * * *"
 *
 * Uses the same ENV vars as shopify-order-webhook.js
 */

const LULU_BASE = 'https://api.lulu.com';

/* ── Lulu token ──────────────────────────────────────────────── */

async function getLuluToken() {
  const body = new URLSearchParams({
    grant_type:    'client_credentials',
    client_id:     process.env.LULU_CLIENT_ID,
    client_secret: process.env.LULU_CLIENT_SECRET,
  });
  const res = await fetch(`${LULU_BASE}/auth/realms/glasstree/protocol/openid-connect/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
  });
  if (!res.ok) throw new Error(`Lulu auth failed: ${res.status}`);
  return (await res.json()).access_token;
}

/* ── Get Lulu job status ─────────────────────────────────────── */

async function getLuluJob(token, jobId) {
  const res = await fetch(`${LULU_BASE}/print-jobs/${jobId}/`, {
    headers: { 'Authorization': `Bearer ${token}` },
  });
  if (!res.ok) throw new Error(`Lulu GET job failed: ${res.status}`);
  return res.json();
}

/* ── Supabase helpers ────────────────────────────────────────── */

const SB_BASE = () => process.env.SUPABASE_URL;
const SB_KEY  = () => process.env.SUPABASE_ANON_KEY;
const SB_HEADERS = () => ({
  'apikey': SB_KEY(),
  'Authorization': `Bearer ${SB_KEY()}`,
  'Content-Type':  'application/json',
});

async function supabaseQuery(table, filters) {
  const params = new URLSearchParams(filters);
  const res = await fetch(`${SB_BASE()}/rest/v1/${table}?${params}`, {
    headers: { ...SB_HEADERS(), 'Prefer': 'return=representation' },
  });
  if (!res.ok) throw new Error(`Supabase query failed: ${res.status}`);
  return res.json();
}

async function supabaseUpdate(table, id, data) {
  const res = await fetch(`${SB_BASE()}/rest/v1/${table}?id=eq.${id}`, {
    method: 'PATCH',
    headers: { ...SB_HEADERS(), 'Prefer': 'return=representation' },
    body: JSON.stringify(data),
  });
  if (!res.ok) throw new Error(`Supabase update failed: ${res.status}`);
  return res.json();
}

/* ── Shopify fulfillment ─────────────────────────────────────── */

async function fulfillShopifyOrder(shopifyOrderId, trackingNumber, trackingCompany) {
  const domain = process.env.SHOPIFY_STORE_DOMAIN;
  const token  = process.env.SHOPIFY_ADMIN_API_TOKEN;
  const API    = `https://${domain}/admin/api/2024-01`;

  /* Step 1: get fulfillment order ID */
  const foRes = await fetch(`${API}/orders/${shopifyOrderId}/fulfillment_orders.json`, {
    headers: { 'X-Shopify-Access-Token': token, 'Content-Type': 'application/json' },
  });
  if (!foRes.ok) throw new Error(`Get fulfillment_orders failed: ${foRes.status}`);
  const { fulfillment_orders } = await foRes.json();
  const fo = fulfillment_orders.find(o => o.status === 'open');
  if (!fo) { console.log('[Forma poll] No open fulfillment order for', shopifyOrderId); return null; }

  /* Step 2: create fulfillment */
  const body = {
    fulfillment: {
      line_items_by_fulfillment_order: [{ fulfillment_order_id: fo.id }],
      tracking_info: {
        number:  trackingNumber,
        company: trackingCompany || 'Lulu Direct',
      },
      notify_customer: true,
    },
  };

  const fRes = await fetch(`${API}/fulfillments.json`, {
    method: 'POST',
    headers: { 'X-Shopify-Access-Token': token, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!fRes.ok) {
    const txt = await fRes.text();
    throw new Error(`Shopify fulfillment failed: ${fRes.status} ${txt}`);
  }
  return fRes.json();
}

/* ── Main handler (scheduled) ───────────────────────────────── */

exports.handler = async function() {
  console.log('[Forma poll] Starting Lulu status poll');

  /* 1. Fetch all rows not yet complete */
  const rows = await supabaseQuery('fulfillments', {
    'status': 'neq.complete',
    'select': '*',
    'order':  'created_at.asc',
  });

  if (!rows.length) {
    console.log('[Forma poll] No pending fulfillments');
    return { statusCode: 200, body: 'No pending jobs' };
  }

  console.log(`[Forma poll] Checking ${rows.length} jobs`);

  const luluToken = await getLuluToken();

  for (const row of rows) {
    try {
      const job = await getLuluJob(luluToken, row.lulu_job_id);
      const luluStatus = job.status?.name;
      console.log(`[Forma poll] Job ${row.lulu_job_id} → ${luluStatus}`);

      if (luluStatus === 'SHIPPED' || luluStatus === 'DELIVERED') {
        const tracking = job.line_items?.[0]?.tracking_id || '';
        const carrier  = job.line_items?.[0]?.tracking_urls?.[0] || '';

        /* Update Shopify */
        await fulfillShopifyOrder(row.shopify_order_id, tracking, 'Lulu Direct');

        /* Update Supabase */
        await supabaseUpdate('fulfillments', row.id, {
          status:          'complete',
          tracking_number: tracking,
          tracking_url:    carrier,
          shipped_at:      new Date().toISOString(),
        });

        console.log(`[Forma poll] ✓ Order ${row.shopify_order_number} fulfilled with tracking: ${tracking}`);

      } else if (luluStatus === 'REJECTED' || luluStatus === 'CANCELED') {
        /* Flag for manual review */
        await supabaseUpdate('fulfillments', row.id, {
          status:   'error',
          error_at: new Date().toISOString(),
          error_msg: `Lulu job ${luluStatus}`,
        });
        console.warn(`[Forma poll] ⚠ Order ${row.shopify_order_number} Lulu job ${luluStatus}`);

      } else {
        /* IN_PRODUCTION, ACCEPTED, etc — no action */
        await supabaseUpdate('fulfillments', row.id, {
          lulu_status:      luluStatus,
          last_checked_at:  new Date().toISOString(),
        });
      }

    } catch(err) {
      console.error(`[Forma poll] Error checking job ${row.lulu_job_id}:`, err.message);
    }
  }

  return { statusCode: 200, body: `Polled ${rows.length} jobs` };
};
