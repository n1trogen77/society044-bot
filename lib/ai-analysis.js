'use strict';
const https = require('https');
const { query, getOne, getAll } = require('./db');

const API_KEY = () => process.env.ANTHROPIC_API_KEY;
const MODEL = () => process.env.AI_MODEL || 'claude-haiku-4-5-20251001';
const MAX_TOKENS = 1500;

// Do not silently lengthen a prediction to a horizon the model did not assess.
function checkedExpiry(a) {
  if (a?.expiry == null) return a;
  const m = String(a.expiry).trim().match(/^(\d+)(?:\s*[-–—]\s*(\d+))?\s*(с|сек(?:унд[аы]?)?|s|sec|мин(?:ут[аы]?)?|м|min|m|ч|час(?:а|ов)?|h)\.?$/iu);
  if (m) {
    const unit = /^[сs]/iu.test(m[3]) ? 1 : /^[мm]/iu.test(m[3]) ? 60 : 3600;
    if (+m[1]*unit >= 30 && (!m[2] || +m[2] >= +m[1])) return a;
  }
  return {pair:a.pair,timeframe:a.timeframe,direction:'NEUTRAL',confidence:0,
    indicators:{},reasoning:'Не удалось подтвердить экспирацию от 30 секунд. Сигнал не выдан.'};
}

const SYSTEM_PROMPT = `Ты — профессиональный аналитик бинарных опционов Society 044.
Тебе присылают скриншот графика. Твоя задача — дать чёткую рекомендацию для сделки на бинарных опционах (CALL/PUT).

Верни JSON (без markdown-обёрток) строго по схеме:
{
  "pair": "EUR/USD",
  "timeframe": "M5",
  "direction": "CALL" | "PUT" | "NEUTRAL",
  "confidence": 0-100,
  "expiry": "5 мин",
  "optimal_entry": "на откате к 1.0855 / сейчас по рынку",
  "indicators": {
    "trend": "восходящий / нисходящий / боковик",
    "support": ["1.0830", "1.0800"],
    "resistance": ["1.0900", "1.0950"],
    "patterns": ["двойное дно", "бычий флаг"],
    "ema": "EMA 9 > EMA 21 — бычий",
    "rsi": "RSI(14) = 58 — нейтральная зона",
    "volume": "объём растёт на импульсе",
    "additional": "любые другие наблюдения"
  },
  "reasoning": "Почему CALL/PUT, ключевые уровни, риски, оптимальная экспирация. 2-4 предложения."
}

Правила:
- Минимальная экспирация — 30 секунд. В expiry укажи целое число секунд или минут с единицей, например "30 сек" или "2 мин".
- Это БИНАРНЫЕ ОПЦИОНЫ. Нет стоп-лоссов и тейк-профитов. Есть только направление (CALL вверх / PUT вниз) и время экспирации.
- expiry: рекомендуемое время экспирации исходя из таймфрейма (M1 → 1-2 мин, M5 → 3-5 мин, M15 → 10-15 мин, H1 → 30-60 мин).
- optimal_entry: момент входа — сейчас по рынку, на откате к уровню, после пробоя и т.д.
- Определи пару и таймфрейм по графику если возможно. Если нет — напиши "неизвестно".
- confidence: 0-50 = не входить, 50-70 = слабый, 70-85 = хороший, 85+ = сильный сигнал.
- Если график нечитаемый или это не торговый график — верни direction "NEUTRAL", confidence 0, reasoning объясни почему.
- Всё на русском.
- ТОЛЬКО JSON, никакого другого текста.`;

/**
 * Call Claude API with chart image, return structured analysis
 * @param {string} base64Image — base64-encoded image data (without data:... prefix)
 * @param {string} mediaType — image/png, image/jpeg, image/webp, image/gif
 * @param {string} [userPrompt] — optional extra context from user
 * @returns {Promise<{ok:boolean, analysis?:object, error?:string, raw?:string}>}
 */
async function analyzeChart(base64Image, mediaType = 'image/png', userPrompt) {
  const apiKey = API_KEY();
  if (!apiKey) {
    return { ok: false, error: 'ANTHROPIC_API_KEY not configured' };
  }

  // Validate media type
  const allowed = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'];
  if (!allowed.includes(mediaType)) {
    return { ok: false, error: `Unsupported media type: ${mediaType}. Use: ${allowed.join(', ')}` };
  }

  // Validate image size (max ~10MB base64 ≈ 7.5MB raw)
  if (base64Image.length > 10 * 1024 * 1024) {
    return { ok: false, error: 'Image too large (max 10MB)' };
  }

  const content = [
    {
      type: 'image',
      source: {
        type: 'base64',
        media_type: mediaType,
        data: base64Image,
      },
    },
    {
      type: 'text',
      text: userPrompt
        ? `Проанализируй этот график. Дополнительный контекст от трейдера: ${userPrompt}`
        : 'Проанализируй этот график.',
    },
  ];

  const body = JSON.stringify({
    model: MODEL(),
    max_tokens: MAX_TOKENS,
    system: SYSTEM_PROMPT,
    messages: [{ role: 'user', content }],
  });

  try {
    const raw = await callAPI(body);
    const parsed = JSON.parse(raw);

    if (parsed.error) {
      return { ok: false, error: parsed.error.message || 'API error', raw };
    }

    const text = parsed.content?.[0]?.text || '';
    const model = parsed.model || MODEL();
    const tokensUsed = (parsed.usage?.input_tokens || 0) + (parsed.usage?.output_tokens || 0);

    // Parse analysis JSON from response
    let analysis;
    try {
      // Try direct parse
      analysis = JSON.parse(text);
    } catch {
      // Try extracting JSON from markdown code block
      const match = text.match(/```(?:json)?\s*\n?([\s\S]*?)\n?```/);
      if (match) {
        analysis = JSON.parse(match[1]);
      } else {
        return { ok: false, error: 'Failed to parse AI response', raw: text };
      }
    }

    return {
      ok: true,
      analysis: checkedExpiry(analysis),
      model,
      tokensUsed,
    };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

/**
 * Analyze chart and save result to DB
 */
async function analyzeAndSave(userId, base64Image, mediaType, userPrompt) {
  const result = await analyzeChart(base64Image, mediaType, userPrompt);

  if (!result.ok) return result;

  const a = result.analysis;
  try {
    const row = await getOne(
      `INSERT INTO analyses
        (user_id, image_size, media_type, pair, timeframe, direction,
         confidence, entry_zone, stop_loss, take_profit, indicators,
         reasoning, model, tokens_used)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
       RETURNING id, created_at`,
      [
        userId,
        base64Image.length,
        mediaType,
        a.pair || null,
        a.timeframe || null,
        a.direction || null,
        a.confidence ?? null,
        a.entry_zone || null,
        a.stop_loss || null,
        a.take_profit || null,
        JSON.stringify(a.indicators || {}),
        a.reasoning || null,
        result.model,
        result.tokensUsed,
      ]
    );
    return { ok: true, analysis: a, id: row.id, created_at: row.created_at };
  } catch (err) {
    // DB save failed but analysis is still valid
    console.error('[AI Analysis] DB save error:', err.message);
    return { ok: true, analysis: a, dbError: err.message };
  }
}

/**
 * Get user's analysis history
 */
async function getHistory(userId, limit = 20) {
  return getAll(
    `SELECT id, pair, timeframe, direction, confidence, entry_zone,
            stop_loss, take_profit, indicators, reasoning, model, created_at
     FROM analyses WHERE user_id = $1
     ORDER BY created_at DESC LIMIT $2`,
    [userId, Math.min(limit, 100)]
  );
}

// ── Raw HTTPS call to Anthropic API ──────────────────────
function callAPI(body) {
  return new Promise((resolve, reject) => {
    const opts = {
      hostname: 'api.anthropic.com',
      port: 443,
      path: '/v1/messages',
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': API_KEY(),
        'anthropic-version': '2023-06-01',
        'Content-Length': Buffer.byteLength(body),
      },
    };

    const req = https.request(opts, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const data = Buffer.concat(chunks).toString();
        if (res.statusCode >= 400) {
          reject(new Error(`API ${res.statusCode}: ${data.substring(0, 300)}`));
        } else {
          resolve(data);
        }
      });
    });

    req.on('error', reject);
    req.setTimeout(60000, () => { req.destroy(new Error('API timeout (60s)')); });
    req.write(body);
    req.end();
  });
}

const TEXT_SYSTEM_PROMPT = `Ты — профессиональный аналитик бинарных опционов Society 044.
Трейдер задаёт вопрос по трейдингу. Ответь кратко, конкретно, по делу. Только трейдинг.

Если вопрос подразумевает конкретный сигнал или анализ — верни JSON (без markdown-обёрток) по той же схеме:
{
  "pair": "EUR/USD",
  "timeframe": "M5",
  "direction": "CALL" | "PUT" | "NEUTRAL",
  "confidence": 0-100,
  "expiry": "5 мин",
  "optimal_entry": "описание",
  "indicators": { "trend": "...", "ema": "...", "rsi": "...", "patterns": [], "support": [], "resistance": [], "volume": "..." },
  "reasoning": "2-4 предложения"
}

Если вопрос общий (стратегии, индикаторы, обучение) — верни JSON:
{
  "type": "text",
  "text": "Твой ответ. Используй HTML-разметку (<b>, <br>, <ul>, <li>) для форматирования. Максимум 3-4 абзаца."
}

Правила:
- Минимальная экспирация — 30 секунд. В expiry укажи целое число секунд или минут с единицей, например "30 сек" или "2 мин".
- Это БИНАРНЫЕ ОПЦИОНЫ. Нет стоп-лоссов / тейк-профитов. Есть направление (CALL/PUT) и экспирация.
- Всё на русском. ТОЛЬКО JSON.
- Если уверенность < 80% — direction: "NEUTRAL", в reasoning объясни что сигнал слабый, жди формирования.`;

/**
 * Answer a text-only trading question (no image)
 */
async function answerTradingQuestion(userPrompt) {
  const apiKey = API_KEY();
  if (!apiKey) return { ok: false, error: 'ANTHROPIC_API_KEY not configured' };

  const body = JSON.stringify({
    model: MODEL(),
    max_tokens: MAX_TOKENS,
    system: TEXT_SYSTEM_PROMPT,
    messages: [{ role: 'user', content: userPrompt }],
  });

  try {
    const raw = await callAPI(body);
    const parsed = JSON.parse(raw);
    if (parsed.error) return { ok: false, error: parsed.error.message || 'API error' };

    const responseText = parsed.content?.[0]?.text || '';
    let result;
    try {
      result = JSON.parse(responseText);
    } catch {
      const match = responseText.match(/```(?:json)?\s*\n?([\s\S]*?)\n?```/);
      if (match) result = JSON.parse(match[1]);
      else return { ok: true, text: responseText };
    }

    if (result.type === 'text') {
      return { ok: true, text: result.text };
    }
    return { ok: true, analysis: checkedExpiry(result) };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

module.exports = { analyzeChart, analyzeAndSave, answerTradingQuestion, getHistory };
