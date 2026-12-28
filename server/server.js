"use strict";
/*
 * Superz Store — Cashfree checkout backend (no dependencies, Node 18+).
 *
 * Endpoints:
 *   GET  /health
 *   GET  /api/config                      -> { cashfreeConfigured, env }
 *   POST /api/create-order                -> { orderId, paymentSessionId, env, amount }
 *        body: { items: [productId,...], customer: { name, email, phone } }
 *        Prices are ALWAYS taken from the server-side catalogue below.
 *        If Cashfree keys are not set: 503 { error: "payments_not_configured" }
 *        so the storefront can fall back to manual UPI + DM screenshot.
 *   POST /api/cashfree-webhook            -> verifies x-webhook-signature
 *   GET  /api/order/:orderId              -> order status re-fetched from
 *        Cashfree (source of truth; local file store is only a cache because
 *        Render's free disk is ephemeral). When PAID, returns download links.
 *   GET  /api/download/:orderId/:productId?token=...
 *        Streams the private PDF only if the order is PAID at Cashfree and
 *        the token is a valid HMAC for that order+product.
 *
 * Secrets come only from environment variables. Never commit real keys.
 */
const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const PORT = process.env.PORT || 10000;
const CLIENT_ID = process.env.CASHFREE_CLIENT_ID || "";
const CLIENT_SECRET = process.env.CASHFREE_CLIENT_SECRET || "";
const CF_ENV = (process.env.CASHFREE_ENV || "sandbox").toLowerCase(); // sandbox | production
const CF_BASE = CF_ENV === "production"
  ? "https://api.cashfree.com/pg"
  : "https://sandbox.cashfree.com/pg";
const STORE_URL = (process.env.STORE_URL || "https://superz-digital-store.onrender.com").replace(/\/$/, "");
const BACKEND_URL = (process.env.BACKEND_URL || "").replace(/\/$/, ""); // e.g. https://superz-store-backend.onrender.com
const DOWNLOAD_SECRET = process.env.DOWNLOAD_SECRET || CLIENT_SECRET;
const PRIVATE_FILES_DIR = process.env.PRIVATE_FILES_DIR || path.join(__dirname, "private");
const DATA_FILE = process.env.DATA_FILE || path.join(__dirname, "data", "orders.json");
const ENABLE_TEST_PRODUCT = process.env.ENABLE_TEST_PRODUCT === "true";
const META_PIXEL_ID = process.env.META_PIXEL_ID || "1169546119005660";
const META_CAPI_TOKEN = process.env.META_CAPI_TOKEN || "";

/* Server-side catalogue — the ONLY prices trusted. Keep in sync with the
 * PRODUCTS array in ../index.html. `file` is the private PDF filename inside
 * PRIVATE_FILES_DIR. Private PDFs must never be committed to the public repo. */
const CATALOGUE = {
  "india-hiring-calendar-2027": {
    title: "India Hiring Calendar 2027",
    price: 399,
    file: process.env.FILE_HIRING_CALENDAR || "India-Hiring-Calendar-2027.pdf",
  },
  "30-day-emotional-pattern-reset": {
    title: "The 30-Day Emotional Pattern Reset",
    price: 299,
    file: process.env.FILE_EMOTIONAL_RESET || "emotional-pattern-reset-guide-cream-black-full.pdf",
  },
};
if (ENABLE_TEST_PRODUCT) {
  // ₹1 end-to-end test only. Enable temporarily, never list it in the store.
  CATALOGUE["test-product"] = { title: "Test Product", price: 1,
    file: process.env.FILE_HIRING_CALENDAR || "India-Hiring-Calendar-2027.pdf" };
}

const configured = () => Boolean(CLIENT_ID && CLIENT_SECRET);

/* ---------- tiny JSON order cache (ephemeral on Render free disk) ---------- */
function loadOrders() {
  try { return JSON.parse(fs.readFileSync(DATA_FILE, "utf8")); } catch { return {}; }
}
function saveOrder(orderId, record) {
  try {
    const all = loadOrders();
    all[orderId] = { ...(all[orderId] || {}), ...record, updatedAt: new Date().toISOString() };
    fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });
    fs.writeFileSync(DATA_FILE, JSON.stringify(all, null, 2));
  } catch (e) { console.error("order cache write failed:", e.message); }
}

/* ---------- helpers ---------- */
function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) });
  res.end(body);
}
function readRawBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}
function timingSafeEqualStr(a, b) {
  const ba = Buffer.from(String(a)); const bb = Buffer.from(String(b));
  return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}
function downloadToken(orderId, productId) {
  return crypto.createHmac("sha256", DOWNLOAD_SECRET)
    .update(orderId + ":" + productId).digest("hex");
}
function verifyWebhookSignature(timestamp, rawBody, signature, secret) {
  if (!timestamp || !signature || !secret) return false;
  const expected = crypto.createHmac("sha256", secret)
    .update(String(timestamp) + rawBody.toString("utf8")).digest("base64");
  return timingSafeEqualStr(expected, signature);
}
async function cashfree(pathname, options = {}) {
  const res = await fetch(CF_BASE + pathname, {
    ...options,
    headers: {
      "Content-Type": "application/json",
      "x-client-id": CLIENT_ID,
      "x-client-secret": CLIENT_SECRET,
      "x-api-version": "2025-01-01",
      ...(options.headers || {}),
    },
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* keep null */ }
  return { status: res.status, json, text };
}
/* Items for an order: local cache first, else Cashfree order_tags (survives
 * restarts / ephemeral disk), else order_note. */
function itemsFromCashfreeOrder(cfOrder) {
  const tags = cfOrder && cfOrder.order_tags;
  if (tags && typeof tags.items === "string" && tags.items) {
    return tags.items.split(",").filter((id) => CATALOGUE[id]);
  }
  return [];
}
async function fetchOrderTruth(orderId) {
  // Returns { status: "PAID"|..., items: [...] } from Cashfree, or null.
  if (!configured()) return null;
  const { status, json } = await cashfree("/orders/" + encodeURIComponent(orderId));
  if (status !== 200 || !json) return null;
  let items = itemsFromCashfreeOrder(json);
  if (!items.length) {
    const cached = loadOrders()[orderId];
    if (cached && Array.isArray(cached.items)) items = cached.items.filter((id) => CATALOGUE[id]);
  }
  return { status: json.order_status, amount: json.order_amount, items, raw: json };
}
function downloadLinks(orderId, items) {
  const base = BACKEND_URL; // may be "" -> relative links, store prefixes its backend URL
  return items.filter((id) => CATALOGUE[id] && CATALOGUE[id].file).map((id) => ({
    productId: id,
    title: CATALOGUE[id].title,
    url: `${base}/api/download/${encodeURIComponent(orderId)}/${encodeURIComponent(id)}?token=${downloadToken(orderId, id)}`,
  }));
}


/* Meta Conversions API (server events, deduped with Pixel by event_id) */
function sha256(v){ return crypto.createHash("sha256").update(String(v).trim().toLowerCase()).digest("hex"); }
async function sendMetaEvent(eventName, eventId, customer, custom, sourceUrl){
  if(!META_PIXEL_ID || !META_CAPI_TOKEN) return;
  const user_data={};
  if(customer && customer.email) user_data.em=[sha256(customer.email)];
  if(customer && customer.phone) user_data.ph=[sha256("91"+String(customer.phone).replace(/\D/g,"").replace(/^91(?=\d{10}$)/,""))];
  if(customer && customer.name){ const parts=String(customer.name).trim().toLowerCase().split(/\s+/); if(parts[0]) user_data.fn=[sha256(parts[0])]; if(parts.length>1) user_data.ln=[sha256(parts.slice(1).join(" "))]; }
  try{
    await fetch("https://graph.facebook.com/v21.0/"+META_PIXEL_ID+"/events?access_token="+encodeURIComponent(META_CAPI_TOKEN),{
      method:"POST",headers:{"Content-Type":"application/json"},
      body:JSON.stringify({data:[{event_name:eventName,event_time:Math.floor(Date.now()/1000),event_id:eventId,action_source:"website",event_source_url:sourceUrl||STORE_URL,user_data,custom_data:custom||{}}]})
    });
  }catch(e){ console.error("Meta CAPI failed:",e.message); }
}

/* ---------- request handling ---------- */
const ALLOWED_ORIGINS = new Set([
  STORE_URL,
  "http://localhost:8000", "http://127.0.0.1:8000",
  "http://localhost:10000", "http://127.0.0.1:10000",
]);
function cors(req, res) {
  const origin = req.headers.origin;
  if (origin && ALLOWED_ORIGINS.has(origin.replace(/\/$/, ""))) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  }
}

async function handleCreateOrder(req, res) {
  if (!configured()) {
    return sendJson(res, 503, {
      error: "payments_not_configured",
      message: "Online checkout is not configured yet. Please use the manual UPI option.",
    });
  }
  let body;
  try { body = JSON.parse((await readRawBody(req)).toString("utf8") || "{}"); }
  catch { return sendJson(res, 400, { error: "invalid_json" }); }

  const items = [...new Set(Array.isArray(body.items) ? body.items : [])];
  if (!items.length || items.some((id) => !CATALOGUE[id])) {
    return sendJson(res, 400, { error: "invalid_items", message: "Unknown product in cart." });
  }
  // Price comes only from the server catalogue. Any client-sent price/total
  // is ignored; if it disagrees, the order still uses catalogue prices.
  const amount = items.reduce((sum, id) => sum + CATALOGUE[id].price, 0);

  const customer = body.customer || {};
  const name = String(customer.name || "").trim().slice(0, 100);
  const email = String(customer.email || "").trim().slice(0, 200);
  const phone = String(customer.phone || "").replace(/\D/g, "").replace(/^91(?=\d{10}$)/, "");
  if (!name || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) || !/^\d{10}$/.test(phone)) {
    return sendJson(res, 400, {
      error: "invalid_customer",
      message: "Please enter your name, a valid email and a 10-digit mobile number.",
    });
  }

  const orderId = "superz_" + Date.now().toString(36) + "_" + crypto.randomBytes(4).toString("hex");
  const payload = {
    order_id: orderId,
    order_amount: amount,
    order_currency: "INR",
    customer_details: {
      customer_id: "cust_" + crypto.createHash("sha256").update(email).digest("hex").slice(0, 16),
      customer_name: name,
      customer_email: email,
      customer_phone: phone,
    },
    order_meta: {
      return_url: STORE_URL + "/success.html?order_id={order_id}",
      ...(BACKEND_URL ? { notify_url: BACKEND_URL + "/api/cashfree-webhook" } : {}),
    },
    order_note: items.map((id) => CATALOGUE[id].title).join(" + ").slice(0, 200),
    order_tags: { items: items.join(",") },
  };
  const { status, json } = await cashfree("/orders", {
    method: "POST", body: JSON.stringify(payload),
  });
  if (status !== 200 || !json || !json.payment_session_id) {
    console.error("Cashfree create order failed:", status, json && (json.message || json.code));
    return sendJson(res, 502, { error: "gateway_error", message: "Could not start checkout. Please try again or use manual UPI." });
  }
  saveOrder(orderId, { items, amount, status: "ACTIVE", email, phone, name });
  sendMetaEvent("InitiateCheckout","checkout_"+orderId,{name,email,phone},{content_ids:items,content_type:"product",value:amount,currency:"INR",num_items:items.length},STORE_URL+"/");
  return sendJson(res, 200, {
    orderId,
    paymentSessionId: json.payment_session_id,
    env: CF_ENV === "production" ? "production" : "sandbox",
    amount,
  });
}

async function handleWebhook(req, res) {
  const raw = await readRawBody(req);
  const ok = verifyWebhookSignature(
    req.headers["x-webhook-timestamp"], raw,
    req.headers["x-webhook-signature"], CLIENT_SECRET);
  if (!ok) return sendJson(res, 401, { error: "invalid_signature" });
  let event = {};
  try { event = JSON.parse(raw.toString("utf8")); } catch { /* ignore */ }
  const order = (event.data && event.data.order) || {};
  const orderId = order.order_id;
  if (orderId && event.type === "PAYMENT_SUCCESS_WEBHOOK") {
    saveOrder(orderId, { status: "PAID", paidAt: new Date().toISOString() });
    const cached=loadOrders()[orderId]||{};
    if(!cached.capiPurchaseSent){
      const truth=await fetchOrderTruth(orderId);
      const cd=(truth&&truth.raw&&truth.raw.customer_details)||{};
      await sendMetaEvent("Purchase",orderId,{name:cd.customer_name||cached.name,email:cd.customer_email||cached.email,phone:cd.customer_phone||cached.phone},{content_ids:(truth&&truth.items)||cached.items||[],content_type:"product",value:(truth&&truth.amount)||cached.amount,currency:"INR"},STORE_URL+"/success.html?order_id="+orderId);
      if(META_CAPI_TOKEN) saveOrder(orderId,{capiPurchaseSent:true});
    }
  } else if (orderId && event.type === "PAYMENT_FAILED_WEBHOOK") {
    saveOrder(orderId, { status: "FAILED" });
  }
  return sendJson(res, 200, { received: true });
}

async function handleOrderStatus(res, orderId) {
  const truth = await fetchOrderTruth(orderId);
  if (!truth) {
    const cached = loadOrders()[orderId];
    if (cached) return sendJson(res, 200, { orderId, status: cached.status || "UNKNOWN", downloads: [] });
    return sendJson(res, 404, { error: "order_not_found" });
  }
  const paid = truth.status === "PAID";
  if (paid){
    saveOrder(orderId, { status: "PAID", items: truth.items });
    const cached=loadOrders()[orderId]||{};
    if(!cached.capiPurchaseSent && META_CAPI_TOKEN){
      const cd=(truth.raw&&truth.raw.customer_details)||{};
      sendMetaEvent("Purchase",orderId,{name:cd.customer_name||cached.name,email:cd.customer_email||cached.email,phone:cd.customer_phone||cached.phone},{content_ids:truth.items,content_type:"product",value:truth.amount,currency:"INR"},STORE_URL+"/success.html?order_id="+orderId)
        .then(()=>saveOrder(orderId,{capiPurchaseSent:true}));
    }
  }
  return sendJson(res, 200, {
    orderId,
    status: truth.status,
    amount: truth.amount,
    items: truth.items,
    downloads: paid ? downloadLinks(orderId, truth.items) : [],
  });
}

async function handleDownload(res, orderId, productId, token) {
  const product = CATALOGUE[productId];
  if (!product || !product.file) return sendJson(res, 404, { error: "not_found" });
  if (!token || !timingSafeEqualStr(token, downloadToken(orderId, productId))) {
    return sendJson(res, 403, { error: "invalid_token" });
  }
  const truth = await fetchOrderTruth(orderId);
  const cached = loadOrders()[orderId];
  const paid = (truth && truth.status === "PAID" && truth.items.includes(productId)) ||
               (!truth && cached && cached.status === "PAID" && (cached.items || []).includes(productId));
  if (!paid) return sendJson(res, 403, { error: "not_paid", message: "Payment not confirmed for this order." });
  const filePath = path.join(PRIVATE_FILES_DIR, path.basename(product.file));
  const encCandidates = [filePath + ".enc",
    path.join(__dirname, "encrypted", path.basename(product.file) + ".enc")];
  const encPath = encCandidates.find((p) => fs.existsSync(p)) || encCandidates[0];
  // Encrypted copy may live in the public repo; key stays in env only.
  if (fs.existsSync(encPath) && process.env.FILE_ENCRYPTION_KEY) {
    try {
      const raw = fs.readFileSync(encPath);
      const iv = raw.subarray(0, 12), tag = raw.subarray(12, 28), data = raw.subarray(28);
      const decipher = crypto.createDecipheriv("aes-256-gcm",
        Buffer.from(process.env.FILE_ENCRYPTION_KEY, "base64"), iv);
      decipher.setAuthTag(tag);
      const pdf = Buffer.concat([decipher.update(data), decipher.final()]);
      res.writeHead(200, {
        "Content-Type": "application/pdf",
        "Content-Disposition": `attachment; filename="${path.basename(product.file)}"`,
        "Content-Length": pdf.length,
      });
      return res.end(pdf);
    } catch (e) {
      console.error("PDF decrypt failed:", e.message);
      return sendJson(res, 500, { error: "file_unavailable", message: "File is being prepared. Please DM @superz.in with your order id." });
    }
  }
  if (!fs.existsSync(filePath)) {
    console.error("Private PDF missing:", filePath);
    return sendJson(res, 500, { error: "file_unavailable", message: "File is being prepared. Please DM @superz.in with your order id." });
  }
  res.writeHead(200, {
    "Content-Type": "application/pdf",
    "Content-Disposition": `attachment; filename="${path.basename(product.file)}"`,
    "Content-Length": fs.statSync(filePath).size,
  });
  fs.createReadStream(filePath).pipe(res);
}

const server = http.createServer(async (req, res) => {
  cors(req, res);
  const url = new URL(req.url, "http://localhost");
  const parts = url.pathname.split("/").filter(Boolean);
  try {
    if (req.method === "OPTIONS") { res.writeHead(204); return res.end(); }
    if (req.method === "GET" && url.pathname === "/health") {
      return sendJson(res, 200, { ok: true, cashfreeConfigured: configured(), env: CF_ENV });
    }
    if (req.method === "GET" && url.pathname === "/api/config") {
      return sendJson(res, 200, { cashfreeConfigured: configured(), env: CF_ENV });
    }
    if (req.method === "POST" && url.pathname === "/api/create-order") return await handleCreateOrder(req, res);
    if (req.method === "POST" && url.pathname === "/api/cashfree-webhook") return await handleWebhook(req, res);
    if (req.method === "GET" && parts[0] === "api" && parts[1] === "order" && parts[2]) {
      return await handleOrderStatus(res, decodeURIComponent(parts[2]));
    }
    if (req.method === "GET" && parts[0] === "api" && parts[1] === "download" && parts[2] && parts[3]) {
      return await handleDownload(res, decodeURIComponent(parts[2]),
        decodeURIComponent(parts[3]), url.searchParams.get("token") || "");
    }
    return sendJson(res, 404, { error: "not_found" });
  } catch (e) {
    console.error(e);
    return sendJson(res, 500, { error: "server_error" });
  }
});

if (require.main === module) {
  server.listen(PORT, () => console.log(
    `Superz Store backend on :${PORT} env=${CF_ENV} configured=${configured()}`));
}
module.exports = { server, CATALOGUE, verifyWebhookSignature, downloadToken };
