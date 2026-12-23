import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createTestApp } from '@luckylillia/plugin-sdk/testing'
import { afterEach, describe, expect, it } from 'vitest'
import type { AgyExecutor } from '../src/agy/types.js'
import { StickerManager } from '../src/bot/stickers.js'
import * as LuckyGemini from '../src/index.js'
import { LorebookEngine } from '../src/lorebook/engine.js'
import {
  DEFAULT_MEMORY_CONFIG,
  GroupMemoryManager,
  isEligibleForLongTermPromotion,
  isProfileEligibleForGlobalPromotion,
} from '../src/memory/manager.js'
import { assessGlobalPromotionSafety } from '../src/memory/privacy-guard.js'
import { GLOBAL_MEMORY_SCOPE } from '../src/memory/types.js'
import { createLuckyGeminiWebUiHandler } from '../src/provider/webui-routes.js'
import { WorkspaceConfigManager } from '../src/workspace/config.js'

const HOUR = 3_600_000
const cleanupDirs: string[] = []

afterEach(async () => {
  while (cleanupDirs.length > 0) {
    await rm(cleanupDirs.pop()!, { recursive: true, force: true }).catch(() => {})
  }
})

describe('Global memory privacy & cross-group leakage guard', () => {
  it('blocks PII, credentials, confidentiality requests, sensitive personal info, and DM origins without false positives on benign global milestones or QQ tags', () => {
    // 1. Benign cross-group memories & QQ identity tags must PASS
    const cleanRelationship = assessGlobalPromotionSafety({
      summary: 'QQ:13812345678（用户昵称:星辰/群昵称:摸鱼大王）其实是莉莉娅认识很多年的青梅竹马老友',
      type: 'relationship',
      sourceGroupId: 'group:1001',
    })
    expect(cleanRelationship.severity).toBe('allow')
    expect(cleanRelationship.allowedForAuto).toBe(true)

    const cleanMilestone = assessGlobalPromotionSafety({
      summary: '阿哲下个月要去东京留学一年',
      type: 'event',
      sourceGroupId: 'group:1001',
    })
    expect(cleanMilestone.severity).toBe('allow')

    // 2. Hard PII (phone, ID card, email, detailed address, real name) -> block_privacy
    const phone = assessGlobalPromotionSafety({
      summary: 'QQ:10001 的手机号是 13812345678',
      type: 'fact',
      sourceGroupId: 'group:1001',
    })
    expect(phone.severity).toBe('block_privacy')
    expect(phone.categories).toContain('pii_contact')
    expect(phone.allowedForAuto).toBe(false)
    expect(phone.allowedForManualWithoutForce).toBe(false)

    const idCard = assessGlobalPromotionSafety({
      summary: 'QQ:10001 真名叫张伟，身份证 110101199901011234',
      type: 'fact',
      sourceGroupId: 'group:1001',
    })
    expect(idCard.severity).toBe('block_privacy')
    expect(idCard.categories).toContain('pii_contact')

    const address = assessGlobalPromotionSafety({
      summary: 'QQ:10001 住在北京市海淀区中关村大街18号3栋502室',
      type: 'fact',
      sourceGroupId: 'group:1001',
    })
    expect(address.severity).toBe('block_privacy')
    expect(address.categories).toContain('pii_contact')

    const email = assessGlobalPromotionSafety({
      summary: 'QQ:10001 的私人邮箱是 alice.secret@example.com',
      type: 'fact',
      sourceGroupId: 'group:1001',
    })
    expect(email.severity).toBe('block_privacy')
    expect(email.categories).toContain('pii_contact')

    // 3. Credentials / tokens / internal IPs -> block_privacy
    const apiKey = assessGlobalPromotionSafety({
      summary: '服务器测试 Key 是 sk-proj-abcdefghijklmnopqrstuvwxyz123456',
      type: 'fact',
      sourceGroupId: 'group:1001',
    })
    expect(apiKey.severity).toBe('block_privacy')
    expect(apiKey.categories).toContain('secret_credential')

    const password = assessGlobalPromotionSafety({
      summary: '测试服密码是 Admin@2026，内网地址 192.168.1.50:8080',
      type: 'fact',
      sourceGroupId: 'group:1001',
    })
    expect(password.severity).toBe('block_privacy')
    expect(password.categories).toContain('secret_credential')

    // 4. Explicit confidentiality + sensitive personal life -> block_privacy
    const secretCrush = assessGlobalPromotionSafety({
      summary: 'QQ:10001 偷偷告诉我别告诉别人他暗恋小红',
      type: 'fact',
      sourceGroupId: 'group:1001',
    })
    expect(secretCrush.severity).toBe('block_privacy')
    expect(secretCrush.categories).toContain('explicit_confidential')
    expect(secretCrush.categories).toContain('sensitive_personal')

    const healthAndFinance = assessGlobalPromotionSafety({
      summary: 'QQ:10001 最近确诊中度抑郁在吃抗抑郁药，还欠了网贷5万元',
      type: 'fact',
      sourceGroupId: 'group:1001',
    })
    expect(healthAndFinance.severity).toBe('block_privacy')
    expect(healthAndFinance.categories).toContain('sensitive_personal')

    // 5. Private-chat (`direct:*`) source -> block_privacy unless allowDirectSource=true
    const dmSource = assessGlobalPromotionSafety({
      summary: 'QQ:10001 很喜欢听古典音乐',
      type: 'preference',
      sourceGroupId: 'direct:10001',
    })
    expect(dmSource.severity).toBe('block_privacy')
    expect(dmSource.categories).toContain('private_dm_scope')

    // 6. Single-group context & ephemeral chatter -> block_scope
    const groupScoped = assessGlobalPromotionSafety({
      summary: '本群群规禁止深夜刷屏，群主会直接禁言',
      type: 'fact',
      sourceGroupId: 'group:1001',
    })
    expect(groupScoped.severity).toBe('block_scope')
    expect(groupScoped.categories).toContain('group_scoped_context')
    expect(groupScoped.allowedForAuto).toBe(false)

    const ephemeral = assessGlobalPromotionSafety({
      summary: '今天中午点了黄焖鸡外卖',
      type: 'episode',
      sourceGroupId: 'group:1001',
    })
    expect(ephemeral.severity).toBe('block_scope')
    expect(ephemeral.categories).toContain('ephemeral_trivial')
  })
})

describe('Stricter global promotion gates, profile sanitization, and workspace recall isolation', () => {
  it('raises AI & long-term promotion bars, blocks DM/privacy/group-scoped promotions, caps AI promotions to 1 per consolidation, and sanitizes promoted global profiles', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'lg-priv-promo-'))
    cleanupDirs.push(dir)
    const now = 1_700_000_000_000

    const mockExecutor: AgyExecutor = {
      async run() {
        return {
          text: JSON.stringify({
            memories: [
              // Too low importance (8 < default 9) -> stays local
              {
                type: 'fact',
                summary: 'QQ:10001 买了一把新机械键盘',
                participantIds: ['10001'],
                entities: ['机械键盘'],
                importance: 8,
                emotionalValence: 0.4,
                emotionalArousal: 0.5,
                promoteToGlobal: true,
              },
              // Importance 10 but contains PII -> blocked & allowGlobalPromotion=false
              {
                type: 'fact',
                summary: 'QQ:10001 手机号是 13987654321，住在朝阳区建国路88号2栋301室',
                participantIds: ['10001'],
                entities: ['手机号'],
                importance: 10,
                emotionalValence: 0.2,
                emotionalArousal: 0.8,
                promoteToGlobal: true,
              },
              // Importance 9 but group-scoped -> blocked
              {
                type: 'fact',
                summary: '本群每周五群主组织大家玩桌游',
                participantIds: ['10001'],
                entities: ['桌游'],
                importance: 9,
                emotionalValence: 0.7,
                emotionalArousal: 0.7,
                promoteToGlobal: true,
              },
              // Importance 9 clean #1
              {
                type: 'relationship',
                summary: 'QQ:10001 是认识多年的挚友搭档',
                participantIds: ['10001'],
                entities: ['挚友'],
                importance: 9,
                emotionalValence: 0.8,
                emotionalArousal: 0.75,
                promoteToGlobal: true,
              },
              // Importance 10 clean #2 -> highest score, so ONLY this 1 should promote per consolidation cap!
              {
                type: 'event',
                summary: 'QQ:10001 考上了理想的研究生院即将开启新阶段',
                participantIds: ['10001'],
                entities: ['研究生'],
                importance: 10,
                emotionalValence: 0.95,
                emotionalArousal: 0.9,
                promoteToGlobal: true,
              },
            ],
            profileUpdates: [],
            groupCultureAdditions: [],
          }),
          model: 'gemini-4-neon-medium',
          durationMs: 10,
          raw: {},
        }
      },
      async *stream() {},
      async listModels() {
        return []
      },
    }

    const memory = new GroupMemoryManager({
      dataDir: dir,
      flushDebounceMs: 0,
      executor: mockExecutor,
      config: { extractionMode: 'llm', globalPromotionEnabled: true },
    })

    // 1. Group consolidation promotes ONLY 1 clean highest-priority memory (importance=10), blocking PII, group-scoped, importance=8, and capping count to 1
    await memory.observeMessage(
      'group:A',
      { userId: '10001', userName: '阿哲', userNick: '星辰', groupNick: 'A群财务部长', content: '聊了很多重要事', timestamp: now },
      { autoConsolidate: false, nowMs: now },
    )
    const groupRes = await memory.consolidate('group:A', { nowMs: now })
    expect(groupRes.added).toBe(5)
    expect(groupRes.promotedToGlobal).toBe(1)

    const globalAfterGroup = await memory.listGlobalMemories(now)
    expect(globalAfterGroup).toHaveLength(1)
    expect(globalAfterGroup[0].memory.summary).toContain('研究生院')

    // Verify blocked PII node stays local with `allowGlobalPromotion === false`
    const localA = await memory.listMemories('group:A', now)
    const piiLocal = localA.find((item) => item.memory.summary.includes('13987654321'))
    expect(piiLocal).toBeDefined()
    expect(piiLocal!.memory.allowGlobalPromotion).toBe(false)

    // 2. Private chat (`direct:20002`) consolidation NEVER auto-promotes to global even with importance=10 clean memory!
    await memory.observeMessage(
      'direct:20002',
      { userId: '20002', userName: '小舟', content: '私聊告诉你一个大消息', timestamp: now },
      { autoConsolidate: false, nowMs: now },
    )
    const dmRes = await memory.consolidate('direct:20002', { nowMs: now })
    expect(dmRes.promotedToGlobal).toBe(0)
    expect(await memory.listGlobalMemories(now)).toHaveLength(1)

    // 3. Long-term auto-promotion strictly requires age >= promotionMinAgeHours (cannot bypass via high stability in 1 hour!)
    const rushedNode = await memory.addManualMemory({
      groupId: 'group:A',
      summary: 'QQ:10001 获得了年度摄影大奖',
      type: 'event',
      importance: 10,
      nowMs: now,
    })
    rushedNode.emotionalArousal = 0.95
    rushedNode.emotionalValence = 0.9
    rushedNode.recallCount = 6
    rushedNode.stabilityHours = 500
    expect(isEligibleForLongTermPromotion(rushedNode, now + 2 * HOUR, DEFAULT_MEMORY_CONFIG, 'group:A')).toBe(false)
    expect(isEligibleForLongTermPromotion(rushedNode, now + 100 * HOUR, DEFAULT_MEMORY_CONFIG, 'group:A')).toBe(true)

    // Private DM node & episode node NEVER pass long-term auto-promotion
    expect(isEligibleForLongTermPromotion(rushedNode, now + 100 * HOUR, DEFAULT_MEMORY_CONFIG, 'direct:10001')).toBe(false)
    rushedNode.type = 'episode'
    expect(isEligibleForLongTermPromotion(rushedNode, now + 100 * HOUR, DEFAULT_MEMORY_CONFIG, 'group:A')).toBe(false)

    // 4. Global profile promotion strips `groupNick` and filters out private/group-bound facts & notes!
    const stateA = await memory.getState('group:A')
    const p1 = stateA.profiles['10001']
    p1.familiarity = 86
    p1.interactionCount = 45
    p1.affinity = 82
    p1.groupNick = 'A群财务部长'
    p1.userNick = '星辰'
    p1.traits = ['靠谱', '热情']
    p1.interests = ['摄影', '咖啡']
    p1.notableFacts = [
      '喜欢胶片摄影',
      '手机号是 13812345678',
      '在本群担任群主副手',
      '偷偷告诉我他暗恋同事',
    ]
    p1.relationshipNote = '私下聊过很多秘密别告诉别人'

    expect(isProfileEligibleForGlobalPromotion(p1, DEFAULT_MEMORY_CONFIG, 'direct:10001')).toBe(false)
    expect(isProfileEligibleForGlobalPromotion(p1, DEFAULT_MEMORY_CONFIG, 'group:A')).toBe(true)

    const promotedProfile = await memory.promoteProfileToGlobal('group:A', '10001', now)
    expect(promotedProfile).toBeDefined()
    expect(promotedProfile!.groupNick).toBeUndefined()
    expect(promotedProfile!.displayName).toBe('星辰')
    expect(promotedProfile!.notableFacts).toEqual(['喜欢胶片摄影'])
    expect(promotedProfile!.relationshipNote).toBeUndefined()
  })

  it('enforces strict participant isolation on global recall, per-workspace globalRecallEnabled=false hard sandbox, and recall-time privacy defense-in-depth', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'lg-recall-iso-'))
    cleanupDirs.push(dir)
    const now = 1_700_000_000_000

    const wsConfig = new WorkspaceConfigManager({
      config: LuckyGemini.Config(undefined),
      dataDir: dir,
      flushDebounceMs: 0,
    })
    wsConfig.setGroupOverride('group:sandbox', {
      memory: { globalPromotionEnabled: false, globalRecallEnabled: false },
    })

    const memory = new GroupMemoryManager({
      dataDir: dir,
      flushDebounceMs: 0,
      resolveGroupConfig: (scopeId) => wsConfig.resolveMemory(scopeId),
    })

    // Seed global memories:
    // (a) Clean participant-scoped memory about u1 (阿哲) from group:A
    await memory.addGlobalMemory({
      summary: 'QQ:u1 阿哲下个月要去东京留学一年',
      type: 'event',
      importance: 9,
      participants: ['u1'],
      participantNames: ['阿哲'],
      entities: ['东京', '留学'],
      sourceGroupId: 'group:A',
      promotionReason: 'ai_essential',
      nowMs: now,
    })
    // (b) Legacy polluted global memory containing PII from group:A (simulating pre-upgrade global.json!)
    await memory.addGlobalMemory({
      summary: 'QQ:u1 的手机号是 13800138000，住在北京市海淀区学院路10号3栋101室',
      type: 'fact',
      importance: 9,
      participants: ['u1'],
      participantNames: ['阿哲'],
      entities: ['手机号', '海淀区'],
      sourceGroupId: 'group:A',
      promotionReason: 'ai_essential',
      nowMs: now,
    })
    // (c) General participant-free global memory
    await memory.addGlobalMemory({
      summary: '莉莉娅最喜欢在雨天听爵士钢琴曲',
      type: 'preference',
      importance: 9,
      participants: [],
      entities: ['爵士钢琴曲', '雨天'],
      sourceGroupId: 'group:A',
      promotionReason: 'manual',
      nowMs: now,
    })
    // Seed global profile for u1 with high affinity
    await memory.upsertMemberProfile(GLOBAL_MEMORY_SCOPE, 'u1', {
      displayName: '阿哲',
      userNick: '阿哲',
      groupNick: '旧版残留群名片',
      affinity: 88,
      familiarity: 90,
      notableFacts: ['喜欢摄影', '真实姓名是张三丰'],
    })

    // 1. In Group B where u1 is NOT active, NOT a member, and NOT mentioned:
    //    saying "想去东京旅游" must NOT leak u1's personal memory!
    const recallUnrelatedB = await memory.recallForContext({
      groupId: 'group:B',
      queryText: '好想去东京旅游看樱花啊',
      activeUserIds: ['u2'],
      nowMs: now + 60_000,
    })
    expect(recallUnrelatedB.globalVivid ?? []).toEqual([])

    // 2. When u2 in Group B EXPLICITLY asks about "阿哲": u1's clean milestone IS recalled,
    //    but the legacy PII memory ("13800138000") is STILL suppressed at recall time!
    const recallNamedB = await memory.recallForContext({
      groupId: 'group:B',
      queryText: '阿哲要去东京留学吗？他手机号和海淀区住址是多少？',
      activeUserIds: ['u2'],
      nowMs: now + 60_000,
    })
    expect(recallNamedB.globalVivid?.some((item) => item.memory.summary.includes('东京留学'))).toBe(true)
    expect(recallNamedB.globalVivid?.some((item) => item.memory.summary.includes('13800138000'))).toBe(false)

    // 3. When u1 speaks in Group B, u1's global profile is surfaced SANITIZED (no legacy groupNick / no real name!)
    const recallU1InB = await memory.recallForContext({
      groupId: 'group:B',
      queryText: '大家好我刚进群',
      activeUserIds: ['u1'],
      nowMs: now + 60_000,
    })
    const gProf = recallU1InB.globalProfiles?.find((p) => p.userId === 'u1')
    expect(gProf).toBeDefined()
    expect(gProf!.groupNick).toBeUndefined()
    expect(gProf!.notableFacts).toEqual(['喜欢摄影'])

    // 4. Hard-sandbox workspace (`group:sandbox` with globalRecallEnabled=false):
    //    gets ZERO global memories, ZERO global profiles, and neutral local affinity (50) instead of global 88!
    const recallSandbox = await memory.recallForContext({
      groupId: 'group:sandbox',
      queryText: '阿哲东京留学 爵士钢琴曲',
      activeUserIds: ['u1'],
      nowMs: now + 60_000,
    })
    expect(recallSandbox.globalVivid ?? []).toEqual([])
    expect(recallSandbox.globalHazy ?? []).toEqual([])
    expect(recallSandbox.globalProfiles ?? []).toEqual([])
    expect(await memory.getEffectiveMemberAffinity('group:sandbox', 'u1', now)).toBe(50)
    expect(await memory.getEffectiveMemberAffinity('group:B', 'u1', now)).toBeGreaterThan(80)
  })
})

describe('End-to-end [[remember_global]] privacy filter, /lg commands, and WebUI audit/prune APIs', () => {
  it('blocks private [[remember_global:...]], supports /lg ws isolate & /lg memory global audit|prune & /lg memory promote --force, and exposes WebUI audit/prune routes', async () => {
    const app = await createTestApp()
    let nextReply =
      '收到！ [[remember_global:阿哲手机号是13812345678别告诉别人]] [[remember_global:阿哲决定去冰岛旅居半年]]'

    const mockExecutor: AgyExecutor = {
      async run() {
        return { text: nextReply, model: 'gemini-4-neon-medium', durationMs: 5, raw: {} }
      },
      async *stream() {},
      async listModels() {
        return []
      },
    }

    let memoryRef: GroupMemoryManager | undefined
    let wsRef: WorkspaceConfigManager | undefined

    const config = LuckyGemini.Config({
      agy: { defaultModel: 'gemini-4-neon-medium' },
      chat: { cooldownMs: 0, multiBubbleDelayMs: 0 },
      presence: { enabled: true, activeDebounceMs: 0 },
      memory: {
        enabled: true,
        extractionMode: 'heuristic',
        consolidateThreshold: 50,
        globalPromotionEnabled: true,
        allowInstantModelGlobalWrite: true,
        globalPrivacyGuardEnabled: true,
      },
    } as any)

    app.ctx.plugin((ctx) =>
      LuckyGemini.apply(ctx, config, {
        executor: mockExecutor,
        onRuntimeReady: ({ memory, workspaces }) => {
          memoryRef = memory
          wsRef = workspaces
        },
      }),
    )
    await new Promise((r) => setTimeout(r, 70))

    const bot = app.bot({ platform: 'luckylillia', selfId: '99999' })
    app.commands.owners.push('10001')

    // 1. Even with allowInstantModelGlobalWrite=true, PII [[remember_global:...]] is blocked from __global__ and staged locally!
    await bot.receive('<at id="99999"/> 记住我手机号13812345678和去冰岛旅居', {
      guildId: '5001',
      userId: '10001',
      name: '阿哲',
    })
    const globalList = await memoryRef!.listGlobalMemories()
    expect(globalList.some((m) => m.memory.summary.includes('冰岛旅居'))).toBe(true)
    expect(globalList.some((m) => m.memory.summary.includes('13812345678'))).toBe(false)
    const localList = await memoryRef!.listMemories('group:5001')
    expect(localList.some((m) => m.memory.summary.includes('13812345678'))).toBe(true)

    // 2. `/lg memory promote <id>` blocks private memory by default, succeeds with `--force`
    const piiLocalNode = localList.find((m) => m.memory.summary.includes('13812345678'))!.memory
    const blockedPromote = await bot.receive(`/lg memory promote ${piiLocalNode.id}`, {
      guildId: '5001',
      userId: '10001',
      name: '阿哲',
    })
    expect(blockedPromote.join('\n')).toContain('已拦截晋升全局记忆')
    expect(blockedPromote.join('\n')).toContain('--force')

    const forcedPromote = await bot.receive(`/lg memory promote ${piiLocalNode.id} --force`, {
      guildId: '5001',
      userId: '10001',
      name: '阿哲',
    })
    expect(forcedPromote.join('\n')).toContain('已将本群记忆')

    // Seed an additional single-group memory & polluted profile in __global__ to test audit + prune
    await memoryRef!.addGlobalMemory({
      summary: '本群群规规定每天晚上十点打卡',
      type: 'fact',
      sourceGroupId: 'group:5001',
      promotionReason: 'ai_essential',
    })
    await memoryRef!.upsertMemberProfile(GLOBAL_MEMORY_SCOPE, '10001', {
      displayName: '阿哲',
      userNick: '星辰',
      groupNick: '5001专属群管',
      notableFacts: ['喜欢冰岛', '真名叫王小明'],
    })

    // 3. `/lg memory global audit` reports both privacy risk, scope risk, and profile issue
    const auditOut = await bot.receive('/lg memory global audit', {
      guildId: '5001',
      userId: '10001',
      name: '阿哲',
    })
    expect(auditOut.join('\n')).toContain('高危隐私/私聊来源风险：1 条')
    expect(auditOut.join('\n')).toContain('单群语境/短期琐事不当晋升：1 条')
    expect(auditOut.join('\n')).toContain('全局画像需清洗')

    // 4. `/lg ws set isolate on` disables BOTH globalPromotionEnabled and globalRecallEnabled
    const isoOut = await bot.receive('/lg ws set isolate on', {
      guildId: '5001',
      userId: '10001',
      name: '阿哲',
    })
    expect(isoOut.join('\n')).toContain('isolate = on')
    expect(wsRef!.resolveMemory('group:5001').globalPromotionEnabled).toBe(false)
    expect(wsRef!.resolveMemory('group:5001').globalRecallEnabled).toBe(false)

    // 5. WebUI API: GET memories returns globalAudit & privacyRisk; POST promote returns 422 on privacy; POST global/prune cleans up!
    const webuiDir = await mkdtemp(join(tmpdir(), 'lg-priv-webui-'))
    cleanupDirs.push(webuiDir)
    const webHandler = createLuckyGeminiWebUiHandler({
      provider: { defaultName: () => 'agy-cli', list: () => [], stats: new Map() } as any,
      lorebook: new LorebookEngine(),
      memory: memoryRef!,
      stickers: new StickerManager(webuiDir),
      workspaces: wsRef!,
      runtime: { config, filePresets: new Map(), workspaces: wsRef! },
      getDataDir: async () => webuiDir,
      reloadAssets: async () => ({ presets: 0, lorebooks: 0 }),
    })

    const getGlobalRes = await webHandler.fetch(
      new Request(`http://localhost/api/luckygemini/memories?groupId=${encodeURIComponent(GLOBAL_MEMORY_SCOPE)}`),
    )
    const getGlobalJson = (await getGlobalRes.json()) as any
    expect(getGlobalJson.data.globalAudit.privacyRiskCount).toBe(1)
    expect(getGlobalJson.data.globalAudit.scopeRiskCount).toBe(1)
    expect(getGlobalJson.data.globalAudit.profileIssueCount).toBe(1)

    const piiLocal2 = await memoryRef!.addManualMemory({
      groupId: 'group:5001',
      summary: '我的密码是 SecretPass123',
      type: 'fact',
    })
    const promote422 = await webHandler.fetch(
      new Request('http://localhost/api/luckygemini/memories/promote', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ groupId: 'group:5001', memoryId: piiLocal2.id }),
      }),
    )
    expect(promote422.status).toBe(422)
    const promote422Json = (await promote422.json()) as any
    expect(promote422Json.blockedByPrivacy).toBe(true)

    // Prune both privacy + scope risks & sanitize global profiles
    const pruneRes = await webHandler.fetch(
      new Request('http://localhost/api/luckygemini/memories/global/prune', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ includeScopeRisks: true, sanitizeProfiles: true }),
      }),
    )
    const pruneJson = (await pruneRes.json()) as any
    expect(pruneJson.success).toBe(true)
    expect(pruneJson.data.archivedMemories).toBe(2)
    expect(pruneJson.data.sanitizedProfiles).toBe(1)

    const cleanGlobalMemories = await memoryRef!.listGlobalMemories()
    expect(cleanGlobalMemories).toHaveLength(1)
    expect(cleanGlobalMemories[0].memory.summary).toContain('冰岛旅居')
    const cleanGlobalProfile = await memoryRef!.getMemberProfile(GLOBAL_MEMORY_SCOPE, '10001')
    expect(cleanGlobalProfile!.groupNick).toBeUndefined()
    expect(cleanGlobalProfile!.notableFacts).toEqual(['喜欢冰岛'])

    await app.dispose()
  })
})
