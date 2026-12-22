// Vercel Serverless Function: /api/report
// Fetches REAL live stock price & fundamentals from Yahoo Finance (₹0)
// and asks Gemini 2.0 Flash ONLY to explain them simply in any language.
// Add GEMINI_API_KEY in Vercel Project Settings -> Environment Variables.

const serverCache = new Map();
const CACHE_TTL_MS = 15 * 60 * 1000; // 15 minutes

async function fetchYahooQuote(symbol) {
  const clean = symbol.trim().toUpperCase().replace(/[^A-Z0-9.\-]/g, "");
  const candidates = clean.includes(".") ? [clean] : [`${clean}.NS`, `${clean}.BO`, clean];

  for (const ticker of candidates) {
    try {
      const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(ticker)}?interval=1d&range=1y`;
      const res = await fetch(url, {
        headers: { "User-Agent": "Mozilla/5.0" }
      });
      if (!res.ok) continue;
      const json = await res.json();
      const meta = json?.chart?.result?.[0]?.meta;
      if (meta && meta.regularMarketPrice != null) {
        return {
          symbol: ticker,
          shortName: meta.shortName || meta.longName || clean,
          price: meta.regularMarketPrice,
          prevClose: meta.chartPreviousClose || meta.previousClose || null,
          currency: meta.currency || "INR",
          fiftyTwoWeekHigh: meta.fiftyTwoWeekHigh || null,
          fiftyTwoWeekLow: meta.fiftyTwoWeekLow || null,
          exchangeName: meta.exchangeName || "NSE"
        };
      }
    } catch {
      // Try next ticker suffix
    }
  }
  return null;
}

export default async function handler(req, res) {
  // CORS headers for flexibility
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  if (req.method === "OPTIONS") return res.status(200).end();

  const stock = String(req.query.stock || req.body?.stock || "").trim();
  const language = String(req.query.lang || req.body?.lang || "English").trim();

  if (!stock) {
    return res.status(400).json({ error: "Missing 'stock' parameter." });
  }

  const cacheKey = `${stock.toUpperCase()}::${language.toLowerCase()}`;
  const cached = serverCache.get(cacheKey);
  if (cached && Date.now() - cached.ts < CACHE_TTL_MS) {
    return res.status(200).json({ ...cached.data, cached: true });
  }

  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    return res.status(500).json({ error: "Server missing GEMINI_API_KEY environment variable." });
  }

  // 1. Fetch exact live price from Yahoo Finance (no AI guessing!)
  const quote = await fetchYahooQuote(stock);
  const priceSymbol = quote?.currency === "USD" ? "$" : "₹";
  const exactPrice = quote ? `${priceSymbol}${Number(quote.price).toFixed(2)}` : "Live price unavailable";
  const range52W =
    quote?.fiftyTwoWeekLow && quote?.fiftyTwoWeekHigh
      ? `${priceSymbol}${Number(quote.fiftyTwoWeekLow).toFixed(0)} – ${priceSymbol}${Number(quote.fiftyTwoWeekHigh).toFixed(0)}`
      : "N/A";

  // 2. Ask Gemini ONLY to write simple layman explanation using exact data
  const prompt = `You are SimpleStock, a friendly stock research assistant for everyday beginners.
Write a short, crystal-clear, jargon-free stock report for: "${quote?.shortName || stock}" (${quote?.symbol || stock.toUpperCase()}).

USE THESE EXACT LIVE MARKET FIGURES (do NOT invent a different share price):
- Current Live Price: ${exactPrice}
- 52-Week Range: ${range52W}
- Exchange: ${quote?.exchangeName || "NSE"}
- Date: ${new Date().toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric" })}

Write ALL text values strictly in the "${language}" language (use native script for Indian languages like Hindi, Gujarati, Marathi, Tamil, Telugu, Bengali).

Return ONLY raw JSON (no markdown fences) with these exact keys:
{
  "ticker": "${(quote?.symbol || stock).replace(/\.(NS|BO)$/i, "").toUpperCase()}",
  "name": "string",
  "date": "string",
  "price": "${exactPrice}",
  "freshEntry": { "action": "BUY or WAIT or AVOID", "hint": "short string", "tone": "green or amber or red" },
  "alreadyBought": { "action": "HOLD or ADD or EXIT", "hint": "short string", "tone": "green or amber or red" },
  "rating": 7.0,
  "summary": "2-3 simple sentences",
  "whatTheyDo": "1-2 simple sentences",
  "goodThing": "1-2 simple sentences",
  "risk": "1-2 simple sentences",
  "metrics": [
    { "label": "Live Price", "value": "${exactPrice}", "explanation": "Latest trading price on ${quote?.exchangeName || "NSE"}." },
    { "label": "52-Week Range", "value": "${range52W}", "explanation": "Lowest and highest price over the last year." },
    { "label": "Sector", "value": "string", "explanation": "1 short line" },
    { "label": "Risk Level", "value": "Low / Medium / High", "explanation": "1 short line" }
  ],
  "bullCase": "string",
  "bearCase": "string",
  "watchNext": "string"
}`;

  try {
    const geminiUrl = `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent?key=${encodeURIComponent(apiKey)}`;
    const aiRes = await fetch(geminiUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        contents: [{ parts: [{ text: prompt }] }],
        generationConfig: { responseMimeType: "application/json" }
      })
    });

    if (!aiRes.ok) {
      const errText = await aiRes.text();
      return res.status(aiRes.status).json({ error: "Gemini API error", detail: errText });
    }

    const aiJson = await aiRes.json();
    const rawText = aiJson?.candidates?.[0]?.content?.parts?.[0]?.text || "";
    const cleaned = rawText.replace(/```json|```/gi, "").trim();
    const report = JSON.parse(cleaned);

    // Guarantee exact Yahoo Finance price always wins
    if (quote) {
      report.price = exactPrice;
    }

    serverCache.set(cacheKey, { ts: Date.now(), data: report });
    return res.status(200).json(report);
  } catch (err) {
    return res.status(500).json({ error: err.message || "Failed to generate report." });
  }
}