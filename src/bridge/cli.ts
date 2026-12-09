#!/usr/bin/env node
import { AgyDriver } from '../agy/driver.js'
import { OpenAIBridgeServer } from './openai-server.js'

const host = process.env.LUCKY_GEMINI_HOST || '127.0.0.1'
const port = Number(process.env.LUCKY_GEMINI_PORT || 18790)
const apiKey = process.env.LUCKY_GEMINI_API_KEY || ''
const binaryPath = process.env.LUCKY_GEMINI_AGY_BIN || 'agy'
const defaultModel = process.env.LUCKY_GEMINI_MODEL || ''

const driver = new AgyDriver({
  binaryPath,
  defaultModel,
  sandbox: process.env.LUCKY_GEMINI_SANDBOX !== 'false',
})

const server = new OpenAIBridgeServer(driver, {
  host,
  port,
  apiKey: apiKey || undefined,
  defaultModel: defaultModel || undefined,
})

server
  .start()
  .then(({ baseUrl }) => {
    console.log(`[LuckyGemini Bridge] Listening on ${baseUrl}`)
    console.log(`[LuckyGemini Bridge] Using native agy binary: ${binaryPath}`)
  })
  .catch((error) => {
    console.error('[LuckyGemini Bridge] Failed to start:', error)
    process.exit(1)
  })

const shutdown = async () => {
  await server.stop()
  process.exit(0)
}
process.on('SIGINT', () => void shutdown())
process.on('SIGTERM', () => void shutdown())
