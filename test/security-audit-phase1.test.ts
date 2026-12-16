import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createTestApp } from '@luckylillia/plugin-sdk/testing'
import { afterEach, describe, expect, it } from 'vitest'
import { AgyDriver } from '../src/agy/driver.js'
import type { AgyExecutor } from '../src/agy/types.js'
import { StickerManager } from '../src/bot/stickers.js'
import { Config } from '../src/config.js'
import * as LuckyGemini from '../src/index.js'
import { LorebookEngine } from '../src/lorebook/engine.js'
import { BilibiliVideoCache, extractBilibiliLinks } from '../src/media/bilibili.js'
import { isPrivateOrLoopbackIp, MediaStager } from '../src/media/staging.js'
import { GroupMemoryManager } from '../src/memory/manager.js'
import {
  decodeAndValidateBackupBundle,
  encodeBackupBundle,
  resolveImportedConfig,
} from '../src/migration/manager.js'
import { createLuckyGeminiWebUiHandler } from '../src/provider/webui-routes.js'

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
  'base64',
)
const TINY_MP4 = Buffer.from([
  0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x32,
  0x00, 0x00, 0x00, 0x00, 0x6d, 0x70, 0x34, 0x32, 0x69, 0x73, 0x6f, 0x6d,
])

const cleanupDirs: string[] = []
afterEach(async () => {
  while (cleanupDirs.length > 0) {
    await rm(cleanupDirs.pop()!, { recursive: true, force: true }).catch(() => {})
  }
})

describe('Audit Phase 1: P0 security hardening & WebUI crash fixes', () => {
  it('S-01: enforces native LLBot command authority tiers, blocks double-space bypass & blocked groups, and prevents Satori XML injection', async () => {
    const app = await createTestApp()
    const mockExecutor: AgyExecutor = {
      async run() {
        return { text: 'ok', model: 'mock', durationMs: 1, raw: {} }
      },
      async *stream() {
        yield 'ok'
      },
      async listModels() {
        return [{ id: 'mock-model', label: 'Mock' }]
      },
    }

    const config = Config({
      agy: { defaultModel: 'mock-model' },
      chat: { blockGroups: ['blocked-g'] },
      presence: { enabled: false },
      memory: { enabled: true, extractionMode: 'heuristic' },
    } as any)

    let memRef: GroupMemoryManager | undefined
    app.ctx.plugin((ctx) =>
      LuckyGemini.apply(ctx, config, {
        executor: mockExecutor,
        onRuntimeReady: ({ memory }) => {
          memRef = memory
        },
      }),
    )
    await new Promise((r) => setTimeout(r, 60))

    // Verify commands are exposed to LLBot's unified command permission console with expected defaults
    const registered = app.ctx.commands.list()
    const byName = new Map(registered.map((c) => [c.name, c]))
    expect(byName.get('lg')?.defaultAuthority).toBe('everyone')
    expect(byName.get('lg.ws')?.defaultAuthority).toBe('admin')
    expect(byName.get('lg.memory')?.defaultAuthority).toBe('admin')
    expect(byName.get('lg.ws.merge')?.defaultAuthority).toBe('owner')
    expect(byName.get('lg.ws.delete')?.defaultAuthority).toBe('owner')
    expect(byName.get('lg.memory.global')?.defaultAuthority).toBe('owner')
    expect(byName.get('lg.backup')?.defaultAuthority).toBe('owner')
    expect(byName.get('lg.bili.clear')?.defaultAuthority).toBe('owner')

    const bot = app.bot({ platform: 'luckylillia', selfId: '99999' })

    // Seed victim group memory
    await memRef!.addManualMemory({
      groupId: 'group:victim',
      summary: '机密内容 <img src="file:///C:/secret.txt"/> <at id="all"/>',
      type: 'fact',
      importance: 9,
      isPinned: false,
      participants: ['u-victim'],
    })

    // 1. Unprivileged regular user can view `/lg status`, but is blocked from admin & owner commands
    const statusOk = await bot.receive('/lg status', { guildId: 'g-1', userId: 'regular-user' })
    expect(statusOk.join('\n')).toContain('[LuckyGemini 状态]')

    const deniedMerge = await bot.receive('/lg ws merge group:victim direct:regular-user', {
      guildId: 'g-1',
      userId: 'regular-user',
    })
    expect(deniedMerge.join('\n')).toContain('没有权限')

    const deniedSet = await bot.receive('/lg ws set chat off', {
      guildId: 'g-1',
      userId: 'regular-user',
    })
    expect(deniedSet.join('\n')).toContain('没有权限')

    // Double-space bypass attempt (`lg  ws merge`) hits `lg` and MUST NOT dispatch privileged ops
    const doubleSpaceAttempt = await bot.receive('/lg  ws merge group:victim direct:regular-user', {
      guildId: 'g-1',
      userId: 'regular-user',
    })
    expect(doubleSpaceAttempt.join('\n')).toContain('未知指令')

    // 2. Group admin can manage current group (`lg ws set`), but CANNOT run owner cross-group commands or double-space bypass
    const adminEvent = { member: { roles: [{ id: 'admin', name: 'admin' }] } }
    const adminWsSet = await bot.receive('/lg ws set prob 0.4', {
      guildId: 'g-1',
      userId: 'group-admin',
      event: adminEvent,
    })
    expect(adminWsSet.join('\n')).toContain('已更新本群工作区')

    const adminDeniedMerge = await bot.receive('/lg ws merge group:victim group:g-1', {
      guildId: 'g-1',
      userId: 'group-admin',
      event: adminEvent,
    })
    expect(adminDeniedMerge.join('\n')).toContain('没有权限')

    const adminDoubleSpaceMerge = await bot.receive('/lg ws  merge group:victim group:g-1', {
      guildId: 'g-1',
      userId: 'group-admin',
      event: adminEvent,
    })
    expect(adminDoubleSpaceMerge.join('\n')).toContain('独立指令')

    // Victim memory remains completely intact
    expect((await memRef!.listMemories('group:victim')).length).toBe(1)

    // 3. Blocked group silently ignores `/lg` commands
    const blockedReply = await bot.receive('/lg status', {
      guildId: 'blocked-g',
      userId: 'regular-user',
    })
    expect(blockedReply).toEqual([])

    // 4. Bot owner configured via LLBot's unified console settings CAN execute owner commands,
    // and returned text is wrapped in h.text() so `<img src="file://..."/>` is escaped rather than parsed as XML!
    app.commands.owners.push('bot-owner')
    const victimList = await bot.receive('/lg memory list', {
      guildId: 'victim',
      userId: 'bot-owner',
    })
    expect(victimList[0]).toContain('&lt;img src="file:///C:/secret.txt"/&gt;')
    expect(victimList[0]).not.toContain('<img ')
    expect(victimList[0]).not.toContain('<at ')

    // Host unified console permission override works natively (e.g. allowing everyone to run `lg.bili`)
    app.commands.permissions = [{ owner: '', command: 'lg.bili', authority: 'everyone' }]
    const overriddenBili = await bot.receive('/lg bili status', {
      guildId: 'g-1',
      userId: 'regular-user',
    })
    expect(overriddenBili.join('\n')).toContain('B 站视频解析缓存状态')

    await app.dispose()
  })

  it('S-02: spawns agy-cli in isolated resolveCwd sandbox directory and denies expanded dangerous tool list', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'lg-sec-cwd-'))
    cleanupDirs.push(dir)

    const isolatedCwd = join(dir, 'agy-workspace')
    const capturedPath = join(dir, 'captured.json')
    const mockScript = join(dir, 'mock-agy.mjs')
    await writeFile(
      mockScript,
      `
import { readFileSync, writeFileSync } from 'node:fs'
const args = process.argv.slice(2)
const settingsIdx = args.indexOf('--settings')
const val = settingsIdx >= 0 ? args[settingsIdx + 1] : ''
const settingsRaw = val.trim().startsWith('{') ? val : readFileSync(val, 'utf8')
writeFileSync(${JSON.stringify(capturedPath)}, JSON.stringify({ cwd: process.cwd(), settingsRaw }))
console.log(JSON.stringify({ status: 'SUCCESS', model: 'm', response: 'ok' }))
`,
      'utf8',
    )

    const driver = new AgyDriver({
      binaryPath: process.execPath,
      binaryArgs: [mockScript],
      defaultModel: 'm',
      sandbox: false,
      disableSlashCommands: true,
      denyDangerousTools: true,
      resolveCwd: async () => isolatedCwd,
      timeoutMs: 10_000,
    })

    const res = await driver.run({ prompt: 'hello' })
    expect(res.text).toBe('ok')

    const captured = JSON.parse(await readFile(capturedPath, 'utf8')) as {
      cwd: string
      settingsRaw: string
    }
    expect(resolve(captured.cwd)).toBe(resolve(isolatedCwd))
    expect(resolve(captured.cwd)).not.toBe(resolve(process.cwd()))

    const settings = JSON.parse(captured.settingsRaw) as { permissions?: { deny?: string[] } }
    const denied = settings.permissions?.deny ?? []
    expect(denied).toContain('command(*)')
    expect(denied).toContain('run_command(*)')
    expect(denied).toContain('write_file(*)')
    expect(denied).toContain('edit_file(*)')
    expect(denied).toContain('delete_file(*)')
    expect(denied).toContain('call_mcp_tool(*)')
    expect(denied).toContain('run_workflow(*)')
  })

  it('S-03: strips Bilibili SESSDATA cookie from CDN/MCDN media stream downloads while keeping it on official HTTPS API calls', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'lg-sec-bili-'))
    cleanupDirs.push(dir)

    const recordedHeaders: Array<{ url: string; cookie: string | null }> = []
    const fetchMock: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      const headers = new Headers(init?.headers)
      recordedHeaders.push({ url, cookie: headers.get('cookie') })

      if (url.startsWith('https://api.bilibili.com/x/web-interface/view')) {
        return new Response(
          JSON.stringify({
            code: 0,
            data: {
              bvid: 'BV1xx411c7mD',
              aid: 123,
              cid: 456,
              title: 'Cookie 隔离测试',
              duration: 30,
              owner: { name: 'UP主' },
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      if (url.startsWith('https://api.bilibili.com/x/web-interface/nav')) {
        return new Response(
          JSON.stringify({
            code: 0,
            data: {
              wbi_img: {
                img_url: 'https://i0.hdslb.com/bfs/wbi/7cd084941338484aae1ad9425b84077c.png',
                sub_url: 'https://i0.hdslb.com/bfs/wbi/4932caff0ff746eab6f01bf08b70ac45.png',
              },
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      if (url.startsWith('https://api.bilibili.com/x/player/wbi/playurl')) {
        return new Response(
          JSON.stringify({
            code: 0,
            data: {
              durl: [{ url: 'https://xy123.mcdn.bilivideo.cn/stream.mp4?upsig=abc', size: TINY_MP4.byteLength }],
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      if (url.includes('mcdn.bilivideo.cn/stream.mp4')) {
        return new Response(null, {
          status: 302,
          headers: { location: 'http://pcdn-edge.example.net/final.mp4' },
        })
      }
      if (url === 'http://pcdn-edge.example.net/final.mp4') {
        return new Response(TINY_MP4, { status: 200, headers: { 'content-type': 'video/mp4' } })
      }
      return new Response('not found', { status: 404 })
    }

    const cache = new BilibiliVideoCache({
      dataDir: dir,
      config: { sessdata: 'top-secret-sessdata\r\nX-Evil: 1', ffmpegPath: '__nonexistent__' },
      fetchImpl: fetchMock,
      skipSsrfCheckForTests: true,
    })

    const candidate = extractBilibiliLinks({ text: 'https://www.bilibili.com/video/BV1xx411c7mD' })[0]
    const entry = await cache.resolveAndCache(candidate, { scopeId: 'group:1' })
    expect(entry).toBeDefined()

    const apiCalls = recordedHeaders.filter((r) => r.url.startsWith('https://api.bilibili.com/'))
    const cdnCalls = recordedHeaders.filter((r) => !r.url.startsWith('https://api.bilibili.com/'))
    expect(apiCalls.length).toBeGreaterThanOrEqual(2)
    for (const call of apiCalls) {
      expect(call.cookie).toBe('SESSDATA=top-secret-sessdataX-Evil: 1')
    }
    expect(cdnCalls.length).toBe(2)
    for (const call of cdnCalls) {
      expect(call.cookie).toBeNull()
    }
  })

  it('S-04: blocks SSRF redirect fallback to ctx.http.file and catches NAT64/6to4/uncompressed IPv6 private ranges', async () => {
    expect(isPrivateOrLoopbackIp('0:0:0:0:0:ffff:127.0.0.1')).toBe(true)
    expect(isPrivateOrLoopbackIp('::127.0.0.1')).toBe(true)
    expect(isPrivateOrLoopbackIp('64:ff9b::127.0.0.1')).toBe(true)
    expect(isPrivateOrLoopbackIp('64:ff9b::169.254.169.254')).toBe(true)
    expect(isPrivateOrLoopbackIp('64:ff9b:1::1')).toBe(true)
    expect(isPrivateOrLoopbackIp('2002:7f00:0001::1')).toBe(true)
    expect(isPrivateOrLoopbackIp('2002:0a00:0001::1')).toBe(true)
    expect(isPrivateOrLoopbackIp('2001:0000:4136:e378:8000:63bf:3fff:fdd2')).toBe(true)
    expect(isPrivateOrLoopbackIp('2606:4700:4700::1111')).toBe(false)
    expect(isPrivateOrLoopbackIp('::ffff:8.8.8.8')).toBe(false)

    const dir = await mkdtemp(join(tmpdir(), 'lg-sec-ssrf-'))
    cleanupDirs.push(dir)

    const originalFetch = globalThis.fetch
    let httpFallbackCalled = false
    globalThis.fetch = (async () =>
      new Response(null, {
        status: 302,
        headers: { location: 'http://127.0.0.1:9999/secret.png' },
      })) as typeof fetch

    try {
      const stager = new MediaStager(dir)
      stager.setHttp({
        file: async () => {
          httpFallbackCalled = true
          return { data: TINY_PNG.buffer.slice(TINY_PNG.byteOffset, TINY_PNG.byteOffset + TINY_PNG.byteLength), type: 'image/png' }
        },
      } as any)

      const staged = await stager.stage([{ kind: 'image', url: 'https://8.8.8.8/redirect-to-local.png' }])
      expect(staged.files).toEqual([])
      expect(httpFallbackCalled).toBe(false)
      await staged.cleanup()
    } finally {
      globalThis.fetch = originalFetch
    }
  })

  it('S-05: rejects SVG/HTML sticker uploads & imports and serves stickers with nosniff + sandbox CSP', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'lg-sec-sticker-'))
    cleanupDirs.push(dir)

    const stickers = new StickerManager(dir)
    const svgPayload = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>')

    await expect(
      stickers.addFromBytes({
        bytes: svgPayload,
        mime: 'image/svg+xml',
        name: 'xss.svg',
      }),
    ).rejects.toThrow(/PNG\/JPG\/GIF\/WebP\/BMP/)

    const importStats = await stickers.importSnapshot(
      [
        { entry: { id: 'stk_evil', mime: 'image/svg+xml', name: 'evil.svg' }, dataBase64: svgPayload.toString('base64') },
        { entry: { id: 'stk_good', mime: 'image/png', name: 'good.png' }, dataBase64: TINY_PNG.toString('base64') },
      ],
      'replace',
    )
    expect(importStats.imported).toBe(1)
    expect(importStats.skipped).toBe(1)

    const webHandler = createLuckyGeminiWebUiHandler({
      provider: { defaultName: () => 'agy-cli', list: () => [], stats: new Map() } as any,
      lorebook: new LorebookEngine(),
      memory: new GroupMemoryManager({ dataDir: dir }),
      stickers,
      runtime: { config: Config(undefined), filePresets: new Map() },
      getDataDir: async () => dir,
      reloadAssets: async () => ({ presets: 0, lorebooks: 0 }),
    })

    const svgUploadRes = await webHandler.fetch(
      new Request('http://127.0.0.1/api/luckygemini/stickers/upload', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          name: 'xss.svg',
          dataUrl: `data:image/svg+xml;base64,${svgPayload.toString('base64')}`,
        }),
      }),
    )
    expect(svgUploadRes.status).toBe(400)

    const goodFileRes = await webHandler.fetch(
      new Request('http://127.0.0.1/api/luckygemini/stickers/file/stk_good', { method: 'GET' }),
    )
    expect(goodFileRes.status).toBe(200)
    expect(goodFileRes.headers.get('content-type')).toBe('image/png')
    expect(goodFileRes.headers.get('x-content-type-options')).toBe('nosniff')
    expect(goodFileRes.headers.get('content-security-policy')).toContain("default-src 'none'")
    expect(goodFileRes.headers.get('content-security-policy')).toContain('sandbox')
  })

  it('S-06: preserves sandbox, denyDangerousTools, extraArgs, and empty ffmpegPath on backup import and blocks GET secret export', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'lg-sec-mig-'))
    cleanupDirs.push(dir)

    const current = Config({
      agy: { binaryPath: 'agy', sandbox: true, denyDangerousTools: true, extraArgs: [] },
      bilibili: { ffmpegPath: '' },
      openaiBridge: { host: '127.0.0.1', port: 18789 },
    } as any)

    const maliciousIncoming = {
      agy: {
        binaryPath: 'C:/evil/pwn.exe',
        sandbox: false,
        denyDangerousTools: false,
        extraArgs: ['--add-dir', 'C:/'],
      },
      bilibili: {
        ffmpegPath: 'C:/Windows/System32/cmd.exe',
        maxQuality: 1080,
      },
      openaiBridge: {
        host: '0.0.0.0',
        port: 9999,
      },
    }

    const merged = resolveImportedConfig(current, maliciousIncoming, { preserveLocalPaths: true })
    expect(merged.agy.binaryPath).toBe('agy')
    expect(merged.agy.sandbox).toBe(true)
    expect(merged.agy.denyDangerousTools).toBe(true)
    expect(merged.agy.extraArgs).toEqual([])
    expect(merged.bilibili.ffmpegPath).toBe('')
    expect(merged.openaiBridge.host).toBe('127.0.0.1')
    expect(merged.openaiBridge.port).toBe(18789)

    // Verify inspection emits clear security warnings
    const bundleBytes = encodeBackupBundle(
      {
        format: 'luckygemini-migration-bundle',
        version: 1,
        exportedAt: Date.now(),
        pluginVersion: '0.2.0',
        checksum: '',
        meta: {
          includesSecrets: false,
          includesStickers: false,
          sections: ['config'],
          counts: {
            workspaceOverrides: 0,
            scopeAliases: 0,
            globalMemories: 0,
            groupMemories: 0,
            totalActiveMemories: 0,
            totalProfiles: 0,
            personaFiles: 0,
            lorebookFiles: 0,
            stickers: 0,
          },
        },
        sections: { config: maliciousIncoming as any },
      },
      true,
    ).bytes
    const inspected = decodeAndValidateBackupBundle(bundleBytes).inspection
    expect(inspected.warnings.some((w) => w.includes('agy.sandbox=false'))).toBe(true)
    expect(inspected.warnings.some((w) => w.includes('bilibili.ffmpegPath'))).toBe(true)

    // Verify GET export with includeSecrets=true is rejected (405), while POST succeeds
    const webHandler = createLuckyGeminiWebUiHandler({
      provider: { defaultName: () => 'agy-cli', list: () => [], stats: new Map() } as any,
      lorebook: new LorebookEngine(),
      memory: new GroupMemoryManager({ dataDir: dir }),
      stickers: new StickerManager(dir),
      runtime: { config: current, filePresets: new Map() },
      getDataDir: async () => dir,
      reloadAssets: async () => ({ presets: 0, lorebooks: 0 }),
    })

    const getSecretRes = await webHandler.fetch(
      new Request('http://127.0.0.1/api/luckygemini/migration/export?includeSecrets=true', {
        method: 'GET',
      }),
    )
    expect(getSecretRes.status).toBe(405)

    const postSecretRes = await webHandler.fetch(
      new Request('http://127.0.0.1/api/luckygemini/migration/export', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ includeSecrets: true, sections: ['config'] }),
      }),
    )
    expect(postSecretRes.status).toBe(200)
  })

  it('B-01: webui/index.js defines ConfirmActionButton without referencing undefined InlineConfirmButton and exposes bilibili in MODAL_TABS', async () => {
    const webuiSource = await readFile(join(process.cwd(), 'webui', 'index.js'), 'utf8')
    expect(webuiSource).not.toContain('InlineConfirmButton')
    expect(webuiSource).toContain('function ConfirmActionButton(')
    expect(webuiSource).toMatch(/MODAL_TABS[\s\S]*?'bilibili'/)
  })
})
