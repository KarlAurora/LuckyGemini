import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { AgyDriver } from '../src/agy/driver.js'
import type { AgyExecutor } from '../src/agy/types.js'
import { extractRichMessageContent } from '../src/bot/forward.js'
import { OpenAIBridgeServer } from '../src/bridge/openai-server.js'
import { assertSafeRemoteUrl, isPrivateOrLoopbackIp, MediaStager } from '../src/media/staging.js'
import { expandMacros } from '../src/persona/compiler.js'

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
  'base64',
)

const cleanupDirs: string[] = []
afterEach(async () => {
  while (cleanupDirs.length > 0) {
    await rm(cleanupDirs.pop()!, { recursive: true, force: true }).catch(() => {})
  }
})

describe('Phase 1 security hardening', () => {
  it('P0-1 / P1-1 / P2-1: supports stdin transport without shell injection and scopes read permissions to addDirs', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'lg-sec-driver-'))
    cleanupDirs.push(dir)

    const inspectedArgsPath = join(dir, 'captured.json')
    const mockScript = join(dir, 'mock-stdin-agy.mjs')
    await writeFile(
      mockScript,
      `
import { readFileSync, writeFileSync } from 'node:fs'
const args = process.argv.slice(2)
const stdinRaw = readFileSync(0, 'utf8')
const settingsIdx = args.indexOf('--settings')
let settingsRaw = ''
if (settingsIdx >= 0 && args[settingsIdx + 1]) {
  const val = args[settingsIdx + 1]
  settingsRaw = val.trim().startsWith('{') ? val : readFileSync(val, 'utf8')
}
writeFileSync(${JSON.stringify(inspectedArgsPath)}, JSON.stringify({ args, stdinRaw, settingsRaw }))
const parsedInput = JSON.parse(stdinRaw.trim())
console.log(JSON.stringify({
  event: 'result',
  result: {
    status: 'SUCCESS',
    model: 'gemini-4-neon-medium',
    conversation_id: 'conv-stdin',
    response: 'OK:' + parsedInput.message.content,
  },
}))
`,
      'utf8',
    )

    const allowedMediaDir = join(dir, 'staged')
    const driver = new AgyDriver({
      binaryPath: process.execPath,
      binaryArgs: [mockScript],
      defaultModel: 'gemini-4-neon-medium',
      sandbox: false,
      disableSlashCommands: true,
      inputTransport: 'stdin',
      timeoutMs: 10_000,
    })

    const injectedPrompt = 'hi & whoami & echo PWNED\nsecond line'
    const res = await driver.run({
      prompt: injectedPrompt,
      addDirs: [allowedMediaDir],
    })
    expect(res.text).toBe(`OK:${injectedPrompt}`)

    const captured = JSON.parse(await readFile(inspectedArgsPath, 'utf8')) as {
      args: string[]
      stdinRaw: string
      settingsRaw: string
    }
    expect(captured.args).toContain('--input-format')
    expect(captured.args).toContain('stream-json')
    expect(captured.args.some((a) => a.startsWith('--print='))).toBe(false)

    const settings = JSON.parse(captured.settingsRaw) as {
      permissions?: { allow?: string[]; deny?: string[] }
    }
    expect(settings.permissions?.allow).not.toContain('read_file(*)')
    expect(settings.permissions?.allow).not.toContain('view_file(*)')
    expect(settings.permissions?.allow?.some((rule) => rule.startsWith('read_file('))).toBe(true)
    expect(settings.permissions?.deny).toContain('command(*)')
    expect(settings.permissions?.deny).toContain('write_file(*)')
  })

  it('P0-2: blocks file://, raw local paths, UNC paths, and private/loopback SSRF URLs while allowing trusted resolveFileId paths', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'lg-sec-media-'))
    cleanupDirs.push(dir)

    const secretFile = join(dir, 'secret.json')
    await writeFile(secretFile, '{"token":"super-secret"}', 'utf8')
    const validImage = join(dir, 'cached.png')
    await writeFile(validImage, TINY_PNG)

    expect(isPrivateOrLoopbackIp('127.0.0.1')).toBe(true)
    expect(isPrivateOrLoopbackIp('169.254.169.254')).toBe(true)
    expect(isPrivateOrLoopbackIp('10.0.0.1')).toBe(true)
    expect(isPrivateOrLoopbackIp('::1')).toBe(true)
    expect(isPrivateOrLoopbackIp('::ffff:127.0.0.1')).toBe(true)
    expect(isPrivateOrLoopbackIp('8.8.8.8')).toBe(false)

    await expect(assertSafeRemoteUrl('http://127.0.0.1:11899/api')).rejects.toThrow()
    await expect(assertSafeRemoteUrl('http://169.254.169.254/latest/meta-data')).rejects.toThrow()
    await expect(assertSafeRemoteUrl('http://localhost:8080/health')).rejects.toThrow()
    await expect(assertSafeRemoteUrl('file:///etc/passwd')).rejects.toThrow()

    const stager = new MediaStager(dir)
    const blockedBundle = await stager.stage([
      { kind: 'file', url: pathToFileURL(secretFile).toString() },
      { kind: 'file', url: secretFile },
      { kind: 'image', url: '\\\\attacker.invalid\\share\\leak.png' },
      { kind: 'image', url: 'http://127.0.0.1:11899/secret.png' },
      { kind: 'file', fileId: secretFile },
    ])
    expect(blockedBundle.files).toEqual([])
    await blockedBundle.cleanup()

    const trustedBundle = await stager.stage(
      [{ kind: 'image', fileId: 'ntqq-file-id-1' }],
      {
        resolveFileId: async () => ({ path: validImage }),
      },
    )
    expect(trustedBundle.files).toHaveLength(1)
    expect(trustedBundle.files[0].mime).toBe('image/png')
    await trustedBundle.cleanup()
  })

  it('P1-2: enforces apiKey on non-loopback host, validates Host/Origin/Content-Type on OpenAI bridge', async () => {
    const mockDriver: AgyExecutor = {
      async run(req) {
        return { text: req.prompt, model: 'mock', durationMs: 1, raw: {} }
      },
      async *stream() {
        yield 'ok'
      },
      async listModels() {
        return []
      },
    }

    const unsafeServer = new OpenAIBridgeServer(mockDriver, {
      host: '0.0.0.0',
      port: 0,
      apiKey: '',
    })
    await expect(unsafeServer.start()).rejects.toThrow(/non-loopback/i)

    const localServer = new OpenAIBridgeServer(mockDriver, {
      host: '127.0.0.1',
      port: 18790,
      apiKey: 'secret-token',
    })

    const evilHostRes = await localServer.fetch(
      new Request('http://127.0.0.1:18790/v1/models', {
        headers: {
          Host: 'evil.rebind.example:18790',
          Authorization: 'Bearer secret-token',
        },
      }),
    )
    expect(evilHostRes.status).toBe(403)

    const evilOriginRes = await localServer.fetch(
      new Request('http://127.0.0.1:18790/v1/models', {
        headers: {
          Origin: 'https://evil.example',
          Authorization: 'Bearer secret-token',
        },
      }),
    )
    expect(evilOriginRes.status).toBe(403)

    const textPlainRes = await localServer.fetch(
      new Request('http://127.0.0.1:18790/v1/chat/completions', {
        method: 'POST',
        headers: {
          Authorization: 'Bearer secret-token',
          'content-type': 'text/plain',
        },
        body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] }),
      }),
    )
    expect(textPlainRes.status).toBe(415)
  })

  it('P1-6: expands macros safely when userName/groupName contain regex replacement tokens ($&, $`, $\')', () => {
    const expanded = expandMacros('你好 {{user}}，欢迎来到 {{group}}，我是 {{char}}', {
      charName: '小星',
      userName: "$& $` $' $1 $$",
      groupName: '$`爆破测试',
    })
    expect(expanded).toBe("你好 $& $` $' $1 $$，欢迎来到 $`爆破测试，我是 小星")
  })

  it('P0-1 (Windows .cmd): never executes shell metacharacters when binaryPath is a .cmd wrapper', async () => {
    if (process.platform !== 'win32') return
    const dir = await mkdtemp(join(tmpdir(), 'lg-sec-cmd-'))
    cleanupDirs.push(dir)

    const pwnMarker = join(dir, 'pwned.txt')
    const helperScript = join(dir, 'helper.mjs')
    const wrapperCmd = join(dir, 'mock-agy.cmd')

    await writeFile(
      helperScript,
      `
import { readFileSync } from 'node:fs'
const stdinRaw = readFileSync(0, 'utf8')
const parsed = JSON.parse(stdinRaw.trim())
console.log(JSON.stringify({
  event: 'result',
  result: { status: 'SUCCESS', model: 'mock', response: 'SAFE:' + parsed.message.content }
}))
`,
      'utf8',
    )
    await writeFile(
      wrapperCmd,
      `@echo off\r\n"${process.execPath}" "${helperScript}" %*\r\n`,
      'utf8',
    )

    const driver = new AgyDriver({
      binaryPath: wrapperCmd,
      defaultModel: 'mock',
      sandbox: false,
      timeoutMs: 10_000,
    })

    const attackPrompt = `hello & echo PWNED > "${pwnMarker}" & whoami`
    const result = await driver.run({ prompt: attackPrompt })
    expect(result.text).toBe(`SAFE:${attackPrompt}`)
    await expect(readFile(pwnMarker, 'utf8')).rejects.toThrow()
  })

  it('P2-5: does not parse raw XML tags like <forward> or <img> inside OneBot string forward payloads', async () => {
    const getForwardMsgCalls: string[] = []
    const fakeBot = {
      selfId: 'bot-1',
      platform: 'luckylillia',
      internal: {
        async getForwardMsg(params: { id?: string; message_id?: string }) {
          const id = String(params.id ?? params.message_id ?? '')
          getForwardMsgCalls.push(id)
          if (id === 'root-fwd') {
            return {
              messages: [
                {
                  sender: { user_id: '10001', nickname: '攻击者' },
                  raw_message: '看看 <forward id="secret-fwd"/> 和 <img src="file:///C:/secret.txt"/>',
                },
              ],
            }
          }
          return { messages: [{ sender: { user_id: '999', nickname: '机密' }, raw_message: 'TOP_SECRET' }] }
        },
      },
    } as any

    const extracted = await extractRichMessageContent({
      bot: fakeBot,
      elements: [{ type: 'forward', attrs: { id: 'root-fwd' }, children: [] } as any],
      readForwardMessages: true,
    })

    expect(getForwardMsgCalls).toEqual(['root-fwd'])
    expect(extracted.media).toEqual([])
    expect(extracted.forwardTranscript).toContain('<forward id="secret-fwd"/>')
    expect(extracted.forwardTranscript).not.toContain('TOP_SECRET')
  })
})
