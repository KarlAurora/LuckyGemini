import { createElement as h, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Icon, SelectInput, usePluginContext } from '@luckylillia/plugin-sdk/webui'
import { formatShortTime, getErrorMessage } from '../api.js'
import { CollapsibleSchemaSection, ConfirmActionButton, PillBadge } from '../components.js'
import {
  CARD_SECTION_STYLE,
  COLORS,
  INPUT_STYLE,
  ROW_BETWEEN_STYLE,
  ROW_STYLE,
  STACK_STYLE,
} from '../styles.js'
import {
  CLARITY_FILTER_OPTIONS,
  GLOBAL_SCOPE_ID,
  HEX_SCOPE_REGEX,
  MEMORY_DEFAULT_IMPORTANCE,
  MEMORY_DEFAULT_STABILITY_HOURS,
  MEMORY_EDIT_DEFAULT_IMPORTANCE,
  MEMORY_IMPORTANCE_MAX,
  MEMORY_IMPORTANCE_MIN,
  MEMORY_PINNED_DEFAULT_IMPORTANCE,
  MEMORY_TYPE_LABEL,
  MEMORY_TYPE_OPTIONS,
  NEW_PROFILE_SENTINEL,
  PROFILE_DEFAULT_AFFINITY,
  PROFILE_DEFAULT_WARMTH,
  PROFILE_EDIT_DEFAULT_FAMILIARITY,
  PROFILE_FAMILIARITY_MAX,
  PROFILE_NEW_DEFAULT_FAMILIARITY,
  MemoryEditorForm,
  ProfileEditorCard,
  formatAffinityBadge,
  getClarityLabel,
  getClarityTone,
  resolveUiProfileAffinity,
} from './memory-forms.js'

function useMemoryWorkspace(ctx, reloadStatus) {
  const [groupDetails, setGroupDetails] = useState([])
  const [groupId, setGroupId] = useState('')
  const [groupMemoryData, setGroupMemoryData] = useState(null)
  const [confirmKey, setConfirmKey] = useState(null)
  const [isBusy, setIsBusy] = useState(false)
  const [mergeTarget, setMergeTarget] = useState('')
  const [isMergeBoxOpen, setIsMergeBoxOpen] = useState(false)
  const loadRequestSeqRef = useRef(0)

  const loadGroups = useCallback(async () => {
    try {
      const response = await ctx.api('/api/luckygemini/groups')
      const details = Array.isArray(response?.groupDetails) ? response.groupDetails : []
      setGroupDetails(details)
      setGroupId((previousGroupId) => previousGroupId || details[0]?.groupId || '')
    } catch {
      // Keep previous list if background refresh fails
    }
  }, [ctx])

  const loadGroupData = useCallback(
    async (targetGroupId) => {
      const requestSeq = ++loadRequestSeqRef.current
      if (!targetGroupId) {
        setGroupMemoryData(null)
        return
      }
      try {
        const response = await ctx.api(
          `/api/luckygemini/memories?groupId=${encodeURIComponent(targetGroupId)}`,
        )
        // Guard against out-of-order responses when switching groups quickly.
        if (requestSeq !== loadRequestSeqRef.current) return
        setGroupMemoryData(response)
      } catch (error) {
        if (requestSeq !== loadRequestSeqRef.current) return
        ctx.toast(getErrorMessage(error), 'error')
      }
    },
    [ctx],
  )

  useEffect(() => {
    loadGroups()
  }, [loadGroups])

  useEffect(() => {
    setConfirmKey(null)
    setIsMergeBoxOpen(false)
    setMergeTarget('')
    if (groupId) {
      void loadGroupData(groupId)
    } else {
      loadRequestSeqRef.current++
      setGroupMemoryData(null)
    }
  }, [groupId, loadGroupData])

  const submitGroupAction = useCallback(
    async (path, body, okMessage, afterOk) => {
      if (!groupId) return false
      setIsBusy(true)
      try {
        await ctx.api(path, { method: 'POST', body: { groupId, ...body } })
        setConfirmKey(null)
        if (okMessage) ctx.toast(okMessage, 'success')
        afterOk?.()
        await Promise.all([loadGroupData(groupId), loadGroups()])
        reloadStatus?.()
        return true
      } catch (error) {
        ctx.toast(getErrorMessage(error), 'error')
        return false
      } finally {
        setIsBusy(false)
      }
    },
    [ctx, groupId, loadGroupData, loadGroups, reloadStatus],
  )

  const handleMergeWorkspace = async () => {
    if (!groupId || !mergeTarget || groupId === mergeTarget || groupId === GLOBAL_SCOPE_ID) return
    setIsBusy(true)
    try {
      await ctx.api('/api/luckygemini/groups/merge', {
        method: 'POST',
        body: { sourceGroupId: groupId, targetGroupId: mergeTarget, createAlias: true },
      })
      ctx.toast('工作区已合并，并已自动绑定跨平台别名防止再次分裂', 'success')
      setIsMergeBoxOpen(false)
      const nextTarget = mergeTarget
      setMergeTarget('')
      setGroupId(nextTarget)
      await Promise.all([loadGroups(), loadGroupData(nextTarget)])
      reloadStatus?.()
    } catch (error) {
      ctx.toast(getErrorMessage(error), 'error')
    } finally {
      setIsBusy(false)
    }
  }

  const handleDeleteWorkspace = async () => {
    if (!groupId || groupId === GLOBAL_SCOPE_ID) return
    setIsBusy(true)
    try {
      await ctx.api('/api/luckygemini/groups/delete', {
        method: 'POST',
        body: { groupId },
      })
      ctx.toast(`已删除重复工作区 ${groupId}`, 'success')
      setConfirmKey(null)
      setGroupId(GLOBAL_SCOPE_ID)
      await Promise.all([loadGroups(), loadGroupData(GLOBAL_SCOPE_ID)])
      reloadStatus?.()
    } catch (error) {
      ctx.toast(getErrorMessage(error), 'error')
    } finally {
      setIsBusy(false)
    }
  }

  return {
    groupDetails,
    groupId,
    setGroupId,
    groupMemoryData,
    confirmKey,
    setConfirmKey,
    isBusy,
    mergeTarget,
    setMergeTarget,
    isMergeBoxOpen,
    setIsMergeBoxOpen,
    loadGroups,
    loadGroupData,
    submitGroupAction,
    handleMergeWorkspace,
    handleDeleteWorkspace,
  }
}

function WorkspaceHeaderBar({
  groupDetails,
  groupId,
  setGroupId,
  stats,
  globalAudit,
  isBusy,
  confirmKey,
  setConfirmKey,
  mergeTarget,
  setMergeTarget,
  isMergeBoxOpen,
  setIsMergeBoxOpen,
  onRefresh,
  submitGroupAction,
  onMergeWorkspace,
  onDeleteWorkspace,
}) {
  const [newSummary, setNewSummary] = useState('')
  const [newType, setNewType] = useState('fact')
  const [newImportance, setNewImportance] = useState(MEMORY_DEFAULT_IMPORTANCE)
  const [newIsPinned, setNewIsPinned] = useState(false)

  const groupOptions = useMemo(() => {
    if (groupDetails.length === 0) return [{ value: '', label: '暂无已记录群聊' }]
    return groupDetails.map((group) => {
      const rawId = String(group.groupId ?? '')
      const openIdHint = HEX_SCOPE_REGEX.test(rawId) ? ' [QQ官方OpenID]' : ''
      const baseName = group.groupName ? `${group.groupName} (${rawId})` : rawId
      return {
        value: rawId,
        label: `${baseName}${openIdHint} · ${group.memories}记 / ${group.profiles}画像`,
      }
    })
  }, [groupDetails])

  const mergeTargetOptions = useMemo(() => {
    const others = groupDetails.filter(
      (group) => group.groupId && group.groupId !== GLOBAL_SCOPE_ID && group.groupId !== groupId,
    )
    return [
      { value: '', label: '选择要归并到的主工作区…' },
      ...others.map((group) => ({
        value: group.groupId,
        label: group.groupName ? `${group.groupName} (${group.groupId})` : group.groupId,
      })),
    ]
  }, [groupDetails, groupId])

  const addManualMemory = async () => {
    if (!groupId || !newSummary.trim()) return
    const defaultImportance = newIsPinned
      ? MEMORY_PINNED_DEFAULT_IMPORTANCE
      : MEMORY_DEFAULT_IMPORTANCE
    const isSucceeded = await submitGroupAction(
      '/api/luckygemini/memories/add',
      {
        summary: newSummary.trim(),
        type: newType,
        isPinned: newIsPinned,
        importance: Number(newImportance) || defaultImportance,
      },
      '已写入长期记忆',
    )
    if (isSucceeded) setNewSummary('')
  }

  return h(
    'section',
    { className: 'rounded-xl border border-theme-divider', style: CARD_SECTION_STYLE },
    h(
      'div',
      { style: ROW_BETWEEN_STYLE },
      h(
        'div',
        { style: { ...ROW_STYLE, flex: '1 1 260px' } },
        h(SelectInput, { value: groupId, options: groupOptions, onChange: setGroupId }),
        h(
          'button',
          { type: 'button', className: 'btn-glass text-xs', onClick: onRefresh },
          h(Icon, { name: 'refresh-cw', size: 13 }),
          '刷新',
        ),
      ),
      h(
        'div',
        { style: ROW_STYLE },
        h(
          'button',
          {
            type: 'button',
            className: 'btn-glass text-xs',
            disabled: isBusy || !groupId,
            onClick: () => submitGroupAction('/api/luckygemini/memories/consolidate', {}, '记忆提炼已完成'),
          },
          h(Icon, { name: 'sparkles', size: 13 }),
          '立即提炼',
        ),
        h(
          'button',
          {
            type: 'button',
            className: 'btn-glass text-xs',
            disabled: isBusy || !groupId,
            onClick: () => submitGroupAction('/api/luckygemini/memories/sweep', {}, '遗忘曲线维护已完成'),
          },
          h(Icon, { name: 'wind', size: 13 }),
          '执行遗忘维护',
        ),
        groupId &&
          groupId !== GLOBAL_SCOPE_ID &&
          mergeTargetOptions.length > 1 &&
          h(
            'button',
            {
              type: 'button',
              className: 'btn-glass text-xs',
              disabled: isBusy,
              onClick: () => setIsMergeBoxOpen((wasOpen) => !wasOpen),
            },
            h(Icon, { name: 'git-merge', size: 13 }),
            '归并去重',
          ),
        groupId &&
          groupId !== GLOBAL_SCOPE_ID &&
          h(ConfirmActionButton, {
            actionKey: 'ws:delete',
            confirmKey,
            setConfirmKey,
            label: '删除工作区',
            isBusy,
            onConfirm: onDeleteWorkspace,
          }),
        stats &&
          stats.workingMessages > 0 &&
          h(ConfirmActionButton, {
            actionKey: 'working:clear',
            confirmKey,
            setConfirmKey,
            label: '清空短期缓冲',
            confirmLabel: '确认清空缓冲',
            icon: 'trash-2',
            isBusy,
            isDanger: false,
            onConfirm: () =>
              submitGroupAction('/api/luckygemini/memories/working/clear', {}, '已清空短期工作缓冲'),
          }),
      ),
    ),

    isMergeBoxOpen &&
      groupId &&
      groupId !== GLOBAL_SCOPE_ID &&
      h(
        'div',
        {
          className: 'rounded-xl bg-theme-item border border-theme-divider',
          style: { padding: 12, display: 'grid', gap: 8 },
        },
        h(
          'div',
          { className: 'text-xs text-theme-secondary' },
          `将重复工作区「${groupId}」的记忆与画像合并至主工作区，并自动绑定跨平台别名（防止 NTQQ 与 QQ 官方机器人再次拆成两份）：`,
        ),
        h(
          'div',
          { style: ROW_STYLE },
          h(
            'div',
            { style: { flex: '1 1 240px' } },
            h(SelectInput, {
              value: mergeTarget,
              options: mergeTargetOptions,
              onChange: setMergeTarget,
            }),
          ),
          h(
            'button',
            {
              type: 'button',
              className: 'btn-primary text-xs',
              disabled: isBusy || !mergeTarget,
              onClick: onMergeWorkspace,
            },
            '确认合并并绑定别名',
          ),
          h(
            'button',
            {
              type: 'button',
              className: 'btn-glass text-xs',
              disabled: isBusy,
              onClick: () => setIsMergeBoxOpen(false),
            },
            '取消',
          ),
        ),
      ),

    stats &&
      h(
        'div',
        { style: { display: 'flex', flexWrap: 'wrap', gap: 8 } },
        h(PillBadge, { label: `短期缓冲 ${stats.workingMessages}`, tone: 'neutral' }),
        h(PillBadge, { label: `清晰 ${stats.vivid}`, tone: 'green' }),
        h(PillBadge, { label: `模糊 ${stats.hazy}`, tone: 'amber' }),
        h(PillBadge, { label: `沉睡 ${stats.dormant}`, tone: 'purple' }),
        h(PillBadge, { label: `📌 固定 ${stats.pinned}`, tone: 'blue' }),
        h(PillBadge, { label: `已遗忘归档 ${stats.archived}`, tone: 'neutral' }),
        h(PillBadge, { label: `角色画像 ${stats.profiles}`, tone: 'blue' }),
        h(PillBadge, { label: `群内氛围 ${stats.cultureNotes}`, tone: 'purple' }),
      ),

    groupId === GLOBAL_SCOPE_ID &&
      globalAudit &&
      globalAudit.privacyRiskCount + globalAudit.scopeRiskCount + globalAudit.profileIssueCount > 0 &&
      h(
        'div',
        {
          className: 'rounded-xl bg-theme-item border border-theme-divider',
          style: { padding: 12, display: 'grid', gap: 8 },
        },
        h(
          'div',
          { style: ROW_BETWEEN_STYLE },
          h(
            'div',
            { style: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6 } },
            h('span', { className: 'text-xs font-semibold text-theme' }, '全局记忆隐私与隔离体检'),
            globalAudit.privacyRiskCount > 0 &&
              h(PillBadge, { label: `高危隐私/私聊来源 ${globalAudit.privacyRiskCount}`, tone: 'red' }),
            globalAudit.scopeRiskCount > 0 &&
              h(PillBadge, { label: `单群不当晋升 ${globalAudit.scopeRiskCount}`, tone: 'amber' }),
            globalAudit.profileIssueCount > 0 &&
              h(PillBadge, { label: `画像待清洗 ${globalAudit.profileIssueCount}`, tone: 'purple' }),
          ),
          h(
            'div',
            { style: ROW_STYLE },
            h(ConfirmActionButton, {
              actionKey: 'global:prune:privacy',
              confirmKey,
              setConfirmKey,
              label: '清理隐私与清洗画像',
              confirmLabel: '确认清理高危项',
              icon: 'shield-alert',
              isBusy,
              isDanger: false,
              onConfirm: () =>
                submitGroupAction(
                  '/api/luckygemini/memories/global/prune',
                  { includeScopeRisks: false, sanitizeProfiles: true },
                  '已归档高危隐私全局记忆并清洗画像',
                ),
            }),
            h(ConfirmActionButton, {
              actionKey: 'global:prune:all',
              confirmKey,
              setConfirmKey,
              label: '清理隐私+单群不当项',
              confirmLabel: '确认全部清理',
              icon: 'trash-2',
              isBusy,
              onConfirm: () =>
                submitGroupAction(
                  '/api/luckygemini/memories/global/prune',
                  { includeScopeRisks: true, sanitizeProfiles: true },
                  '已归档全部隐私与单群不当全局记忆并清洗画像',
                ),
            }),
          ),
        ),
        h(
          'div',
          { className: 'text-xs text-theme-muted' },
          '清理会将风险条目移至全局归档区（不会影响原群工作区，📌 永久固定项默认保留），并自动移除全局画像中的单群名片与敏感记录。',
        ),
      ),

    groupId &&
      h(
        'div',
        { style: { display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' } },
        h('input', {
          type: 'text',
          value: newSummary,
          onChange: (event) => setNewSummary(event.target.value),
          onKeyDown: (event) => event.key === 'Enter' && addManualMemory(),
          placeholder: '手动写入一条长期记忆…',
          style: { ...INPUT_STYLE, flex: '1 1 220px' },
        }),
        h(
          'div',
          { style: { width: 140 } },
          h(SelectInput, { value: newType, options: MEMORY_TYPE_OPTIONS, onChange: setNewType }),
        ),
        h(
          'label',
          {
            className: 'text-xs text-theme-secondary',
            style: { display: 'inline-flex', alignItems: 'center', gap: 4 },
          },
          '重要度',
          h('input', {
            type: 'number',
            min: MEMORY_IMPORTANCE_MIN,
            max: MEMORY_IMPORTANCE_MAX,
            value: newImportance,
            onChange: (event) => setNewImportance(event.target.value),
            style: { ...INPUT_STYLE, width: 58, padding: '6px 8px' },
          }),
        ),
        h(
          'label',
          {
            className: 'text-xs text-theme-secondary',
            style: { display: 'inline-flex', alignItems: 'center', gap: 4, cursor: 'pointer' },
          },
          h('input', {
            type: 'checkbox',
            checked: newIsPinned,
            onChange: (event) => setNewIsPinned(event.target.checked),
          }),
          '永久固定',
        ),
        h(
          'button',
          {
            type: 'button',
            className: 'btn-primary text-xs',
            disabled: isBusy || !newSummary.trim(),
            onClick: addManualMemory,
          },
          '写入记忆',
        ),
      ),
  )
}

function ActiveMemoriesSubTab({
  groupId,
  memories,
  filter,
  clarityFilter,
  setClarityFilter,
  isBusy,
  confirmKey,
  setConfirmKey,
  submitGroupAction,
}) {
  const [editingMemoryId, setEditingMemoryId] = useState(null)
  const [memoryDraft, setMemoryDraft] = useState(null)

  useEffect(() => {
    setEditingMemoryId(null)
    setMemoryDraft(null)
  }, [groupId])

  const filteredMemories = useMemo(() => {
    const query = filter.trim().toLowerCase()
    return memories.filter((memory) => {
      if (clarityFilter === 'pinned' && !memory.isPinned) return false
      if (clarityFilter !== 'all' && clarityFilter !== 'pinned' && memory.clarity !== clarityFilter) {
        return false
      }
      if (!query) return true
      return (
        memory.summary.toLowerCase().includes(query) ||
        (memory.gist ?? '').toLowerCase().includes(query) ||
        (memory.type ?? '').toLowerCase().includes(query) ||
        (memory.id ?? '').toLowerCase().includes(query) ||
        (memory.entities ?? []).some((entity) => entity.toLowerCase().includes(query)) ||
        (memory.participants ?? []).some((uid) => uid.toLowerCase().includes(query)) ||
        (memory.participantNames ?? []).some((name) => name.toLowerCase().includes(query))
      )
    })
  }, [memories, filter, clarityFilter])

  const startEditMemory = (memory) => {
    setConfirmKey(null)
    setEditingMemoryId(memory.id)
    setMemoryDraft({
      summary: memory.summary ?? '',
      gist: memory.gist ?? '',
      type: memory.type ?? 'fact',
      importance: String(memory.importance ?? MEMORY_EDIT_DEFAULT_IMPORTANCE),
      stabilityHours: String(memory.stabilityHours ?? MEMORY_DEFAULT_STABILITY_HOURS),
      entities: (memory.entities ?? []).join(', '),
      participants: (memory.participants ?? []).join(', '),
      participantNames: (memory.participantNames ?? []).join(', '),
      isPinned: Boolean(memory.isPinned),
      refreshRecall: false,
    })
  }

  const saveEditMemory = async () => {
    if (!editingMemoryId || !memoryDraft || !memoryDraft.summary.trim()) return
    await submitGroupAction(
      '/api/luckygemini/memories/update',
      {
        memoryId: editingMemoryId,
        summary: memoryDraft.summary.trim(),
        gist: memoryDraft.gist,
        type: memoryDraft.type,
        importance: Number(memoryDraft.importance),
        stabilityHours: Number(memoryDraft.stabilityHours),
        entities: memoryDraft.entities,
        participants: memoryDraft.participants,
        participantNames: memoryDraft.participantNames,
        isPinned: Boolean(memoryDraft.isPinned),
        refreshRecall: Boolean(memoryDraft.refreshRecall),
      },
      '记忆已更新',
      () => {
        setEditingMemoryId(null)
        setMemoryDraft(null)
      },
    )
  }

  return h(
    'div',
    { style: { display: 'grid', gap: 10 } },
    h(
      'div',
      { style: { display: 'flex', flexWrap: 'wrap', gap: 6 } },
      ...CLARITY_FILTER_OPTIONS.map((option) =>
        h(
          'button',
          {
            key: option.id,
            type: 'button',
            className: clarityFilter === option.id ? 'btn-primary text-xs' : 'btn-glass text-xs',
            style: { padding: '4px 10px', borderRadius: 999 },
            onClick: () => setClarityFilter(option.id),
          },
          option.label,
        ),
      ),
    ),
    filteredMemories.length === 0
      ? h(
          'div',
          { className: 'rounded-xl bg-theme-item text-theme-muted text-sm', style: { padding: 24, textAlign: 'center' } },
          '当前没有符合条件的活跃记忆。',
        )
      : h(
          'div',
          { style: { display: 'grid', gap: 10 } },
          ...filteredMemories.map((memory) => {
            if (editingMemoryId === memory.id && memoryDraft) {
              return h(MemoryEditorForm, {
                key: memory.id,
                draft: memoryDraft,
                setDraft: setMemoryDraft,
                isBusy,
                onSave: saveEditMemory,
                onCancel: () => {
                  setEditingMemoryId(null)
                  setMemoryDraft(null)
                },
              })
            }
            const percent = Math.round((memory.retrievability ?? 0) * 100)
            const barColor =
              memory.clarity === 'vivid'
                ? COLORS.green
                : memory.clarity === 'hazy'
                  ? COLORS.amber
                  : COLORS.purple
            return h(
              'div',
              {
                key: memory.id,
                className: 'rounded-xl border border-theme-divider',
                style: { padding: 14, display: 'grid', gap: 8 },
              },
              h(
                'div',
                { style: ROW_BETWEEN_STYLE },
                h(
                  'div',
                  { style: ROW_STYLE },
                  memory.isPinned && h(PillBadge, { label: '📌 固定', tone: 'blue' }),
                  memory.scope === 'global' && h(PillBadge, { label: '🌐 全局', tone: 'purple' }),
                  memory.promotedToGlobalId &&
                    memory.scope !== 'global' &&
                    h(PillBadge, { label: '已升至全局', tone: 'purple' }),
                  memory.privacyRisk?.severity === 'block_privacy' &&
                    h(PillBadge, { label: '🔒 隐私风险', tone: 'red' }),
                  memory.privacyRisk?.severity === 'block_scope' &&
                    memory.scope === 'global' &&
                    h(PillBadge, { label: '🏷️ 单群语境', tone: 'amber' }),
                  h(PillBadge, {
                    label: `${getClarityLabel(memory.clarity)} ${percent}%`,
                    tone: getClarityTone(memory.clarity),
                  }),
                  h(PillBadge, {
                    label: MEMORY_TYPE_LABEL[memory.type] ?? memory.type,
                    tone: 'neutral',
                  }),
                  h(
                    'span',
                    { className: 'text-xs text-theme-muted' },
                    `稳定度 ${memory.stabilityHours}h · 召回 ${memory.recallCount} 次 · 重要度 ${memory.importance}/${MEMORY_IMPORTANCE_MAX}${
                      memory.createdAt ? ` · ${formatShortTime(memory.createdAt)}` : ''
                    }`,
                  ),
                ),
                h(
                  'div',
                  { style: ROW_STYLE },
                  groupId !== GLOBAL_SCOPE_ID &&
                    !memory.promotedToGlobalId &&
                    (memory.privacyRisk?.severity === 'block_privacy'
                      ? h(ConfirmActionButton, {
                          actionKey: `promote:${memory.id}`,
                          confirmKey,
                          setConfirmKey,
                          label: '含隐私·慎升全局',
                          confirmLabel: '确认强制升至全局',
                          icon: 'shield-alert',
                          isBusy,
                          onConfirm: () =>
                            submitGroupAction(
                              '/api/luckygemini/memories/promote',
                              { memoryId: memory.id, force: true },
                              '已强制上升至全局记忆工作区',
                            ),
                        })
                      : h(
                          'button',
                          {
                            type: 'button',
                            className: 'btn-glass text-xs',
                            disabled: isBusy,
                            onClick: () =>
                              submitGroupAction(
                                '/api/luckygemini/memories/promote',
                                { memoryId: memory.id },
                                '已上升至全局记忆工作区',
                              ),
                          },
                          '升至全局',
                        )),
                  h(
                    'button',
                    {
                      type: 'button',
                      className: 'btn-glass text-xs',
                      disabled: isBusy,
                      onClick: () => startEditMemory(memory),
                    },
                    '编辑',
                  ),
                  h(
                    'button',
                    {
                      type: 'button',
                      className: 'btn-glass text-xs',
                      disabled: isBusy,
                      onClick: () =>
                        submitGroupAction(
                          '/api/luckygemini/memories/pin',
                          { memoryId: memory.id, isPinned: !memory.isPinned },
                          memory.isPinned ? '已取消固定' : '已永久固定',
                        ),
                    },
                    memory.isPinned ? '取消固定' : '固定',
                  ),
                  h(
                    'button',
                    {
                      type: 'button',
                      className: 'btn-glass text-xs',
                      disabled: isBusy,
                      onClick: () =>
                        submitGroupAction(
                          '/api/luckygemini/memories/forget',
                          { memoryId: memory.id },
                          '已手动遗忘并归档',
                        ),
                    },
                    '遗忘归档',
                  ),
                  h(ConfirmActionButton, {
                    actionKey: `mem:${memory.id}`,
                    confirmKey,
                    setConfirmKey,
                    label: '删除',
                    isBusy,
                    onConfirm: () =>
                      submitGroupAction(
                        '/api/luckygemini/memories/delete',
                        { memoryId: memory.id },
                        '已彻底删除该条记忆',
                      ),
                  }),
                ),
              ),
              h('div', { className: 'text-sm text-theme', style: { lineHeight: 1.55 } }, memory.summary),
              memory.gist &&
                h('div', { className: 'text-xs text-theme-muted' }, `模糊印象：${memory.gist}`),
              memory.privacyRisk &&
                (memory.scope === 'global' || memory.privacyRisk.severity === 'block_privacy') &&
                h(
                  'div',
                  {
                    className: 'text-xs',
                    style: {
                      color: memory.privacyRisk.severity === 'block_privacy' ? COLORS.red : COLORS.amber,
                    },
                  },
                  `跨群风险提示：${(memory.privacyRisk.labels ?? memory.privacyRisk.reasons ?? []).join('、')}`,
                ),
              ((memory.entities?.length ?? 0) > 0 ||
                (memory.participants?.length ?? 0) > 0 ||
                (memory.participantNames?.length ?? 0) > 0) &&
                h(
                  'div',
                  { style: { display: 'flex', flexWrap: 'wrap', gap: 6 } },
                  ...(memory.participants ?? []).map((uid) =>
                    h(PillBadge, { key: `qq:${uid}`, label: `QQ:${uid}`, tone: 'blue' }),
                  ),
                  ...(memory.participantNames ?? []).map((name) =>
                    h(PillBadge, { key: `p:${name}`, label: `@${name}`, tone: 'neutral' }),
                  ),
                  ...(memory.entities ?? []).map((entity) =>
                    h(PillBadge, { key: `e:${entity}`, label: `#${entity}`, tone: 'neutral' }),
                  ),
                ),
              h(
                'div',
                { style: { height: 5, borderRadius: 999, background: COLORS.trackBg, overflow: 'hidden' } },
                h('div', {
                  style: {
                    width: `${percent}%`,
                    height: '100%',
                    background: barColor,
                    transition: 'width 0.3s ease',
                  },
                }),
              ),
            )
          }),
        ),
  )
}

function MemberProfilesSubTab({
  profiles,
  profileFilter,
  editingProfileId,
  setEditingProfileId,
  profileDraft,
  setProfileDraft,
  isBusy,
  confirmKey,
  setConfirmKey,
  submitGroupAction,
}) {
  const filteredProfiles = useMemo(() => {
    const query = profileFilter.trim().toLowerCase()
    if (!query) return profiles
    return profiles.filter(
      (profile) =>
        (profile.userId ?? '').toLowerCase().includes(query) ||
        (profile.userNick ?? '').toLowerCase().includes(query) ||
        (profile.groupNick ?? '').toLowerCase().includes(query) ||
        (profile.displayName ?? '').toLowerCase().includes(query) ||
        (profile.aliases ?? []).some((alias) => alias.toLowerCase().includes(query)) ||
        (profile.traits ?? []).some((trait) => trait.toLowerCase().includes(query)) ||
        (profile.interests ?? []).some((interest) => interest.toLowerCase().includes(query)) ||
        (profile.notableFacts ?? []).some((fact) => fact.toLowerCase().includes(query)),
    )
  }, [profiles, profileFilter])

  const startEditProfile = (profile) => {
    setConfirmKey(null)
    setEditingProfileId(profile.userId)
    setProfileDraft({
      userId: profile.userId ?? '',
      userNick: profile.userNick ?? '',
      groupNick: profile.groupNick ?? '',
      displayName: profile.displayName ?? '',
      aliases: (profile.aliases ?? []).join(', '),
      traits: (profile.traits ?? []).join(', '),
      interests: (profile.interests ?? []).join(', '),
      notableFacts: (profile.notableFacts ?? []).join('\n'),
      familiarity: Number(profile.familiarity ?? PROFILE_EDIT_DEFAULT_FAMILIARITY),
      affinity: resolveUiProfileAffinity(profile),
      warmth: Number(profile.warmth ?? PROFILE_DEFAULT_WARMTH),
      relationshipNote: profile.relationshipNote ?? '',
      interactionCount: String(profile.interactionCount ?? 0),
    })
  }

  const saveProfile = async () => {
    if (!profileDraft || !profileDraft.userId.trim()) return
    const isNew = editingProfileId === NEW_PROFILE_SENTINEL
    await submitGroupAction(
      '/api/luckygemini/profiles/save',
      {
        userId: profileDraft.userId.trim(),
        userNick: profileDraft.userNick.trim(),
        groupNick: profileDraft.groupNick.trim(),
        displayName: profileDraft.displayName.trim(),
        aliases: profileDraft.aliases,
        traits: profileDraft.traits,
        interests: profileDraft.interests,
        notableFacts: profileDraft.notableFacts,
        familiarity: Number(profileDraft.familiarity),
        affinity: Number(profileDraft.affinity ?? PROFILE_DEFAULT_AFFINITY),
        relationshipNote: (profileDraft.relationshipNote ?? '').trim(),
        interactionCount: Number(profileDraft.interactionCount),
      },
      isNew ? '角色画像已创建' : '角色画像已更新',
      () => {
        setEditingProfileId(null)
        setProfileDraft(null)
      },
    )
  }

  return h(
    'div',
    { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(290px, 1fr))', gap: 12 } },
    editingProfileId === NEW_PROFILE_SENTINEL &&
      profileDraft &&
      h(ProfileEditorCard, {
        key: NEW_PROFILE_SENTINEL,
        isNew: true,
        draft: profileDraft,
        setDraft: setProfileDraft,
        isBusy,
        onSave: saveProfile,
        onCancel: () => {
          setEditingProfileId(null)
          setProfileDraft(null)
        },
      }),
    filteredProfiles.length === 0 && editingProfileId !== NEW_PROFILE_SENTINEL
      ? h(
          'div',
          {
            className: 'rounded-xl bg-theme-item text-theme-muted text-sm',
            style: { padding: 24, textAlign: 'center', gridColumn: '1 / -1' },
          },
          profiles.length === 0
            ? '当前群暂无角色画像，群聊互动后会自动建立，也可以点击右上角「新增画像」手动创建。'
            : '没有匹配筛选条件的角色画像。',
        )
      : null,
    ...filteredProfiles.map((profile) => {
      if (editingProfileId === profile.userId && profileDraft) {
        return h(ProfileEditorCard, {
          key: profile.userId,
          isNew: false,
          draft: profileDraft,
          setDraft: setProfileDraft,
          isBusy,
          onSave: saveProfile,
          onCancel: () => {
            setEditingProfileId(null)
            setProfileDraft(null)
          },
        })
      }
      const affinityScore = resolveUiProfileAffinity(profile)
      const affinityBadge = formatAffinityBadge(affinityScore)
      const effectiveFam = Math.round(
        Number(profile.effectiveFamiliarity ?? profile.familiarity ?? 0),
      )
      const recentEvents = Array.isArray(profile.recentAffinityEvents)
        ? profile.recentAffinityEvents.slice(-3).reverse()
        : []
      const profileLabel =
        profile.displayName || profile.groupNick || profile.userNick || profile.userId
      return h(
        'div',
        {
          key: profile.userId,
          className: 'rounded-xl border border-theme-divider',
          style: { padding: 14, display: 'grid', gap: 8, alignContent: 'start' },
        },
        h(
          'div',
          { style: ROW_BETWEEN_STYLE },
          h(
            'div',
            { style: { display: 'flex', alignItems: 'baseline', gap: 6, flexWrap: 'wrap', minWidth: 0 } },
            h('span', { className: 'font-semibold text-sm text-theme' }, `QQ:${profile.userId}`),
            profile.displayName &&
              profile.displayName !== profile.userId &&
              h('span', { className: 'text-xs text-theme-secondary' }, profile.displayName),
            profile.aliases?.length > 0 &&
              h('span', { className: 'text-xs text-theme-muted' }, `(曾用名: ${profile.aliases.join(' / ')})`),
          ),
          h(
            'div',
            { style: ROW_STYLE },
            h(PillBadge, { label: affinityBadge.label, tone: affinityBadge.tone }),
            h(PillBadge, {
              label: `熟悉 ${effectiveFam}/${PROFILE_FAMILIARITY_MAX}`,
              tone: 'blue',
            }),
          ),
        ),
        h(
          'div',
          { className: 'text-xs text-theme-muted' },
          `${profile.relationshipStage ? `关系: ${profile.relationshipStage} · ` : ''}用户昵称: ${profile.userNick || '（空）'} · 群昵称: ${profile.groupNick || '（空）'} · 互动 ${profile.interactionCount} 次${profile.updatedAt ? ` · 更新于 ${formatShortTime(profile.updatedAt)}` : ''}`,
        ),
        profile.relationshipNote &&
          h('div', { className: 'text-xs text-theme-secondary', style: { lineHeight: 1.5 } }, `关系备注：${profile.relationshipNote}`),
        profile.traits?.length > 0 &&
          h('div', { className: 'text-xs text-theme-secondary', style: { lineHeight: 1.5 } }, `性格：${profile.traits.join('、')}`),
        profile.interests?.length > 0 &&
          h('div', { className: 'text-xs text-theme-secondary', style: { lineHeight: 1.5 } }, `兴趣：${profile.interests.join('、')}`),
        profile.notableFacts?.length > 0 &&
          h(
            'div',
            { className: 'text-xs text-theme-muted', style: { display: 'grid', gap: 3, lineHeight: 1.5 } },
            h('span', null, '关键记录：'),
            ...profile.notableFacts.map((fact, index) =>
              h('div', { key: `${profile.userId}-f-${index}` }, `• ${fact}`),
            ),
          ),
        recentEvents.length > 0 &&
          h(
            'div',
            { className: 'text-xs text-theme-muted', style: { display: 'grid', gap: 2, lineHeight: 1.45 } },
            h('span', null, '近期好感变动：'),
            ...recentEvents.map((ev, index) =>
              h(
                'div',
                { key: `${profile.userId}-aff-${index}` },
                `• ${ev.delta > 0 ? `+${ev.delta}` : ev.delta} -> ${ev.resultingAffinity}${ev.reason ? ` (${ev.reason})` : ''}`,
              ),
            ),
          ),
        !profile.traits?.length &&
          !profile.interests?.length &&
          !profile.notableFacts?.length &&
          h('div', { className: 'text-xs text-theme-muted' }, '暂无性格/兴趣/事实印象，点击下方「编辑画像」补充。'),
        h(
          'div',
          {
            style: {
              ...ROW_STYLE,
              justifyContent: 'flex-end',
              paddingTop: 6,
              borderTop: `1px solid ${COLORS.borderSubtle}`,
            },
          },
          h(
            'button',
            {
              type: 'button',
              className: 'btn-glass text-xs',
              disabled: isBusy,
              onClick: () => startEditProfile(profile),
            },
            '编辑画像',
          ),
          h(ConfirmActionButton, {
            actionKey: `prof:${profile.userId}`,
            confirmKey,
            setConfirmKey,
            label: '删除画像',
            isBusy,
            onConfirm: () =>
              submitGroupAction(
                '/api/luckygemini/profiles/delete',
                { userId: profile.userId },
                `已删除「${profileLabel}」的角色画像`,
              ),
          }),
        ),
      )
    }),
  )
}

function CultureAndArchiveSubTab({
  groupId,
  cultureList,
  archivedList,
  isBusy,
  confirmKey,
  setConfirmKey,
  submitGroupAction,
}) {
  const [newCultureNote, setNewCultureNote] = useState('')
  const [editingCultureIndex, setEditingCultureIndex] = useState(-1)
  const [editingCultureText, setEditingCultureText] = useState('')

  useEffect(() => {
    setEditingCultureIndex(-1)
    setEditingCultureText('')
  }, [groupId])

  const saveCultureList = async (items, okMessage) => {
    await submitGroupAction('/api/luckygemini/culture/update', { items }, okMessage, () => {
      setEditingCultureIndex(-1)
      setEditingCultureText('')
    })
  }

  const addCultureNote = async () => {
    const trimmed = newCultureNote.trim()
    if (!trimmed) return
    const isSucceeded = await submitGroupAction(
      '/api/luckygemini/culture/update',
      { items: [...cultureList, trimmed] },
      '已添加群内氛围记录',
    )
    if (isSucceeded) setNewCultureNote('')
  }

  const commitCultureEdit = (index) => {
    const trimmed = editingCultureText.trim()
    if (!trimmed) return
    const nextList = [...cultureList]
    nextList[index] = trimmed
    void saveCultureList(nextList, '已更新群内氛围记录')
  }

  return h(
    'div',
    { style: STACK_STYLE },
    h(
      'section',
      { className: 'rounded-xl border border-theme-divider', style: { padding: 14, display: 'grid', gap: 10 } },
      h(
        'div',
        { style: ROW_BETWEEN_STYLE },
        h(
          'div',
          null,
          h('h4', { className: 'font-semibold text-sm text-theme', style: { margin: 0 } }, `群内氛围与梗 (${cultureList.length})`),
          h(
            'p',
            { className: 'text-xs text-theme-muted', style: { margin: '4px 0 0' } },
            '这些氛围与常用梗会随动态记忆一起注入对话上下文。',
          ),
        ),
      ),
      h(
        'div',
        { style: { display: 'flex', gap: 8 } },
        h('input', {
          type: 'text',
          value: newCultureNote,
          onChange: (event) => setNewCultureNote(event.target.value),
          onKeyDown: (event) => event.key === 'Enter' && addCultureNote(),
          placeholder: '添加一条群内文化 / 常用梗…',
          style: INPUT_STYLE,
        }),
        h(
          'button',
          {
            type: 'button',
            className: 'btn-primary text-xs',
            disabled: isBusy || !newCultureNote.trim(),
            onClick: addCultureNote,
            style: { flexShrink: 0 },
          },
          '添加',
        ),
      ),
      cultureList.length === 0
        ? h('div', { className: 'text-xs text-theme-muted', style: { padding: '8px 0' } }, '暂无记录的群内文化与梗。')
        : h(
            'div',
            { style: { display: 'grid', gap: 6 } },
            ...cultureList.map((note, index) =>
              editingCultureIndex === index
                ? h(
                    'div',
                    { key: `c-edit-${index}`, style: { display: 'flex', gap: 6, alignItems: 'center' } },
                    h('input', {
                      type: 'text',
                      value: editingCultureText,
                      onChange: (event) => setEditingCultureText(event.target.value),
                      onKeyDown: (event) => event.key === 'Enter' && commitCultureEdit(index),
                      style: INPUT_STYLE,
                    }),
                    h(
                      'button',
                      {
                        type: 'button',
                        className: 'btn-primary text-xs',
                        disabled: isBusy || !editingCultureText.trim(),
                        onClick: () => commitCultureEdit(index),
                      },
                      '保存',
                    ),
                    h(
                      'button',
                      {
                        type: 'button',
                        className: 'btn-glass text-xs',
                        onClick: () => {
                          setEditingCultureIndex(-1)
                          setEditingCultureText('')
                        },
                      },
                      '取消',
                    ),
                  )
                : h(
                    'div',
                    {
                      key: `c-${index}`,
                      className: 'rounded-lg bg-theme-item border border-theme-divider',
                      style: { padding: '8px 12px', ...ROW_BETWEEN_STYLE },
                    },
                    h('span', { className: 'text-xs text-theme', style: { flex: 1, lineHeight: 1.5 } }, note),
                    h(
                      'div',
                      { style: ROW_STYLE },
                      h(
                        'button',
                        {
                          type: 'button',
                          className: 'btn-glass text-xs',
                          disabled: isBusy,
                          onClick: () => {
                            setEditingCultureIndex(index)
                            setEditingCultureText(note)
                          },
                        },
                        '编辑',
                      ),
                      h(
                        'button',
                        {
                          type: 'button',
                          className: 'btn-glass text-xs text-red-500',
                          disabled: isBusy,
                          onClick: () => {
                            const nextList = cultureList.filter((_, itemIndex) => itemIndex !== index)
                            void saveCultureList(nextList, '已删除群内氛围记录')
                          },
                        },
                        '删除',
                      ),
                    ),
                  ),
            ),
          ),
    ),

    h(
      'section',
      { className: 'rounded-xl border border-theme-divider', style: { padding: 14, display: 'grid', gap: 10 } },
      h(
        'div',
        { style: ROW_BETWEEN_STYLE },
        h(
          'div',
          null,
          h('h4', { className: 'font-semibold text-sm text-theme', style: { margin: 0 } }, `已遗忘归档 (${archivedList.length})`),
          h(
            'p',
            { className: 'text-xs text-theme-muted', style: { margin: '4px 0 0' } },
            '自然衰减遗忘或手动归档的旧记忆可在此恢复为活跃记忆或彻底清除。',
          ),
        ),
        archivedList.length > 0 &&
          h(ConfirmActionButton, {
            actionKey: 'arch:all',
            confirmKey,
            setConfirmKey,
            label: '清空归档',
            isBusy,
            onConfirm: () =>
              submitGroupAction(
                '/api/luckygemini/memories/archive/delete',
                { clearAll: true },
                '已清空全部归档记忆',
              ),
          }),
      ),
      archivedList.length === 0
        ? h('div', { className: 'text-xs text-theme-muted', style: { padding: '8px 0' } }, '归档区为空。')
        : h(
            'div',
            { style: { display: 'grid', gap: 8 } },
            ...archivedList.map((archived) =>
              h(
                'div',
                {
                  key: `${archived.id}-${archived.forgottenAt}`,
                  className: 'rounded-lg bg-theme-item border border-theme-divider',
                  style: { padding: 10, display: 'grid', gap: 6 },
                },
                h(
                  'div',
                  { style: ROW_BETWEEN_STYLE },
                  h(
                    'div',
                    { style: ROW_STYLE },
                    h(PillBadge, {
                      label: MEMORY_TYPE_LABEL[archived.type] ?? archived.type,
                      tone: 'neutral',
                    }),
                    h(
                      'span',
                      { className: 'text-xs text-theme-muted' },
                      `归档于 ${formatShortTime(archived.forgottenAt)} · 曾召回 ${archived.recallCount} 次`,
                    ),
                  ),
                  h(
                    'div',
                    { style: ROW_STYLE },
                    h(
                      'button',
                      {
                        type: 'button',
                        className: 'btn-glass text-xs',
                        disabled: isBusy,
                        onClick: () =>
                          submitGroupAction(
                            '/api/luckygemini/memories/archive/restore',
                            { memoryId: archived.id },
                            '已恢复为活跃记忆',
                          ),
                      },
                      '恢复记忆',
                    ),
                    h(ConfirmActionButton, {
                      actionKey: `arch:${archived.id}`,
                      confirmKey,
                      setConfirmKey,
                      label: '彻底删除',
                      isBusy,
                      onConfirm: () =>
                        submitGroupAction(
                          '/api/luckygemini/memories/archive/delete',
                          { memoryId: archived.id },
                          '已彻底删除归档记忆',
                        ),
                    }),
                  ),
                ),
                h('div', { className: 'text-xs text-theme-secondary', style: { lineHeight: 1.5 } }, archived.summary),
              ),
            ),
          ),
    ),
  )
}

/** Tab 4: Dynamic forgetting memory workbench, member profiles, group culture, and archive manager. */
export function MemoryTab({ draft, patchDraft, schema, errors, reloadStatus }) {
  const ctx = usePluginContext()
  const workspace = useMemoryWorkspace(ctx, reloadStatus)
  const [subTab, setSubTab] = useState('memories')
  const [filter, setFilter] = useState('')
  const [clarityFilter, setClarityFilter] = useState('all')
  const [profileFilter, setProfileFilter] = useState('')
  const [editingProfileId, setEditingProfileId] = useState(null)
  const [profileDraft, setProfileDraft] = useState(null)

  useEffect(() => {
    setEditingProfileId(null)
    setProfileDraft(null)
  }, [workspace.groupId])

  const startCreateProfile = () => {
    workspace.setConfirmKey(null)
    setSubTab('profiles')
    setEditingProfileId(NEW_PROFILE_SENTINEL)
    setProfileDraft({
      userId: '',
      userNick: '',
      groupNick: '',
      displayName: '',
      aliases: '',
      traits: '',
      interests: '',
      notableFacts: '',
      familiarity: PROFILE_NEW_DEFAULT_FAMILIARITY,
      affinity: PROFILE_DEFAULT_AFFINITY,
      warmth: PROFILE_DEFAULT_WARMTH,
      relationshipNote: '',
      interactionCount: '0',
    })
  }

  const memories = workspace.groupMemoryData?.memories ?? []
  const profiles = workspace.groupMemoryData?.profiles ?? []
  const archivedList = workspace.groupMemoryData?.archivedMemories ?? []
  const cultureList = workspace.groupMemoryData?.groupCulture ?? []

  return h(
    'div',
    { style: STACK_STYLE },
    h(WorkspaceHeaderBar, {
      groupDetails: workspace.groupDetails,
      groupId: workspace.groupId,
      setGroupId: workspace.setGroupId,
      stats: workspace.groupMemoryData?.stats,
      globalAudit: workspace.groupMemoryData?.globalAudit,
      isBusy: workspace.isBusy,
      confirmKey: workspace.confirmKey,
      setConfirmKey: workspace.setConfirmKey,
      mergeTarget: workspace.mergeTarget,
      setMergeTarget: workspace.setMergeTarget,
      isMergeBoxOpen: workspace.isMergeBoxOpen,
      setIsMergeBoxOpen: workspace.setIsMergeBoxOpen,
      onRefresh: () =>
        workspace.loadGroups().then(() => workspace.groupId && workspace.loadGroupData(workspace.groupId)),
      submitGroupAction: workspace.submitGroupAction,
      onMergeWorkspace: workspace.handleMergeWorkspace,
      onDeleteWorkspace: workspace.handleDeleteWorkspace,
    }),

    workspace.groupId &&
      h(
        'div',
        { style: STACK_STYLE },
        h(
          'div',
          { style: ROW_BETWEEN_STYLE },
          h(
            'div',
            { style: ROW_STYLE },
            h(
              'button',
              {
                type: 'button',
                className: subTab === 'memories' ? 'btn-primary text-xs' : 'btn-glass text-xs',
                onClick: () => setSubTab('memories'),
              },
              `长期记忆 (${memories.length})`,
            ),
            h(
              'button',
              {
                type: 'button',
                className: subTab === 'profiles' ? 'btn-primary text-xs' : 'btn-glass text-xs',
                onClick: () => setSubTab('profiles'),
              },
              `角色画像 (${profiles.length})`,
            ),
            h(
              'button',
              {
                type: 'button',
                className: subTab === 'archive' ? 'btn-primary text-xs' : 'btn-glass text-xs',
                onClick: () => setSubTab('archive'),
              },
              `群氛围与归档 (${cultureList.length + archivedList.length})`,
            ),
          ),
          subTab === 'memories' &&
            h('input', {
              type: 'text',
              value: filter,
              onChange: (event) => setFilter(event.target.value),
              placeholder: '筛选记忆内容 / 实体 / 成员…',
              style: { ...INPUT_STYLE, width: 220 },
            }),
          subTab === 'profiles' &&
            h(
              'div',
              { style: ROW_STYLE },
              h('input', {
                type: 'text',
                value: profileFilter,
                onChange: (event) => setProfileFilter(event.target.value),
                placeholder: '筛选昵称 / QQ / 性格 / 兴趣…',
                style: { ...INPUT_STYLE, width: 210 },
              }),
              h(
                'button',
                {
                  type: 'button',
                  className: 'btn-primary text-xs',
                  disabled: workspace.isBusy,
                  onClick: startCreateProfile,
                },
                h(Icon, { name: 'plus', size: 13 }),
                '新增画像',
              ),
            ),
        ),

        subTab === 'memories' &&
          h(ActiveMemoriesSubTab, {
            groupId: workspace.groupId,
            memories,
            filter,
            clarityFilter,
            setClarityFilter,
            isBusy: workspace.isBusy,
            confirmKey: workspace.confirmKey,
            setConfirmKey: workspace.setConfirmKey,
            submitGroupAction: workspace.submitGroupAction,
          }),

        subTab === 'profiles' &&
          h(MemberProfilesSubTab, {
            profiles,
            profileFilter,
            editingProfileId,
            setEditingProfileId,
            profileDraft,
            setProfileDraft,
            isBusy: workspace.isBusy,
            confirmKey: workspace.confirmKey,
            setConfirmKey: workspace.setConfirmKey,
            submitGroupAction: workspace.submitGroupAction,
          }),

        subTab === 'archive' &&
          h(CultureAndArchiveSubTab, {
            groupId: workspace.groupId,
            cultureList,
            archivedList,
            isBusy: workspace.isBusy,
            confirmKey: workspace.confirmKey,
            setConfirmKey: workspace.setConfirmKey,
            submitGroupAction: workspace.submitGroupAction,
          }),
      ),

    h(CollapsibleSchemaSection, {
      title: '遗忘曲线阈值、提炼模式与记忆容量参数',
      schema,
      value: draft,
      onChange: (nextConfig) => patchDraft(() => nextConfig),
      errors,
      fields: ['memory'],
    }),
  )
}
