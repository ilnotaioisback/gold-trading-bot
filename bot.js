'use strict';

const http = require('http');
const TelegramBot = require('node-telegram-bot-api');
const cron = require('node-cron');
const axios = require('axios');
const { Client } = require('pg');

// ─── CONFIGURAZIONE (tutto da variabili d'ambiente, niente segreti nel codice) ───
const BOT_TOKEN = process.env.BOT_TOKEN;
const DATABASE_URL = process.env.DATABASE_URL;
const ADMIN_ID = process.env.ADMIN_ID ? Number(process.env.ADMIN_ID) : null;
const PREMIUM_CONTACT = process.env.PREMIUM_CONTACT || '';
const PRICE_API_URL = process.env.PRICE_API_URL || 'https://api.gold-api.com/price/XAU';
const PRICE_INTERVAL_SEC = Number(process.env.PRICE_INTERVAL_SEC || 60);
const DATABASE_SSL = process.env.DATABASE_SSL === 'true';
const PORT = Number(process.env.PORT || 3000);
const TIMEZONE = 'Europe/Rome';

const FREE_SIGNALS_PER_DAY = 3;
const HISTORY_SIZE = 200;      // campioni tenuti in memoria e nel database
const MIN_SAMPLES = 60;        // campioni minimi per calcolare gli indicatori
const STALE_MINUTES = 15;      // oltre questo, il prezzo è considerato non aggiornato
const SL_PCT = 0.005;          // stop loss: 0,5% dal prezzo di ingresso
const TP_PCT = 0.01;           // take profit: 1% dal prezzo di ingresso (R/R 2:1)

if (!BOT_TOKEN) {
  console.error('❌ Manca BOT_TOKEN. Impostalo con: fly secrets set BOT_TOKEN=...');
  process.exit(1);
}
if (!DATABASE_URL) {
  console.error('❌ Manca DATABASE_URL.');
  process.exit(1);
}

const db = new Client({
  connectionString: DATABASE_URL,
  ssl: DATABASE_SSL ? { rejectUnauthorized: false } : false,
});

let bot;

// ─── PREZZO REALE ───
let priceHistory = [];         // [{ price, at: Date }]
let lastPriceAt = null;        // momento dell'ultimo prezzo ricevuto dalla fonte
let lastSourceTimestamp = null;

function currentPrice() {
  return priceHistory.length ? priceHistory[priceHistory.length - 1].price : null;
}

function isPriceStale() {
  return !lastPriceAt || Date.now() - lastPriceAt.getTime() > STALE_MINUTES * 60 * 1000;
}

async function loadHistory() {
  const res = await db.query(
    'SELECT price, recorded_at FROM price_history ORDER BY recorded_at DESC LIMIT $1',
    [HISTORY_SIZE]
  );
  priceHistory = res.rows.reverse().map(r => ({ price: Number(r.price), at: r.recorded_at }));
  if (priceHistory.length) lastPriceAt = priceHistory[priceHistory.length - 1].at;
  console.log(`📈 Storico caricato: ${priceHistory.length} prezzi`);
}

async function fetchPrice() {
  try {
    const { data } = await axios.get(PRICE_API_URL, { timeout: 10000 });
    const price = Number(data.price);
    if (!Number.isFinite(price) || price <= 0) throw new Error('prezzo non valido');

    // Salva solo quando la fonte pubblica un prezzo nuovo (a mercato chiuso non cambia)
    if (data.updatedAt && data.updatedAt === lastSourceTimestamp) return;
    lastSourceTimestamp = data.updatedAt || null;

    const at = new Date();
    priceHistory.push({ price, at });
    if (priceHistory.length > HISTORY_SIZE) priceHistory.shift();
    lastPriceAt = at;

    await db.query('INSERT INTO price_history (price, recorded_at) VALUES ($1, $2)', [price, at]);
  } catch (err) {
    console.error('⚠️ Errore lettura prezzo:', err.message);
  }
}

// ─── INDICATORI ───
function ema(values, period) {
  const k = 2 / (period + 1);
  const out = [values[0]];
  for (let i = 1; i < values.length; i++) out.push(values[i] * k + out[i - 1] * (1 - k));
  return out;
}

function rsi(values, period = 14) {
  let gain = 0, loss = 0;
  for (let i = 1; i <= period; i++) {
    const d = values[i] - values[i - 1];
    if (d > 0) gain += d; else loss -= d;
  }
  let avgGain = gain / period, avgLoss = loss / period;
  for (let i = period + 1; i < values.length; i++) {
    const d = values[i] - values[i - 1];
    avgGain = (avgGain * (period - 1) + Math.max(d, 0)) / period;
    avgLoss = (avgLoss * (period - 1) + Math.max(-d, 0)) / period;
  }
  if (avgLoss === 0) return avgGain === 0 ? 50 : 100;
  return 100 - 100 / (1 + avgGain / avgLoss);
}

// Restituisce null se non ci sono abbastanza dati aggiornati.
function generateSignal() {
  if (priceHistory.length < MIN_SAMPLES || isPriceStale()) return null;

  const prices = priceHistory.map(p => p.price);
  const last = prices[prices.length - 1];
  const ema20 = ema(prices, 20).pop();
  const ema50 = ema(prices, 50).pop();
  const ema12 = ema(prices, 12);
  const ema26 = ema(prices, 26);
  const macdLine = ema12.map((v, i) => v - ema26[i]);
  const signalLine = ema(macdLine, 9);
  const macd = macdLine[macdLine.length - 1];
  const macdSignal = signalLine[signalLine.length - 1];
  const hist = macd - macdSignal;
  const prevHist = macdLine[macdLine.length - 2] - signalLine[signalLine.length - 2];
  const rsiValue = rsi(prices);

  const uptrend = ema20 > ema50;
  let type = 'HOLD';
  if (uptrend && hist > 0 && rsiValue < 70) type = 'BUY';
  else if (!uptrend && hist < 0 && rsiValue > 30) type = 'SELL';

  // Concordanza degli indicatori (non è una probabilità di successo)
  let agreement = null;
  if (type !== 'HOLD') {
    agreement = 60;
    if (Math.abs(hist) > Math.abs(prevHist)) agreement += 15;           // momentum in aumento
    if (type === 'BUY' ? rsiValue < 55 : rsiValue > 45) agreement += 15; // spazio prima di ipercomprato/ipervenduto
  }

  const result = {
    type,
    agreement,
    price: last,
    rsi: rsiValue,
    macd,
    hist,
    ema20,
    ema50,
    trend: uptrend ? 'RIALZISTA 📈' : 'RIBASSISTA 📉',
    momentum: hist > 0 ? 'POSITIVO 🟢' : 'NEGATIVO 🔴',
  };
  if (type === 'BUY') {
    result.stopLoss = last * (1 - SL_PCT);
    result.takeProfit = last * (1 + TP_PCT);
  } else if (type === 'SELL') {
    result.stopLoss = last * (1 + SL_PCT);
    result.takeProfit = last * (1 - TP_PCT);
  }
  return result;
}

// ─── UTILITY ───
const esc = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const usd = n => '$' + n.toFixed(2);
const send = (chatId, text) => bot.sendMessage(chatId, text.trim(), { parse_mode: 'HTML' });

const DISCLAIMER = '⚠️ <i>Solo informazioni educative, non è una consulenza finanziaria. Il trading comporta il rischio di perdere il capitale.</i>';

function notReadyMessage() {
  if (isPriceStale() && priceHistory.length) {
    return '⏸️ Il prezzo dell\'oro non si aggiorna da più di ' + STALE_MINUTES +
      ' minuti (probabilmente il mercato è chiuso). Nessun segnale disponibile ora.';
  }
  const missing = MIN_SAMPLES - priceHistory.length;
  return `⏳ Sto ancora raccogliendo i prezzi per calcolare gli indicatori. Riprova tra circa ${Math.ceil(missing * PRICE_INTERVAL_SEC / 60)} minuti.`;
}

async function upsertUser(msg) {
  await db.query(
    `INSERT INTO users (user_id, username, first_name) VALUES ($1, $2, $3)
     ON CONFLICT (user_id) DO UPDATE SET username = $2, first_name = $3`,
    [msg.from.id, msg.from.username || '', msg.from.first_name || 'Utente']
  );
}

async function isPremium(userId) {
  const r = await db.query(
    'SELECT is_premium, subscription_end FROM users WHERE user_id = $1',
    [userId]
  );
  const u = r.rows[0];
  if (!u || !u.is_premium) return false;
  return !u.subscription_end || new Date(u.subscription_end) > new Date();
}

// Riserva un segnale in modo atomico; restituisce i segnali usati oggi o null se il limite è raggiunto.
async function reserveFreeSignal(userId) {
  const r = await db.query(
    `UPDATE users SET signals_today = signals_today + 1
     WHERE user_id = $1 AND signals_today < $2
     RETURNING signals_today`,
    [userId, FREE_SIGNALS_PER_DAY]
  );
  return r.rows[0] ? r.rows[0].signals_today : null;
}

function formatSignal(s, title) {
  const emoji = s.type === 'BUY' ? '🟢' : s.type === 'SELL' ? '🔴' : '🟡';
  let text = `${emoji} <b>${title}</b> ${emoji}\n\n🎯 <b>${s.type}</b>`;
  if (s.agreement) text += ` | concordanza indicatori ${s.agreement}%`;
  text += `\n\n💰 Prezzo: ${usd(s.price)}\n`;
  if (s.type !== 'HOLD') {
    text += `📈 Entry: ${usd(s.price)}\n🛑 Stop Loss: ${usd(s.stopLoss)}\n🎯 Take Profit: ${usd(s.takeProfit)}\n⚖️ R/R: ${(TP_PCT / SL_PCT).toFixed(1)}:1\n`;
  } else {
    text += '🟡 Nessuna operazione: gli indicatori non sono allineati.\n';
  }
  text += `\n📊 <b>INDICATORI</b> (campioni ogni ${PRICE_INTERVAL_SEC}s)\n` +
    `• RSI(14): ${s.rsi.toFixed(1)}\n` +
    `• MACD: ${s.macd.toFixed(2)} (istogramma ${s.hist.toFixed(2)})\n` +
    `• Trend: ${s.trend}\n• Momentum: ${s.momentum}\n` +
    `• EMA 20: ${usd(s.ema20)}\n• EMA 50: ${usd(s.ema50)}\n\n` +
    `⏰ ${new Date().toLocaleString('it-IT', { timeZone: TIMEZONE })}\n\n${DISCLAIMER}`;
  return text;
}

// Avvolge i gestori dei comandi: registra l'utente e intercetta gli errori.
function command(regex, handler) {
  bot.onText(regex, async (msg, match) => {
    try {
      await upsertUser(msg);
      await handler(msg, match);
    } catch (err) {
      console.error(`Errore comando ${regex}:`, err);
      send(msg.chat.id, '❌ Si è verificato un errore, riprova tra poco.').catch(() => {});
    }
  });
}

// ─── COMANDI ───
function registerCommands() {
  command(/^\/start\b/, async msg => {
    const name = esc(msg.from.first_name || 'Utente');
    await send(msg.chat.id, `
🌟 <b>Benvenuto ${name}!</b> 🌟

Sono un assistente per l'analisi tecnica dell'oro (XAU/USD), basata sul prezzo spot reale.

📊 <b>Cosa posso fare:</b>
• Prezzo dell'oro aggiornato
• Segnali BUY/SELL/HOLD da RSI, MACD ed EMA
• Entry, Stop Loss, Take Profit

💎 <b>GRATUITO:</b> ${FREE_SIGNALS_PER_DAY} segnali al giorno
🔥 <b>PREMIUM:</b> segnali illimitati e alert automatici

<b>Comandi:</b>
/prezzo - Prezzo oro
/segnale - Ricevi segnale
/analisi - Analisi tecnica
/premium - Info Premium
/aiuto - Guida

${DISCLAIMER}`);
  });

  command(/^\/prezzo\b/, async msg => {
    const p = currentPrice();
    if (p === null) return send(msg.chat.id, '⏳ Prezzo non ancora disponibile, riprova tra un minuto.');
    const when = lastPriceAt.toLocaleString('it-IT', { timeZone: TIMEZONE });
    const stale = isPriceStale() ? '\n⏸️ <i>Prezzo non aggiornato di recente (mercato probabilmente chiuso).</i>' : '';
    await send(msg.chat.id, `💰 <b>PREZZO ORO</b>\n\nXAU/USD: <b>${usd(p)}</b>\n🕐 ${when}${stale}`);
  });

  command(/^\/segnale\b/, async msg => {
    const chatId = msg.chat.id;
    const signal = generateSignal();
    if (!signal) return send(chatId, notReadyMessage());

    const premium = await isPremium(msg.from.id);
    let used = null;
    if (!premium) {
      used = await reserveFreeSignal(msg.from.id);
      if (used === null) {
        return send(chatId, `⚠️ Hai usato i ${FREE_SIGNALS_PER_DAY} segnali gratuiti di oggi.\n\n💎 Con Premium sono illimitati: /premium`);
      }
    }

    await db.query(
      'INSERT INTO signals_sent (signal_type, price, confidence) VALUES ($1, $2, $3)',
      [signal.type, signal.price, signal.agreement]
    );
    await send(chatId, formatSignal(signal, 'SEGNALE TRADING'));
    if (!premium) {
      await send(chatId, `ℹ️ Segnali rimanenti oggi: ${FREE_SIGNALS_PER_DAY - used}/${FREE_SIGNALS_PER_DAY}`);
    }
  });

  command(/^\/analisi\b/, async msg => {
    const s = generateSignal();
    if (!s) return send(msg.chat.id, notReadyMessage());
    await send(msg.chat.id, `
📊 <b>ANALISI TECNICA</b>

💰 Prezzo: ${usd(s.price)}

Trend: ${s.trend}
Momentum: ${s.momentum}

• RSI(14): ${s.rsi.toFixed(1)}
• MACD: ${s.macd.toFixed(2)}
• EMA 20: ${usd(s.ema20)}
• EMA 50: ${usd(s.ema50)}

Per entry, stop loss e take profit usa /segnale.

${DISCLAIMER}`);
  });

  command(/^\/premium\b/, async msg => {
    const contact = PREMIUM_CONTACT ? `💳 Per attivarlo contatta: ${esc(PREMIUM_CONTACT)}` : '💳 Le iscrizioni Premium non sono ancora aperte.';
    await send(msg.chat.id, `
💎 <b>PREMIUM</b>

✅ Segnali illimitati
✅ Alert automatici ogni 4 ore quando gli indicatori sono allineati

${contact}
🆔 Il tuo ID: <code>${msg.from.id}</code>

${DISCLAIMER}`);
  });

  command(/^\/aiuto\b/, async msg => {
    await send(msg.chat.id, `
ℹ️ <b>GUIDA</b>

<b>COMANDI:</b>
/start - Inizia
/prezzo - Prezzo oro
/segnale - Segnale trading
/analisi - Analisi tecnica
/premium - Info Premium
/mioid - Il tuo ID Telegram
/aiuto - Questa guida

<b>SEGNALI:</b>
🟢 BUY = trend, MACD e RSI favorevoli al rialzo
🔴 SELL = trend, MACD e RSI favorevoli al ribasso
🟡 HOLD = indicatori non allineati, nessuna operazione

${DISCLAIMER}`);
  });

  command(/^\/mioid\b/, async msg => {
    await send(msg.chat.id, `🆔 Il tuo ID Telegram: <code>${msg.from.id}</code>`);
  });

  // ─── COMANDI ADMIN ───
  const isAdmin = msg => ADMIN_ID !== null && msg.from.id === ADMIN_ID;

  command(/^\/attiva(?:\s+(\d+))?(?:\s+(\d+))?/, async (msg, m) => {
    if (!isAdmin(msg)) return;
    if (!m[1]) return send(msg.chat.id, 'Uso: /attiva &lt;user_id&gt; [giorni, predefinito 30]');
    const days = Number(m[2] || 30);
    const r = await db.query(
      `UPDATE users SET is_premium = TRUE,
         subscription_end = GREATEST(COALESCE(subscription_end, NOW()), NOW()) + make_interval(days => $2)
       WHERE user_id = $1 RETURNING subscription_end`,
      [m[1], days]
    );
    if (!r.rows[0]) return send(msg.chat.id, '❌ Utente non trovato: deve prima scrivere /start al bot.');
    const end = new Date(r.rows[0].subscription_end).toLocaleDateString('it-IT', { timeZone: TIMEZONE });
    await send(msg.chat.id, `✅ Premium attivo per ${m[1]} fino al ${end}`);
    bot.sendMessage(m[1], `💎 Il tuo abbonamento Premium è attivo fino al ${end}. Grazie!`).catch(() => {});
  });

  command(/^\/disattiva(?:\s+(\d+))?/, async (msg, m) => {
    if (!isAdmin(msg)) return;
    if (!m[1]) return send(msg.chat.id, 'Uso: /disattiva &lt;user_id&gt;');
    const r = await db.query(
      'UPDATE users SET is_premium = FALSE, subscription_end = NULL WHERE user_id = $1',
      [m[1]]
    );
    await send(msg.chat.id, r.rowCount ? `✅ Premium disattivato per ${m[1]}` : '❌ Utente non trovato.');
  });

  command(/^\/utenti\b/, async msg => {
    if (!isAdmin(msg)) return;
    const r = await db.query(
      `SELECT COUNT(*) AS totale,
              COUNT(*) FILTER (WHERE is_premium AND (subscription_end IS NULL OR subscription_end > NOW())) AS premium
       FROM users`
    );
    await send(msg.chat.id, `👥 Utenti: ${r.rows[0].totale}\n💎 Premium attivi: ${r.rows[0].premium}`);
  });

  bot.on('polling_error', err => console.error('Polling error:', err.code, err.message));
}

// ─── ATTIVITÀ PIANIFICATE ───
function registerSchedules() {
  // Reset segnali gratuiti a mezzanotte (ora italiana)
  cron.schedule('0 0 * * *', async () => {
    try {
      await db.query('UPDATE users SET signals_today = 0, last_signal_date = CURRENT_DATE');
      await db.query(
        `DELETE FROM price_history WHERE id NOT IN
           (SELECT id FROM price_history ORDER BY recorded_at DESC LIMIT $1)`,
        [HISTORY_SIZE]
      );
      console.log('🔄 Contatori resettati');
    } catch (err) {
      console.error('Errore reset giornaliero:', err);
    }
  }, { timezone: TIMEZONE });

  // Alert automatici Premium ogni 4 ore
  cron.schedule('0 */4 * * *', async () => {
    try {
      const signal = generateSignal();
      if (!signal || signal.type === 'HOLD' || signal.agreement < 75) return;

      const users = await db.query(
        `SELECT user_id FROM users
         WHERE is_premium = TRUE AND (subscription_end IS NULL OR subscription_end > NOW())`
      );
      if (!users.rows.length) return;

      const text = formatSignal(signal, 'ALERT AUTOMATICO');
      let sent = 0;
      for (const u of users.rows) {
        try {
          await send(u.user_id, text);
          sent++;
        } catch (err) {
          console.error(`Errore invio a ${u.user_id}:`, err.message);
        }
        await new Promise(r => setTimeout(r, 100));
      }
      console.log(`✅ Alert inviato a ${sent}/${users.rows.length} utenti Premium`);
    } catch (err) {
      console.error('Errore invio automatico:', err);
    }
  }, { timezone: TIMEZONE });
}

// ─── AVVIO ───
async function main() {
  await db.connect();
  console.log('✅ Database connesso');

  await db.query(`
    CREATE TABLE IF NOT EXISTS users (
      user_id BIGINT PRIMARY KEY,
      username TEXT,
      first_name TEXT,
      is_premium BOOLEAN DEFAULT FALSE,
      subscription_end TIMESTAMP,
      signals_today INTEGER DEFAULT 0,
      last_signal_date DATE DEFAULT CURRENT_DATE,
      created_at TIMESTAMP DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS signals_sent (
      id SERIAL PRIMARY KEY,
      signal_type TEXT,
      price DECIMAL,
      confidence DECIMAL,
      sent_at TIMESTAMP DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS price_history (
      id SERIAL PRIMARY KEY,
      price DECIMAL NOT NULL,
      recorded_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);
  console.log('✅ Tabelle pronte');

  await loadHistory();
  await fetchPrice();
  setInterval(fetchPrice, PRICE_INTERVAL_SEC * 1000);

  bot = new TelegramBot(BOT_TOKEN, { polling: true });
  registerCommands();
  registerSchedules();

  // Piccolo server HTTP per il controllo di salute di Fly.io
  http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, price: currentPrice(), samples: priceHistory.length }));
  }).listen(PORT, () => console.log(`🌐 Health check sulla porta ${PORT}`));

  const me = await bot.getMe();
  console.log(`✅ Bot avviato: @${me.username}`);
}

main().catch(err => {
  console.error('❌ Avvio fallito:', err);
  process.exit(1);
});
