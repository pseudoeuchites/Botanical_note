/**
 * api/identify.js 단위 테스트 (외부 네트워크 없이 fetch 를 흉내 낸다)
 *
 * 실행: npm test  (또는 node --test test/identify.test.js)
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import handler from '../api/identify.js';

const GEMINI_OK_BODY = {
  candidates: [{ content: { parts: [{ text: '{"name_ko":"몬스테라"}' }] }, finishReason: 'STOP' }]
};

const PLANT_JSON = {
  name_ko: '몬스테라 델리시오사',
  scientific_name: 'Monstera deliciosa',
  english_name: 'Swiss cheese plant',
  description: '잎에 깊게 갈라진 구멍이 있는 열대 덩굴식물이다.'
};

function fakeResponse(status, payload) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async text() {
      return typeof payload === 'string' ? payload : JSON.stringify(payload);
    },
    async json() {
      return typeof payload === 'string' ? JSON.parse(payload) : payload;
    }
  };
}

function openRouterText(content) {
  return fakeResponse(200, { choices: [{ message: { role: 'assistant', content } }] });
}

/** fetch 를 가로채고, 호출 기록을 돌려준다. 마지막 응답은 반복 사용된다. */
function stubFetch({ gemini = [], openrouter = [] } = {}) {
  const calls = [];
  const pick = (queue) => {
    if (!queue.length) throw new Error('예상치 못한 fetch 호출');
    return queue.length > 1 ? queue.shift() : queue[0];
  };

  globalThis.fetch = async (url, options = {}) => {
    const href = String(url);
    const call = {
      url: href,
      headers: options.headers || {},
      body: options.body ? JSON.parse(options.body) : undefined
    };
    calls.push(call);

    if (href.includes('generativelanguage.googleapis.com')) {
      const next = pick(gemini);
      if (typeof next === 'function') return next(call);
      if (next instanceof Error) throw next;
      return next;
    }
    if (href.includes('openrouter.ai')) {
      const next = pick(openrouter);
      if (typeof next === 'function') return next(call);
      if (next instanceof Error) throw next;
      return next;
    }
    throw new Error(`알 수 없는 주소: ${href}`);
  };

  calls.gemini = () => calls.filter((call) => call.url.includes('generativelanguage'));
  calls.openrouter = () => calls.filter((call) => call.url.includes('openrouter.ai'));
  return calls;
}

function createRes() {
  return {
    statusCode: null,
    headers: {},
    body: undefined,
    sent: undefined,
    status(code) {
      this.statusCode = code;
      return this;
    },
    setHeader(name, value) {
      this.headers[name.toLowerCase()] = value;
    },
    json(payload) {
      this.body = payload;
      return this;
    },
    send(text) {
      this.sent = text;
      return this;
    }
  };
}

function geminiPayload(overrides = {}) {
  return {
    contents: [
      {
        parts: [
          { text: '사진 속 식물을 판별해 주세요.' },
          { inline_data: { mime_type: 'image/jpeg', data: 'QUJDRA==' } }
        ]
      }
    ],
    generationConfig: {
      thinkingConfig: { thinkingBudget: 0 },
      responseMimeType: 'application/json',
      responseSchema: { type: 'OBJECT', properties: { name_ko: { type: 'STRING' } } }
    },
    ...overrides
  };
}

async function run({ body, env = {}, routes = {} }) {
  const saved = {};
  for (const key of ['GEMINI_API_KEY', 'OPENROUTER_API_KEY', 'OPENROUTER_MODELS']) {
    saved[key] = process.env[key];
    if (key in env) process.env[key] = env[key];
    else delete process.env[key];
  }

  const calls = stubFetch(routes);
  const res = createRes();
  try {
    await handler({ method: 'POST', body }, res);
  } finally {
    for (const key of Object.keys(saved)) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  }
  return { res, calls };
}

const ENV = { GEMINI_API_KEY: 'gemini-test-key', OPENROUTER_API_KEY: 'or-test-key' };

test('Gemini 200 응답은 손대지 않고 그대로 통과시킨다', async () => {
  const { res, calls } = await run({
    body: { model: 'gemini-3.8-flash', payload: JSON.stringify(geminiPayload()) },
    env: ENV,
    routes: { gemini: [fakeResponse(200, GEMINI_OK_BODY)] }
  });

  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.body, GEMINI_OK_BODY);
  assert.equal(calls.gemini().length, 1);
  assert.equal(calls.openrouter().length, 0);
  assert.match(calls.gemini()[0].url, /gemini-3\.8-flash:generateContent\?key=gemini-test-key/);
});

test('Gemini 429 → OpenRouter 무료 비전 모델로 대체하고 Gemini 응답 모양으로 돌려준다', async () => {
  const { res, calls } = await run({
    body: { model: 'gemini-3.8-flash', payload: JSON.stringify(geminiPayload()) },
    env: ENV,
    routes: {
      gemini: [fakeResponse(429, { error: { code: 429, message: 'Resource has been exhausted' } })],
      openrouter: [openRouterText('```json\n' + JSON.stringify(PLANT_JSON) + '\n```')]
    }
  });

  assert.equal(res.statusCode, 200);
  const text = res.body.candidates[0].content.parts[0].text;
  assert.deepEqual(JSON.parse(text), PLANT_JSON);
  assert.equal(res.body.engine, 'openrouter:google/gemma-4-31b-it:free');
  assert.equal(res.body.geminiStatus, 429);

  const orCall = calls.openrouter()[0];
  assert.equal(orCall.body.model, 'google/gemma-4-31b-it:free');
  assert.equal(orCall.headers.Authorization, 'Bearer or-test-key');
  assert.deepEqual(orCall.body.response_format, { type: 'json_object' });
  assert.equal(orCall.body.max_tokens, 2048);

  const parts = orCall.body.messages[0].content;
  assert.deepEqual(parts[0], { type: 'text', text: '사진 속 식물을 판별해 주세요.' });
  assert.deepEqual(parts[1], {
    type: 'image_url',
    image_url: { url: 'data:image/jpeg;base64,QUJDRA==' }
  });
});

test('Gemini 429 + OPENROUTER_API_KEY 없음 → 원래 Gemini 오류를 그대로 돌려준다', async () => {
  const errorBody = { error: { code: 429, message: 'Resource has been exhausted' } };
  const { res, calls } = await run({
    body: { model: 'gemini-3.8-flash', payload: JSON.stringify(geminiPayload()) },
    env: { GEMINI_API_KEY: 'gemini-test-key' },
    routes: { gemini: [fakeResponse(429, errorBody)] }
  });

  assert.equal(res.statusCode, 429);
  assert.deepEqual(res.body, errorBody);
  assert.equal(calls.gemini().length, 1);
  assert.equal(calls.openrouter().length, 0);
});

test('Gemini 503(JSON 아닌 본문) + 키 없음 → 상태와 본문을 유지한다', async () => {
  const { res } = await run({
    body: { model: 'gemini-3.8-flash', payload: JSON.stringify(geminiPayload()) },
    env: { GEMINI_API_KEY: 'gemini-test-key' },
    routes: { gemini: [fakeResponse(503, '<html>Service Unavailable</html>')] }
  });

  assert.equal(res.statusCode, 503);
  assert.equal(res.sent, '<html>Service Unavailable</html>');
  assert.match(res.headers['content-type'], /text\/plain/);
});

test('Gemini 네트워크 오류 → OpenRouter 로 대체한다', async () => {
  const { res, calls } = await run({
    body: { model: 'gemini-3.8-flash', payload: JSON.stringify(geminiPayload()) },
    env: ENV,
    routes: {
      gemini: [new TypeError('fetch failed')],
      openrouter: [openRouterText(JSON.stringify(PLANT_JSON))]
    }
  });

  assert.equal(res.statusCode, 200);
  assert.deepEqual(JSON.parse(res.body.candidates[0].content.parts[0].text), PLANT_JSON);
  assert.equal(calls.openrouter().length, 1);
});

test('Gemini 네트워크 오류 + 키 없음 → 502 로 오류를 알린다', async () => {
  const { res } = await run({
    body: { model: 'gemini-3.8-flash', payload: JSON.stringify(geminiPayload()) },
    env: { GEMINI_API_KEY: 'gemini-test-key' },
    routes: { gemini: [new TypeError('fetch failed')] }
  });

  assert.equal(res.statusCode, 502);
  assert.match(res.body.error, /Gemini 연결 오류/);
});

test('Gemini 400(형식 오류)은 다른 제공자로 넘기지 않는다', async () => {
  const errorBody = { error: { code: 400, message: 'Invalid JSON payload received.' } };
  const { res, calls } = await run({
    body: { model: 'gemini-3.8-flash', payload: JSON.stringify(geminiPayload()) },
    env: ENV,
    routes: { gemini: [fakeResponse(400, errorBody)] }
  });

  assert.equal(res.statusCode, 400);
  assert.deepEqual(res.body, errorBody);
  assert.equal(calls.openrouter().length, 0);
});

test('첫 무료 모델이 429 면 다음 모델로 넘어간다', async () => {
  const { res, calls } = await run({
    body: { model: 'gemini-3.8-flash', payload: JSON.stringify(geminiPayload()) },
    env: ENV,
    routes: {
      gemini: [fakeResponse(429, { error: { message: 'quota' } })],
      openrouter: [
        fakeResponse(429, { error: { message: 'free model rate limited' } }),
        openRouterText(JSON.stringify(PLANT_JSON))
      ]
    }
  });

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.engine, 'openrouter:nvidia/nemotron-3.5-super-vl:free');
  assert.deepEqual(
    calls.openrouter().map((call) => call.body.model),
    ['google/gemma-4-31b-it:free', 'nvidia/nemotron-3.5-super-vl:free']
  );
});

test('모델이 JSON 이 아닌 글을 주면 다음 모델로 넘어간다', async () => {
  const { res, calls } = await run({
    body: { model: 'gemini-3.8-flash', payload: JSON.stringify(geminiPayload()) },
    env: ENV,
    routes: {
      gemini: [fakeResponse(500, { error: { message: 'internal' } })],
      openrouter: [
        openRouterText('죄송하지만 이 식물은 잘 모르겠습니다.'),
        openRouterText('설명입니다. 결과: {"name_ko":"스투키","scientific_name":"Sansevieria","english_name":"snake plant","description":"잎이 곧게 자란다."}')
      ]
    }
  });

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.engine, 'openrouter:nvidia/nemotron-3.5-super-vl:free');
  assert.equal(JSON.parse(res.body.candidates[0].content.parts[0].text).name_ko, '스투키');
  assert.equal(calls.openrouter().length, 2);
});

test('response_format 미지원 400 이면 response_format 을 빼고 같은 모델로 한 번 더 시도한다', async () => {
  const { res, calls } = await run({
    body: { model: 'gemini-3.8-flash', payload: JSON.stringify(geminiPayload()) },
    env: ENV,
    routes: {
      gemini: [fakeResponse(429, { error: { message: 'quota' } })],
      openrouter: [
        fakeResponse(400, { error: { message: 'response_format json_object is not supported by this model' } }),
        openRouterText(JSON.stringify(PLANT_JSON))
      ]
    }
  });

  assert.equal(res.statusCode, 200);
  const [first, second] = calls.openrouter();
  assert.deepEqual(first.body.response_format, { type: 'json_object' });
  assert.equal(second.body.response_format, undefined);
  assert.equal(second.body.model, 'google/gemma-4-31b-it:free');
});

test('OpenRouter 도 모두 실패하면 원래 Gemini 오류를 돌려준다', async () => {
  const geminiError = { error: { code: 429, message: 'Resource has been exhausted' } };
  const { res } = await run({
    body: { model: 'gemini-3.8-flash', payload: JSON.stringify(geminiPayload()) },
    env: ENV,
    routes: {
      gemini: [fakeResponse(429, geminiError)],
      openrouter: [fakeResponse(502, { error: { message: 'upstream down' } })]
    }
  });

  assert.equal(res.statusCode, 429);
  assert.deepEqual(res.body, geminiError);
});

test('inlineData(camelCase) 와 systemInstruction 도 변환한다', async () => {
  const payload = {
    systemInstruction: { parts: [{ text: '너는 식물학자다.' }] },
    contents: [
      {
        role: 'user',
        parts: [
          { text: '이 식물은?' },
          { inlineData: { mimeType: 'image/png', data: 'UE5H' } }
        ]
      }
    ]
  };

  const { res, calls } = await run({
    body: { model: 'gemini-3.8-flash', payload: JSON.stringify(payload) },
    env: ENV,
    routes: {
      gemini: [fakeResponse(429, { error: { message: 'quota' } })],
      openrouter: [openRouterText(JSON.stringify(PLANT_JSON))]
    }
  });

  assert.equal(res.statusCode, 200);
  const messages = calls.openrouter()[0].body.messages;
  assert.deepEqual(messages[0], { role: 'system', content: '너는 식물학자다.' });
  assert.deepEqual(messages[1].content[1], {
    type: 'image_url',
    image_url: { url: 'data:image/png;base64,UE5H' }
  });
  // responseMimeType 이 없으므로 response_format 을 보내지 않는다.
  assert.equal(calls.openrouter()[0].body.response_format, undefined);
});

test('이미지 없는 텍스트 전용 요청도 처리한다', async () => {
  const payload = {
    contents: [{ parts: [{ text: '몬스테라 잎이 노랗게 변하는 이유는?' }] }]
  };

  const { res, calls } = await run({
    body: { model: 'gemini-3.8-flash', payload },
    env: ENV,
    routes: {
      gemini: [fakeResponse(503, { error: { message: 'overloaded' } })],
      openrouter: [openRouterText(JSON.stringify({ answer: '물 주기가 과할 수 있습니다.' }))]
    }
  });

  assert.equal(res.statusCode, 200);
  const parts = calls.openrouter()[0].body.messages[0].content;
  assert.equal(parts.length, 1);
  assert.equal(parts[0].type, 'text');
  assert.deepEqual(JSON.parse(res.body.candidates[0].content.parts[0].text), {
    answer: '물 주기가 과할 수 있습니다.'
  });
});

test('OPENROUTER_MODELS 환경변수로 대체 모델 목록을 바꿀 수 있다', async () => {
  const { res, calls } = await run({
    body: { model: 'gemini-3.8-flash', payload: JSON.stringify(geminiPayload()) },
    env: { ...ENV, OPENROUTER_MODELS: 'google/gemma-4-26b-a4b-it:free' },
    routes: {
      gemini: [fakeResponse(429, { error: { message: 'quota' } })],
      openrouter: [openRouterText(JSON.stringify(PLANT_JSON))]
    }
  });

  assert.equal(res.statusCode, 200);
  assert.equal(calls.openrouter()[0].body.model, 'google/gemma-4-26b-a4b-it:free');
});

test('POST 가 아니면 405, GEMINI_API_KEY 가 없으면 500', async () => {
  const res1 = createRes();
  await handler({ method: 'GET' }, res1);
  assert.equal(res1.statusCode, 405);

  const res2 = createRes();
  await handler({ method: 'POST', body: { payload: '{}' } }, res2);
  assert.equal(res2.statusCode, 500);
  assert.match(res2.body.error, /GEMINI_API_KEY/);
});
