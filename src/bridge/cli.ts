#!/usr/bin/env node
import { AgyDriver, DEFAULT_AGY_BINARY_PATH } from '../agy/driver.js'
import {
  DEFAULT_BRIDGE_HOST,
  DEFAULT_BRIDGE_PORT,
  OpenAIBridgeServer,
} from './openai-server.js'

const MAX_TCP_PORT = 65535

function parseBridgePort(rawPort: string | undefined): number {
  if (rawPort === undefined || rawPort.trim() === '') return DEFAULT_BRIDGE_PORT
  const parsedPort = Number(rawPort)
  if (!Number.isInteger(parsedPort) || parsedPort <= 0 || parsedPort > MAX_TCP_PORT) {
    console.error(
      `[LuckyGemini Bridge] Invalid LUCKY_GEMINI_PORT: "${rawPort}" (expected integer 1-${MAX_TCP_PORT})`,
    )
    process.exit(1)
  }
  return parsedPort
}

const host = process.env.LUCKY_GEMINI_HOST || DEFAULT_BRIDGE_HOST
const port = parseBridgePort(process.env.LUCKY_GEMINI_PORT)
const apiKey = process.env.LUCKY_GEMINI_API_KEY || ''
const binaryPath = process.env.LUCKY_GEMINI_AGY_BIN || DEFAULT_AGY_BINARY_PATH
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

const stopBridgeAndExit = async () => {
  await server.stop()
  process.exit(0)
}
process.on('SIGINT', () => void stopBridgeAndExit())
process.on('SIGTERM', () => void stopBridgeAndExit())
