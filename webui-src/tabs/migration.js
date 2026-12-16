import { createElement as h, useCallback, useEffect, useRef, useState } from 'react'
import { Icon, usePluginContext } from '@luckylillia/plugin-sdk/webui'
import { formatDateTime, formatFileSize, getErrorMessage, triggerBlobDownload } from '../api.js'
import { ConfirmActionButton, KpiCard, PillBadge } from '../components.js'
import {
  CARD_SECTION_STYLE,
  CHECKBOX_LABEL_STYLE,
  COLORS,
  ROW_BETWEEN_STYLE,
  ROW_STYLE,
  STACK_SM_STYLE,
  STACK_STYLE,
} from '../styles.js'

const MAX_BACKUP_UPLOAD_MB = 64
const MAX_LOCAL_BACKUPS_RETAINED = 8
const EMPTY_MIGRATION_COUNTS = {
  groupMemories: 0,
  globalMemories: 0,
  totalActiveMemories: 0,
  totalProfiles: 0,
  workspaceOverrides: 0,
  scopeAliases: 0,
  personaFiles: 0,
  lorebookFiles: 0,
  stickers: 0,
}

const MIGRATION_SECTION_META = [
  { key: 'config', label: '主配置', desc: '人设、风格、水群、心境、记忆参数等' },
  { key: 'workspaces', label: '分群覆写与别名', desc: '各群独立配置及跨平台会话归并' },
  { key: 'memories', label: '动态记忆库', desc: '全局记忆、分群记忆、群友画像与归档' },
  { key: 'affect', label: '心情与兴趣状态', desc: '当前心情、群氛围与记忆回顾独白' },
  { key: 'personas', label: '人设预设文件', desc: 'personas/ 目录中的自定义 JSON 人设' },
  { key: 'lorebooks', label: '世界书文件', desc: 'lorebooks/ 目录中的 SillyTavern 世界书' },
  { key: 'stickers', label: '表情包库', desc: '表情包索引及所有图片文件' },
]

function toggleSelectionKey(previousKeys, key) {
  return previousKeys.includes(key)
    ? previousKeys.filter((item) => item !== key)
    : [...previousKeys, key]
}

function useMigrationController(ctx, reloadStatus, applyImportedConfig) {
  const [summary, setSummary] = useState(null)
  const [isLoadingSummary, setIsLoadingSummary] = useState(false)

  // Export state
  const [exportSections, setExportSections] = useState(() =>
    MIGRATION_SECTION_META.map((item) => item.key),
  )
  const [shouldCompressExport, setShouldCompressExport] = useState(true)
  const [shouldIncludeSecrets, setShouldIncludeSecrets] = useState(false)
  const [isExporting, setIsExporting] = useState(false)
  const [isSnapshotting, setIsSnapshotting] = useState(false)

  // Import state
  const fileInputRef = useRef(null)
  const [selectedFile, setSelectedFile] = useState(null)
  const [inspection, setInspection] = useState(null)
  const [inspectError, setInspectError] = useState('')
  const [isInspecting, setIsInspecting] = useState(false)
  const [isDragging, setIsDragging] = useState(false)
  const [importMode, setImportMode] = useState('replace')
  const [importSections, setImportSections] = useState([])
  const [shouldPreserveLocalPaths, setShouldPreserveLocalPaths] = useState(true)
  const [isImporting, setIsImporting] = useState(false)
  const [importResult, setImportResult] = useState(null)

  // Local backup confirm/restore state
  const [confirmKey, setConfirmKey] = useState(null)
  const [restoringFilename, setRestoringFilename] = useState('')

  const loadSummary = useCallback(async () => {
    setIsLoadingSummary(true)
    try {
      const response = await ctx.api('/api/luckygemini/migration/summary')
      setSummary(response)
    } catch (error) {
      ctx.toast(`读取迁移摘要失败：${getErrorMessage(error)}`, 'error')
    } finally {
      setIsLoadingSummary(false)
    }
  }, [ctx])

  useEffect(() => {
    loadSummary()
  }, [loadSummary])

  const finishImportRefresh = useCallback(
    async (response, successLabel) => {
      if (response?.appliedConfig && applyImportedConfig) {
        const isConfigSaved = await applyImportedConfig(response.appliedConfig)
        if (!isConfigSaved) {
          ctx.toast('数据文件已导入，但主配置持久化未完成，请手动点击顶部「保存配置」', 'warning')
        }
      }
      setImportResult(response)
      reloadStatus()
      await loadSummary()
      ctx.toast(successLabel, 'success')
    },
    [applyImportedConfig, ctx, loadSummary, reloadStatus],
  )

  const handleExportDownload = async () => {
    if (exportSections.length === 0) {
      ctx.toast('请至少勾选一项要导出的内容', 'warning')
      return
    }
    setIsExporting(true)
    try {
      const response = await ctx.fetch('/api/luckygemini/migration/export', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          sections: exportSections,
          includeSecrets: shouldIncludeSecrets,
          includeStickers: exportSections.includes('stickers'),
          compress: shouldCompressExport,
        }),
      })
      if (!response.ok) {
        let message = `HTTP ${response.status}`
        try {
          const payload = await response.json()
          if (payload?.message) message = payload.message
        } catch {
          // Ignore non-JSON error body
        }
        throw new Error(message)
      }
      const blob = await response.blob()
      const headerFilename = response.headers.get('x-luckygemini-filename')
      const fallbackFilename = `luckygemini-backup.${shouldCompressExport ? 'lgbackup.json.gz' : 'lgbackup.json'}`
      triggerBlobDownload(blob, headerFilename || fallbackFilename)
      ctx.toast(
        `迁移包已导出下载（${formatFileSize(blob.size)}），可直接复制到其他设备导入`,
        'success',
      )
    } catch (error) {
      ctx.toast(`导出失败：${getErrorMessage(error)}`, 'error')
    } finally {
      setIsExporting(false)
    }
  }

  const handleCreateLocalSnapshot = async () => {
    setIsSnapshotting(true)
    try {
      const response = await ctx.api('/api/luckygemini/migration/backups/create', {
        method: 'POST',
        body: {
          includeSecrets: false,
          includeStickers: true,
          compress: true,
        },
      })
      ctx.toast(`已创建本地快照：${response.filename} (${formatFileSize(response.sizeBytes)})`, 'success')
      loadSummary()
    } catch (error) {
      ctx.toast(`创建本地快照失败：${getErrorMessage(error)}`, 'error')
    } finally {
      setIsSnapshotting(false)
    }
  }

  const inspectFile = async (file) => {
    if (!file) return
    setSelectedFile(file)
    setInspection(null)
    setInspectError('')
    setImportResult(null)
    setConfirmKey(null)
    setIsInspecting(true)
    try {
      const form = new FormData()
      form.append('file', file)
      const report = await ctx.api('/api/luckygemini/migration/inspect', {
        method: 'POST',
        body: form,
      })
      setInspection(report)
      setImportSections(Array.isArray(report.availableSections) ? report.availableSections : [])
    } catch (error) {
      setInspectError(getErrorMessage(error))
    } finally {
      setIsInspecting(false)
    }
  }

  const handleExecuteImport = async () => {
    if (!selectedFile || !inspection) return
    if (importSections.length === 0) {
      ctx.toast('请至少勾选一项要恢复的内容', 'warning')
      return
    }
    setIsImporting(true)
    setConfirmKey(null)
    try {
      const form = new FormData()
      form.append('file', selectedFile)
      form.append(
        'options',
        JSON.stringify({
          mode: importMode,
          sections: importSections,
          preserveLocalPaths: shouldPreserveLocalPaths,
          createAutoBackup: true,
        }),
      )
      const response = await ctx.api('/api/luckygemini/migration/import', {
        method: 'POST',
        body: form,
      })
      await finishImportRefresh(
        response,
        `迁移导入成功（${importMode === 'replace' ? '覆盖模式' : '合并模式'}）`,
      )
    } catch (error) {
      ctx.toast(`导入失败：${getErrorMessage(error)}`, 'error')
    } finally {
      setIsImporting(false)
    }
  }

  const handleRestoreLocalBackup = async (filename) => {
    setRestoringFilename(filename)
    setConfirmKey(null)
    try {
      const response = await ctx.api('/api/luckygemini/migration/backups/restore', {
        method: 'POST',
        body: {
          filename,
          mode: 'replace',
          preserveLocalPaths: true,
          createAutoBackup: true,
        },
      })
      await finishImportRefresh(response, `已从本地快照 ${filename} 回滚恢复`)
    } catch (error) {
      ctx.toast(`回滚恢复失败：${getErrorMessage(error)}`, 'error')
    } finally {
      setRestoringFilename('')
    }
  }

  return {
    counts: summary?.counts ?? EMPTY_MIGRATION_COUNTS,
    localBackups: summary?.localBackups ?? [],
    isLoadingSummary,
    loadSummary,
    exportSections,
    toggleExportSection: (key) => setExportSections((prev) => toggleSelectionKey(prev, key)),
    shouldCompressExport,
    setShouldCompressExport,
    shouldIncludeSecrets,
    setShouldIncludeSecrets,
    isExporting,
    isSnapshotting,
    handleExportDownload,
    handleCreateLocalSnapshot,
    fileInputRef,
    selectedFile,
    inspection,
    inspectError,
    isInspecting,
    isDragging,
    setIsDragging,
    importMode,
    setImportMode,
    importSections,
    toggleImportSection: (key) => setImportSections((prev) => toggleSelectionKey(prev, key)),
    shouldPreserveLocalPaths,
    setShouldPreserveLocalPaths,
    isImporting,
    importResult,
    inspectFile,
    handleExecuteImport,
    confirmKey,
    setConfirmKey,
    restoringFilename,
    handleRestoreLocalBackup,
  }
}

function MigrationExportCard({ controller, isDirty }) {
  return h(
    'section',
    { className: 'rounded-xl border border-theme-divider', style: { padding: 16, display: 'grid', gap: 14 } },
    h(
      'div',
      { style: ROW_BETWEEN_STYLE },
      h(
        'div',
        null,
        h('h4', { className: 'font-semibold text-theme', style: { margin: 0 } }, '一键导出到其他设备'),
        h(
          'p',
          { className: 'text-xs text-theme-muted', style: { margin: '4px 0 0' } },
          '将当前设备的全部配置、分群工作区、全局/群聊记忆、心境、人设、世界书与表情包打包为单个带 SHA-256 校验的迁移包文件。',
        ),
      ),
      h(
        'div',
        { style: ROW_STYLE },
        h(
          'button',
          {
            type: 'button',
            className: 'btn-glass text-sm',
            disabled: controller.isSnapshotting || controller.isLoadingSummary,
            onClick: controller.handleCreateLocalSnapshot,
          },
          h(Icon, { name: 'save', size: 14 }),
          controller.isSnapshotting ? '保存中…' : '存为本机快照',
        ),
        h(
          'button',
          {
            type: 'button',
            className: 'btn-primary text-sm',
            disabled: controller.isExporting || controller.exportSections.length === 0,
            onClick: controller.handleExportDownload,
          },
          h(Icon, { name: 'download', size: 14 }),
          controller.isExporting ? '正在打包…' : '一键导出迁移包',
        ),
      ),
    ),

    isDirty &&
      h(
        'div',
        {
          className: 'rounded-lg bg-theme-item text-xs',
          style: { padding: '8px 12px', borderLeft: `3px solid ${COLORS.amber}` },
        },
        '提示：顶部存在尚未保存的配置修改；导出将基于当前已生效的配置，如需包含最新修改请先点击右上角「保存配置」。',
      ),

    h(
      'div',
      { style: STACK_SM_STYLE },
      h('span', { className: 'text-xs text-theme-muted' }, '导出包含模块（默认全选）'),
      h(
        'div',
        { style: { display: 'flex', flexWrap: 'wrap', gap: 6 } },
        ...MIGRATION_SECTION_META.map((item) => {
          const isSelected = controller.exportSections.includes(item.key)
          return h(
            'button',
            {
              key: item.key,
              type: 'button',
              className: isSelected ? 'btn-primary text-xs' : 'btn-glass text-xs',
              style: { padding: '5px 11px', borderRadius: 999 },
              title: item.desc,
              onClick: () => controller.toggleExportSection(item.key),
            },
            `${isSelected ? '✓ ' : ''}${item.label}`,
          )
        }),
      ),
    ),

    h(
      'div',
      { style: { display: 'flex', flexWrap: 'wrap', gap: 16, alignItems: 'center' } },
      h(
        'label',
        { className: 'text-xs text-theme-secondary', style: CHECKBOX_LABEL_STYLE },
        h('input', {
          type: 'checkbox',
          checked: controller.shouldCompressExport,
          onChange: (event) => controller.setShouldCompressExport(event.target.checked),
        }),
        '使用 Gzip 压缩 (.lgbackup.json.gz，体积更小，推荐)',
      ),
      h(
        'label',
        { className: 'text-xs text-theme-secondary', style: CHECKBOX_LABEL_STYLE },
        h('input', {
          type: 'checkbox',
          checked: controller.shouldIncludeSecrets,
          onChange: (event) => controller.setShouldIncludeSecrets(event.target.checked),
        }),
        '包含敏感凭据（OpenAI 桥接 API Key、B 站 SESSDATA，默认脱敏排除）',
      ),
    ),
  )
}

function MigrationImportCard({ controller }) {
  const handleFileChange = (event) => {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (file) void controller.inspectFile(file)
  }

  const handleDropFile = (event) => {
    event.preventDefault()
    controller.setIsDragging(false)
    const file = event.dataTransfer?.files?.[0]
    if (file) void controller.inspectFile(file)
  }

  const handleDragLeave = (event) => {
    // Ignore dragleave events fired when moving across child elements inside the dropzone.
    if (!event.currentTarget.contains(event.relatedTarget)) {
      controller.setIsDragging(false)
    }
  }

  const { inspection, importResult } = controller

  return h(
    'section',
    { className: 'rounded-xl border border-theme-divider', style: { padding: 16, display: 'grid', gap: 14 } },
    h(
      'div',
      { style: ROW_BETWEEN_STYLE },
      h(
        'div',
        null,
        h('h4', { className: 'font-semibold text-theme', style: { margin: 0 } }, '一键导入迁移包'),
        h(
          'p',
          { className: 'text-xs text-theme-muted', style: { margin: '4px 0 0' } },
          '上传其他设备导出的 .lgbackup.json.gz 或 .lgbackup.json 文件，校验预览后一键恢复配置与记忆；导入前会自动为本机创建一份回滚快照。',
        ),
      ),
      h(
        'button',
        {
          type: 'button',
          className: 'btn-glass text-sm',
          disabled: controller.isInspecting || controller.isImporting,
          onClick: () => controller.fileInputRef.current?.click(),
        },
        h(Icon, { name: 'upload', size: 14 }),
        controller.selectedFile ? '重新选择文件' : '选择迁移包文件',
      ),
      h('input', {
        ref: controller.fileInputRef,
        type: 'file',
        accept: '.gz,.json,.lgbackup.json,.lgbackup.json.gz,application/gzip,application/json',
        style: { display: 'none' },
        onChange: handleFileChange,
      }),
    ),

    h(
      'div',
      {
        onDragOver: (event) => {
          event.preventDefault()
          controller.setIsDragging(true)
        },
        onDragLeave: handleDragLeave,
        onDrop: handleDropFile,
        onClick: () => controller.fileInputRef.current?.click(),
        className: 'rounded-xl bg-theme-item',
        style: {
          padding: '18px 16px',
          border: `1.5px dashed ${controller.isDragging ? COLORS.green : COLORS.borderInput}`,
          background: controller.isDragging ? COLORS.greenSoft : undefined,
          textAlign: 'center',
          cursor: 'pointer',
          display: 'grid',
          gap: 6,
        },
      },
      h(
        'div',
        { className: 'text-sm font-medium text-theme' },
        controller.isInspecting
          ? '正在校验迁移包完整性…'
          : controller.selectedFile
            ? `已选择：${controller.selectedFile.name} (${formatFileSize(controller.selectedFile.size)})`
            : '拖拽迁移包文件到这里，或点击选择文件',
      ),
      h(
        'div',
        { className: 'text-xs text-theme-muted' },
        `支持 .lgbackup.json.gz 与 .lgbackup.json（上限 ${MAX_BACKUP_UPLOAD_MB} MB），选择后先预览校验，不会立即覆盖本机数据`,
      ),
    ),

    controller.inspectError &&
      h(
        'div',
        {
          className: 'rounded-lg bg-theme-item text-xs',
          style: { padding: '10px 12px', borderLeft: `3px solid ${COLORS.red}`, color: COLORS.red },
        },
        `❌ 迁移包校验失败：${controller.inspectError}`,
      ),

    inspection &&
      h(
        'div',
        {
          className: 'rounded-xl bg-theme-item border border-theme-divider',
          style: { padding: 14, display: 'grid', gap: 12 },
        },
        h(
          'div',
          { style: ROW_BETWEEN_STYLE },
          h(
            'div',
            { style: ROW_STYLE },
            h('strong', { className: 'text-sm text-theme' }, '迁移包校验通过'),
            h(PillBadge, { label: `v${inspection.pluginVersion}`, tone: 'blue' }),
            h(PillBadge, {
              label: inspection.checksumValid ? 'SHA-256 完整' : '无校验和',
              tone: 'green',
            }),
            h(PillBadge, {
              label: `${inspection.compressed ? 'Gzip' : 'JSON'} · ${formatFileSize(inspection.sizeBytes)}`,
              tone: 'neutral',
            }),
          ),
          h(
            'span',
            { className: 'text-xs text-theme-muted' },
            `导出时间：${formatDateTime(inspection.exportedAt)}`,
          ),
        ),

        h(
          'div',
          { style: { display: 'flex', flexWrap: 'wrap', gap: 6 } },
          h(PillBadge, {
            label: `记忆 ${inspection.counts.totalActiveMemories} 条（全局 ${inspection.counts.globalMemories} / ${inspection.counts.groupMemories} 群）`,
            tone: 'purple',
          }),
          h(PillBadge, { label: `群友画像 ${inspection.counts.totalProfiles} 份`, tone: 'blue' }),
          h(PillBadge, {
            label: `群覆写 ${inspection.counts.workspaceOverrides} · 别名 ${inspection.counts.scopeAliases}`,
            tone: 'neutral',
          }),
          h(PillBadge, {
            label: `人设 ${inspection.counts.personaFiles} · 世界书 ${inspection.counts.lorebookFiles} · 表情包 ${inspection.counts.stickers}`,
            tone: 'neutral',
          }),
        ),

        inspection.warnings?.length > 0 &&
          h(
            'div',
            {
              className: 'rounded-lg text-xs',
              style: {
                padding: '8px 10px',
                background: COLORS.amberTint,
                color: COLORS.amberDark,
                display: 'grid',
                gap: 4,
              },
            },
            ...inspection.warnings.map((message, index) => h('div', { key: index }, `⚠ ${message}`)),
          ),

        h(
          'div',
          { style: STACK_SM_STYLE },
          h('span', { className: 'text-xs text-theme-muted' }, '导入模式'),
          h(
            'div',
            { style: { display: 'flex', flexWrap: 'wrap', gap: 8 } },
            h(
              'button',
              {
                type: 'button',
                className: controller.importMode === 'replace' ? 'btn-primary text-xs' : 'btn-glass text-xs',
                onClick: () => controller.setImportMode('replace'),
              },
              '覆盖迁移（推荐用于新设备一键还原）',
            ),
            h(
              'button',
              {
                type: 'button',
                className: controller.importMode === 'merge' ? 'btn-primary text-xs' : 'btn-glass text-xs',
                onClick: () => controller.setImportMode('merge'),
              },
              '智能合并（保留本机记忆并去重合并）',
            ),
          ),
        ),

        h(
          'div',
          { style: STACK_SM_STYLE },
          h('span', { className: 'text-xs text-theme-muted' }, '选择要恢复的数据项'),
          h(
            'div',
            { style: { display: 'flex', flexWrap: 'wrap', gap: 6 } },
            ...MIGRATION_SECTION_META.filter((item) =>
              inspection.availableSections.includes(item.key),
            ).map((item) => {
              const isSelected = controller.importSections.includes(item.key)
              return h(
                'button',
                {
                  key: item.key,
                  type: 'button',
                  className: isSelected ? 'btn-primary text-xs' : 'btn-glass text-xs',
                  style: { padding: '5px 11px', borderRadius: 999 },
                  onClick: () => controller.toggleImportSection(item.key),
                },
                `${isSelected ? '✓ ' : ''}${item.label}`,
              )
            }),
          ),
        ),

        h(
          'label',
          { className: 'text-xs text-theme-secondary', style: CHECKBOX_LABEL_STYLE },
          h('input', {
            type: 'checkbox',
            checked: controller.shouldPreserveLocalPaths,
            onChange: (event) => controller.setShouldPreserveLocalPaths(event.target.checked),
          }),
          '保留本机路径字段（agy.binaryPath、自定义人设/世界书目录；跨 Windows/Linux/macOS 迁移建议勾选）',
        ),

        h(
          'div',
          { style: ROW_BETWEEN_STYLE },
          h(
            'span',
            { className: 'text-xs text-theme-muted' },
            '导入前会自动在 backups/ 创建本机当前数据的回滚快照',
          ),
          h(ConfirmActionButton, {
            actionKey: 'execute-import',
            confirmKey: controller.confirmKey,
            setConfirmKey: controller.setConfirmKey,
            label: controller.isImporting ? '正在导入…' : '一键导入并生效',
            confirmLabel: controller.importMode === 'replace' ? '确认覆盖并导入' : '确认合并导入',
            icon: 'upload',
            isBusy: controller.isImporting || controller.importSections.length === 0,
            isDanger: controller.importMode === 'replace',
            onConfirm: controller.handleExecuteImport,
          }),
        ),
      ),

    importResult &&
      h(
        'div',
        {
          className: 'rounded-lg bg-theme-item text-xs',
          style: {
            padding: '10px 12px',
            borderLeft: `3px solid ${COLORS.green}`,
            display: 'grid',
            gap: 4,
          },
        },
        h(
          'strong',
          { style: { color: COLORS.green } },
          `✅ 迁移导入完成（${importResult.mode === 'replace' ? '覆盖模式' : '合并模式'}）`,
        ),
        h(
          'div',
          { className: 'text-theme-secondary' },
          `主配置：${importResult.summary.configUpdated ? '已更新并热生效' : '未修改'} · 记忆：${importResult.summary.totalMemories} 条 / ${importResult.summary.totalProfiles} 份画像（${importResult.summary.memoryGroups} 个群） · 群覆写：${importResult.summary.workspaceGroups} · 人设：${importResult.summary.personaFiles} · 世界书：${importResult.summary.lorebookFiles} · 表情包：+${importResult.summary.stickersImported}${importResult.summary.stickersDeduplicated > 0 ? `（去重 ${importResult.summary.stickersDeduplicated}）` : ''}`,
        ),
        importResult.autoBackupFilename &&
          h(
            'div',
            { className: 'text-theme-muted' },
            `已自动保留导入前回滚快照：${importResult.autoBackupFilename}`,
          ),
      ),
  )
}

function LocalBackupsCard({ ctx, controller }) {
  const { localBackups } = controller

  return h(
    'section',
    { className: 'rounded-xl border border-theme-divider', style: CARD_SECTION_STYLE },
    h(
      'div',
      { style: ROW_BETWEEN_STYLE },
      h(
        'div',
        null,
        h('h4', { className: 'font-semibold text-theme', style: { margin: 0 } }, '本机备份快照与一键回滚'),
        h(
          'p',
          { className: 'text-xs text-theme-muted', style: { margin: '4px 0 0' } },
          `每次执行导入前会自动保存快照（自动保留最近 ${MAX_LOCAL_BACKUPS_RETAINED} 份）；也可通过聊天指令 /lg backup 快速生成。`,
        ),
      ),
      h(
        'button',
        {
          type: 'button',
          className: 'btn-glass text-xs',
          disabled: controller.isLoadingSummary,
          onClick: controller.loadSummary,
        },
        h(Icon, { name: 'refresh-cw', size: 13 }),
        '刷新列表',
      ),
    ),

    localBackups.length === 0
      ? h(
          'div',
          { className: 'text-xs text-theme-muted', style: { padding: '8px 0' } },
          '暂无本地快照文件。点击上方「存为本机快照」或执行一次导入后会自动出现在此处。',
        )
      : h(
          'div',
          { style: STACK_SM_STYLE },
          ...localBackups.map((item) =>
            h(
              'div',
              {
                key: item.filename,
                className: 'rounded-lg bg-theme-item border border-theme-divider',
                style: { padding: '10px 12px', ...ROW_BETWEEN_STYLE },
              },
              h(
                'div',
                { style: { display: 'grid', gap: 3, minWidth: 0 } },
                h(
                  'div',
                  { style: ROW_STYLE },
                  h(
                    'span',
                    { className: 'text-xs font-medium text-theme', style: { wordBreak: 'break-all' } },
                    item.filename,
                  ),
                  h(PillBadge, { label: formatFileSize(item.sizeBytes), tone: 'neutral' }),
                  item.filename.startsWith('pre-import-') &&
                    h(PillBadge, { label: '导入前自动保护', tone: 'amber' }),
                ),
                h('span', { className: 'text-xs text-theme-muted' }, formatDateTime(item.modifiedAt)),
              ),
              h(
                'div',
                { style: ROW_STYLE },
                h(
                  'a',
                  {
                    href: ctx.authUrl(
                      `/api/luckygemini/migration/backups/download/${encodeURIComponent(item.filename)}`,
                    ),
                    download: item.filename,
                    className: 'btn-glass text-xs',
                    style: { textDecoration: 'none' },
                  },
                  h(Icon, { name: 'download', size: 13 }),
                  '下载',
                ),
                h(ConfirmActionButton, {
                  actionKey: `restore:${item.filename}`,
                  confirmKey: controller.confirmKey,
                  setConfirmKey: controller.setConfirmKey,
                  label: controller.restoringFilename === item.filename ? '恢复中…' : '回滚恢复',
                  confirmLabel: '确认回滚',
                  icon: 'rotate-ccw',
                  isBusy: Boolean(controller.restoringFilename),
                  isDanger: true,
                  onConfirm: () => controller.handleRestoreLocalBackup(item.filename),
                }),
              ),
            ),
          ),
        ),
  )
}

/** Tab 6: One-click cross-device migration export, verified import, and local snapshot rollback. */
export function MigrationTab({ reloadStatus, isDirty, applyImportedConfig }) {
  const ctx = usePluginContext()
  const controller = useMigrationController(ctx, reloadStatus, applyImportedConfig)
  const { counts, localBackups } = controller

  return h(
    'div',
    { style: STACK_STYLE },
    h(
      'div',
      { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: 12 } },
      h(KpiCard, {
        icon: 'brain',
        label: '动态记忆与群友档案',
        value: `${counts.totalActiveMemories} 条`,
        sub: `全局 ${counts.globalMemories} · ${counts.groupMemories} 个群 · ${counts.totalProfiles} 份画像`,
      }),
      h(KpiCard, {
        icon: 'layers',
        label: '分群工作区覆写',
        value: `${counts.workspaceOverrides} 个群`,
        sub: `跨平台会话别名 ${counts.scopeAliases} 条`,
      }),
      h(KpiCard, {
        icon: 'book-open',
        label: '人设与世界书文件',
        value: `${counts.personaFiles + counts.lorebookFiles} 份`,
        sub: `人设 ${counts.personaFiles} · 世界书 ${counts.lorebookFiles}`,
      }),
      h(KpiCard, {
        icon: 'hard-drive',
        label: '表情包与本地快照',
        value: `${counts.stickers} 张`,
        sub: `本机自动快照 ${localBackups.length} 份`,
      }),
    ),
    h(MigrationExportCard, { controller, isDirty }),
    h(MigrationImportCard, { controller }),
    h(LocalBackupsCard, { ctx, controller }),
  )
}
