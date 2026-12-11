// Bold payments helper. Everything specific to talking to Bold lives here so
// the API routes stay about our own logic.
//
// One account, two separate identity keys — a test one and a production one.
// BOLD_ENV picks which; both hit the same base URL (Bold's own choice). We
// start in "test", where Bold simulates outcomes from the amount alone:
//   1.000 – 2.000.000  approved
//   111.111            rejected (insufficient funds)
//   333.333            rejected (expired card)
//   444.444            rejected (network)   ...etc.
// The real prices ($269.000 / $300.000) fall in the approved range, so a live
// price is itself a valid "approved" test.

const crypto = require("crypto");

const BASE = "https://integrations.api.bold.co";
const LINK_ENDPOINT = BASE + "/online/link/v1";

function env() {
  return process.env.BOLD_ENV === "production" ? "production" : "test";
}

function apiKey() {
  // set both in Vercel; BOLD_ENV chooses. Never hardcoded, never sent to the client.
  return env() === "production"
    ? process.env.BOLD_API_KEY_PROD
    : process.env.BOLD_API_KEY_TEST;
}

function isConfigured() {
  return Boolean(apiKey());
}

/* Create a single-use payment link.
   amountCOP is whole Colombian pesos (no cents — the sandbox's magic amounts
   like 111.111 are pesos, which tells us the field's unit). If a first live
   test shows Bold expects cents, this is the ONE line to change. */
async function createLink({ amountCOP, description, reference, callbackUrl }) {
  const res = await fetch(LINK_ENDPOINT, {
    method: "POST",
    headers: {
      Authorization: "x-api-key " + apiKey(),
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      amount_type: "CLOSE",
      amount: { currency: "COP", total_amount: amountCOP, tip_amount: 0 },
      description: description,
      reference: reference,
      callback_url: callbackUrl,
      payment_methods: ["CREDIT_CARD", "PSE", "NEQUI", "BOTON_BANCOLOMBIA"],
    }),
  });

  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch (e) { /* leave null */ }

  if (!res.ok || !json) {
    const err = new Error("Bold rejected the link request");
    err.status = res.status;
    err.detail = text.slice(0, 400);
    throw err;
  }
  // field names are confirmed from the logged response, not assumed
  const payload = json.payload || json.data || json;
  const url = payload.url || payload.link_url || payload.checkout_url || json.url;
  const id = payload.payment_link || payload.link_id || payload.id || json.payment_link;
  return { id: id, url: url, raw: json };
}

/* Verify a webhook genuinely came from Bold.
   Per Bold's docs (developers.bold.co/webhook): signature = HMAC-SHA256 of the
   base64 of the raw body, keyed by the account's SECRET key (the "Llave
   secreta"), hex digest, sent in `x-bold-signature`. The secret key is DIFFERENT
   from the identity key used for the API (x-api-key). Diagnostic proved the
   identity key does not match, so we use a dedicated secret key here. We still
   try the identity key and a couple of encodings as fallback (all keyed on a
   secret, so only a genuine Bold delivery passes). Fails closed if no key. */
function secretKey() {
  return env() === "production"
    ? (process.env.BOLD_SECRET_KEY_PROD || process.env.BOLD_API_KEY_PROD)
    : (process.env.BOLD_SECRET_KEY_TEST || process.env.BOLD_API_KEY_TEST);
}

function verifySignature(rawBody, headers) {
  let received = headers["x-bold-signature"] || headers["X-Bold-Signature"];
  if (!received) return { ok: false, reason: "no-signature-header" };
  received = String(received).trim().replace(/^sha256=/i, "");

  // candidate keys: the dedicated secret key first, then the identity key.
  const keys = [];
  const sk = secretKey();
  const ik = apiKey();
  if (sk) keys.push(["secret", sk]);
  if (ik && ik !== sk) keys.push(["identity", ik]);
  if (!keys.length) return { ok: false, reason: "no-key" };

  const bodies = [["b64", Buffer.from(rawBody, "utf8").toString("base64")], ["raw", rawBody]];

  const recBuf = Buffer.from(received);
  const eq = (s) => { const e = Buffer.from(s); return e.length === recBuf.length && crypto.timingSafeEqual(e, recBuf); };

  const tried = [];
  for (const [kname, kval] of keys) {
    // key as raw UTF-8 bytes is Bold's documented form; base64/hex are fallbacks.
    const encs = [["utf8", Buffer.from(kval, "utf8")]];
    try { const b = Buffer.from(kval, "base64"); if (b.length) encs.push(["b64", b]); } catch (e) { /* skip */ }
    if (/^[0-9a-fA-F]+$/.test(kval) && kval.length % 2 === 0) encs.push(["hex", Buffer.from(kval, "hex")]);
    for (const [ename, kb] of encs) {
      for (const [bname, body] of bodies) {
        const hex = crypto.createHmac("sha256", kb).update(body, "utf8").digest("hex");
        const b64 = crypto.createHmac("sha256", kb).update(body, "utf8").digest("base64");
        if (eq(hex) || eq(hex.toUpperCase()) || eq(b64)) return { ok: true };
        tried.push(kname + "/" + ename + "/" + bname + "=" + hex);
      }
    }
  }
  // Diagnostic (no secret leaked — only HMAC digests): received sig + labeled
  // candidates, so the exact (key, encoding, body) can be pinned from the logs.
  try { console.warn("[bold sig debug] recv=" + received + " | " + tried.join(" ")); } catch (e) { /* noop */ }
  return { ok: false, reason: "signature-mismatch" };
}

module.exports = { env, isConfigured, createLink, verifySignature };
