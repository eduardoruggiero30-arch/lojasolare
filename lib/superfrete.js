/**
 * Integração com a SuperFrete (aba "Envios" do dashboard).
 * Gera a etiqueta do pedido pago, paga com o saldo da conta e guarda rastreio e etiqueta no pedido.
 * Usado só por api/order-actions.js (ações do dashboard, protegidas pela senha).
 */
import { createClient } from '@supabase/supabase-js';
import { sendTrackingEmail } from './send-notification.js';

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY
);

const SF_BASE = (process.env.SUPERFRETE_BASE || 'https://api.superfrete.com').replace(/\/+$/, '');
const SF_TOKEN = process.env.SUPERFRETE_TOKEN || '';
const SF_UA = 'SolareLuminarias/1.0 (contato@solareluminarias.com.br)';

// Remetente: o mesmo das etiquetas já emitidas na conta
const SENDER = {
  name: 'Loja Solare',
  phone: '21964351992',
  document: '16048676719',
  address: 'Rua Hermínia Soares',
  number: '191',
  district: 'Parque Ulisses',
  city: 'Nova Iguaçu',
  state_abbr: 'RJ',
  postal_code: '26011060',
};

// Só Loggi (31) e Jadlog (3) — sempre a mais barata na hora de gerar
const SERVICES = '3,31';
const SERVICE_NAMES = { 3: 'Jadlog', 31: 'Loggi' };

// Até 8 luminárias: envelope até 300 g, 6 × 12 × 16 cm
// Acima de 8 luminárias: até 1 kg, 10 × 15 × 20 cm
const PACKAGE = { height: 6, width: 12, length: 16, weight: 0.3 };
const PACKAGE_BIG = { height: 10, width: 15, length: 20, weight: 1 };
const packageFor = (units) => (Number(units) > 8 ? PACKAGE_BIG : PACKAGE);

const PRODUCT_NAMES = {
  solar: 'Luminária Solar',
  led: 'Luminária LED Sem Fio',
  'lampada-led': 'Lâmpada LED Solar',
  jardim: 'Luminária Solar de Jardim',
};

const digits = (v) => String(v ?? '').replace(/\D/g, '');

function parseAddr(order) {
  let a = order?.customer_address || {};
  if (typeof a === 'string') { try { a = JSON.parse(a); } catch { a = {}; } }
  return a;
}

// Unidades do pedido principal: kit + adicionais do carrinho/checkout (mesma regra do dashboard)
function mainUnits(order) {
  const a = parseAddr(order);
  const b = a.orderBumps || {};
  const u = a.bumpUnits || { carrinho: 2, luminaria: a.productType === 'led' ? 3 : 2 };
  return (Number(order.product_quantity) || 0)
    + (b.carrinho === true ? u.carrinho : 0)
    + (b.luminaria === true ? u.luminaria : 0);
}

async function sf(path, { method = 'GET', body } = {}) {
  if (!SF_TOKEN) throw new Error('Token da SuperFrete não configurado.');
  const res = await fetch(`${SF_BASE}${path}`, {
    method,
    headers: {
      'Authorization': `Bearer ${SF_TOKEN}`,
      'accept': 'application/json',
      'content-type': 'application/json',
      'User-Agent': SF_UA,
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(15000),
  });
  const text = await res.text();
  let data;
  try { data = JSON.parse(text); } catch { data = { raw: text.slice(0, 300) }; }
  if (!res.ok) {
    const msg = data?.message || data?.error || (data?.errors && JSON.stringify(data.errors)) || `HTTP ${res.status}`;
    const err = new Error(typeof msg === 'string' ? msg : JSON.stringify(msg));
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return data;
}

// Pedidos de upsell pagos ligados ao pedido principal (vão na mesma etiqueta)
async function upsellsOf(orderIds) {
  if (!orderIds.length) return {};
  const wanted = new Set(orderIds);
  const { data } = await supabase.from('orders')
    .select('id, product_quantity, total_price, customer_address')
    .eq('status', 'approved')
    .eq('customer_address->>upsell', 'true')
    .limit(5000);
  const map = {};
  for (const u of data || []) {
    const of = parseAddr(u).upsell_of;
    if (!wanted.has(of)) continue;
    (map[of] = map[of] || []).push(u);
  }
  return map;
}

// ── Lista para a aba "Envios" ─────────────────────────────────────

export async function listShipments() {
  const { data, error } = await supabase.from('orders')
    .select('id, created_at, customer_name, customer_cpf, customer_phone, customer_email, customer_address, product_quantity, product_light_color, total_price, payment_method, order_placed, tracking_code, superfrete_order_id, superfrete_status, superfrete_carrier, superfrete_price, superfrete_tracking_url, superfrete_label_url, superfrete_pudo, superfrete_error, superfrete_at')
    .eq('status', 'approved')
    .order('created_at', { ascending: false })
    .limit(2000);
  if (error) throw error;

  const main = (data || []).filter(o => !parseAddr(o).upsell);
  const ups = await upsellsOf(main.map(o => o.id));

  const rows = main
    // Aparecem: os que ainda não foram feitos + os que já tiveram etiqueta gerada aqui
    .filter(o => !o.order_placed || o.superfrete_order_id || o.superfrete_status)
    .map(o => {
      const a = parseAddr(o);
      const extraUps = (ups[o.id] || []).reduce((s, u) => s + (Number(u.product_quantity) || 0), 0);
      return {
        id: o.id,
        created_at: o.created_at,
        name: o.customer_name,
        cpf: o.customer_cpf,
        phone: o.customer_phone,
        email: o.customer_email,
        address: {
          street: a.street, number: a.number, complement: a.complement, district: a.neighborhood,
          city: a.city, state: a.state, cep: a.cep,
        },
        product: a.productType || 'solar',
        color: o.product_light_color,
        units: mainUnits(o) + extraUps,
        upsellUnits: extraUps,
        total: Number(o.total_price) + (ups[o.id] || []).reduce((s, u) => s + (Number(u.total_price) || 0), 0),
        payment_method: o.payment_method,
        order_placed: !!o.order_placed,
        tracking_code: o.tracking_code,
        sf: {
          id: o.superfrete_order_id, status: o.superfrete_status, carrier: o.superfrete_carrier,
          price: o.superfrete_price, tracking_url: o.superfrete_tracking_url, label_url: o.superfrete_label_url,
          pudo: o.superfrete_pudo, error: o.superfrete_error, at: o.superfrete_at,
        },
      };
    });

  let balance = null;
  try { balance = (await sf('/api/v0/user')).balance ?? null; } catch { /* saldo é só informativo */ }
  return { rows, balance };
}

// ── Gerar etiqueta ───────────────────────────────────────────────

function cheapest(quotes) {
  const ok = (Array.isArray(quotes) ? quotes : [])
    .filter(q => !q.has_error && !q.error && Number(q.price) > 0 && [3, 31].includes(Number(q.id)));
  ok.sort((a, b) => Number(a.price) - Number(b.price));
  return ok[0] || null;
}

// Procura etiqueta recente na conta para o mesmo CEP + primeiro nome (evita duplicar)
async function findExistingLabel(order) {
  const cep = digits(parseAddr(order).cep);
  const first = String(order.customer_name || '').trim().split(/\s+/)[0].toLowerCase();
  for (let page = 1; page <= 3; page++) {
    const d = await sf(`/api/v0/me/orders?per_page=50&page=${page}&order=desc&sort_by=created_at`);
    for (const l of d?.data || []) {
      if (['canceled', 'cancelled'].includes(l.status)) continue;
      const to = l.to || {};
      if (digits(to.postal_code) === cep && String(to.name || '').trim().split(/\s+/)[0].toLowerCase() === first) {
        return l;
      }
    }
    if (!d?.meta || page >= d.meta.last_page) break;
  }
  return null;
}

async function saveSf(orderId, fields) {
  await supabase.from('orders').update(fields).eq('id', orderId);
}

// Busca rastreio, link de rastreio, ponto de coleta e etiqueta de um pedido já criado na SuperFrete
async function refreshInfo(order, sfId) {
  const info = await sf(`/api/v0/order/info/${encodeURIComponent(sfId)}`).catch(() => null);
  const fields = {};
  if (info) {
    if (info.status) fields.superfrete_status = info.status;
    if (info.tracking) fields.tracking_code = info.tracking;
    const tUrl = info.tracking_url || (info.tracking ? `https://rastreio.superfrete.com/#/tracking/${info.tracking}` : null);
    if (tUrl) fields.superfrete_tracking_url = tUrl.startsWith('http') ? tUrl : `https://${tUrl}`;
    if (info.print?.url) fields.superfrete_label_url = info.print.url;
    if (info.pudo) fields.superfrete_pudo = info.pudo;
  }
  if (!fields.superfrete_pudo) {
    // A lista de etiquetas traz o ponto de coleta ("pudo") definido pela SuperFrete
    const d = await sf('/api/v0/me/orders?per_page=20&page=1&order=desc&sort_by=created_at').catch(() => null);
    const l = (d?.data || []).find(x => x.order_id === sfId);
    if (l?.pudo) fields.superfrete_pudo = l.pudo;
    if (l?.tracking && !fields.tracking_code) fields.tracking_code = l.tracking;
  }
  if (Object.keys(fields).length) await saveSf(order.id, fields);
  return fields;
}

// Avisa o cliente por e-mail quando o rastreio fica disponível (uma vez só)
async function emailTrackingOnce(order, trackingCode, trackingUrl, units) {
  if (!trackingCode || !order.customer_email || order.tracking_code) return;
  await sendTrackingEmail({
    to: order.customer_email,
    customerName: order.customer_name,
    trackingCode,
    totalPrice: order.total_price,
    quantity: units,
    trackLink: trackingUrl,
  }).catch(e => console.error('[SuperFrete] tracking email failed:', e.message));
}

async function payAndFinish(order, sfId, units) {
  try {
    const paid = await sf('/api/v0/checkout', { method: 'POST', body: { orders: [sfId] } });
    const po = paid?.purchase?.orders?.[0] || {};
    const fields = {
      superfrete_status: 'released',
      superfrete_error: null,
      order_placed: true,
    };
    if (po.print?.url) fields.superfrete_label_url = po.print.url;
    if (po.tracking) fields.tracking_code = po.tracking;
    await saveSf(order.id, fields);
    // Os pedidos de upsell vão na mesma etiqueta: marca como feitos também
    await supabase.from('orders').update({ order_placed: true })
      .eq('status', 'approved').eq('customer_address->>upsell_of', order.id);
    const more = await refreshInfo(order, sfId);
    const tracking = more.tracking_code || po.tracking || null;
    await emailTrackingOnce(order, tracking, more.superfrete_tracking_url, units);
    return { ok: true, status: 'released', tracking };
  } catch (e) {
    const msg = /saldo|balance|insufficient|insuficiente/i.test(e.message)
      ? 'Saldo insuficiente na SuperFrete. Coloque saldo e clique em "Tentar pagar de novo".'
      : `Não foi possível pagar a etiqueta: ${e.message}`;
    await saveSf(order.id, { superfrete_status: 'pending_payment', superfrete_error: msg });
    return { ok: false, status: 'pending_payment', error: msg };
  }
}

export async function createShipment(orderId, { force = false } = {}) {
  // Trava: só um clique gera a etiqueta (evita etiqueta duplicada com clique duplo / duas abas)
  const { data: claimed, error } = await supabase.from('orders')
    .update({ superfrete_status: 'processing', superfrete_error: null, superfrete_at: new Date().toISOString() })
    .eq('id', orderId)
    .eq('status', 'approved')
    .is('superfrete_order_id', null)
    .or('superfrete_status.is.null,superfrete_status.eq.error')
    .select('*');
  if (error) return { ok: false, error: error.message };
  const order = claimed?.[0];
  if (!order) return { ok: false, error: 'Este pedido já tem etiqueta (ou está sendo gerado agora). Atualize a lista.' };

  const release = (msg) => saveSf(orderId, { superfrete_status: 'error', superfrete_error: msg }).then(() => ({ ok: false, error: msg }));

  try {
    const a = parseAddr(order);
    if (a.upsell) return release('Pedido de upsell: ele vai junto na etiqueta do pedido principal.');
    const cep = digits(a.cep);
    if (cep.length !== 8) return release('CEP do cliente inválido.');

    if (!force) {
      const existing = await findExistingLabel(order).catch(() => null);
      if (existing) {
        await saveSf(orderId, { superfrete_status: null, superfrete_error: null });
        return {
          ok: false,
          duplicate: true,
          error: `Já existe uma etiqueta na SuperFrete para ${existing.to?.name || 'este cliente'} (CEP ${existing.to?.postal_code}) criada em ${String(existing.created_at || '').slice(0, 10)}, status "${existing.status}". Quer gerar outra mesmo assim?`,
        };
      }
    }

    const ups = (await upsellsOf([order.id]))[order.id] || [];
    const units = mainUnits(order) + ups.reduce((s, u) => s + (Number(u.product_quantity) || 0), 0);
    const declared = Number(order.total_price) + ups.reduce((s, u) => s + (Number(u.total_price) || 0), 0);

    // 1. Cotação: Loggi x Jadlog, fica com a mais barata
    const quotes = await sf('/api/v0/calculator', {
      method: 'POST',
      body: {
        from: { postal_code: SENDER.postal_code },
        to: { postal_code: cep },
        services: SERVICES,
        options: { own_hand: false, receipt: false, insurance_value: 0, use_insurance_value: false },
        package: packageFor(units),
      },
    });
    const best = cheapest(quotes);
    if (!best) return release('Nem Loggi nem Jadlog atendem este CEP pela SuperFrete.');
    const serviceId = Number(best.id);

    // 2. Cria o pedido na SuperFrete (ainda sem cobrar)
    const phone = digits(order.customer_phone).replace(/^55(?=\d{10,11}$)/, '');
    const cart = await sf('/api/v0/cart', {
      method: 'POST',
      body: {
        from: SENDER,
        to: {
          name: order.customer_name,
          address: a.street || '',
          number: String(a.number || ''),
          complement: a.complement || '',
          district: a.neighborhood || '',
          city: a.city || '',
          state_abbr: a.state || '',
          postal_code: cep,
          email: order.customer_email || undefined,
          phone: phone || undefined,
          document: digits(order.customer_cpf) || undefined,
        },
        service: serviceId,
        products: [{
          name: PRODUCT_NAMES[a.productType] || PRODUCT_NAMES.solar,
          quantity: units,
          unitary_value: Math.round((declared / Math.max(units, 1)) * 100) / 100,
        }],
        volumes: packageFor(units),
        options: { insurance_value: null, receipt: false, own_hand: false, non_commercial: true },
        platform: 'Solare Luminárias',
      },
    });
    const sfId = cart?.id;
    if (!sfId) return release('A SuperFrete não devolveu o número do pedido.');

    // Guarda o id na hora: a partir daqui nunca mais cria outra etiqueta para este pedido
    await saveSf(orderId, {
      superfrete_order_id: sfId,
      superfrete_status: 'pending_payment',
      superfrete_carrier: SERVICE_NAMES[serviceId] || best.name || String(serviceId),
      superfrete_price: Number(cart.price ?? best.price) || null,
    });

    // 3. Paga com o saldo e busca rastreio/etiqueta
    const result = await payAndFinish(order, sfId, units);
    return { ...result, carrier: SERVICE_NAMES[serviceId], price: Number(cart.price ?? best.price) };
  } catch (e) {
    console.error('[SuperFrete] createShipment failed:', e.message, e.data ? JSON.stringify(e.data).slice(0, 500) : '');
    return release(`Erro na SuperFrete: ${e.message}`);
  }
}

// Tenta pagar de novo (ex.: depois de colocar saldo) ou só atualizar rastreio/etiqueta
export async function retryShipment(orderId) {
  const { data: order } = await supabase.from('orders').select('*').eq('id', orderId).single();
  if (!order?.superfrete_order_id) return { ok: false, error: 'Este pedido ainda não tem etiqueta.' };
  const ups = (await upsellsOf([order.id]))[order.id] || [];
  const units = mainUnits(order) + ups.reduce((s, u) => s + (Number(u.product_quantity) || 0), 0);
  if (order.superfrete_status === 'pending_payment') return payAndFinish(order, order.superfrete_order_id, units);
  const fields = await refreshInfo(order, order.superfrete_order_id);
  await emailTrackingOnce(order, fields.tracking_code, fields.superfrete_tracking_url, units);
  return { ok: true, status: fields.superfrete_status || order.superfrete_status, tracking: fields.tracking_code || order.tracking_code };
}

// Link do PDF com as etiquetas (uma ou várias de uma vez)
export async function printLabels(orderIds) {
  const { data } = await supabase.from('orders').select('superfrete_order_id').in('id', orderIds);
  const ids = (data || []).map(o => o.superfrete_order_id).filter(Boolean);
  if (!ids.length) return { ok: false, error: 'Nenhuma etiqueta gerada nos pedidos selecionados.' };
  const r = await sf('/api/v0/tag/print', { method: 'POST', body: { orders: ids } });
  return r?.url ? { ok: true, url: r.url } : { ok: false, error: 'A SuperFrete não devolveu o link da etiqueta.' };
}
