/**
 * NexusTrade Pro v3.0 - Scalping Bot
 * Binance Spot | 15min Timeframe | Telegram Signals
 * المؤشرات: EMA + RSI + MACD + SuperTrend + ATR + BB + Volume + SMC
 */

const axios = require("axios");
const TelegramBot = require("node-telegram-bot-api");
const cron = require("node-cron");

// ─────────────────────────────────────────────
//  ⚙️  الإعدادات — عدّل هنا فقط
// ─────────────────────────────────────────────
const CONFIG = {
  TELEGRAM_TOKEN: process.env.TELEGRAM_TOKEN || "YOUR_BOT_TOKEN",
  CHAT_ID:        process.env.CHAT_ID        || "YOUR_CHAT_ID",

  INTERVAL:       "15m",          // تايم فريم
  SCAN_CRON:      "*/5 * * * *",  // فحص كل 5 دقائق
  TOP_SYMBOLS:    150,             // عدد العملات
  MIN_VOLUME_USD: 10_000_000,      // حجم تداول يومي أدنى $10M

  // شروط الفلترة
  RSI_MIN:        30,
  RSI_MAX:        70,
  VOLUME_SPIKE:   1.5,             // Volume أكبر من المتوسط بـ 1.5x
  ATR_MAX_PCT:    0.05,            // ATR أقل من 5% من السعر (ليس متقلب جداً)

  MIN_CONFIRMATIONS: 3,            // عدد المؤشرات المتوافقة

  // نسب TP/SL بناءً على ATR
  TP1_ATR: 1.0,
  TP2_ATR: 2.0,
  TP3_ATR: 3.0,
  SL_ATR:  0.8,

  COOLDOWN_MS: 30 * 60 * 1000,    // cooldown 30 دقيقة لكل عملة
};

// ─────────────────────────────────────────────
//  التهيئة
// ─────────────────────────────────────────────
const bot = new TelegramBot(CONFIG.TELEGRAM_TOKEN);
const cooldownMap = new Map(); // symbol → timestamp

// ─────────────────────────────────────────────
//  Telegram إرسال آمن
// ─────────────────────────────────────────────
async function safeSend(text) {
  if (!CONFIG.CHAT_ID || CONFIG.CHAT_ID === "YOUR_CHAT_ID") return;
  try {
    await bot.sendMessage(CONFIG.CHAT_ID, text, { parse_mode: "HTML" });
  } catch (e) {
    console.error("❌ Telegram error:", e.message);
  }
}

// ─────────────────────────────────────────────
//  جلب أفضل العملات من Binance
// ─────────────────────────────────────────────
async function getTopSymbols() {
  const { data } = await axios.get("https://api.binance.com/api/v3/ticker/24hr");
  return data
    .filter(t => t.symbol.endsWith("USDT") && !t.symbol.includes("DOWN") && !t.symbol.includes("UP"))
    .map(t => ({ symbol: t.symbol, volume: parseFloat(t.quoteVolume) }))
    .filter(t => t.volume >= CONFIG.MIN_VOLUME_USD)
    .sort((a, b) => b.volume - a.volume)
    .slice(0, CONFIG.TOP_SYMBOLS)
    .map(t => t.symbol);
}

// ─────────────────────────────────────────────
//  جلب بيانات الشموع
// ─────────────────────────────────────────────
async function getCandles(symbol, limit = 200) {
  const { data } = await axios.get("https://api.binance.com/api/v3/klines", {
    params: { symbol, interval: CONFIG.INTERVAL, limit },
  });
  return data.map(c => ({
    time:   c[0],
    open:   parseFloat(c[1]),
    high:   parseFloat(c[2]),
    low:    parseFloat(c[3]),
    close:  parseFloat(c[4]),
    volume: parseFloat(c[5]),
  }));
}

// ─────────────────────────────────────────────
//  حساب المؤشرات
// ─────────────────────────────────────────────

function calcEMA(closes, period) {
  const k = 2 / (period + 1);
  let ema = closes.slice(0, period).reduce((a, b) => a + b, 0) / period;
  for (let i = period; i < closes.length; i++) ema = closes[i] * k + ema * (1 - k);
  return ema;
}

function calcRSI(closes, period = 14) {
  let gains = 0, losses = 0;
  for (let i = closes.length - period; i < closes.length; i++) {
    const diff = closes[i] - closes[i - 1];
    if (diff > 0) gains += diff; else losses -= diff;
  }
  const rs = gains / (losses || 0.0001);
  return 100 - 100 / (1 + rs);
}

function calcMACD(closes) {
  const ema12 = calcEMA(closes, 12);
  const ema26 = calcEMA(closes, 26);
  const macdLine = ema12 - ema26;
  // signal = EMA9 of MACD (نقرب بآخر 9 قيم)
  const macdArr = [];
  for (let i = 26; i <= closes.length; i++) {
    const e12 = calcEMA(closes.slice(0, i), 12);
    const e26 = calcEMA(closes.slice(0, i), 26);
    macdArr.push(e12 - e26);
  }
  const signal = calcEMA(macdArr, 9);
  return { macd: macdLine, signal, hist: macdLine - signal };
}

function calcATR(candles, period = 14) {
  const trs = [];
  for (let i = 1; i < candles.length; i++) {
    trs.push(Math.max(
      candles[i].high - candles[i].low,
      Math.abs(candles[i].high - candles[i - 1].close),
      Math.abs(candles[i].low  - candles[i - 1].close)
    ));
  }
  return trs.slice(-period).reduce((a, b) => a + b, 0) / period;
}

function calcBB(closes, period = 20, mult = 2) {
  const slice = closes.slice(-period);
  const sma   = slice.reduce((a, b) => a + b, 0) / period;
  const std   = Math.sqrt(slice.map(v => (v - sma) ** 2).reduce((a, b) => a + b, 0) / period);
  return { upper: sma + mult * std, mid: sma, lower: sma - mult * std };
}

function calcSuperTrend(candles, period = 10, mult = 3) {
  const atr = calcATR(candles, period);
  const last = candles[candles.length - 1];
  const hl2  = (last.high + last.low) / 2;
  const upperBand = hl2 + mult * atr;
  const lowerBand = hl2 - mult * atr;
  // اتجاه مبسط: إذا السعر فوق lowerBand → bullish
  return last.close > lowerBand ? "UP" : "DOWN";
}

function calcVolumeAvg(candles, period = 20) {
  const vols = candles.slice(-period).map(c => c.volume);
  return vols.reduce((a, b) => a + b, 0) / period;
}

// ─────────────────────────────────────────────
//  SMC — BOS & FVG (مبسط لكن فعّال)
// ─────────────────────────────────────────────
function calcSMC(candles) {
  const len = candles.length;
  if (len < 10) return { bos: null, fvg: null };

  // BOS: كسر أعلى قمة أو أدنى قاع من آخر 10 شموع
  const recent = candles.slice(-11, -1);
  const lastC  = candles[len - 1];
  const highestHigh = Math.max(...recent.map(c => c.high));
  const lowestLow   = Math.min(...recent.map(c => c.low));

  let bos = null;
  if (lastC.close > highestHigh) bos = "BULLISH_BOS";
  if (lastC.close < lowestLow)   bos = "BEARISH_BOS";

  // FVG: فجوة بين شمعة i-2 high وشمعة i low (3 شموع)
  let fvg = null;
  const c1 = candles[len - 3];
  const c2 = candles[len - 2];
  const c3 = candles[len - 1];
  if (c3.low > c1.high) fvg = "BULLISH_FVG";
  if (c3.high < c1.low) fvg = "BEARISH_FVG";

  return { bos, fvg };
}

// ─────────────────────────────────────────────
//  تحليل رئيسي لعملة واحدة
// ─────────────────────────────────────────────
async function analyzeSymbol(symbol) {
  const candles = await getCandles(symbol, 200);
  if (candles.length < 50) return null;

  const closes = candles.map(c => c.close);
  const lastClose = closes[closes.length - 1];
  const lastVol   = candles[candles.length - 1].volume;

  // ── المؤشرات ──
  const ema9   = calcEMA(closes, 9);
  const ema21  = calcEMA(closes, 21);
  const ema200 = calcEMA(closes, 200);
  const rsi    = calcRSI(closes);
  const macd   = calcMACD(closes);
  const atr    = calcATR(candles);
  const bb     = calcBB(closes);
  const st     = calcSuperTrend(candles);
  const volAvg = calcVolumeAvg(candles);
  const smc    = calcSMC(candles);

  // ── فلاتر إلزامية ──
  if (rsi < CONFIG.RSI_MIN || rsi > CONFIG.RSI_MAX)           return null; // ذروة
  if (lastVol < volAvg * CONFIG.VOLUME_SPIKE)                  return null; // حجم ضعيف
  if (lastClose < ema200)                                      return null; // تحت EMA200
  if ((atr / lastClose) > CONFIG.ATR_MAX_PCT)                  return null; // متقلب جداً

  // ── نقاط التأكيد BUY ──
  let buyScore = 0;
  const buyReasons = [];

  if (ema9 > ema21)                       { buyScore++; buyReasons.push("EMA9 > EMA21 ✅"); }
  if (rsi > 50 && rsi < 65)               { buyScore++; buyReasons.push(`RSI ${rsi.toFixed(1)} قوي ✅`); }
  if (macd.hist > 0)                      { buyScore++; buyReasons.push("MACD إيجابي ✅"); }
  if (st === "UP")                        { buyScore++; buyReasons.push("SuperTrend صاعد ✅"); }
  if (lastClose > bb.mid)                 { buyScore++; buyReasons.push("فوق BB وسط ✅"); }
  if (smc.bos === "BULLISH_BOS")          { buyScore++; buyReasons.push("BOS صاعد 🔥"); }
  if (smc.fvg === "BULLISH_FVG")          { buyScore++; buyReasons.push("FVG صاعدة 🔥"); }

  // ── نقاط التأكيد SELL ──
  let sellScore = 0;
  const sellReasons = [];

  if (ema9 < ema21)                       { sellScore++; sellReasons.push("EMA9 < EMA21 ✅"); }
  if (rsi < 50 && rsi > 35)              { sellScore++; sellReasons.push(`RSI ${rsi.toFixed(1)} ضعيف ✅`); }
  if (macd.hist < 0)                      { sellScore++; sellReasons.push("MACD سلبي ✅"); }
  if (st === "DOWN")                      { sellScore++; sellReasons.push("SuperTrend هابط ✅"); }
  if (lastClose < bb.mid)                 { sellScore++; sellReasons.push("تحت BB وسط ✅"); }
  if (smc.bos === "BEARISH_BOS")          { sellScore++; sellReasons.push("BOS هابط 🔥"); }
  if (smc.fvg === "BEARISH_FVG")          { sellScore++; sellReasons.push("FVG هابطة 🔥"); }

  if (buyScore  < CONFIG.MIN_CONFIRMATIONS &&
      sellScore < CONFIG.MIN_CONFIRMATIONS) return null;

  const direction = buyScore >= sellScore ? "BUY" : "SELL";
  const score     = direction === "BUY" ? buyScore : sellScore;
  const reasons   = direction === "BUY" ? buyReasons : sellReasons;

  // ── حساب TP/SL ──
  const tp1 = direction === "BUY" ? lastClose + CONFIG.TP1_ATR * atr : lastClose - CONFIG.TP1_ATR * atr;
  const tp2 = direction === "BUY" ? lastClose + CONFIG.TP2_ATR * atr : lastClose - CONFIG.TP2_ATR * atr;
  const tp3 = direction === "BUY" ? lastClose + CONFIG.TP3_ATR * atr : lastClose - CONFIG.TP3_ATR * atr;
  const sl  = direction === "BUY" ? lastClose - CONFIG.SL_ATR  * atr : lastClose + CONFIG.SL_ATR  * atr;

  const rr  = (Math.abs(tp2 - lastClose) / Math.abs(sl - lastClose)).toFixed(2);

  return { symbol, direction, score, reasons, lastClose, tp1, tp2, tp3, sl, rr, rsi, atr, smc };
}

// ─────────────────────────────────────────────
//  بناء رسالة Telegram
// ─────────────────────────────────────────────
function buildMessage(s) {
  const emoji = s.direction === "BUY" ? "🟢" : "🔴";
  const arrow = s.direction === "BUY" ? "📈" : "📉";
  const stars = "⭐".repeat(Math.min(s.score, 7));
  const dec   = s.lastClose < 1 ? 6 : s.lastClose < 100 ? 4 : 2;
  const fmt   = v => v.toFixed(dec);

  return `
${emoji} <b>${s.direction} — ${s.symbol}</b> ${arrow}
━━━━━━━━━━━━━━━━━━
💰 <b>الدخول:</b> ${fmt(s.lastClose)}
🎯 <b>TP1:</b> ${fmt(s.tp1)}
🎯 <b>TP2:</b> ${fmt(s.tp2)}
🎯 <b>TP3:</b> ${fmt(s.tp3)}
🛑 <b>SL:</b>  ${fmt(s.sl)}
⚖️ <b>R:R</b>  1:${s.rr}
━━━━━━━━━━━━━━━━━━
📊 <b>التأكيدات (${s.score}/7):</b> ${stars}
${s.reasons.join("\n")}
━━━━━━━━━━━━━━━━━━
📐 RSI: ${s.rsi.toFixed(1)} | ATR: ${s.atr.toFixed(4)}
${s.smc.bos ? "🧠 SMC: " + s.smc.bos : ""}${s.smc.fvg ? " | " + s.smc.fvg : ""}
⏰ 15M | Binance Spot
#NexusTrade #${s.symbol.replace("USDT", "")}
`.trim();
}

// ─────────────────────────────────────────────
//  الماسح الرئيسي
// ─────────────────────────────────────────────
async function runScanner() {
  console.log(`\n🔍 [${new Date().toLocaleTimeString()}] بدء الفحص...`);
  let symbols;
  try {
    symbols = await getTopSymbols();
    console.log(`✅ ${symbols.length} عملة تم تحميلها`);
  } catch (e) {
    console.error("❌ فشل جلب العملات:", e.message);
    return;
  }

  let signalCount = 0;

  // فحص دفعات بدل كل عملة منفردة (لتجنب rate limit)
  const BATCH = 10;
  for (let i = 0; i < symbols.length; i += BATCH) {
    const batch = symbols.slice(i, i + BATCH);
    const results = await Promise.allSettled(batch.map(analyzeSymbol));

    for (const res of results) {
      if (res.status !== "fulfilled" || !res.value) continue;
      const signal = res.value;

      // cooldown check
      const lastSent = cooldownMap.get(signal.symbol) || 0;
      if (Date.now() - lastSent < CONFIG.COOLDOWN_MS) continue;

      cooldownMap.set(signal.symbol, Date.now());
      const msg = buildMessage(signal);
      await safeSend(msg);
      console.log(`📤 إشارة: ${signal.direction} ${signal.symbol} (${signal.score} تأكيدات)`);
      signalCount++;

      // توقف قصير بين الرسائل
      await sleep(500);
    }

    // توقف بين الدفعات لتجنب rate limit
    await sleep(1200);
  }

  console.log(`✅ انتهى الفحص — ${signalCount} إشارة تم إرسالها`);
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

// ─────────────────────────────────────────────
//  تشغيل البوت
// ─────────────────────────────────────────────
async function start() {
  console.log("🚀 NexusTrade Pro v3.0 — Scalping 15M");
  console.log("━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━");
  console.log(`📊 عدد العملات: ${CONFIG.TOP_SYMBOLS}`);
  console.log(`⏱  الفحص: كل 5 دقائق`);
  console.log(`✅ الحد الأدنى للتأكيدات: ${CONFIG.MIN_CONFIRMATIONS}`);
  console.log("━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━");

  await safeSend("🚀 <b>NexusTrade Pro v3.0</b> يعمل الآن!\n📊 يفحص 150 عملة كل 5 دقائق على 15M\n⚡ سكالبينج احترافي جاهز!");

  // أول فحص فوري
  await runScanner();

  // جدولة الفحص
  cron.schedule(CONFIG.SCAN_CRON, runScanner);
}

start().catch(console.error);
