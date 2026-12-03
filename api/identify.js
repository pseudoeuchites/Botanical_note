/**
 * 식물 판정 API 프록시 (Vercel 서버리스 함수, 외부 의존성 없음)
 *
 * 1순위: Google Gemini `generateContent` (브라우저가 보낸 model/payload를 그대로 중계)
 * 2순위: Gemini가 한도 초과(429)·과부하(5xx)·응답 지연일 때 OpenRouter 무료 비전 모델로 자동 전환
 *        (환경변수 OPENROUTER_API_KEY 가 설정되어 있을 때만 동작)
 *
 * 브라우저(index.html)는 Gemini 응답 형식만 읽는다.
 *   data.candidates[0].content.parts[0].text  →  JSON 문자열
 * 따라서 OpenRouter 응답도 같은 모양으로 감싸서 돌려준다.
 *
 * 환경변수
 *   GEMINI_API_KEY      (필수) Google AI Studio 키
 *   OPENROUTER_API_KEY  (선택) 없으면 기존처럼 Gemini 오류를 그대로 반환한다.
 *   OPENROUTER_MODELS   (선택) 쉼표로 구분한 대체 모델 목록. 지정하면 아래 기본 목록 대신 사용.
 */

const GEMINI_ENDPOINT = 'https://generativelanguage.googleapis.com/v1beta/models';
const OPENROUTER_ENDPOINT = 'https://openrouter.ai/api/v1/chat/completions';

// Gemini 한 번 시도에 주는 시간
const GEMINI_TIMEOUT_MS = 6000;
// OpenRouter 모델 한 번 시도에 주는 최대 시간
const OPENROUTER_TIMEOUT_MS = 10000;
// 브라우저는 모델당 40초까지 기다린다(5G 업로드 시간 포함). 서버는 그보다 먼저 끝내되,
// Gemini 6초 + OpenRouter 대체 모델 최대 16초 = 22초로 묶어 응답을 빨리 돌려준다.
const TOTAL_BUDGET_MS = 22000;

/**
 * Gemini가 막혔을 때 순서대로 시도할 OpenRouter 무료 비전 모델.
 * 2026-12-03 https://openrouter.ai/api/v1/models 기준으로
 * input_modalities 에 image 가 포함되고 prompt/completion 가 0인 모델만 골랐다.
 *   google/gemma-4-31b-it:free                  이미지+텍스트, 262K 문맥, response_format 지원
 *   nvidia/nemotron-3.5-super-vl:free           전용 비전(VL) 모델, 1M 문맥, structured_outputs 지원
 *   openrouter/free                             무료 모델 라우터 (이미지 입력을 지원하는 모델로 넘겨 줌) – 마지막 안전판
 */
const FALLBACK_MODELS = [
  'google/gemma-4-31b-it:free',
  'nvidia/nemotron-3.5-super-vl:free',
  'openrouter/free'
];

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    return res.status(500).json({ error: 'Vercel 환경변수에 GEMINI_API_KEY가 설정되지 않았습니다.' });
  }

  let body;
  try {
    body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
  } catch {
    return res.status(400).json({ error: '요청 본문(JSON)을 해석하지 못했습니다.' });
  }

  const model = body.model || 'gemini-3.8-flash';
  const payload = body.payload;
  const deadline = Date.now() + TOTAL_BUDGET_MS;

  const gemini = await callGemini({
    model,
    payload,
    apiKey,
    timeoutMs: Math.min(GEMINI_TIMEOUT_MS, remaining(deadline))
  });

  if (gemini.ok) {
    return res.status(200).json(gemini.data);
  }

  // 형식 오류(400)나 키 오류(401/403)는 다른 제공자로 넘겨도 해결되지 않으므로 원래 오류를 그대로 돌려준다.
  // (모델 이름이 사라진 404도 브라우저가 다음 Gemini 모델로 재시도하므로 그대로 둔다.)
  if (!gemini.retryable) {
    return sendUpstreamError(res, gemini);
  }

  const openRouterKey = process.env.OPENROUTER_API_KEY;
  if (!openRouterKey) {
    return sendUpstreamError(res, gemini);
  }

  const fallback = await callOpenRouter({ payload, apiKey: openRouterKey, deadline });
  if (!fallback.ok) {
    console.warn(`[identify] Gemini ${gemini.status} → OpenRouter 대체 실패: ${fallback.reason}`);
    return sendUpstreamError(res, gemini);
  }

  console.warn(`[identify] Gemini ${gemini.status} → OpenRouter(${fallback.model}) 로 대체 응답`);
  return res.status(200).json(toGeminiResponse(fallback.text, fallback.model, gemini.status));
}

/* ------------------------------------------------------------------ */
/* Gemini                                                              */
/* ------------------------------------------------------------------ */

async function callGemini({ model, payload, apiKey, timeoutMs }) {
  const url = `${GEMINI_ENDPOINT}/${encodeURIComponent(model)}:generateContent?key=${apiKey}`;
  const requestBody = typeof payload === 'string' ? payload : JSON.stringify(payload ?? {});

  let response;
  try {
    response = await fetchWithTimeout(
      url,
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: requestBody },
      timeoutMs
    );
  } catch (error) {
    const timedOut = error && error.name === 'AbortError';
    return {
      ok: false,
      retryable: true,
      status: timedOut ? 504 : 502,
      data: null,
      raw: null,
      message: timedOut
        ? `Gemini 응답 시간 초과 (${Math.round(timeoutMs / 100) / 10}초 · ${model})`
        : `Gemini 연결 오류 (${model}): ${error && error.message ? error.message : '알 수 없음'}`
    };
  }

  let raw = '';
  try {
    raw = await response.text();
  } catch {
    raw = '';
  }

  if (response.ok) {
    return { ok: true, data: safeJson(raw) ?? {}, raw };
  }

  return {
    ok: false,
    retryable: isRetryableStatus(response.status),
    status: response.status,
    data: safeJson(raw),
    raw,
    message: `Gemini 오류 (${response.status} · ${model})`
  };
}

/**
 * 다른 제공자로 다시 시도해 볼 만한 상태인가?
 * 429(한도 초과), 408(요청 시간 초과), 5xx(서버 과부하/장애), 그리고 네트워크·타임아웃.
 */
function isRetryableStatus(status) {
  return status === 429 || status === 408 || status >= 500;
}

/** Gemini 원래 오류를 가능한 한 그대로 돌려준다. */
function sendUpstreamError(res, failure) {
  if (failure.data !== null && failure.data !== undefined) {
    return res.status(failure.status).json(failure.data);
  }
  if (failure.raw) {
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    return res.status(failure.status).send(failure.raw);
  }
  return res.status(failure.status).json({ error: failure.message || '식물 판정 서버에 연결할 수 없습니다.' });
}

/* ------------------------------------------------------------------ */
/* OpenRouter                                                          */
/* ------------------------------------------------------------------ */

async function callOpenRouter({ payload, apiKey, deadline }) {
  let built;
  try {
    built = buildOpenRouterRequest(payload);
  } catch (error) {
    return { ok: false, reason: `요청 변환 실패: ${error.message}` };
  }

  const reasons = [];
  for (const model of resolveFallbackModels()) {
    const left = remaining(deadline);
    if (left < 1500) {
      reasons.push(`${model}: 시간 부족`);
      break;
    }

    const attempt = await tryOpenRouterModel({
      model,
      built,
      apiKey,
      deadline,
      timeoutMs: Math.min(OPENROUTER_TIMEOUT_MS, left)
    });

    if (attempt.ok) {
      return { ok: true, model, text: attempt.text };
    }

    reasons.push(`${model}: ${attempt.reason}`);
    // 시간이 다 되었으면 다음 모델을 시도하지 않는다.
    if (remaining(deadline) < 1500) break;
  }

  return { ok: false, reason: reasons.join(' | ') };
}

async function tryOpenRouterModel({ model, built, apiKey, deadline, timeoutMs }) {
  let result = await postOpenRouter({ model, built, apiKey, timeoutMs });
  if (result.ok) return result;

  // response_format(json_object)을 지원하지 않는 무료 모델이 간혹 400을 낸다. 그때만 한 번 빼고 재시도.
  const left = remaining(deadline);
  if (
    result.status === 400 &&
    built.requestBody.response_format &&
    /response_format|json/i.test(result.reason) &&
    left > 1500
  ) {
    const withoutJson = { ...built, requestBody: { ...built.requestBody, response_format: undefined } };
    result = await postOpenRouter({ model, built: withoutJson, apiKey, timeoutMs });
  }
  return result;
}

async function postOpenRouter({ model, built, apiKey, timeoutMs }) {
  const requestBody = { ...built.requestBody, model };

  let response;
  try {
    response = await fetchWithTimeout(
      OPENROUTER_ENDPOINT,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
          'X-Title': 'Botanical Note'
        },
        body: JSON.stringify(requestBody)
      },
      timeoutMs
    );
  } catch (error) {
    const timedOut = error && error.name === 'AbortError';
    return { ok: false, status: timedOut ? 504 : 502, reason: timedOut ? 'timeout' : (error && error.message) || 'network error' };
  }

  let raw = '';
  try {
    raw = await response.text();
  } catch {
    raw = '';
  }

  if (!response.ok) {
    return { ok: false, status: response.status, reason: `HTTP ${response.status} ${truncate(raw)}` };
  }

  const data = safeJson(raw);
  const text = extractText(data);
  if (!text) {
    return { ok: false, status: response.status, reason: '빈 응답' };
  }

  const jsonText = toPlantJson(text);
  if (!jsonText) {
    return { ok: false, status: response.status, reason: `JSON 아님: ${truncate(text)}` };
  }

  return { ok: true, status: response.status, text: jsonText };
}

/**
 * Gemini 요청(payload)을 OpenAI 호환 chat/completions 요청으로 바꾼다.
 * payload 는 JSON 문자열일 수도, 이미 파싱된 객체일 수도 있다.
 */
function buildOpenRouterRequest(payloadInput) {
  let payload = payloadInput;
  if (typeof payload === 'string') {
    try {
      payload = JSON.parse(payload);
    } catch {
      throw new Error('payload 문자열을 JSON으로 해석하지 못했습니다.');
    }
  }
  if (!payload || typeof payload !== 'object') payload = {};

  const messages = [];

  const systemText = partsToText(payload.systemInstruction || payload.system_instruction);
  if (systemText) {
    messages.push({ role: 'system', content: systemText });
  }

  for (const content of Array.isArray(payload.contents) ? payload.contents : []) {
    if (!content || typeof content !== 'object') continue;
    const role = content.role === 'model' ? 'assistant' : 'user';
    const parts = toOpenRouterParts(content.parts);
    if (!parts.length) continue;

    const last = messages[messages.length - 1];
    if (last && last.role === role && Array.isArray(last.content)) {
      last.content.push(...parts);
    } else {
      messages.push({ role, content: parts });
    }
  }

  // 이미지 없이 텍스트만 보내는 호출도 지원한다.
  if (!messages.length) {
    messages.push({ role: 'user', content: [{ type: 'text', text: '사진 속 식물을 판별해 주세요.' }] });
  }

  const gen = payload.generationConfig || payload.generation_config || {};
  const requestBody = {
    messages,
    max_tokens: clampNumber(gen.maxOutputTokens, 2048, 256, 4096)
  };

  if (typeof gen.temperature === 'number') requestBody.temperature = gen.temperature;
  if (typeof gen.topP === 'number') requestBody.top_p = gen.topP;
  if (Array.isArray(gen.stopSequences) && gen.stopSequences.length) requestBody.stop = gen.stopSequences;

  const wantsJson =
    String(gen.responseMimeType || gen.response_mime_type || '').toLowerCase().includes('json') ||
    Boolean(gen.responseSchema || gen.response_schema);
  if (wantsJson) requestBody.response_format = { type: 'json_object' };

  return { requestBody, wantsJson };
}

/** Gemini parts 배열을 OpenAI content parts 로 바꾼다. (inline_data / inlineData 둘 다 지원) */
function toOpenRouterParts(parts) {
  const out = [];
  if (!Array.isArray(parts)) return out;

  for (const part of parts) {
    if (!part || typeof part !== 'object') continue;

    if (typeof part.text === 'string' && part.text.trim()) {
      out.push({ type: 'text', text: part.text });
    }

    const inline = part.inline_data || part.inlineData;
    if (inline && typeof inline.data === 'string' && inline.data) {
      const mime = inline.mime_type || inline.mimeType || 'image/jpeg';
      out.push({ type: 'image_url', image_url: { url: `data:${mime};base64,${inline.data}` } });
    }

    // Gemini File API 로 올린 사진(fileData)은 https URL 이면 그대로 넘길 수 있다.
    const file = part.file_data || part.fileData;
    const fileUri = file && (file.file_uri || file.fileUri);
    if (!inline && typeof fileUri === 'string' && /^https?:\/\//.test(fileUri)) {
      out.push({ type: 'image_url', image_url: { url: fileUri } });
    }
  }

  return out;
}

function partsToText(instruction) {
  if (!instruction) return '';
  const parts = Array.isArray(instruction.parts) ? instruction.parts : [];
  return parts
    .map((part) => (part && typeof part.text === 'string' ? part.text : ''))
    .filter(Boolean)
    .join('\n')
    .trim();
}

function extractText(data) {
  const content = data && data.choices && data.choices[0] && data.choices[0].message
    ? data.choices[0].message.content
    : null;

  if (typeof content === 'string') return content.trim();
  if (Array.isArray(content)) {
    return content
      .map((part) => (typeof part === 'string' ? part : (part && typeof part.text === 'string' ? part.text : '')))
      .join('')
      .trim();
  }
  return '';
}

/** 모델이 준 글에서 JSON 객체만 뽑아 유효한 JSON 문자열로 돌려준다. 실패하면 null. */
function toPlantJson(text) {
  const cleaned = String(text)
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/```\s*$/i, '')
    .trim();

  const direct = parseJsonValue(cleaned);
  if (direct) return JSON.stringify(direct);

  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  if (start !== -1 && end > start) {
    const sliced = parseJsonValue(cleaned.slice(start, end + 1));
    if (sliced) return JSON.stringify(sliced);
  }
  return null;
}

function parseJsonValue(text) {
  try {
    const parsed = JSON.parse(text);
    if (Array.isArray(parsed)) {
      // [{ name_ko: ... }] 형태로 감싸 보내는 모델 대응
      const first = parsed.find((item) => item && typeof item === 'object' && !Array.isArray(item));
      return first || null;
    }
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

/** OpenRouter 결과를 브라우저가 읽는 Gemini 응답 모양으로 감싼다. */
function toGeminiResponse(text, openRouterModel, geminiStatus) {
  return {
    candidates: [
      {
        content: { role: 'model', parts: [{ text }] },
        finishReason: 'STOP',
        index: 0
      }
    ],
    engine: `openrouter:${openRouterModel}`,
    geminiStatus
  };
}

function resolveFallbackModels() {
  const custom = String(process.env.OPENROUTER_MODELS || '')
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean);
  return custom.length ? custom : FALLBACK_MODELS;
}

/* ------------------------------------------------------------------ */
/* 공용 도우미                                                          */
/* ------------------------------------------------------------------ */

async function fetchWithTimeout(url, options, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(500, timeoutMs));
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

function remaining(deadline) {
  return Math.max(0, deadline - Date.now());
}

function safeJson(raw) {
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function truncate(value, length = 120) {
  const text = String(value || '').replace(/\s+/g, ' ').trim();
  return text.length > length ? `${text.slice(0, length)}…` : text;
}

function clampNumber(value, fallback, min, max) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(Math.max(Math.round(number), min), max);
}
