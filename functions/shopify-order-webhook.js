/**
 * Forma — Shopify Order Webhook Handler
 * Phase 3 · netlify/functions/shopify-order-webhook.js
 *
 * Flow:
 *   POST /api/shopify-order-webhook
 *   ↓ Verify HMAC
 *   ↓ Return 200 immediately
 *   ↓ (async) Extract config → generate PDF → upload R2 → submit Lulu → store Supabase
 *
 * Required environment variables (set in Netlify → Site settings → Environment variables):
 *   SHOPIFY_WEBHOOK_SECRET    Shopify webhook signing secret
 *   SHOPIFY_ADMIN_API_TOKEN   Shopify Admin API access token
 *   SHOPIFY_STORE_DOMAIN      e.g. your-store.myshopify.com
 *   LULU_CLIENT_ID            Lulu Direct API client ID
 *   LULU_CLIENT_SECRET        Lulu Direct API client secret
 *   CLOUDFLARE_R2_ACCOUNT_ID  Cloudflare account ID
 *   CLOUDFLARE_R2_ACCESS_KEY  R2 access key ID
 *   CLOUDFLARE_R2_SECRET_KEY  R2 secret access key
 *   CLOUDFLARE_R2_BUCKET      R2 bucket name (e.g. forma-pdfs)
 *   CLOUDFLARE_R2_PUBLIC_URL  Public URL base for R2 bucket (e.g. https://pdfs.forma-planner.com)
 *   SUPABASE_URL              Supabase project URL
 *   SUPABASE_ANON_KEY         Supabase anon key
 *   ALERT_EMAIL               Email address for error alerts
 *   SMTP_HOST                 SMTP host for alerts (e.g. smtp.resend.com)
 *   SMTP_USER                 SMTP username
 *   SMTP_PASS                 SMTP password / API key
 */

const crypto = require('crypto');
const https  = require('https');

/* ── Env helpers ─────────────────────────────────────────────── */

const ENV = {
  SHOPIFY_WEBHOOK_SECRET:   process.env.SHOPIFY_WEBHOOK_SECRET,
  SHOPIFY_ADMIN_API_TOKEN:  process.env.SHOPIFY_ADMIN_API_TOKEN,
  SHOPIFY_STORE_DOMAIN:     process.env.SHOPIFY_STORE_DOMAIN,
  LULU_CLIENT_ID:           process.env.LULU_CLIENT_ID,
  LULU_CLIENT_SECRET:       process.env.LULU_CLIENT_SECRET,
  CF_ACCOUNT_ID:            process.env.CLOUDFLARE_R2_ACCOUNT_ID,
  CF_ACCESS_KEY:            process.env.CLOUDFLARE_R2_ACCESS_KEY,
  CF_SECRET_KEY:            process.env.CLOUDFLARE_R2_SECRET_KEY,
  CF_BUCKET:                process.env.CLOUDFLARE_R2_BUCKET,
  CF_PUBLIC_URL:            process.env.CLOUDFLARE_R2_PUBLIC_URL,
  SUPABASE_URL:             process.env.SUPABASE_URL,
  SUPABASE_ANON_KEY:        process.env.SUPABASE_ANON_KEY,
  ALERT_EMAIL:              process.env.ALERT_EMAIL,
  SMTP_HOST:                process.env.SMTP_HOST,
  SMTP_USER:                process.env.SMTP_USER,
  SMTP_PASS:                process.env.SMTP_PASS,
};

/* ── HMAC verification ───────────────────────────────────────── */

function verifyShopifyHmac(rawBody, hmacHeader) {
  if (!hmacHeader || !ENV.SHOPIFY_WEBHOOK_SECRET) return false;
  const digest = crypto
    .createHmac('sha256', ENV.SHOPIFY_WEBHOOK_SECRET)
    .update(rawBody, 'utf8')
    .digest('base64');
  return crypto.timingSafeEqual(
    Buffer.from(digest, 'base64'),
    Buffer.from(hmacHeader, 'base64')
  );
}

/* ── Property extraction ─────────────────────────────────────── */

function extractConfig(lineItem) {
  const props = {};
  (lineItem.properties || []).forEach(p => { props[p.name] = p.value; });

  const modules = [];
  const labels  = {};
  for (let i = 1; i <= 4; i++) {
    const mid = props[`module_${i}`];
    const lbl = props[`module_${i}_label`];
    if (mid) {
      modules.push(mid);
      if (lbl) labels[mid] = lbl;
    }
  }

  return {
    colorHex:  props['_cover_hex']  || '#6a2231',
    colorName: props['cover_color'] || 'Burgundy',
    dateBatch: props['date_batch']  || 'Jan – Dec 2026',
    modules:   modules.length ? modules : ['notes','habits','todo','journal'],
    labels,
  };
}

/* ── PDF generation (Node-side jsPDF) ───────────────────────── */

async function generatePDF(config) {
  /**
   * Server-side PDF generation using jsPDF in Node.
   * jsPDF works in Node with the canvas polyfill.
   *
   * Install in your Netlify build:
   *   npm install jspdf canvas
   */
  const { jsPDF } = require('jspdf');
  // Import the shared generator logic (same as browser asset, adapted for Node)
  const { generatePlannerPDF } = require('../lib/pdf-generator-node');
  const doc = await generatePlannerPDF(config);
  return Buffer.from(doc.output('arraybuffer'));
}

/* ── Cloudflare R2 upload (via S3-compatible API) ───────────── */

async function uploadToR2(key, buffer, contentType) {
  /**
   * R2 is S3-compatible. Use @aws-sdk/client-s3.
   * Install: npm install @aws-sdk/client-s3
   */
  const { S3Client, PutObjectCommand } = require('@aws-sdk/client-s3');

  const client = new S3Client({
    region: 'auto',
    endpoint: `https://${ENV.CF_ACCOUNT_ID}.r2.cloudflarestorage.com`,
    credentials: {
      accessKeyId:     ENV.CF_ACCESS_KEY,
      secretAccessKey: ENV.CF_SECRET_KEY,
    },
  });

  await client.send(new PutObjectCommand({
    Bucket:      ENV.CF_BUCKET,
    Key:         key,
    Body:        buffer,
    ContentType: contentType || 'application/pdf',
  }));

  return `${ENV.CF_PUBLIC_URL}/${key}`;
}

/* ── Lulu API ────────────────────────────────────────────────── */

const LULU_BASE = 'https://api.lulu.com';

async function getLuluToken() {
  const body = new URLSearchParams({
    grant_type:    'client_credentials',
    client_id:     ENV.LULU_CLIENT_ID,
    client_secret: ENV.LULU_CLIENT_SECRET,
  });
  const res = await fetch(`${LULU_BASE}/auth/realms/glasstree/protocol/openid-connect/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
  });
  if (!res.ok) throw new Error(`Lulu auth failed: ${res.status} ${await res.text()}`);
  const data = await res.json();
  return data.access_token;
}

async function submitLuluJob(token, pdfUrl, order, config) {
  /**
   * Lulu A5 perfect-bound spec pod_package_id:
   * Format: {trim_size}_{binding}_{paper}_{color_content}
   * A5 (148×210mm) perfect-bound, white 60lb interior, B&W:
   * pod_package_id: '0600X0900BWSTDPB060UW444MNG'
   *
   * Full product ID list: https://developers.lulu.com/products-listing
   * Use 'MAIL' for standard shipping; 'GROUND_HD' for tracked.
   */
  const POD_PACKAGE_ID = '0600X0900BWSTDPB060UW444MNG'; // A5 perfect-bound B&W

  const shipping = order.shipping_address;

  const body = {
    contact_email: order.email,
    line_items: [{
      title:          `Forma Daily Planner — ${config.colorName} Edition`,
      cover:          { source_url: pdfUrl },    // separate cover if needed
      interior:       { source_url: pdfUrl },    // single PDF for interior pages
      pod_package_id: POD_PACKAGE_ID,
      quantity:       1,
    }],
    shipping_address: {
      name:        `${shipping.first_name} ${shipping.last_name}`,
      street1:     shipping.address1,
      street2:     shipping.address2 || '',
      city:        shipping.city,
      state_code:  shipping.province_code || '',
      country_code: shipping.country_code,
      postcode:    shipping.zip,
      phone_number: shipping.phone || '',
      is_business: false,
    },
    shipping_level: 'MAIL',
    production_delay: 3,   // 3 business days
    external_id: String(order.id),
  };

  const res = await fetch(`${LULU_BASE}/print-jobs/`, {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${token}`,
      'Content-Type':  'application/json',
      'Cache-Control': 'no-cache',
    },
    body: JSON.stringify(body),
  });

  if (!res.ok) {
    const txt = await res.text();
    throw new Error(`Lulu submit failed: ${res.status} ${txt}`);
  }
  return res.json();
}

/* ── Supabase helpers ────────────────────────────────────────── */

async function supabaseInsert(table, row) {
  const res = await fetch(`${ENV.SUPABASE_URL}/rest/v1/${table}`, {
    method: 'POST',
    headers: {
      'apikey':        ENV.SUPABASE_ANON_KEY,
      'Authorization': `Bearer ${ENV.SUPABASE_ANON_KEY}`,
      'Content-Type':  'application/json',
      'Prefer':        'return=representation',
    },
    body: JSON.stringify(row),
  });
  if (!res.ok) throw new Error(`Supabase insert failed: ${res.status} ${await res.text()}`);
  return res.json();
}

/* ── Alert email ─────────────────────────────────────────────── */

async function sendAlertEmail(subject, body) {
  /**
   * Uses nodemailer with SMTP (e.g. Resend, Postmark, or SMTP2GO).
   * Install: npm install nodemailer
   */
  try {
    const nodemailer = require('nodemailer');
    const transporter = nodemailer.createTransport({
      host: ENV.SMTP_HOST, port: 587, secure: false,
      auth: { user: ENV.SMTP_USER, pass: ENV.SMTP_PASS },
    });
    await transporter.sendMail({
      from: `"Forma Alerts" <${ENV.SMTP_USER}>`,
      to:   ENV.ALERT_EMAIL,
      subject,
      text: body,
    });
  } catch(e) {
    console.error('[Forma] Failed to send alert email:', e);
  }
}

/* ── Main handler ────────────────────────────────────────────── */

exports.handler = async function(event) {
  /* Only accept POST */
  if (event.httpMethod !== 'POST') {
    return { statusCode: 405, body: 'Method Not Allowed' };
  }

  const rawBody   = event.body;
  const hmacHeader = event.headers['x-shopify-hmac-sha256'];

  /* ── Step 1: Verify HMAC */
  if (!verifyShopifyHmac(rawBody, hmacHeader)) {
    console.warn('[Forma webhook] HMAC verification failed — rejecting');
    return { statusCode: 401, body: 'Unauthorized' };
  }

  /* ── Step 2: Return 200 immediately so Shopify doesn't retry */
  const order = JSON.parse(rawBody);

  /* Fire async processing without awaiting */
  processOrder(order).catch(async err => {
    console.error('[Forma webhook] async processing error:', err);
    await sendAlertEmail(
      `⚠ Forma order #${order.order_number} failed to process`,
      `Order ID: ${order.id}\nError: ${err.message}\n\nStack:\n${err.stack}`
    );
  });

  return { statusCode: 200, body: JSON.stringify({ received: true }) };
};

/* ── Async order processing ─────────────────────────────────── */

async function processOrder(order) {
  console.log(`[Forma] Processing order #${order.order_number} (${order.id})`);

  /* Find Forma line item */
  const formaItem = (order.line_items || []).find(item =>
    (item.properties || []).some(p => p.name === 'cover_color')
  );

  if (!formaItem) {
    console.log('[Forma] No Forma line item found — skipping');
    return;
  }

  /* Extract planner config */
  const config = extractConfig(formaItem);
  console.log('[Forma] Config:', config.colorName, config.dateBatch, config.modules);

  /* ── Generate PDF */
  const pdfBuffer = await generatePDF(config);
  console.log(`[Forma] PDF generated: ${pdfBuffer.length} bytes`);

  /* ── Upload to Cloudflare R2 */
  const r2Key  = `orders/${order.id}/planner.pdf`;
  const pdfUrl = await uploadToR2(r2Key, pdfBuffer, 'application/pdf');
  console.log('[Forma] PDF uploaded:', pdfUrl);

  /* ── Submit Lulu print job */
  const luluToken = await getLuluToken();
  const luluJob   = await submitLuluJob(luluToken, pdfUrl, order, config);
  console.log('[Forma] Lulu job created:', luluJob.id);

  /* ── Store in Supabase */
  await supabaseInsert('fulfillments', {
    shopify_order_id:     String(order.id),
    shopify_order_number: order.order_number,
    lulu_job_id:          String(luluJob.id),
    pdf_r2_url:           pdfUrl,
    config_json:          JSON.stringify(config),
    customer_email:       order.email,
    status:               'submitted',
    created_at:           new Date().toISOString(),
  });
  console.log('[Forma] Supabase record created');
}
