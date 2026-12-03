import { defineConfig, loadEnv } from 'vite'
import react from '@vitejs/plugin-react'
import identifyHandler from './api/identify.js'

// 로컬 개발(npm run dev)에서도 배포 환경과 똑같이 api/identify.js 를 그대로 실행한다.
// (Gemini → OpenRouter 무료 모델 대체까지 동일하게 동작)
function localIdentifyApiPlugin() {
  const ENV_KEYS = ['GEMINI_API_KEY', 'OPENROUTER_API_KEY', 'OPENROUTER_MODELS']

  return {
    name: 'local-identify-api',
    configResolved(config) {
      const env = loadEnv(config.mode, config.root, '')
      for (const key of ENV_KEYS) {
        const value = env[key] || process.env[key]
        if (value) process.env[key] = value
      }
    },
    configureServer(server) {
      server.middlewares.use('/api/identify', async (req, res) => {
        // Vercel 서버리스 함수의 res(status/json/send)를 흉내 낸다.
        const serverlessRes = {
          status(code) {
            res.statusCode = code
            return serverlessRes
          },
          setHeader(name, value) {
            res.setHeader(name, value)
            return serverlessRes
          },
          json(payload) {
            res.setHeader('Content-Type', 'application/json; charset=utf-8')
            res.end(JSON.stringify(payload))
            return serverlessRes
          },
          send(text) {
            res.end(typeof text === 'string' ? text : String(text))
            return serverlessRes
          }
        }

        let rawBody = ''
        req.on('data', (chunk) => {
          rawBody += chunk.toString()
        })

        req.on('end', async () => {
          let body = rawBody
          try {
            body = JSON.parse(rawBody || '{}')
          } catch {
            // 문자열 그대로 넘기면 handler 가 400 으로 응답한다.
          }

          try {
            await identifyHandler({ method: req.method, body }, serverlessRes)
          } catch (error) {
            res.statusCode = 500
            res.setHeader('Content-Type', 'application/json; charset=utf-8')
            res.end(JSON.stringify({ error: error.message }))
          }
        })
      })
    }
  }
}

export default defineConfig({
  plugins: [react(), localIdentifyApiPlugin()],
  build: {
    // 구형 안드로이드 크롬(Chrome 83, API 30 에뮬레이터)까지 고려한다.
    // CSS 압축기가 top/left/right/bottom 을 `inset:0` 축약 속성으로 합치면
    // Chrome 87 미만에서는 position:fixed 오버레이가 화면을 덮지 못한다.
    cssTarget: ['chrome83', 'safari14', 'firefox78', 'edge88'],
    target: ['chrome83', 'safari14', 'firefox78', 'edge88'],
  },
})
