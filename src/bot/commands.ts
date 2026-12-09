import type { Context, Session } from '@luckylillia/plugin-sdk'
import type { AgyExecutor } from '../agy/types.js'
import type { LorebookEngine } from '../lorebook/engine.js'
import type { GroupMemoryManager } from '../memory/manager.js'
import { BUILTIN_PERSONA_PRESETS, BUILTIN_STYLE_PRESETS } from '../persona/presets.js'
import type { AgyAiProviderService } from '../provider/service.js'
import { resolveEffectivePersonaAndStyle, type ChatRuntimeState } from './chat-handler.js'
import type { StickerManager } from './stickers.js'

function scopeIdOf(session: Session): string {
  if (!session.isDirect && session.guildId) return `group:${session.guildId}`
  if (!session.isDirect && session.channelId) return `channel:${session.channelId}`
  return `direct:${session.userId ?? session.channelId ?? 'unknown'}`
}

export function registerLuckyGeminiCommands(deps: {
  ctx: Context
  runtime: ChatRuntimeState
  driver: AgyExecutor
  provider: AgyAiProviderService
  lorebook: LorebookEngine
  memory: GroupMemoryManager
  stickers?: StickerManager
  reloadAssets: () => Promise<{ presets: number; lorebooks: number }>
}) {
  const { ctx, runtime, driver, provider, lorebook, memory, stickers, reloadAssets } = deps

  ctx.command('lg [subcommand:string] [arg:text]', 'LuckyGemini 状态与管理指令').action(async ({ session }, sub, arg) => {
    const scopeId = scopeIdOf(session)
    const action = (sub ?? 'status').trim().toLowerCase()

    if (action === 'help' || action === 'h') {
      return [
        'LuckyGemini 指令一览：',
        '- lg status：查看 AGY 服务、人设、世界书与记忆状态',
        '- lg models：实时获取原生 agy-cli 可用模型列表',
        '- lg persona [预设名|reset]：查看或切换当前群人设',
        '- lg style [风格名|reset]：查看或切换当前群语言风格',
        '- lg lore <list|reload|mount|unmount|test> [参数]：管理类 SillyTavern 世界书',
        '- lg memory <stats|list|search|remember|pin|forget|consolidate|sweep|profile> [参数]：管理动态群聊记忆',
        '- lg sticker <list|del <id>>：查看或管理表情包库',
        '- lg reset：清空当前群短期工作缓冲（保留长期记忆）',
      ].join('\n')
    }

    if (action === 'status') {
      const { persona, style } = resolveEffectivePersonaAndStyle(runtime, scopeId)
      const memStats = await memory.getStats(scopeId)
      const books = lorebook.getActiveBooksForScope(scopeId)
      const service = provider.list()[0]
      const stats = provider.stats.get(provider.defaultName())
      return [
        `[LuckyGemini 状态]`,
        `- AI 服务源：${service?.name ?? 'agy-cli'} (模型: ${runtime.config.agy.defaultModel || 'agy 默认'})`,
        `- 调用统计：${stats?.calls ?? 0} 次调用 / ${stats?.failures ?? 0} 次失败${stats?.latency ? ` / 最近耗时 ${stats.latency}ms` : ''}`,
        `- 当前人设：${persona.name} | 风格：${style.name} (${style.verbosity})`,
        `- 已挂载世界书：${books.length} 本 (${books.map((b) => `${b.name}[${b.entries.length}]`).join('、') || '无'})`,
        `- 动态记忆：活跃 ${memStats.totalActive} 条（清晰 ${memStats.vivid} / 模糊 ${memStats.hazy} / 沉睡 ${memStats.dormant} / 固定 ${memStats.pinned}），已遗忘归档 ${memStats.archived} 条，群友档案 ${memStats.profiles} 份`,
      ].join('\n')
    }

    if (action === 'models') {
      try {
        const models = await driver.listModels({ forceRefresh: true })
        if (models.length === 0) return 'agy models 未返回模型列表，请检查 agy-cli 是否已完成登录认证。'
        return [
          `原生 agy-cli 可用模型 (${models.length})：`,
          ...models.slice(0, 20).map((m) => `- ${m.id}  (${m.label})`),
        ].join('\n')
      } catch (error) {
        return `获取 agy 模型失败：${error instanceof Error ? error.message : String(error)}`
      }
    }

    if (action === 'persona') {
      const target = arg?.trim()
      const allPresets = [
        ...Object.keys(BUILTIN_PERSONA_PRESETS),
        ...runtime.filePresets.keys(),
      ]
      if (!target) {
        const { persona } = resolveEffectivePersonaAndStyle(runtime, scopeId)
        return [
          `当前人设：${persona.name}`,
          `设定：${persona.description.slice(0, 120)}`,
          `可用预设：${[...new Set(allPresets)].join('、')}`,
          '用法：lg persona <预设名> 或 lg persona reset',
        ].join('\n')
      }
      if (target === 'reset') {
        runtime.groupOverrides.delete(scopeId)
        return '已恢复当前群聊为默认全局人设与风格。'
      }
      if (runtime.filePresets.has(target) || target in BUILTIN_PERSONA_PRESETS) {
        const prev = runtime.groupOverrides.get(scopeId) ?? {}
        runtime.groupOverrides.set(scopeId, { ...prev, presetId: target })
        const { persona } = resolveEffectivePersonaAndStyle(runtime, scopeId)
        return `已将当前群聊人设切换为「${persona.name}」(预设: ${target})。`
      }
      // Allow inline quick override of persona description
      const prev = runtime.groupOverrides.get(scopeId) ?? {}
      runtime.groupOverrides.set(scopeId, {
        ...prev,
        persona: { ...(prev.persona ?? {}), description: target },
      })
      return `已动态更新当前群聊人设描述。`
    }

    if (action === 'style') {
      const target = arg?.trim()
      const presets = Object.keys(BUILTIN_STYLE_PRESETS)
      if (!target) {
        const { style } = resolveEffectivePersonaAndStyle(runtime, scopeId)
        return [
          `当前语言风格：${style.name}（语气：${style.tone}）`,
          `内置风格预设：${presets.join('、')}`,
          '用法：lg style <预设名> 或 lg style <自定义语气描述> 或 lg style reset',
        ].join('\n')
      }
      if (target === 'reset') {
        const prev = runtime.groupOverrides.get(scopeId)
        if (prev) {
          delete prev.style
          runtime.groupOverrides.set(scopeId, prev)
        }
        return '已恢复当前群聊为默认语言风格。'
      }
      const prev = runtime.groupOverrides.get(scopeId) ?? {}
      if (target in BUILTIN_STYLE_PRESETS) {
        runtime.groupOverrides.set(scopeId, {
          ...prev,
          style: { ...BUILTIN_STYLE_PRESETS[target] },
        })
        return `已将当前群聊语言风格切换为「${BUILTIN_STYLE_PRESETS[target].name}」。`
      }
      runtime.groupOverrides.set(scopeId, {
        ...prev,
        style: { ...(prev.style ?? {}), name: '自定义风格', tone: target },
      })
      return `已将当前群聊语气基调调整为：${target}`
    }

    if (action === 'lore') {
      const parts = (arg ?? '').trim().split(/\s+/)
      const loreOp = (parts[0] || 'list').toLowerCase()
      const loreArg = parts.slice(1).join(' ').trim()

      if (loreOp === 'list') {
        const all = lorebook.listBooks()
        const active = new Set(lorebook.getActiveBooksForScope(scopeId).map((b) => b.id))
        if (all.length === 0) return '当前未加载任何世界书。可将 SillyTavern 导出的 JSON 放入 lorebooks 目录后执行 `lg lore reload`。'
        return [
          `已加载世界书 (${all.length})：`,
          ...all.map(
            (b) =>
              `- ${b.id} (${b.name}, ${b.entries} 词条) ${active.has(b.id) ? '[本群已挂载]' : '[未挂载]'}`,
          ),
        ].join('\n')
      }

      if (loreOp === 'reload') {
        const counts = await reloadAssets()
        return `热重载完成：已加载 ${counts.lorebooks} 本世界书、${counts.presets} 份外部人设预设。`
      }

      if (loreOp === 'mount' && loreArg) {
        return lorebook.mountForGroup(scopeId, loreArg)
          ? `已在本群挂载世界书：${loreArg}`
          : `未找到世界书 ID：${loreArg}`
      }

      if (loreOp === 'unmount' && loreArg) {
        return lorebook.unmountForGroup(scopeId, loreArg)
          ? `已在本群卸载世界书：${loreArg}`
          : `本群未单独挂载该世界书：${loreArg}`
      }

      if (loreOp === 'test' && loreArg) {
        const scan = lorebook.scan({ messages: [loreArg], scopeId, dryRun: true })
        if (scan.activated.length === 0) return `测试文本未触发任何世界书词条。`
        return [
          `触发 ${scan.activated.length} 条词条（估算 ${scan.totalTokens} tokens）：`,
          ...scan.activated.map(
            (m) => `- [${m.matchedBy}|${m.entry.position}|order:${m.entry.order}] ${m.entry.comment}`,
          ),
        ].join('\n')
      }

      return '用法：lg lore <list|reload|mount <id>|unmount <id>|test <测试文本>>'
    }

    if (action === 'memory' || action === 'mem') {
      const parts = (arg ?? '').trim().split(/\s+/)
      const memOp = (parts[0] || 'stats').toLowerCase()
      const memArg = parts.slice(1).join(' ').trim()

      if (memOp === 'stats') {
        const s = await memory.getStats(scopeId)
        return [
          `[当前群记忆统计]`,
          `- 短期工作记忆：${s.workingMessages} 条（待提炼 ${s.unconsolidated} 条）`,
          `- 活跃长期记忆：${s.totalActive} 条（清晰 ${s.vivid} / 模糊 ${s.hazy} / 沉睡 ${s.dormant} / 永久固定 ${s.pinned}）`,
          `- 已自然遗忘归档：${s.archived} 条`,
          `- 群友印象档案：${s.profiles} 份 | 群梗文化：${s.cultureNotes} 条`,
        ].join('\n')
      }

      if (memOp === 'list') {
        const items = await memory.listMemories(scopeId)
        if (items.length === 0) return '当前群还没有生成长期记忆。'
        return [
          `当前群活跃记忆（按记忆清晰度排序，前 10 条）：`,
          ...items.slice(0, 10).map((i) => {
            const pct = Math.round(i.retrievability * 100)
            const pinTag = i.memory.pinned ? '📌' : ''
            return `- ${pinTag}[${i.memory.id}|${i.clarity} ${pct}%|${i.memory.type}] ${i.memory.summary}`
          }),
        ].join('\n')
      }

      if (memOp === 'search' && memArg) {
        const recalled = await memory.recallForContext({
          groupId: scopeId,
          queryText: memArg,
          activeUserIds: session.userId ? [session.userId] : [],
          reinforce: false,
        })
        const all = [...recalled.vivid, ...recalled.hazy, ...recalled.reactivated]
        if (all.length === 0) return `没有检索到与「${memArg}」相关的记忆。`
        return [
          `检索到 ${all.length} 条相关记忆：`,
          ...all.map(
            (i) =>
              `- [${i.memory.id}|${i.clarity}${i.cueReactivated ? '·唤醒' : ''}] ${
                i.clarity === 'hazy' ? i.memory.gist : i.memory.summary
              }`,
          ),
        ].join('\n')
      }

      if (memOp === 'remember' && memArg) {
        const node = await memory.addManualMemory({
          groupId: scopeId,
          summary: memArg,
          type: 'fact',
          importance: 9,
          pinned: false,
          participants: session.userId ? [session.userId] : [],
        })
        return `已记下这条记忆 [${node.id}]：${node.summary}`
      }

      if (memOp === 'pin' && memArg) {
        const ok = await memory.pinMemory(scopeId, memArg, true)
        return ok ? `已将记忆 ${memArg} 设为永久固定（不会自然遗忘）。` : `未找到记忆 ID：${memArg}`
      }

      if (memOp === 'forget' && memArg) {
        const ok = await memory.forgetMemory(scopeId, memArg)
        return ok ? `已手动遗忘并归档记忆 ${memArg}。` : `未找到记忆 ID：${memArg}`
      }

      if (memOp === 'consolidate') {
        const res = await memory.consolidate(scopeId)
        return `记忆提炼完成：新增 ${res.added} 条，强化合并 ${res.merged} 条，更新覆盖 ${res.superseded} 条，刷新群友档案 ${res.profilesUpdated} 份。`
      }

      if (memOp === 'sweep') {
        const rep = await memory.runForgettingSweep(scopeId)
        return `遗忘曲线维护完成：清晰 ${rep.vivid} / 模糊 ${rep.hazy} / 沉睡 ${rep.dormant} / 本次自然遗忘 ${rep.newlyForgotten} 条。`
      }

      if (memOp === 'profile') {
        const uid = memArg || session.userId || ''
        const profile = await memory.getMemberProfile(scopeId, uid)
        if (!profile) return `暂无用户 ${uid} 的群友印象档案。`
        return [
          `[群友印象：${profile.displayName} (${profile.userId})]`,
          `- 熟悉度：${profile.familiarity}/100 | 互动次数：${profile.interactionCount}`,
          `- 性格印象：${profile.traits.join('、') || '暂无'}`,
          `- 兴趣偏好：${profile.interests.join('、') || '暂无'}`,
          `- 已知信息：${profile.notableFacts.join('；') || '暂无'}`,
        ].join('\n')
      }

      return '用法：lg memory <stats|list|search <词>|remember <内容>|pin <id>|forget <id>|consolidate|sweep|profile [uid]>'
    }

    if (action === 'sticker' || action === 'stickers') {
      if (!stickers) return '表情包库尚未初始化。'
      const parts = (arg ?? '').trim().split(/\s+/)
      const op = (parts[0] || 'list').toLowerCase()
      const target = parts.slice(1).join(' ').trim()
      if (op === 'list') {
        const list = await stickers.list()
        if (list.length === 0) return '当前表情包库为空。可在 WebUI「LuckyGemini 工作台 -> 互动与表情包」中上传，或开启自动收集。'
        return [
          `表情包库共 ${list.length} 张（前 15 张）：`,
          ...list.slice(0, 15).map((s) => `- [${s.id}] ${s.name} (${s.emotion}) 标签:${s.tags.join('/') || '无'} 使用:${s.usageCount}次`),
        ].join('\n')
      }
      if ((op === 'del' || op === 'delete' || op === 'rm') && target) {
        return (await stickers.remove(target)) ? `已删除表情包 ${target}。` : `未找到表情包 ${target}。`
      }
      return '用法：lg sticker <list|del <id>>'
    }

    if (action === 'reset') {
      await memory.clearWorkingBuffer(scopeId)
      return '已清空当前群短期工作记忆缓冲（长期记忆与群友档案已保留）。'
    }

    return `未知子命令 "${action}"，发送 \`lg help\` 查看帮助。`
  })
}
