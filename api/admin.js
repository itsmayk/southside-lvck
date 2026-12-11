// Password-gated admin API for the shop owner: list orders (ventas) and read /
// adjust stock. Fails closed — if ADMIN_PASSWORD isn't set in the environment,
// every call returns 503, so the panel is never open by accident.
//
//   GET  /api/admin?action=stock    -> stock per product/size
//   GET  /api/admin?action=orders   -> every stored order, newest first
//   POST /api/admin  { action:"setSold", sizeSlug, sold }   -> correct sold count
//   POST /api/admin  { action:"clearResv", sizeSlug }       -> drop open holds
//
// Auth: send the password in the `x-admin-key` header (the panel does this after
// you log in). Compared in constant time. The password lives only in Vercel env,
// never in the repo.

const crypto = require("crypto");
const store = require("../lib/store");
const config = require("../shop-config.json");

function authorized(req) {
  const pw = process.env.ADMIN_PASSWORD;
  if (!pw) return { ok: false, code: 503, error: "admin-not-configured" };
  const given = String((req.headers && req.headers["x-admin-key"]) || "");
  const a = Buffer.from(given);
  const b = Buffer.from(pw);
  const ok = a.length === b.length && crypto.timingSafeEqual(a, b);
  return ok ? { ok: true, code: 200 } : { ok: false, code: 401, error: "unauthorized" };
}

// flat list of every size, carrying its product for grouping
function allSizes() {
  const sizes = [];
  for (const p of config.products || []) {
    for (const s of p.sizes || []) {
      sizes.push({
        slug: s.slug, size: s.size, stock: s.stock,
        product: p.slug, productName: (p.name && p.name.es) || p.slug,
      });
    }
  }
  return sizes;
}

module.exports = async function handler(req, res) {
  const auth = authorized(req);
  if (!auth.ok) return res.status(auth.code).json({ error: auth.error });
  if (!store.isReady()) return res.status(503).json({ error: "no-store" });

  try {
    if (req.method === "GET") {
      const action = (req.query && req.query.action) || "stock";

      if (action === "orders") {
        return res.status(200).json({ orders: await store.adminListOrders() });
      }

      // default: stock grouped by product
      const sizes = allSizes();
      const rows = await store.adminStock(sizes);
      const meta = {};
      for (const s of sizes) meta[s.slug] = s;
      const grouped = {};
      for (const row of rows) {
        const m = meta[row.slug] || {};
        const key = m.product || "?";
        if (!grouped[key]) grouped[key] = { product: key, name: m.productName || key, sizes: [] };
        grouped[key].sizes.push(row);
      }
      return res.status(200).json({ stock: Object.keys(grouped).map((k) => grouped[k]) });
    }

    if (req.method === "POST") {
      let body = req.body;
      if (typeof body === "string") { try { body = JSON.parse(body); } catch (e) { body = {}; } }
      body = body || {};
      const valid = {};
      for (const s of allSizes()) valid[s.slug] = true;
      const slug = String(body.sizeSlug || "");
      if (!valid[slug]) return res.status(400).json({ error: "unknown-size" });

      if (body.action === "setSold") {
        await store.adminSetSold(slug, body.sold);
        return res.status(200).json({ ok: true });
      }
      if (body.action === "clearResv") {
        await store.adminClearResv(slug);
        return res.status(200).json({ ok: true });
      }
      return res.status(400).json({ error: "bad-action" });
    }

    return res.status(405).json({ error: "method-not-allowed" });
  } catch (err) {
    return res.status(500).json({ error: "server", detail: String((err && err.message) || err).slice(0, 200) });
  }
};
