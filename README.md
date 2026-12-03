# React + Vite

This template provides a minimal setup to get React working in Vite with HMR and some Oxlint rules.

Currently, two official plugins are available:

- [@vitejs/plugin-react](https://github.com/vitejs/vite-plugin-react/blob/main/packages/plugin-react) uses [Oxc](https://oxc.rs)
- [@vitejs/plugin-react-swc](https://github.com/vitejs/vite-plugin-react/blob/main/packages/plugin-react-swc) uses [SWC](https://swc.rs/)

## React Compiler

The React Compiler is not enabled on this template because of its impact on dev & build performances. To add it, see [this documentation](https://react.dev/learn/react-compiler/installation).

## Expanding the Oxlint configuration

If you are developing a production application, we recommend using TypeScript with type-aware lint rules enabled. Check out the [TS template](https://github.com/vitejs/vite/tree/main/packages/create-vite/template-react-ts) for information on how to integrate TypeScript and Oxlint's TypeScript related rules in your project.

## 식물 판정 API (`api/identify.js`)

브라우저는 `/api/identify` 로만 Gemini 를 부르고, 서버가 실제 통신을 맡는다.

- 1순위: Google Gemini (`GEMINI_API_KEY`)
- 2순위: Gemini 가 한도 초과(429)·과부하(5xx)·시간 초과일 때 OpenRouter 무료 비전 모델로 자동 전환
  - `google/gemma-4-31b-it:free` → `nvidia/nemotron-3.5-super-vl:free` → `openrouter/free`

### 환경변수

| 이름 | 필수 | 설명 |
| --- | --- | --- |
| `GEMINI_API_KEY` | 예 | Google AI Studio 키 |
| `OPENROUTER_API_KEY` | 아니오 | 없으면 Gemini 오류를 그대로 돌려준다(기존 동작 유지) |
| `OPENROUTER_MODELS` | 아니오 | 쉼표로 구분한 대체 모델 목록. 지정하면 기본 목록 대신 사용 |

로컬에서는 `.env.local` 에, 배포 환경에서는 Vercel 프로젝트 → Settings → Environment Variables 에 넣는다.
`.env.local` 은 커밋하지 않는다.

### 테스트

```bash
npm test    # node --test : fetch 를 흉내 낸 단위 테스트 (실제 API 호출 없음)
npm run lint
npm run build
```
