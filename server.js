// Sobrou — app de produção (gratuito). Node puro + pg (só quando DATABASE_URL existe).
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 3000;
const APP_URL = (process.env.APP_URL || `http://localhost:${PORT}`).replace(/\/$/, '');
const CHECKOUT_COMPLETO = process.env.CHECKOUT_COMPLETO_URL || 'https://pay.kiwify.com.br/p73hOTh'; // trocar pela URL Kirvano quando criada
const CHECKOUT_MOTORISTA = process.env.CHECKOUT_MOTORISTA_URL || ''; // checkout do bump Motorista; vazio = sem botão (não inventar URL)
const COLLECTIONS = ['entries','fixed','goals','investments','cards','debts','couple','driver','accounts'];
// Completo NÃO inclui Motorista (decisão 27/12/2026, espelhando a concorrente):
// Motorista é order bump (R$ 14,90) nos dois checkouts e libera o módulo em qualquer plano.
const COMPLETO_ONLY = ['goals','investments','cards','debts','couple','accounts'];
const MODULE_OF = { debts:'dividas', cards:'cartao', driver:'motorista' };

// ---------- armazenamento: Postgres (produção) ou arquivo local (dev/teste) ----------
let pool = null;
let db = { users: [], sessions: {}, processed: [] };
const DATA_FILE = path.join(__dirname, 'data.json');
let saveTimer = null;

async function initStore() {
  if (process.env.DATABASE_URL) {
    const { Pool } = require('pg');
    pool = new Pool({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: false } });
    await pool.query('CREATE TABLE IF NOT EXISTS sobrou_kv (key TEXT PRIMARY KEY, data JSONB NOT NULL)');
    const r = await pool.query("SELECT data FROM sobrou_kv WHERE key='db'");
    if (r.rows.length) db = r.rows[0].data;
    console.log('[sobrou] usando Postgres (DATABASE_URL)');
  } else {
    if (fs.existsSync(DATA_FILE)) { try { db = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')); } catch {} }
    console.log('[sobrou] SEM DATABASE_URL: usando data.json local (só dev/teste, NÃO usar em produção)');
  }
}
function save() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(async () => {
    try {
      if (pool) await pool.query("INSERT INTO sobrou_kv(key,data) VALUES('db',$1) ON CONFLICT(key) DO UPDATE SET data=$1", [JSON.stringify(db)]);
      else fs.writeFileSync(DATA_FILE, JSON.stringify(db, null, 2));
    } catch (e) { console.error('[sobrou] erro ao salvar:', e.message); }
  }, 150);
}

// ---------- util ----------
const id = () => crypto.randomBytes(12).toString('hex');
const token = () => crypto.randomBytes(32).toString('hex');
function hashPass(pass, salt) { return crypto.scryptSync(pass, salt, 64).toString('hex'); }
function newUser(email, name) {
  const u = { id: id(), email: email.toLowerCase().trim(), name: name || '', salt: crypto.randomBytes(16).toString('hex'),
    passHash: '', plan: 'essencial', modules: [], blocked: false, createdAt: new Date().toISOString(),
    resetToken: null, resetExp: 0, data: {} };
  COLLECTIONS.forEach(c => u.data[c] = []);
  return u;
}
function publicUser(u) { return { id:u.id, email:u.email, name:u.name, plan:u.plan, modules:u.modules, blocked:u.blocked, checkoutCompleto: CHECKOUT_COMPLETO, checkoutMotorista: CHECKOUT_MOTORISTA }; }
function hasAccess(u, col) {
  if (u.plan === 'completo' && COMPLETO_ONLY.includes(col)) return true;
  const m = MODULE_OF[col];
  if (m) return u.modules.includes(m); // bump libera o módulo avulso (Motorista inclusive no Completo)
  return !COMPLETO_ONLY.includes(col);
}
function send(res, code, body, type = 'application/json') {
  const b = type === 'application/json' ? JSON.stringify(body) : body;
  res.writeHead(code, { 'Content-Type': type + '; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(b);
}
function readBody(req) {
  return new Promise(resolve => {
    let s = ''; req.on('data', c => { s += c; if (s.length > 1e6) req.destroy(); });
    req.on('end', () => { try { resolve(s ? JSON.parse(s) : {}); } catch { resolve({}); } });
  });
}
function sessionUser(req) {
  const m = (req.headers.cookie || '').match(/sobrou_session=([a-f0-9]+)/);
  if (!m) return null;
  const uid = db.sessions[m[1]];
  return db.users.find(u => u.id === uid) || null;
}
function setSession(res, u) {
  const t = token(); db.sessions[t] = u.id; save();
  res.setHeader('Set-Cookie', `sobrou_session=${t}; HttpOnly; Path=/; SameSite=Lax; Max-Age=${60*60*24*30}${APP_URL.startsWith('https') ? '; Secure' : ''}`);
}

// ---------- e-mail (Brevo > Resend > log; erro nunca quebra o webhook) ----------
function emailFromAddress() {
  const raw = (process.env.EMAIL_FROM || '').trim();
  const m = raw.match(/<([^>]+)>/);
  return (m ? m[1] : raw).trim();
}
function emailConfigured() {
  return Boolean((process.env.BREVO_API_KEY && emailFromAddress()) || process.env.RESEND_API_KEY);
}
async function sendWelcome(u, link) {
  const subject = 'Seu acesso ao Sobrou chegou 💚';
  const html = `<p>Olá${u.name ? ' ' + u.name : ''}!</p><p>Seu acesso ao <b>Sobrou</b> está liberado.</p><p><a href="${link}">Clique aqui para criar sua senha e entrar</a></p><p>O link vale por 7 dias. Depois é só entrar com seu e-mail e senha.</p>`;
  // 1) Brevo (plano free, remetente verificado sem domínio próprio)
  if (process.env.BREVO_API_KEY && emailFromAddress()) {
    try {
      const r = await fetch(process.env.BREVO_API_URL || 'https://api.brevo.com/v3/smtp/email', { method: 'POST',
        headers: { 'api-key': process.env.BREVO_API_KEY, 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ sender: { name: 'Sobrou', email: emailFromAddress() },
          to: [{ email: u.email, ...(u.name ? { name: u.name } : {}) }], subject, htmlContent: html }) });
      console.log('[sobrou] e-mail de acesso (Brevo) para', u.email, 'status', r.status);
      if (r.ok) return true;
      console.error('[sobrou] Brevo recusou o e-mail, status', r.status);
    } catch (e) { console.error('[sobrou] falha e-mail Brevo:', e.message); }
  }
  // 2) Resend (alternativa)
  if (process.env.RESEND_API_KEY) {
    try {
      const r = await fetch('https://api.resend.com/emails', { method: 'POST',
        headers: { Authorization: `Bearer ${process.env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ from: process.env.EMAIL_FROM || 'Sobrou <onboarding@resend.dev>', to: u.email, subject, html }) });
      console.log('[sobrou] e-mail de acesso (Resend) para', u.email, 'status', r.status);
      if (r.ok) return true;
      console.error('[sobrou] Resend recusou o e-mail, status', r.status);
    } catch (e) { console.error('[sobrou] falha e-mail Resend:', e.message); }
  }
  // 3) Sem provedor (ou todos falharam): log para recuperação manual
  console.log(`[sobrou] (sem e-mail enviado) link de primeiro acesso de ${u.email}: ${link}`);
  return false;
}

// ---------- webhooks de checkout (Kirvano principal; Kiwify mantido) ----------
function parsePrice(v) {
  if (typeof v === 'number') return v;
  if (typeof v !== 'string') return 0;
  // Kirvano manda texto "R$ 1.234,56"; aceita também "49.90"
  const t = v.replace(/[^\d.,-]/g, '');
  if (!t) return 0;
  return Number(t.includes(',') ? t.replace(/\./g, '').replace(',', '.') : t) || 0;
}
function mapProduct(name, price, isBump) {
  const n = (name || '').toLowerCase();
  const env = (k, d) => (process.env['KIRVANO_' + k] || process.env['KIWIFY_' + k] || d).toLowerCase();
  // Upsell de upgrade Essencial→Completo (R$ 20,00): ativa Completo sem Motorista,
  // mesmo sem Essencial prévio no banco — quem pagou, recebe.
  if (n.includes('upgrade') && n.includes('completo')) return { plan:'completo' };
  if (n.includes(env('PRODUCT_COMPLETO','sobrou completo')) || n.includes('completo')) return { plan:'completo' };
  if (n.includes(env('PRODUCT_DIVIDAS','dívidas')) || n.includes('divida')) return { module:'dividas' };
  if (n.includes(env('PRODUCT_CARTAO','cartão')) || n.includes('cartao')) return { module:'cartao' };
  if (n.includes(env('PRODUCT_MOTORISTA','motorista'))) return { module:'motorista' };
  const p = parsePrice(price);
  if (!isBump && Math.abs(p - 20.00) < 0.01) return { plan:'completo' }; // upgrade R$ 20 (produto principal; bumps são 9,90/14,90)
  if (n.includes(env('PRODUCT_ESSENCIAL','sobrou essencial')) || n.includes('essencial') || n.includes('sobrou')) return { plan:'essencial' };
  if (Math.abs(p - 49.90) < 0.01) return { plan:'completo' };
  if (Math.abs(p - 29.90) < 0.01) return { plan:'essencial' };
  if (Math.abs(p - 14.90) < 0.01) return { module:'motorista' };
  if (Math.abs(p - 9.90) < 0.01) return { module:'dividas' };
  return null;
}
// Aplica compra/revogação de um ou mais itens (produto principal + order bumps).
async function applyPurchase({ email, name, items, approved, revoked, dedupeKey }) {
  if (dedupeKey && db.processed.includes(dedupeKey)) return { code:200, body:{ ok:true, duplicate:true } };
  let u = db.users.find(x => x.email === email);
  if (approved) {
    let isNew = false;
    if (!u) { u = newUser(email, name); db.users.push(u); isNew = true; }
    u.blocked = false;
    for (const it of items) {
      const mapped = mapProduct(it.name, it.price, it.isBump);
      if (mapped?.plan === 'completo') u.plan = 'completo';
      else if (mapped?.plan === 'essencial' && u.plan !== 'completo') u.plan = 'essencial';
      if (mapped?.module && !u.modules.includes(mapped.module)) u.modules.push(mapped.module);
    }
    let link = null;
    if (isNew || !u.passHash) {
      u.resetToken = token(); u.resetExp = Date.now() + 7*24*60*60*1000;
      link = `${APP_URL}/primeiro-acesso?token=${u.resetToken}`;
      await sendWelcome(u, link);
    }
    if (dedupeKey) db.processed.push(dedupeKey);
    save();
    // link só volta na resposta quando não há e-mail configurado (teste manual). Ver README.
    return { code:200, body:{ ok:true, action:'activated', email, plan:u.plan, modules:u.modules, ...(link && !emailConfigured() ? { firstAccessLink: link } : {}) } };
  }
  if (revoked) {
    if (u) { u.blocked = true; Object.keys(db.sessions).forEach(t => { if (db.sessions[t] === u.id) delete db.sessions[t]; }); }
    if (dedupeKey) db.processed.push(dedupeKey);
    save();
    return { code:200, body:{ ok:true, action:'blocked', email } };
  }
  return { code:200, body:{ ok:true, action:'ignored' } };
}
async function handleWebhook(req, res, url) { // Kiwify (legado, mantido)
  const body = await readBody(req);
  const expected = process.env.KIWIFY_WEBHOOK_TOKEN;
  if (expected) {
    const got = req.headers['x-kiwify-token'] || url.searchParams.get('token') || body.token || body.signature;
    if (got !== expected) return send(res, 401, { ok:false, error:'token inválido' });
  }
  const status = String(body.order_status || body.status || body.event || '').toLowerCase();
  const email = (body.Customer?.email || body.customer?.email || body.email || '').toLowerCase().trim();
  const name = body.Customer?.full_name || body.customer?.name || body.name || '';
  const prodName = body.Product?.product_name || body.product?.name || body.product_name || body.Product?.name || '';
  const price = body.Commissions?.charge_amount ?? body.price ?? body.amount ?? body.Product?.price;
  const orderId = String(body.order_id || body.id || body.order_ref || '');
  if (!email) return send(res, 400, { ok:false, error:'e-mail não encontrado no payload' });
  const approved = ['paid','approved','completed','order_approved','compra_aprovada'].some(s => status.includes(s));
  const revoked = ['refunded','refund','chargeback','canceled','cancelled','reembolso'].some(s => status.includes(s));
  const r = await applyPurchase({ email, name, items:[{ name:prodName, price }], approved, revoked,
    dedupeKey: orderId ? `kiwify:${orderId}:${status}:${prodName}` : null });
  if (r.body.action === 'ignored') r.body.status = status;
  return send(res, r.code, r.body);
}
// Kirvano — formato oficial (help.kirvano.com): POST JSON, token no header
// "Security-Token", event SALE_APPROVED/SALE_REFUNDED/SALE_CHARGEBACK/SALE_MED,
// sale_id, customer{email,name}, products[{name,offer_name,price:"R$ 49,90",is_order_bump}],
// total_price "R$ ...". Parser tolerante a variações comuns de campo.
async function handleKirvanoWebhook(req, res, url) {
  const body = await readBody(req);
  const expected = process.env.KIRVANO_WEBHOOK_TOKEN;
  if (expected) {
    const got = req.headers['security-token'] || req.headers['x-kirvano-token'] || url.searchParams.get('token') || body.token || body.security_token;
    if (got !== expected) return send(res, 401, { ok:false, error:'token inválido' });
  }
  const data = body.data && typeof body.data === 'object' ? { ...body, ...body.data } : body;
  const event = String(data.event || data.type || data.status || '').toUpperCase();
  const customer = data.customer || data.buyer || data.Customer || {};
  const email = String(customer.email || data.email || data.contactEmail || '').toLowerCase().trim();
  const name = customer.name || customer.full_name || data.name || '';
  if (!email) return send(res, 400, { ok:false, error:'e-mail não encontrado no payload' });
  let products = data.products || data.items || (data.product ? [data.product] : []);
  if (!Array.isArray(products)) products = [products];
  const items = products.map(pr => typeof pr === 'string'
    ? { name: pr, price: null }
    : { name: [pr.offer_name, pr.name, pr.product_name, pr.title].filter(Boolean).join(' '), price: pr.price ?? pr.amount ?? pr.value, isBump: !!(pr.is_order_bump ?? pr.isOrderBump) });
  if (!items.length) items.push({ name: data.product_name || data.offer_name || '', price: data.total_price ?? data.total ?? data.amount ?? data.fiscal?.total_value });
  const saleId = String(data.sale_id || data.order_id || data.id || data.saleId || '');
  const approved = ['SALE_APPROVED','SUBSCRIPTION_RENEWED','APPROVED','PAID'].includes(event) || event.includes('APPROVED');
  const revoked = ['SALE_REFUNDED','SALE_CHARGEBACK','SALE_MED','SUBSCRIPTION_CANCELED','REFUNDED','CHARGEBACK','MED'].includes(event)
    || event.includes('REFUND') || event.includes('CHARGEBACK');
  const r = await applyPurchase({ email, name, items, approved, revoked,
    dedupeKey: saleId ? `kirvano:${saleId}:${event}` : null });
  if (r.body.action === 'ignored') r.body.event = event;
  return send(res, r.code, r.body);
}

// ---------- servidor ----------
const MIME = { '.html':'text/html', '.js':'text/javascript', '.css':'text/css', '.png':'image/png', '.ico':'image/x-icon', '.svg':'image/svg+xml' };
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;
  try {
    if (p === '/health') return send(res, 200, { ok:true });
    if (p === '/webhook/kirvano' && req.method === 'POST') return handleKirvanoWebhook(req, res, url);
    if (p === '/webhook/kiwify' && req.method === 'POST') return handleWebhook(req, res, url);

    if (p === '/api/register' && req.method === 'POST') {
      const { email, password, name } = await readBody(req);
      if (!email || !password || password.length < 6) return send(res, 400, { error:'Informe e-mail e senha com pelo menos 6 caracteres.' });
      if (db.users.some(u => u.email === email.toLowerCase().trim())) return send(res, 409, { error:'Já existe conta com esse e-mail. Faça login.' });
      const u = newUser(email, name); u.passHash = hashPass(password, u.salt);
      db.users.push(u); setSession(res, u); save();
      return send(res, 201, { user: publicUser(u) });
    }
    if (p === '/api/login' && req.method === 'POST') {
      const { email, password } = await readBody(req);
      const u = db.users.find(x => x.email === (email||'').toLowerCase().trim());
      if (!u || !u.passHash || hashPass(password||'', u.salt) !== u.passHash) return send(res, 401, { error:'E-mail ou senha incorretos.' });
      if (u.blocked) return send(res, 403, { error:'Acesso bloqueado (reembolso/chargeback). Fale com o suporte.' });
      setSession(res, u); return send(res, 200, { user: publicUser(u) });
    }
    if (p === '/api/first-access' && req.method === 'POST') {
      const { token: t, password } = await readBody(req);
      const u = db.users.find(x => x.resetToken && x.resetToken === t);
      if (!u || u.resetExp < Date.now()) return send(res, 400, { error:'Link inválido ou vencido. Fale com o suporte.' });
      if (!password || password.length < 6) return send(res, 400, { error:'Senha com pelo menos 6 caracteres.' });
      u.passHash = hashPass(password, u.salt); u.resetToken = null; u.blocked = false;
      setSession(res, u); save();
      return send(res, 200, { user: publicUser(u) });
    }
    if (p === '/api/logout' && req.method === 'POST') {
      const m = (req.headers.cookie||'').match(/sobrou_session=([a-f0-9]+)/);
      if (m) delete db.sessions[m[1]];
      res.setHeader('Set-Cookie', 'sobrou_session=; HttpOnly; Path=/; Max-Age=0'); save();
      return send(res, 200, { ok:true });
    }
    if (p === '/api/me') {
      const u = sessionUser(req);
      if (!u) return send(res, 401, { error:'não logado' });
      if (u.blocked) return send(res, 403, { error:'acesso bloqueado' });
      return send(res, 200, { user: publicUser(u) });
    }
    const dm = p.match(/^\/api\/data\/([a-z]+)(?:\/([a-f0-9]+))?$/);
    if (dm) {
      const u = sessionUser(req);
      if (!u) return send(res, 401, { error:'não logado' });
      if (u.blocked) return send(res, 403, { error:'acesso bloqueado' });
      const col = dm[1], itemId = dm[2];
      if (!COLLECTIONS.includes(col)) return send(res, 404, { error:'coleção inválida' });
      if (!hasAccess(u, col)) {
        if (col === 'driver') return send(res, 403, { error:'bump', message:'O Modo motorista é um adicional de R$ 14,90 (não entra no Essencial nem no Completo). Adicione o Sobrou Motorista para liberar.', checkout: CHECKOUT_MOTORISTA || null });
        return send(res, 403, { error:'upgrade', message:'Esse módulo é do Sobrou Completo.', checkout: CHECKOUT_COMPLETO });
      }
      if (req.method === 'GET') return send(res, 200, { items: u.data[col] });
      if (req.method === 'POST') {
        const body = await readBody(req);
        const item = { ...body, id: id(), createdAt: new Date().toISOString() };
        u.data[col].push(item); save();
        return send(res, 201, { item });
      }
      if (req.method === 'PUT' && itemId) {
        const body = await readBody(req);
        const i = u.data[col].findIndex(x => x.id === itemId);
        if (i < 0) return send(res, 404, { error:'não encontrado' });
        u.data[col][i] = { ...u.data[col][i], ...body, id: itemId }; save();
        return send(res, 200, { item: u.data[col][i] });
      }
      if (req.method === 'DELETE' && itemId) {
        u.data[col] = u.data[col].filter(x => x.id !== itemId); save();
        return send(res, 200, { ok:true });
      }
    }
    // estáticos / SPA
    let file = p === '/' || p === '/primeiro-acesso' ? 'index.html' : p === '/vendas' ? 'vendas.html' : p.slice(1);
    const fp = path.join(__dirname, 'public', file);
    if (fp.startsWith(path.join(__dirname, 'public')) && fs.existsSync(fp) && fs.statSync(fp).isFile()) {
      res.writeHead(200, { 'Content-Type': (MIME[path.extname(fp)] || 'application/octet-stream') + (['.png','.ico'].includes(path.extname(fp))?'':'; charset=utf-8') });
      return res.end(fs.readFileSync(fp));
    }
    return send(res, 404, { error:'não encontrado' });
  } catch (e) { console.error(e); return send(res, 500, { error:'erro interno' }); }
});

initStore().then(() => server.listen(PORT, () => console.log(`[sobrou] rodando em ${APP_URL} (porta ${PORT})`)));
