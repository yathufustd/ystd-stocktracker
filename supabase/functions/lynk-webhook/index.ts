// ==========================================================================
// Stokar | Lynk.id Webhook Handler (Supabase Edge Function)
// URL Publik (via Vercel rewrite): https://stokar.vercel.app/api/lynk-webhook
// Verifikasi X-Lynk-Signature menggunakan LYNK_MERCHANT_KEY (secret server)
// lalu mengaktifkan / memperpanjang Paket Pro secara otomatis & idempotent.
// ==========================================================================

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.49.4';

const JSON_HEADERS = { 'Content-Type': 'application/json' };

function toHex(buf: ArrayBuffer): string {
  return Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

function timingSafeEqualStr(a: string, b: string): boolean {
  const sa = a.trim().toLowerCase();
  const sb = b.trim().toLowerCase();
  if (!sa || sa.length !== sb.length) return false;
  let diff = 0;
  for (let i = 0; i < sa.length; i++) {
    diff |= sa.charCodeAt(i) ^ sb.charCodeAt(i);
  }
  return diff === 0;
}

async function sha256Hex(input: string): Promise<string> {
  const enc = new TextEncoder().encode(input);
  const digest = await crypto.subtle.digest('SHA-256', enc);
  return toHex(digest);
}

async function hmacSha256Hex(rawBody: string, secret: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(rawBody));
  return toHex(sig);
}

function detectPlanCycle(items: Array<{ title?: string; price?: number; qty?: number }>, grandTotal: number) {
  const titles = items.map((it) => String(it?.title || '')).join(' ').toLowerCase();
  const firstQty = Math.max(1, Math.min(12, Math.round(Number(items[0]?.qty) || 1)));

  // Prioritaskan deteksi dari judul produk Lynk.id
  if (/tahun|yearly|annual|365|12\s*(bln|bulan)/i.test(titles)) {
    return { cycle: 'yearly' as const, days: 365 * firstQty };
  }
  if (/bulan|monthly|30\s*(hr|hari)/i.test(titles)) {
    return { cycle: 'monthly' as const, days: 30 * firstQty };
  }

  // Fallback berdasarkan nominal (Tahunan Rp99.000 vs Bulanan Rp14.500)
  if (grandTotal >= 75000) {
    return { cycle: 'yearly' as const, days: 365 * firstQty };
  }
  return { cycle: 'monthly' as const, days: 30 * firstQty };
}

Deno.serve(async (req: Request) => {
  // Health check / webhook ping (GET)
  if (req.method === 'GET') {
    const configured = Boolean(Deno.env.get('LYNK_MERCHANT_KEY'));
    return new Response(
      JSON.stringify({ ok: true, service: 'stokar-lynk-webhook', merchant_key_configured: configured }),
      { status: 200, headers: JSON_HEADERS }
    );
  }

  if (req.method !== 'POST') {
    return new Response(JSON.stringify({ error: 'Method not allowed' }), { status: 405, headers: JSON_HEADERS });
  }

  const merchantKey = (Deno.env.get('LYNK_MERCHANT_KEY') || '').trim();
  if (!merchantKey) {
    return new Response(
      JSON.stringify({ error: 'LYNK_MERCHANT_KEY belum dikonfigurasi di server.' }),
      { status: 503, headers: JSON_HEADERS }
    );
  }

  const rawBody = await req.text();
  if (!rawBody) {
    return new Response(JSON.stringify({ error: 'Empty body' }), { status: 400, headers: JSON_HEADERS });
  }

  let payload: Record<string, any>;
  try {
    payload = JSON.parse(rawBody);
  } catch {
    return new Response(JSON.stringify({ error: 'Invalid JSON' }), { status: 400, headers: JSON_HEADERS });
  }

  const eventName = String(payload?.event || '').toLowerCase();
  const data = payload?.data || {};
  const msgData = data?.message_data || data || {};
  const msgAction = String(data?.message_action || 'SUCCESS').toUpperCase();
  const messageId = String(data?.message_id ?? payload?.message_id ?? '');
  const refId = String(msgData?.refId ?? msgData?.ref_id ?? data?.reference ?? '');
  const totals = msgData?.totals || {};
  const grandTotal = Math.round(Number(totals?.grandTotal ?? totals?.grand_total ?? msgData?.grandTotal ?? 0) || 0);

  // Verifikasi tanda tangan kriptografis X-Lynk-Signature
  const receivedSig = (
    req.headers.get('x-lynk-signature') ||
    req.headers.get('x-signature') ||
    ''
  ).trim();

  const expectedLynkSha = await sha256Hex(`${grandTotal}${refId}${messageId}${merchantKey}`);
  const expectedRawHmac = await hmacSha256Hex(rawBody, merchantKey);

  const isValidSig =
    timingSafeEqualStr(receivedSig, expectedLynkSha) ||
    timingSafeEqualStr(receivedSig, expectedRawHmac);

  if (!isValidSig) {
    return new Response(
      JSON.stringify({ error: 'Invalid webhook signature' }),
      { status: 401, headers: JSON_HEADERS }
    );
  }

  // Abaikan event selain pembayaran berhasil (tetap balas 200 agar Lynk.id tidak retry)
  const isPaymentEvent = eventName === 'payment.received' || eventName === 'payment.success';
  if (!isPaymentEvent || (msgAction && msgAction !== 'SUCCESS')) {
    return new Response(
      JSON.stringify({ ok: true, ignored: true, event: eventName, action: msgAction }),
      { status: 200, headers: JSON_HEADERS }
    );
  }

  const customer = msgData?.customer || {};
  const customerEmail = String(customer?.email || '').trim().toLowerCase();
  const customerName = String(customer?.name || '').trim();
  const customerPhone = String(customer?.phone || '').trim();
  const items = Array.isArray(msgData?.items) ? msgData.items : [];
  const itemTitle = items.map((it: any) => String(it?.title || '')).filter(Boolean).join(', ') || 'Paket Pro Stokar';

  if (!refId || !customerEmail) {
    return new Response(
      JSON.stringify({ ok: false, error: 'Missing refId or customer email in payload' }),
      { status: 400, headers: JSON_HEADERS }
    );
  }

  const { cycle, days } = detectPlanCycle(items, grandTotal);

  const supabaseUrl = Deno.env.get('SUPABASE_URL') || '';
  const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') || '';
  const sbAdmin = createClient(supabaseUrl, serviceRoleKey, {
    auth: { persistSession: false, autoRefreshToken: false }
  });

  const { data: rpcRes, error: rpcErr } = await sbAdmin.rpc('process_lynk_payment', {
    p_ref_id: refId,
    p_message_id: messageId,
    p_customer_email: customerEmail,
    p_customer_name: customerName,
    p_customer_phone: customerPhone,
    p_item_title: itemTitle,
    p_grand_total: grandTotal,
    p_plan_cycle: cycle,
    p_days_granted: days,
    p_raw_payload: payload
  });

  if (rpcErr) {
    console.error('process_lynk_payment error:', rpcErr);
    return new Response(
      JSON.stringify({ ok: false, error: rpcErr.message }),
      { status: 500, headers: JSON_HEADERS }
    );
  }

  return new Response(JSON.stringify(rpcRes), { status: 200, headers: JSON_HEADERS });
});
