// Mints a payment link when a shopper checks out, then hands back the checkout
// URL. Runs on Vercel; keys stay server-side.
//
// One or many lines: the cart posts { items: [{product, size}, …] }; the older
// single-item path { product, size } still works and is treated as a cart of
// one. Bold takes a single total, so a multi-line cart becomes ONE link for the
// summed amount, and every line's size is reserved under the same reference.
//
// Routing by destination:
//   Colombia (CO)   -> Bold, charged in COP (Σ product COP + flat domestic shipping)
//   international    -> the intl processor via lib/intlpay.js (PayPal), in USD
//                       (Σ product USD + quoted shipping). DORMANT until
//                       shipping-config.intlEnabled AND the keys exist.
//
// Either way we reserve every size first (so nobody pays for a sold-out piece)
// and save the order (who + where + amounts) so it can actually be shipped.

const config = require("../shop-config.json");
const shipCfg = require("../shipping-config.json");
const bold = require("../lib/bold.js");
const intlpay = require("../lib/intlpay.js");
const store = require("../lib/store.js");
const fx = require("../lib/fx.js");

const products = config.products || [];
const HOLD_SECONDS = 30 * 60; // how long a size is reserved once checkout starts

// prices are USD-based; postLaunch picks launch vs post-launch
function activeCop(product) {
  return Number(config.postLaunch ? product.priceCOPPost : product.priceCOP) || 0;
}

// Christmas promo: holidayDiscountPct comes off every garment. MUST match the
// client's LVCK.sellCop() rounding (shop-common.js) so Bold charges exactly what
// the shopper saw. While the promo is on, the set discount is paused (not stacked).
const HOLIDAY_PCT = Number(config.holidayDiscountPct) || 0;
function sellCop(cop) {
  return HOLIDAY_PCT > 0 ? Math.round(cop * (100 - HOLIDAY_PCT) / 100) : cop;
}

function findSize(productSlug, sizeSlug) {
  const product = products.find((p) => p.slug === productSlug);
  if (!product) return null;
  const size = (product.sizes || []).find((s) => s.slug === sizeSlug);
  if (!size) return null;
  return { product, size };
}

// ss__<sizeSlug>__<random> — the sizes live in a Redis mapping too, so the
// webhook never has to parse this; the shape is just for humans reading logs.
// For a cart the first line's slug labels the reference (details are in Redis).
function newReference(sizeSlug) {
  return "ss__" + sizeSlug + "__" + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}

function origin(req) {
  const proto = req.headers["x-forwarded-proto"] || "https";
  const host = req.headers["x-forwarded-host"] || req.headers.host;
  return proto + "://" + host;
}

module.exports = async function handler(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  if (req.method === "OPTIONS") {
    res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type");
    return res.status(204).end();
  }
  if (req.method !== "POST") return res.status(405).json({ error: "Method not allowed" });

  let body;
  try {
    body = typeof req.body === "string" ? JSON.parse(req.body || "{}") : (req.body || {});
  } catch (e) { return res.status(400).json({ error: "bad body" }); }

  const address = body.address && typeof body.address === "object" ? body.address : null;
  const country = String(body.country || (address && address.country) || "CO").toUpperCase();
  const isCO = country === "CO";

  // Guard per route BEFORE reserving, so a 503 never holds a unit.
  if (isCO) {
    // Bold not live yet: 503 lets the button fall back to its Stripe href.
    if (!bold.isConfigured()) return res.status(503).json({ error: "Payments not configured yet" });
  } else {
    if (!shipCfg.intlEnabled) return res.status(503).json({ error: "international_disabled" });
    if (!intlpay.isConfigured()) return res.status(503).json({ error: "intl_not_configured" });
  }

  // Accept a cart (items[]) or the legacy single {product, size}. Each line is
  // resolved to its product+size; an unknown line rejects the whole checkout.
  const rawItems = Array.isArray(body.items) && body.items.length
    ? body.items
    : (body.product && body.size ? [{ product: body.product, size: body.size }] : []);
  if (!rawItems.length) return res.status(400).json({ error: "empty cart" });

  const lines = rawItems.map((it) => findSize(it.product, it.size));
  if (lines.some((l) => !l)) return res.status(400).json({ error: "Unknown product or size" });

  try {
    // reference labelled by the first line; the full slug list lives in Redis
    const reference = newReference(lines[0].size.slug);
    const nameOf = (p) => (p.name && (p.name.es || p.name.en)) || p.slug;
    const description = lines
      .map((l) => nameOf(l.product) + " " + l.size.size)
      .join(" + ")
      .slice(0, 100);

    // hold one unit of every line; refuse if any size is gone (all-or-nothing)
    const held = await store.reserveMany(
      lines.map((l) => ({ slug: l.size.slug, total: l.size.stock })),
      reference, HOLD_SECONDS
    );
    if (!held.ok) {
      const gone = lines.find((l) => l.size.slug === held.soldOut);
      return res.status(409).json({ error: "sold_out", size: gone ? gone.size.size : null, slug: held.soldOut });
    }

    // per-line record kept on the order so it can be picked, packed and shipped
    const orderItems = lines.map((l) => ({
      product: l.product.slug, name: nameOf(l.product), size: l.size.size, sizeSlug: l.size.slug,
    }));

    // Complete sets in this order earn setDiscountPct off the two garments. Same
    // rule as the cart drawer (k = min member line counts), recomputed here so the
    // amount Bold charges matches what the shopper saw.
    // A fixed COP off a complete set (promo) takes precedence over the percentage;
    // both are paused while the holiday promo runs. setDiscCop() is the single
    // source of truth, mirrored by the client so Bold charges what the shopper saw.
    const setFixedCOP = HOLIDAY_PCT > 0 ? 0 : (Number(config.setDiscountCOP) || 0);
    const setPct = HOLIDAY_PCT > 0 ? 0 : (Number(config.setDiscountPct) || 0);
    // flash sale: while now < setPromo.until, a complete set costs setPriceCOP
    // exactly, overriding the fixed/pct discount (and auto-reverting after).
    let setPromoCOP = 0;
    if (HOLIDAY_PCT <= 0 && config.setPromo) {
      const p = Number(config.setPromo.setPriceCOP) || 0;
      const u = Date.parse(config.setPromo.until);
      if (p > 0 && !isNaN(u) && Date.now() < u) setPromoCOP = p;
    }
    const setDiscCop = (copSum) => {
      if (setPromoCOP > 0) return copSum > setPromoCOP ? copSum - setPromoCOP : 0;
      return setFixedCOP > 0 ? Math.min(copSum, setFixedCOP) : Math.round(setPct / 100 * copSum);
    };
    // selling price per single garment: the flash per-item price while the window
    // is open (e.g. 169.000 jacket / 149.000 jean), else the holiday/base price.
    const sellPrice = (p) => {
      const ip = setPromoCOP > 0 ? (Number(p.priceCOPPromo) || 0) : 0;
      return ip > 0 ? ip : sellCop(activeCop(p));
    };
    const countBySlug = {};
    lines.forEach((l) => { countBySlug[l.product.slug] = (countBySlug[l.product.slug] || 0) + 1; });
    const completeSets = [];
    if (setPct > 0 || setFixedCOP > 0 || setPromoCOP > 0) {
      for (const s of (config.sets || [])) {
        const mem = s.members || [];
        if (mem.length < 2) continue;
        const k = Math.min(countBySlug[mem[0]] || 0, countBySlug[mem[1]] || 0);
        if (k > 0) {
          const pA = products.find((p) => p.slug === mem[0]);
          const pB = products.find((p) => p.slug === mem[1]);
          if (pA && pB) completeSets.push({ pA, pB, k });
        }
      }
    }

    // ---------------- Colombia -> Bold (COP) ----------------
    if (isCO) {
      // Σ product COP (the exact anchor prices) − set discount + one flat shipping
      let productCOP = 0;
      for (const l of lines) productCOP += sellPrice(l.product);
      let setDiscountCOP = 0;
      for (const cs of completeSets) {
        setDiscountCOP += cs.k * setDiscCop(sellPrice(cs.pA) + sellPrice(cs.pB));
      }
      // shipping: per-department Interrapidísimo rate when set, else the flat
      // default; freeShipping (promo) overrides to 0
      const dom = shipCfg.domestic || {};
      const byDep = dom.byDepartment || {};
      const dep = address && address.department;
      const depRate = (dep && byDep[dep] != null) ? Number(byDep[dep]) : (Number(dom.flatCOP) || 0);
      const shipCOP = dom.freeShipping ? 0 : depRate;
      const totalCOP = productCOP - setDiscountCOP + shipCOP;

      let link;
      try {
        link = await bold.createLink({
          amountCOP: totalCOP,
          description: description,
          reference: reference,
          callbackUrl: origin(req) + "/gracias.html?reference=" + encodeURIComponent(reference),
        });
      } catch (err) {
        await store.release(reference); // give the held units back on failure
        return res.status(502).json({ error: "Bold unavailable", status: err.status || null });
      }

      await store.saveOrder(reference, {
        method: "bold", country: "CO",
        items: orderItems,
        address: address, // { name, email, marketing, phone, department, city, address, notes }
        amounts: { productCOP: productCOP, setDiscountCOP: setDiscountCOP, shipCOP: shipCOP, totalCOP: totalCOP, currency: "COP" },
        createdAt: Date.now(),
      });

      return res.status(200).json({ url: link.url, reference: reference });
    }

    // ---------------- International -> intl processor (USD) ----------------
    // prices are COP; derive the USD reference at the live rate (dormant path)
    const rate = await fx.usdToCop();   // COP per 1 USD
    const round2 = (n) => Math.round(n * 100) / 100;
    let productUSD = 0;
    for (const l of lines) productUSD += sellPrice(l.product) / rate;
    let setDiscountUSD = 0;
    for (const cs of completeSets) setDiscountUSD += cs.k * setDiscCop(sellPrice(cs.pA) + sellPrice(cs.pB)) / rate;
    productUSD = round2(productUSD); setDiscountUSD = round2(setDiscountUSD);
    const shippingUSD = Number(body.shippingAmount) || 0; // quoted earlier by /api/quote
    const totalUSD = round2(productUSD - setDiscountUSD + shippingUSD);

    let order;
    try {
      order = await intlpay.createOrder({
        amount: totalUSD, currency: "USD",
        description: description, reference: reference,
        returnUrl: origin(req) + "/gracias.html?reference=" + encodeURIComponent(reference),
        cancelUrl: origin(req) + "/shop.html",
      });
    } catch (err) {
      await store.release(reference);
      return res.status(502).json({ error: "intl_pay_unavailable", status: err.status || null });
    }

    await store.saveOrder(reference, {
      method: intlpay.provider || "paypal", country: country,
      items: orderItems,
      address: address, rateId: body.rateId || null,
      amounts: { productUSD: productUSD, setDiscountUSD: setDiscountUSD, shippingUSD: shippingUSD, totalUSD: totalUSD, currency: "USD" },
      payOrderId: order.id || null,
      createdAt: Date.now(),
    });

    return res.status(200).json({ url: order.approveUrl, reference: reference });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
};
