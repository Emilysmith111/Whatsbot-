// ============================================================
//  Dylion World – WhatsApp chat agent (Baileys, in-memory state)
// ============================================================
import * as BAILEYS from '@whiskeysockets/baileys';
import pino from 'pino';
import qrcode from 'qrcode-terminal';
import fs from 'node:fs';

// ------------------------------------------------------------
//  SETTINGS  (edit only this block)
// ------------------------------------------------------------
const SETTINGS = {
  BUSINESS_NAME: 'Dylion World',
  BUSINESS_TYPE: 'IT Services',
  CITY: 'After Ibro Block Industry, New Karu, Nasarawa State',
  CALL_PHONE: '07071685757',
  OPEN_HOURS: '8AM - 5PM',

  // Number of the WhatsApp account the bot runs on (used for pairing code)
  BOT_NUMBER: '09039776311', // converted automatically to 2349039776311

  // Owner gets an alert for every order/booking. Leave '' to disable.
  // PLACEHOLDER -> e.g. '08012345678'
  OWNER_NUMBER: '',

  // 'BOOKING' (appointment) | 'ORDER' (delivery) | 'INFO' (info only)
  FLOW: 'BOOKING',

  CURRENCY: '₦',

  // PLACEHOLDER services/items + prices (one object per line)
  ITEMS: [
    { name: 'Laptop / Phone Repair', price: 5000 },
    { name: 'Software Installation', price: 3000 },
    { name: 'Website Design', price: 50000 },
    { name: 'CCTV Installation', price: 30000 },
    { name: 'Network / Wi-Fi Setup', price: 15000 },
    { name: 'IT Consultation', price: 2000 },
  ],

  // Used by the ORDER flow only. PLACEHOLDER values.
  DELIVERY_FEE: 1000,
  DELIVERY_TIME: '30-60 minutes',

  // Payment (ORDER flow). PLACEHOLDER bank details.
  PAY_CASH: true,
  PAY_ONLINE: true,
  BANK_DETAILS:
    'Bank: [YOUR BANK NAME]\nAccount No: [YOUR ACCOUNT NUMBER]\nAccount Name: Dylion World',

  // Extra rules shown with the welcome message (optional, '' for none)
  EXTRA_RULES: '',

  SESSION_DIR: 'session_bot',
  SESSION_TTL_MIN: 30, // forget a customer's unfinished chat after this many minutes
};

// ------------------------------------------------------------
//  Baileys import (works with v6 and v7)
// ------------------------------------------------------------
const B = BAILEYS.useMultiFileAuthState ? BAILEYS : BAILEYS.default;
const makeWASocket =
  typeof BAILEYS.default === 'function' ? BAILEYS.default : B.default || B.makeWASocket;
const { useMultiFileAuthState, fetchLatestBaileysVersion, DisconnectReason, Browsers } = B;

const S = SETTINGS;
const log = (...a) => console.log(new Date().toISOString(), ...a);
const money = (n) => `${S.CURRENCY}${Number(n).toLocaleString('en-US')}`;

function toIntl(num) {
  let d = String(num || '').replace(/\D/g, '');
  if (!d) return '';
  if (d.startsWith('0')) d = '234' + d.slice(1);
  return d;
}
const PAIR_NUMBER = toIntl(S.BOT_NUMBER);
const OWNER_JID = S.OWNER_NUMBER ? `${toIntl(S.OWNER_NUMBER)}@s.whatsapp.net` : '';

// ------------------------------------------------------------
//  Customer texts
// ------------------------------------------------------------
const noun = () => (S.FLOW === 'ORDER' ? 'menu' : 'services');

function welcome() {
  let t =
    `👋 Hello! Welcome to *${S.BUSINESS_NAME}* (${S.BUSINESS_TYPE}).\n` +
    `📍 ${S.CITY}\n` +
    `📞 Calls: ${S.CALL_PHONE}\n` +
    `🕒 Open: ${S.OPEN_HOURS}\n`;
  if (S.EXTRA_RULES) t += `\nℹ️ ${S.EXTRA_RULES}\n`;
  t += `\nReply *1* or *MENU* to see the ${noun()}. 😊`;
  return t;
}

function menuText() {
  const list = S.ITEMS.map((it, i) => `${i + 1}. ${it.name} - ${money(it.price)}`).join('\n');
  if (S.FLOW === 'ORDER') {
    return (
      `📋 *${S.BUSINESS_NAME} Menu*\n\n${list}\n\n` +
      `🛒 Send item numbers like *1x2, 5, 9* (1x2 = two of item 1).\n` +
      `Send *0* to cancel.`
    );
  }
  if (S.FLOW === 'BOOKING') {
    return (
      `🛠️ *Our Services*\n\n${list}\n\n` +
      `📅 Reply with the *number* of the service you want to book.\n` +
      `Send *0* to cancel.`
    );
  }
  return `🛠️ *Our Services*\n\n${list}\n\n📞 To get any of these, please call ${S.CALL_PHONE} (${S.OPEN_HOURS}). 😊`;
}

// ------------------------------------------------------------
//  Cart helpers (ORDER flow)
// ------------------------------------------------------------
function parseItems(text) {
  const norm = text
    .toLowerCase()
    .replace(/\s*[x×*]\s*/g, 'x')
    .replace(/\band\b/g, ',');
  const tokens = norm.split(/[,;\s]+/).filter(Boolean);
  if (!tokens.length) return null;
  const out = {};
  for (const tk of tokens) {
    const m = tk.match(/^(\d{1,3})(?:x(\d{1,2}))?$/);
    if (!m) return null;
    const idx = Number(m[1]);
    const qty = m[2] ? Number(m[2]) : 1;
    if (idx < 1 || idx > S.ITEMS.length || qty < 1) return null;
    out[idx] = (out[idx] || 0) + qty;
  }
  return out;
}

function calc(cart) {
  const lines = Object.entries(cart).map(([i, q]) => {
    const it = S.ITEMS[Number(i) - 1];
    return { name: it.name, qty: q, total: it.price * q };
  });
  const subtotal = lines.reduce((a, l) => a + l.total, 0);
  return { lines, subtotal, total: subtotal + S.DELIVERY_FEE };
}

function cartSummary(cart) {
  const { lines, subtotal, total } = calc(cart);
  const body = lines.map((l) => `• ${l.name} x${l.qty} = ${money(l.total)}`).join('\n');
  return (
    `🛒 *Your order*\n${body}\n\n` +
    `Subtotal: ${money(subtotal)}\n` +
    `🚚 Delivery: ${money(S.DELIVERY_FEE)}\n` +
    `💰 *Total: ${money(total)}*\n\n` +
    `Reply:\n1️⃣ Confirm\n2️⃣ Add more items\n0️⃣ Cancel`
  );
}

function payOptions() {
  const o = [];
  if (S.PAY_CASH) o.push('cash');
  if (S.PAY_ONLINE) o.push('online');
  return o.length ? o : ['cash'];
}

function paymentMenu() {
  const opts = payOptions();
  return (
    `💳 How would you like to pay?\n` +
    opts.map((o, i) => `${i + 1}️⃣ ${o === 'cash' ? 'Cash on delivery' : 'Online / Bank transfer'}`).join('\n') +
    `\n0️⃣ Cancel`
  );
}

// ------------------------------------------------------------
//  Per-chat state (in memory)
// ------------------------------------------------------------
const sessions = new Map();
const fresh = () => ({
  step: 'idle',
  cart: {},
  payment: null,
  service: null,
  when: null,
  updated: Date.now(),
});
const makeId = (p) => `${p}-${Math.random().toString(36).slice(2, 7).toUpperCase()}`;
const phoneOf = (jid) => `+${jid.split('@')[0]}`;

// ------------------------------------------------------------
//  Sending
// ------------------------------------------------------------
let sock = null;

async function send(jid, text) {
  try {
    await sock.sendMessage(jid, { text });
    log('SENT ->', jid, JSON.stringify(text.slice(0, 50)));
  } catch (e) {
    log('SEND FAILED ->', jid, e?.message || e);
  }
}

async function notifyOwner(text) {
  if (!OWNER_JID) return;
  await send(OWNER_JID, text);
}

// ------------------------------------------------------------
//  Conversation logic
// ------------------------------------------------------------
async function openMenu(jid, s) {
  if (S.FLOW === 'ORDER') s.step = 'items';
  else if (S.FLOW === 'BOOKING') s.step = 'service';
  else s.step = 'idle';
  await send(jid, menuText());
}

async function goPayment(jid, s) {
  const opts = payOptions();
  if (opts.length === 1) return choosePayment(jid, s, opts[0]);
  s.step = 'payment';
  return send(jid, paymentMenu());
}

async function choosePayment(jid, s, kind) {
  s.payment = kind;
  if (kind === 'online') {
    s.step = 'paywait';
    const { total } = calc(s.cart);
    return send(
      jid,
      `🏦 Please pay *${money(total)}* to:\n\n${S.BANK_DETAILS}\n\n` +
        `📸 Then send your payment *screenshot* here, or type *PAID*.` +
        (S.PAY_CASH ? `\n(Type *CASH* to pay on delivery instead.)` : '')
    );
  }
  s.step = 'address';
  return send(jid, `✅ Cash on delivery noted.\n📍 Please send your *full delivery address* (house number, street, landmark).`);
}

async function finishOrder(jid, s, address) {
  const id = makeId('ORD');
  const { lines, total } = calc(s.cart);
  const payLabel = s.payment === 'online' ? 'Online transfer (paid)' : 'Cash on delivery';
  await send(
    jid,
    `🎉 *Order confirmed!*\n🧾 Order ID: *${id}*\n💰 Total: ${money(total)}\n💳 ${payLabel}\n📍 ${address}\n\n` +
      `🚚 Your order will reach you in *${S.DELIVERY_TIME}*.\n` +
      `Questions? Call ${S.CALL_PHONE}. Thank you for choosing ${S.BUSINESS_NAME}! 🙏`
  );
  await notifyOwner(
    `🔔 *NEW ORDER ${id}*\n` +
      lines.map((l) => `• ${l.name} x${l.qty} = ${money(l.total)}`).join('\n') +
      `\n💰 Total: ${money(total)} (delivery ${money(S.DELIVERY_FEE)} incl.)\n💳 ${payLabel}\n📍 ${address}\n📱 Customer: ${phoneOf(jid)}`
  );
  log('ORDER', id, phoneOf(jid));
  sessions.set(jid, fresh());
}

async function finishBooking(jid, s, name) {
  const id = makeId('BKG');
  const svc = S.ITEMS[s.service - 1];
  await send(
    jid,
    `🎉 *Booking confirmed!*\n🧾 Booking ID: *${id}*\n🛠️ ${svc.name} (${money(svc.price)})\n📅 ${s.when}\n👤 ${name}\n\n` +
      `📍 ${S.CITY}\n🕒 We're open ${S.OPEN_HOURS}.\n` +
      `Need to change it? Call ${S.CALL_PHONE}. See you soon! 🙏`
  );
  await notifyOwner(
    `🔔 *NEW BOOKING ${id}*\n🛠️ ${svc.name} (${money(svc.price)})\n📅 ${s.when}\n👤 ${name}\n📱 ${phoneOf(jid)}`
  );
  log('BOOKING', id, phoneOf(jid));
  sessions.set(jid, fresh());
}

async function handle(jid, text, hasMedia) {
  const t = (text || '').trim();
  const low = t.toLowerCase();

  let s = sessions.get(jid);
  if (s && Date.now() - s.updated > S.SESSION_TTL_MIN * 60 * 1000) s = null;

  // First message from this chat -> welcome
  if (!s) {
    s = fresh();
    sessions.set(jid, s);
    return send(jid, welcome());
  }
  s.updated = Date.now();

  // Cancel at any step
  if (s.step !== 'idle' && (low === '0' || low === 'cancel')) {
    sessions.set(jid, fresh());
    return send(jid, `❌ Cancelled. Reply *MENU* anytime to start again. 😊`);
  }

  switch (s.step) {
    case 'idle': {
      if (low === '1' || low === 'menu') return openMenu(jid, s);
      return send(jid, welcome());
    }

    // ---------------- ORDER flow ----------------
    case 'items': {
      if (low === 'menu') return send(jid, menuText());
      const parsed = parseItems(t);
      if (!parsed) {
        return send(
          jid,
          `🤔 I didn't get that. Send item numbers like *1x2, 5, 9*, or *MENU* to see the list, or *0* to cancel.`
        );
      }
      for (const [i, q] of Object.entries(parsed)) s.cart[i] = (s.cart[i] || 0) + q;
      s.step = 'confirm';
      return send(jid, cartSummary(s.cart));
    }

    case 'confirm': {
      if (low === '1' || low === 'confirm' || low === 'yes') return goPayment(jid, s);
      if (low === '2' || low === 'add' || low === 'add more') {
        s.step = 'items';
        return send(jid, `➕ Send more item numbers (e.g. *3x2, 4*), or *MENU* to see the list.`);
      }
      return send(jid, `Please reply *1* to confirm, *2* to add more items, or *0* to cancel.`);
    }

    case 'payment': {
      const opts = payOptions();
      const n = Number(low);
      if (Number.isInteger(n) && n >= 1 && n <= opts.length) return choosePayment(jid, s, opts[n - 1]);
      if (low === 'cash' && opts.includes('cash')) return choosePayment(jid, s, 'cash');
      return send(jid, `Please choose a payment option:\n\n${paymentMenu()}`);
    }

    case 'paywait': {
      if (hasMedia || low === 'paid') {
        s.step = 'address';
        return send(jid, `✅ Payment noted, thank you!\n📍 Please send your *full delivery address* (house number, street, landmark).`);
      }
      if (low === 'cash' && S.PAY_CASH) return choosePayment(jid, s, 'cash');
      return send(jid, `📸 Please send your payment *screenshot* or type *PAID* once you have paid. Send *0* to cancel.`);
    }

    case 'address': {
      if (t.length < 10) {
        return send(jid, `📍 Please send your *full address* (house number, street, landmark). Send *0* to cancel.`);
      }
      return finishOrder(jid, s, t);
    }

    // ---------------- BOOKING flow ----------------
    case 'service': {
      if (low === 'menu') return send(jid, menuText());
      const n = Number(low);
      if (Number.isInteger(n) && n >= 1 && n <= S.ITEMS.length) {
        s.service = n;
        s.step = 'datetime';
        return send(
          jid,
          `👍 *${S.ITEMS[n - 1].name}* selected.\n📅 What *date and time* suits you? (e.g. Monday 10AM)\n🕒 We're open ${S.OPEN_HOURS}.`
        );
      }
      return send(jid, `Please reply with a service number from 1 to ${S.ITEMS.length}, or *MENU* to see the list, or *0* to cancel.`);
    }

    case 'datetime': {
      if (t.length < 3) {
        return send(jid, `📅 Please type a date and time, e.g. *Tuesday 2PM*. Send *0* to cancel.`);
      }
      s.when = t;
      s.step = 'name';
      return send(jid, `👤 Great! Please send your *full name*.`);
    }

    case 'name': {
      if (t.length < 2) return send(jid, `👤 Please type your name. Send *0* to cancel.`);
      return finishBooking(jid, s, t);
    }

    default: {
      sessions.set(jid, fresh());
      return send(jid, welcome());
    }
  }
}

// ------------------------------------------------------------
//  Incoming message filter
// ------------------------------------------------------------
const seen = new Set();
function markSeen(id) {
  if (seen.has(id)) return false;
  seen.add(id);
  if (seen.size > 1000) seen.delete(seen.values().next().value);
  return true;
}

function unwrap(message) {
  let m = message;
  for (let i = 0; i < 5 && m; i++) {
    const inner =
      m.ephemeralMessage?.message ||
      m.viewOnceMessage?.message ||
      m.viewOnceMessageV2?.message ||
      m.documentWithCaptionMessage?.message;
    if (!inner) break;
    m = inner;
  }
  return m || {};
}

async function onMessage(msg) {
  const key = msg?.key;
  if (!key || !msg.message || key.fromMe) return;

  const rawJid = key.remoteJid || '';
  if (
    !rawJid ||
    rawJid.endsWith('@g.us') ||
    rawJid.endsWith('@broadcast') ||
    rawJid.endsWith('@newsletter') ||
    rawJid === 'status@broadcast'
  ) {
    return;
  }
  const jid = rawJid.endsWith('@lid') && key.remoteJidAlt ? key.remoteJidAlt : rawJid;

  if (key.id && !markSeen(`${jid}:${key.id}`)) return;

  const m = unwrap(msg.message);
  if (m.reactionMessage || m.protocolMessage || m.senderKeyDistributionMessage) return;

  const text =
    m.conversation ||
    m.extendedTextMessage?.text ||
    m.imageMessage?.caption ||
    m.videoMessage?.caption ||
    m.documentMessage?.caption ||
    '';
  const hasMedia = !!(m.imageMessage || m.documentMessage || m.videoMessage);

  log('IN <-', jid, JSON.stringify(String(text).slice(0, 50)), hasMedia ? '[media]' : '');
  try {
    await handle(jid, String(text), hasMedia);
  } catch (e) {
    log('HANDLER ERROR', e?.message || e);
    await send(jid, `😅 Something went wrong. Reply *MENU* to start again or call ${S.CALL_PHONE}.`);
    sessions.set(jid, fresh());
  }
}

// ------------------------------------------------------------
//  Connection
// ------------------------------------------------------------
let starting = false;
let restartTimer = null;
let queue = Promise.resolve();

function scheduleRestart(ms) {
  if (restartTimer) return;
  restartTimer = setTimeout(() => {
    restartTimer = null;
    start();
  }, ms);
}

async function start() {
  if (starting) return;
  starting = true;
  try {
    const { state, saveCreds } = await useMultiFileAuthState(S.SESSION_DIR);

    let version;
    try {
      ({ version } = await fetchLatestBaileysVersion());
    } catch (e) {
      log('Could not fetch latest WA version, using default:', e?.message || e);
    }

    const s = makeWASocket({
      ...(version ? { version } : {}),
      auth: state,
      logger: pino({ level: 'silent' }),
      printQRInTerminal: false,
      browser: Browsers.ubuntu('Chrome'),
    });
    sock = s;
    let pairingRequested = false;

    s.ev.on('creds.update', saveCreds);

    s.ev.on('connection.update', (update) => {
      if (s !== sock) return;
      const { connection, lastDisconnect, qr } = update;

      if (qr && !state.creds.registered) {
        log('QR LINK: https://api.qrserver.com/v1/create-qr-code/?size=400x400&data=' + encodeURIComponent(qr));
        try {
          qrcode.generate(qr, { small: true });
        } catch {}
        if (!pairingRequested && PAIR_NUMBER) {
          pairingRequested = true;
          setTimeout(async () => {
            try {
              const code = await s.requestPairingCode(PAIR_NUMBER);
              const pretty = String(code).match(/.{1,4}/g)?.join('-') || code;
              log(`PAIRING CODE: ${pretty}`);
            } catch (e) {
              log('Pairing code request failed:', e?.message || e);
              pairingRequested = false;
            }
          }, 1000);
        }
      }

      if (connection === 'open') {
        log(`✅ Bot is LIVE (${S.BUSINESS_NAME}) - send "Hi" from another phone.`);
      }

      if (connection === 'close') {
        const code = lastDisconnect?.error?.output?.statusCode;
        log('Connection closed. Code:', code);
        if (code === DisconnectReason.loggedOut) {
          log('Logged out. Deleting session and starting fresh pairing...');
          try {
            fs.rmSync(S.SESSION_DIR, { recursive: true, force: true });
          } catch (e) {
            log('Could not delete session folder:', e?.message || e);
          }
        }
        scheduleRestart(4000);
      }
    });

    s.ev.on('messages.upsert', ({ messages, type }) => {
      if (s !== sock || type !== 'notify') return;
      for (const msg of messages) {
        queue = queue.then(() => onMessage(msg)).catch((e) => log('Queue error:', e?.message || e));
      }
    });
  } catch (e) {
    log('Start error:', e?.message || e);
    scheduleRestart(4000);
  } finally {
    starting = false;
  }
}

process.on('unhandledRejection', (e) => log('unhandledRejection:', e?.message || e));
process.on('uncaughtException', (e) => log('uncaughtException:', e?.message || e));

log(`Starting ${S.BUSINESS_NAME} bot (flow: ${S.FLOW})...`);
start();
