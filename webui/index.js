// Generated from webui-src/ via scripts/build-webui.mjs — do not edit directly.

// webui-src/index.js
import { createElement as h10, useCallback as useCallback6, useEffect as useEffect7, useRef as useRef6, useState as useState9 } from "react";
import { Icon as Icon8, SchemaForm as SchemaForm3, usePluginConfig, usePluginContext as usePluginContext8 } from "@luckylillia/plugin-sdk/webui";

// webui-src/ai-fields.js
import { createElement as h } from "react";
import { SelectInput } from "@luckylillia/plugin-sdk/webui";

// webui-src/api.js
import { useEffect, useState } from "react";
import { usePluginContext } from "@luckylillia/plugin-sdk/webui";
var AI_LIST_CACHE_TTL_MS = 5e3;
var BYTES_PER_KB = 1024;
var BYTES_PER_MB = 1024 * 1024;
var BLOB_REVOKE_DELAY_MS = 1e3;
var ZERO_WIDTH_RE = /[\u200B-\u200D\uFEFF]/g;
var CLAUDE_DIRECT_RE = /claude|anthropic/i;
var CLAUDE_FAMILY_RE = /(?:^|[^a-z])(?:sonnet|opus|haiku)(?:[^a-z]|$)/i;
function isBlockedClaudeModel(value) {
  if (typeof value !== "string") return false;
  const normalized = value.normalize("NFKC").replace(ZERO_WIDTH_RE, "").trim();
  if (!normalized) return false;
  return CLAUDE_DIRECT_RE.test(normalized) || CLAUDE_FAMILY_RE.test(normalized);
}
function getErrorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}
function readBrowserFile(file, mode, fallbackErrorMessage) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ""));
    reader.onerror = () => reject(reader.error ?? new Error(fallbackErrorMessage));
    if (mode === "data-url") {
      reader.readAsDataURL(file);
    } else {
      reader.readAsText(file, "utf-8");
    }
  });
}
function readBrowserFileAsText(file) {
  return readBrowserFile(file, "text", "读取文件失败");
}
function readBrowserFileAsDataUrl(file) {
  return readBrowserFile(file, "data-url", "读取图片失败");
}
function formatFileSize(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < BYTES_PER_KB) return `${bytes} B`;
  if (bytes < BYTES_PER_MB) return `${(bytes / BYTES_PER_KB).toFixed(1)} KB`;
  return `${(bytes / BYTES_PER_MB).toFixed(2)} MB`;
}
function formatDateTime(timestampMs) {
  if (!timestampMs) return "—";
  try {
    return new Date(timestampMs).toLocaleString();
  } catch {
    return String(timestampMs);
  }
}
function formatShortTime(timestampMs) {
  if (!timestampMs) return "";
  try {
    return new Date(timestampMs).toLocaleString("zh-CN", {
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false
    });
  } catch {
    return "";
  }
}
function triggerBlobDownload(blob, filename) {
  const objectUrl = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = objectUrl;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(objectUrl), BLOB_REVOKE_DELAY_MS);
}
var cachedAiList = { fetchedAt: 0, promise: void 0 };
function invalidateAisCache() {
  cachedAiList = { fetchedAt: 0, promise: void 0 };
}
function fetchAis(ctx, shouldForceRefresh = false) {
  const isCacheExpired = Date.now() - cachedAiList.fetchedAt > AI_LIST_CACHE_TTL_MS;
  if (shouldForceRefresh || !cachedAiList.promise || isCacheExpired) {
    const requestPromise = ctx.api("/api/aiprovider/ais");
    cachedAiList = { fetchedAt: Date.now(), promise: requestPromise };
    requestPromise.catch(() => {
      if (cachedAiList.promise === requestPromise) {
        invalidateAisCache();
      }
    });
  }
  return cachedAiList.promise;
}
function useAis() {
  const ctx = usePluginContext();
  const [providerListState, setProviderListState] = useState(null);
  useEffect(() => {
    fetchAis(ctx, false).then(setProviderListState, () => setProviderListState({ ais: [] }));
  }, [ctx]);
  return providerListState;
}

// webui-src/styles.js
var COLORS = {
  green: "rgb(16,185,129)",
  greenTint: "rgba(16,185,129,0.14)",
  greenSoft: "rgba(16,185,129,0.09)",
  greenBorder: "rgba(16,185,129,0.45)",
  greenIconBg: "rgba(16,185,129,0.18)",
  amber: "rgb(245,158,11)",
  amberDark: "rgb(217,119,6)",
  amberTint: "rgba(245,158,11,0.16)",
  purple: "rgb(139,92,246)",
  purpleTint: "rgba(139,92,246,0.15)",
  blue: "rgb(59,130,246)",
  blueTint: "rgba(59,130,246,0.15)",
  red: "rgb(239,68,68)",
  redTint: "rgba(239,68,68,0.15)",
  neutralTint: "rgba(148,163,184,0.14)",
  trackBg: "rgba(148,163,184,0.2)",
  surfaceSubtle: "rgba(148,163,184,0.08)",
  borderSubtle: "var(--border-color, rgba(148,163,184,0.18))",
  borderInput: "var(--border-color, rgba(148,163,184,0.3))"
};
var PILL_TONES = {
  green: { bg: COLORS.greenTint, fg: COLORS.green },
  amber: { bg: COLORS.amberTint, fg: COLORS.amberDark },
  purple: { bg: COLORS.purpleTint, fg: COLORS.purple },
  blue: { bg: COLORS.blueTint, fg: COLORS.blue },
  red: { bg: COLORS.redTint, fg: COLORS.red },
  neutral: { bg: COLORS.neutralTint, fg: "inherit" }
};
var STACK_STYLE = { display: "grid", gap: 16, minWidth: 0 };
var STACK_SM_STYLE = { display: "grid", gap: 8, minWidth: 0 };
var ROW_STYLE = { display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" };
var ROW_BETWEEN_STYLE = {
  display: "flex",
  alignItems: "center",
  justifyContent: "space-between",
  gap: 12,
  flexWrap: "wrap"
};
var ERROR_TEXT_STYLE = { color: COLORS.red, fontSize: 12, overflowWrap: "anywhere" };
var INPUT_STYLE = {
  width: "100%",
  padding: "8px 12px",
  borderRadius: 10,
  border: `1px solid ${COLORS.borderInput}`,
  background: "transparent",
  color: "inherit",
  fontSize: 13,
  outline: "none"
};
var TEXTAREA_STYLE = {
  ...INPUT_STYLE,
  resize: "vertical",
  minHeight: 68,
  lineHeight: 1.5,
  fontFamily: "inherit"
};
var CARD_SECTION_STYLE = { padding: 16, display: "grid", gap: 12 };
var CHECKBOX_LABEL_STYLE = {
  display: "inline-flex",
  alignItems: "center",
  gap: 6,
  cursor: "pointer"
};

// webui-src/ai-fields.js
function AiField({ value, onChange, error }) {
  const providerListState = useAis();
  const providers = (providerListState?.ais ?? []).filter(
    (provider) => !isBlockedClaudeModel(provider?.name)
  );
  const options = [
    { value: "", label: "跟随默认服务" },
    ...providers.map((provider) => ({ value: provider.name, label: provider.name }))
  ];
  return h(
    "div",
    { style: STACK_SM_STYLE },
    h(SelectInput, { value: value ?? "", options, onChange, disabled: !providerListState }),
    error && h("span", { style: ERROR_TEXT_STYLE }, error)
  );
}
function AiModelField({ value, onChange, error }) {
  const providerListState = useAis();
  const selection = typeof value === "string" ? { ai: value, model: "" } : value ?? { ai: "", model: "" };
  const providers = (providerListState?.ais ?? []).filter(
    (provider) => !isBlockedClaudeModel(provider?.name)
  );
  const activeName = selection.ai || providerListState?.default || providers[0]?.name || "";
  const activeProvider = providers.find((entry) => entry.name === activeName);
  const models = (Array.isArray(activeProvider?.models) ? activeProvider.models : []).filter(
    (modelId) => !isBlockedClaudeModel(modelId)
  );
  const providerOptions = [
    { value: "", label: "跟随默认服务" },
    ...providers.map((entry) => ({ value: entry.name, label: entry.name }))
  ];
  const modelOptions = [
    { value: "", label: "使用默认模型" },
    ...models.map((modelId) => ({ value: modelId, label: modelId }))
  ];
  return h(
    "div",
    { style: { display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(160px, 1fr))", gap: 8 } },
    h(SelectInput, {
      value: selection.ai ?? "",
      options: providerOptions,
      onChange: (ai) => onChange({ ...selection, ai }),
      disabled: !providerListState
    }),
    h(SelectInput, {
      value: selection.model ?? "",
      options: modelOptions,
      onChange: (model) => onChange({ ...selection, model }),
      disabled: !providerListState
    }),
    error && h("span", { style: ERROR_TEXT_STYLE }, error)
  );
}

// webui-src/components.js
import { createElement as h2, useState as useState2 } from "react";
import { Icon, SchemaForm } from "@luckylillia/plugin-sdk/webui";
function PillBadge({ label, tone = "neutral" }) {
  const palette = PILL_TONES[tone] ?? PILL_TONES.neutral;
  return h2(
    "span",
    {
      className: "rounded-full text-xs font-medium",
      style: {
        padding: "2px 10px",
        background: palette.bg,
        color: palette.fg,
        display: "inline-flex",
        alignItems: "center",
        gap: 4,
        whiteSpace: "nowrap"
      }
    },
    label
  );
}
function KpiCard({ icon, label, value, sub }) {
  return h2(
    "div",
    {
      className: "rounded-xl bg-theme-item border border-theme-divider",
      style: { padding: 14, display: "grid", gap: 6, minWidth: 0 }
    },
    h2(
      "div",
      { style: { ...ROW_STYLE, justifyContent: "space-between" } },
      h2("span", { className: "text-xs text-theme-muted" }, label),
      h2(Icon, { name: icon, size: 15, className: "text-theme-secondary" })
    ),
    h2("div", { className: "text-lg font-semibold text-theme", style: { overflowWrap: "anywhere" } }, value),
    sub && h2("div", { className: "text-xs text-theme-muted" }, sub)
  );
}
function ToggleCard({ icon, title, desc, isChecked, onToggle }) {
  return h2(
    "button",
    {
      type: "button",
      onClick: () => onToggle(!isChecked),
      className: "rounded-xl border border-theme-divider text-left",
      style: {
        padding: "12px 14px",
        display: "flex",
        alignItems: "flex-start",
        gap: 10,
        cursor: "pointer",
        background: isChecked ? COLORS.greenSoft : "transparent",
        borderColor: isChecked ? COLORS.greenBorder : void 0,
        transition: "all 0.15s ease"
      }
    },
    h2(
      "div",
      {
        className: "rounded-lg",
        style: {
          width: 32,
          height: 32,
          display: "grid",
          placeItems: "center",
          flexShrink: 0,
          background: isChecked ? COLORS.greenIconBg : COLORS.neutralTint,
          color: isChecked ? COLORS.green : "inherit"
        }
      },
      h2(Icon, { name: icon, size: 16 })
    ),
    h2(
      "div",
      { style: { flex: 1, minWidth: 0 } },
      h2(
        "div",
        { style: ROW_BETWEEN_STYLE },
        h2("span", { className: "text-sm font-medium text-theme" }, title),
        h2(PillBadge, { label: isChecked ? "已开启" : "已关闭", tone: isChecked ? "green" : "neutral" })
      ),
      h2("div", { className: "text-xs text-theme-muted", style: { marginTop: 4, lineHeight: 1.5 } }, desc)
    )
  );
}
function TabBar({ tabs, active, onSelect }) {
  return h2(
    "div",
    {
      className: "rounded-xl bg-theme-item border border-theme-divider",
      style: { padding: 4, display: "flex", gap: 4, flexWrap: "wrap" }
    },
    ...tabs.map((tab) => {
      const isActive = tab.id === active;
      return h2(
        "button",
        {
          key: tab.id,
          type: "button",
          onClick: () => onSelect(tab.id),
          className: isActive ? "btn-primary text-sm" : "btn-glass text-sm",
          style: {
            display: "inline-flex",
            alignItems: "center",
            gap: 6,
            padding: "7px 14px",
            borderRadius: 10,
            border: isActive ? void 0 : "none",
            boxShadow: isActive ? void 0 : "none"
          }
        },
        h2(Icon, { name: tab.icon, size: 15 }),
        tab.label
      );
    })
  );
}
function CollapsibleSchemaSection({
  title,
  isDefaultOpen = false,
  schema,
  value,
  onChange,
  errors,
  fields
}) {
  const [isOpen, setIsOpen] = useState2(isDefaultOpen);
  return h2(
    "div",
    { className: "rounded-xl border border-theme-divider", style: { padding: 14 } },
    h2(
      "button",
      {
        type: "button",
        className: "btn-glass text-sm",
        onClick: () => setIsOpen((wasOpen) => !wasOpen),
        style: { width: "100%", justifyContent: "space-between", display: "flex" }
      },
      h2("span", null, title),
      h2(Icon, { name: isOpen ? "chevron-up" : "chevron-down", size: 16 })
    ),
    isOpen && h2(
      "div",
      { style: { marginTop: 14 } },
      h2(SchemaForm, { schema, value, onChange, errors, fields })
    )
  );
}
function ConfirmActionButton({
  actionKey,
  confirmKey,
  setConfirmKey,
  label,
  confirmLabel = "确认删除",
  icon,
  isBusy,
  isDanger = true,
  onConfirm
}) {
  if (confirmKey === actionKey) {
    return h2(
      "span",
      { style: { display: "inline-flex", alignItems: "center", gap: 4 } },
      h2(
        "button",
        {
          type: "button",
          className: "btn-primary text-xs",
          disabled: isBusy,
          style: { background: COLORS.red, borderColor: COLORS.red },
          onClick: onConfirm
        },
        confirmLabel
      ),
      h2(
        "button",
        {
          type: "button",
          className: "btn-glass text-xs",
          disabled: isBusy,
          onClick: () => setConfirmKey(null)
        },
        "取消"
      )
    );
  }
  return h2(
    "button",
    {
      type: "button",
      className: isDanger ? "btn-glass text-xs text-red-500" : "btn-glass text-xs",
      disabled: isBusy,
      onClick: () => setConfirmKey(actionKey)
    },
    icon && h2(Icon, { name: icon, size: 13 }),
    label
  );
}
function FormField({ label, children, isLabelElement = true }) {
  return h2(
    isLabelElement ? "label" : "div",
    { style: STACK_SM_STYLE },
    h2("span", { className: "text-xs text-theme-muted" }, label),
    children
  );
}
function PresetPillSelector({
  title,
  customLabel,
  activeId,
  items,
  getLabel,
  onSelectCustom,
  onSelectItem
}) {
  return h2(
    "div",
    { style: STACK_SM_STYLE },
    h2("span", { className: "text-xs text-theme-muted" }, title),
    h2(
      "div",
      { style: { display: "flex", flexWrap: "wrap", gap: 6 } },
      h2(
        "button",
        {
          type: "button",
          className: activeId === "custom" ? "btn-primary text-xs" : "btn-glass text-xs",
          style: { padding: "5px 12px", borderRadius: 999 },
          onClick: onSelectCustom
        },
        customLabel
      ),
      ...items.map(
        (item) => h2(
          "button",
          {
            key: item.id,
            type: "button",
            className: activeId === item.id ? "btn-primary text-xs" : "btn-glass text-xs",
            style: { padding: "5px 12px", borderRadius: 999 },
            onClick: () => onSelectItem(item)
          },
          getLabel(item)
        )
      )
    )
  );
}

// webui-src/tabs/interaction.js
import { createElement as h3, useCallback, useEffect as useEffect2, useMemo, useRef, useState as useState3 } from "react";
import { Icon as Icon2, Lightbox, usePluginContext as usePluginContext2 } from "@luckylillia/plugin-sdk/webui";
var FILE_EXT_REGEX = /\.[^.]+$/;
var DEFAULT_UPLOAD_EMOTION = "开心";
var FALLBACK_STICKER_EMOTION = "通用";
function StickerLibrarySection({ ctx, reloadStatus }) {
  const [stickers, setStickers] = useState3([]);
  const [uploadName, setUploadName] = useState3("");
  const [uploadEmotion, setUploadEmotion] = useState3(DEFAULT_UPLOAD_EMOTION);
  const [uploadTags, setUploadTags] = useState3("");
  const [isUploading, setIsUploading] = useState3(false);
  const [lightboxIndex, setLightboxIndex] = useState3(-1);
  const fileInputRef = useRef(null);
  const loadStickers = useCallback(() => {
    ctx.api("/api/luckygemini/stickers").then((response) => setStickers(response?.stickers ?? []), () => {
    });
  }, [ctx]);
  useEffect2(() => {
    loadStickers();
  }, [loadStickers]);
  const handleUpload = async (event) => {
    const file = event.target.files?.[0];
    if (!file) return;
    setIsUploading(true);
    try {
      const dataUrl = await readBrowserFileAsDataUrl(file);
      const response = await ctx.api("/api/luckygemini/stickers/upload", {
        method: "POST",
        body: {
          dataUrl,
          name: uploadName.trim() || file.name.replace(FILE_EXT_REGEX, ""),
          emotion: uploadEmotion.trim() || FALLBACK_STICKER_EMOTION,
          tags: uploadTags
        }
      });
      ctx.toast(
        response.deduplicated ? "表情包已存在，已自动合并标签" : `已上传表情包「${response.entry.name}」`,
        "success"
      );
      setUploadName("");
      setUploadTags("");
      loadStickers();
      reloadStatus();
    } catch (error) {
      ctx.toast(getErrorMessage(error), "error");
    } finally {
      setIsUploading(false);
      if (fileInputRef.current) fileInputRef.current.value = "";
    }
  };
  const removeSticker = async (stickerId) => {
    try {
      await ctx.api(`/api/luckygemini/stickers/${encodeURIComponent(stickerId)}`, { method: "DELETE" });
      ctx.toast("已删除表情包", "success");
      loadStickers();
      reloadStatus();
    } catch (error) {
      ctx.toast(getErrorMessage(error), "error");
    }
  };
  const lightboxImages = useMemo(
    () => stickers.map((sticker) => ({
      url: ctx.authUrl(`/api/luckygemini/stickers/file/${encodeURIComponent(sticker.id)}`),
      caption: `${sticker.name} [${sticker.emotion}] · ${sticker.tags.join(" / ")}`
    })),
    [stickers, ctx]
  );
  return h3(
    "section",
    { className: "rounded-xl border border-theme-divider", style: CARD_SECTION_STYLE },
    h3(
      "div",
      { style: ROW_BETWEEN_STYLE },
      h3(
        "div",
        null,
        h3("h4", { className: "font-semibold text-theme", style: { margin: 0 } }, `表情包库 (${stickers.length})`),
        h3(
          "p",
          { className: "text-xs text-theme-muted", style: { margin: "4px 0 0" } },
          "模型会在觉得合适时按情绪与标签自动挑选表情包回复群友，也可在下方开启自动收录群友表情包。"
        )
      )
    ),
    h3(
      "div",
      { style: { display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(150px, 1fr))", gap: 8, alignItems: "center" } },
      h3("input", {
        type: "text",
        value: uploadName,
        onChange: (event) => setUploadName(event.target.value),
        placeholder: "表情包名称（可选）",
        style: INPUT_STYLE
      }),
      h3("input", {
        type: "text",
        value: uploadEmotion,
        onChange: (event) => setUploadEmotion(event.target.value),
        placeholder: "情绪（如 开心/震惊/无语）",
        style: INPUT_STYLE
      }),
      h3("input", {
        type: "text",
        value: uploadTags,
        onChange: (event) => setUploadTags(event.target.value),
        placeholder: "标签（逗号分隔，如 猫猫,摸鱼）",
        style: INPUT_STYLE
      }),
      h3("input", {
        ref: fileInputRef,
        type: "file",
        accept: "image/png,image/jpeg,image/gif,image/webp",
        style: { display: "none" },
        onChange: handleUpload
      }),
      h3(
        "button",
        {
          type: "button",
          className: "btn-primary text-sm",
          disabled: isUploading,
          onClick: () => fileInputRef.current?.click()
        },
        h3(Icon2, { name: "upload", size: 14 }),
        isUploading ? "上传中…" : "选择图片上传"
      )
    ),
    stickers.length === 0 ? h3(
      "div",
      { className: "rounded-xl bg-theme-item text-theme-muted text-sm", style: { padding: 24, textAlign: "center" } },
      "表情包库还是空的，上传几张常用梗图或开启「自动收录群友表情包」试试吧！"
    ) : h3(
      "div",
      { style: { display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(135px, 1fr))", gap: 10 } },
      ...stickers.map(
        (sticker, index) => h3(
          "div",
          {
            key: sticker.id,
            className: "rounded-xl bg-theme-item border border-theme-divider",
            style: { padding: 8, display: "grid", gap: 6 }
          },
          h3("img", {
            src: ctx.authUrl(`/api/luckygemini/stickers/file/${encodeURIComponent(sticker.id)}`),
            alt: sticker.name,
            onClick: () => setLightboxIndex(index),
            style: {
              width: "100%",
              height: 96,
              objectFit: "contain",
              borderRadius: 8,
              cursor: "zoom-in",
              background: COLORS.surfaceSubtle
            }
          }),
          h3(
            "div",
            {
              className: "text-xs font-medium text-theme",
              style: { overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }
            },
            sticker.name
          ),
          h3(
            "div",
            { style: ROW_BETWEEN_STYLE },
            h3(PillBadge, {
              label: sticker.emotion || FALLBACK_STICKER_EMOTION,
              tone: sticker.source === "manual" ? "blue" : "neutral"
            }),
            h3(
              "button",
              {
                type: "button",
                className: "btn-glass text-xs text-red-500",
                style: { padding: "2px 6px" },
                onClick: () => removeSticker(sticker.id)
              },
              "删"
            )
          )
        )
      )
    ),
    lightboxIndex >= 0 && h3(Lightbox, {
      images: lightboxImages,
      index: lightboxIndex,
      onIndex: setLightboxIndex,
      onClose: () => setLightboxIndex(-1)
    })
  );
}
function MetricProgressBar({ label, value, color, badgeText, badgeTone = "neutral" }) {
  const clamped = Math.max(0, Math.min(100, Number(value ?? 0)));
  return h3(
    "div",
    { style: { display: "grid", gap: 4 } },
    h3(
      "div",
      { style: ROW_BETWEEN_STYLE },
      h3("span", { className: "text-xs text-theme-secondary" }, label),
      h3(PillBadge, { label: badgeText ?? `${Math.round(clamped * 10) / 10}/100`, tone: badgeTone })
    ),
    h3(
      "div",
      { style: { height: 6, borderRadius: 999, background: COLORS.trackBg, overflow: "hidden" } },
      h3("div", {
        style: {
          width: `${clamped}%`,
          height: "100%",
          background: color,
          transition: "width 0.25s ease"
        }
      })
    )
  );
}
function LiveAffectSection({ ctx, status, reloadStatus }) {
  const affect = status?.affect;
  const [isBusy, setIsBusy] = useState3(false);
  const [globalMoodInput, setGlobalMoodInput] = useState3("");
  const [globalInterestInput, setGlobalInterestInput] = useState3("");
  useEffect2(() => {
    if (affect?.global) {
      setGlobalMoodInput(String(Math.round(affect.global.mood ?? 55)));
      setGlobalInterestInput(String(Math.round(affect.global.interest ?? 50)));
    }
  }, [affect?.global?.mood, affect?.global?.interest]);
  if (!affect) return null;
  const applyGlobalAffect = async () => {
    const mood = Number(globalMoodInput);
    const interest = Number(globalInterestInput);
    if (!Number.isFinite(mood) && !Number.isFinite(interest)) return;
    setIsBusy(true);
    try {
      await ctx.api("/api/luckygemini/affect/set", {
        method: "POST",
        body: {
          targetGlobal: true,
          ...Number.isFinite(mood) ? { mood } : {},
          ...Number.isFinite(interest) ? { interest } : {}
        }
      });
      ctx.toast("已更新全局心情与发言兴致", "success");
      reloadStatus?.();
    } catch (error) {
      ctx.toast(getErrorMessage(error), "error");
    } finally {
      setIsBusy(false);
    }
  };
  const triggerReflect = async (scopeId) => {
    setIsBusy(true);
    try {
      const response = await ctx.api("/api/luckygemini/affect/reflect", {
        method: "POST",
        body: scopeId ? { scopeId } : {}
      });
      const thought = response?.result?.thought;
      ctx.toast(thought ? `记忆回顾：${thought}` : "当前暂无可供回顾的长期记忆", thought ? "success" : "info");
      reloadStatus?.();
    } catch (error) {
      ctx.toast(getErrorMessage(error), "error");
    } finally {
      setIsBusy(false);
    }
  };
  const resetAffect = async (scopeId) => {
    setIsBusy(true);
    try {
      await ctx.api("/api/luckygemini/affect/reset", {
        method: "POST",
        body: scopeId ? { scopeId } : {}
      });
      ctx.toast(scopeId ? `已重置 ${scopeId} 的心境为基准值` : "已重置全局及全部群聊心境为基准值", "success");
      reloadStatus?.();
    } catch (error) {
      ctx.toast(getErrorMessage(error), "error");
    } finally {
      setIsBusy(false);
    }
  };
  const groups = Array.isArray(affect.groups) ? affect.groups : [];
  const reflections = Array.isArray(affect.recentReflections) ? affect.recentReflections.slice(0, 4) : [];
  return h3(
    "section",
    { className: "rounded-xl border border-theme-divider", style: CARD_SECTION_STYLE },
    h3(
      "div",
      { style: ROW_BETWEEN_STYLE },
      h3(
        "div",
        null,
        h3("h4", { className: "font-semibold text-theme", style: { margin: 0 } }, "实时心境、发言兴致与情绪刻度"),
        h3(
          "p",
          { className: "text-xs text-theme-muted", style: { margin: "4px 0 0" } },
          "统一 0–100 刻度（50 基准，带边缘阻尼防止打满；成员好感度可在「动态记忆库 -> 角色画像」查看与微调）。"
        )
      ),
      h3(
        "div",
        { style: ROW_STYLE },
        h3(
          "button",
          {
            type: "button",
            className: "btn-glass text-xs",
            disabled: isBusy,
            onClick: () => triggerReflect()
          },
          h3(Icon2, { name: "sparkles", size: 13 }),
          "触发记忆回顾"
        ),
        h3(
          "button",
          {
            type: "button",
            className: "btn-glass text-xs",
            disabled: isBusy,
            onClick: () => resetAffect()
          },
          h3(Icon2, { name: "rotate-ccw", size: 13 }),
          "重置全局基准"
        )
      )
    ),
    h3(
      "div",
      {
        className: "rounded-xl bg-theme-item border border-theme-divider",
        style: { padding: 12, display: "grid", gap: 10 }
      },
      h3(
        "div",
        { style: { display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(210px, 1fr))", gap: 12 } },
        h3(MetricProgressBar, {
          label: "全局心情 (Global Mood)",
          value: affect.global?.mood ?? 55,
          color: COLORS.green,
          badgeText: `${affect.global?.mood ?? 55}/100 · ${affect.global?.vibe ?? "舒畅平和"}`,
          badgeTone: "green"
        }),
        h3(MetricProgressBar, {
          label: "全局发言兴致 (Global Interest)",
          value: affect.global?.interest ?? 50,
          color: COLORS.purple,
          badgeText: `${affect.global?.interest ?? 50}/100`,
          badgeTone: "purple"
        })
      ),
      h3(
        "div",
        { style: { ...ROW_STYLE, flexWrap: "wrap" } },
        h3(
          "label",
          { className: "text-xs text-theme-secondary", style: { display: "inline-flex", alignItems: "center", gap: 6 } },
          "全局心情",
          h3("input", {
            type: "number",
            min: 0,
            max: 100,
            value: globalMoodInput,
            onChange: (event) => setGlobalMoodInput(event.target.value),
            style: { ...INPUT_STYLE, width: 68, padding: "4px 8px" }
          })
        ),
        h3(
          "label",
          { className: "text-xs text-theme-secondary", style: { display: "inline-flex", alignItems: "center", gap: 6 } },
          "全局兴致",
          h3("input", {
            type: "number",
            min: 0,
            max: 100,
            value: globalInterestInput,
            onChange: (event) => setGlobalInterestInput(event.target.value),
            style: { ...INPUT_STYLE, width: 68, padding: "4px 8px" }
          })
        ),
        h3(
          "button",
          {
            type: "button",
            className: "btn-primary text-xs",
            disabled: isBusy,
            onClick: applyGlobalAffect
          },
          "应用全局数值"
        )
      )
    ),
    groups.length > 0 && h3(
      "div",
      { style: { display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(260px, 1fr))", gap: 10 } },
      ...groups.slice(0, 8).map(
        (group) => h3(
          "div",
          {
            key: group.scopeId,
            className: "rounded-xl border border-theme-divider",
            style: { padding: 12, display: "grid", gap: 8 }
          },
          h3(
            "div",
            { style: ROW_BETWEEN_STYLE },
            h3(
              "span",
              { className: "text-xs font-semibold text-theme" },
              group.groupName ? `${group.groupName} (${group.scopeId})` : group.scopeId
            ),
            h3(
              "div",
              { style: ROW_STYLE },
              h3(PillBadge, { label: `倍率 ×${group.frequencyMultiplier}`, tone: "blue" }),
              h3(
                "button",
                {
                  type: "button",
                  className: "btn-glass text-xs",
                  style: { padding: "2px 6px" },
                  disabled: isBusy,
                  onClick: () => resetAffect(group.scopeId)
                },
                "重置"
              )
            )
          ),
          h3(MetricProgressBar, {
            label: `综合心情（本群 ${group.groupMood} · 氛围 ${group.atmosphere}）`,
            value: group.effectiveMood,
            color: COLORS.green,
            badgeText: `${group.effectiveMood} · ${group.moodLabel}`,
            badgeTone: group.effectiveMood >= 65 ? "green" : group.effectiveMood < 35 ? "red" : "neutral"
          }),
          h3(MetricProgressBar, {
            label: `综合兴致（本群 ${group.groupInterest}）`,
            value: group.effectiveInterest,
            color: COLORS.purple,
            badgeText: `${group.effectiveInterest} · ${group.interestLabel}`,
            badgeTone: group.effectiveInterest >= 65 ? "purple" : group.effectiveInterest < 35 ? "amber" : "neutral"
          })
        )
      )
    ),
    reflections.length > 0 && h3(
      "div",
      { className: "text-xs text-theme-muted", style: { display: "grid", gap: 3 } },
      h3("span", { className: "font-medium text-theme-secondary" }, "近期情绪波动与回忆日志："),
      ...reflections.map(
        (entry, idx) => h3(
          "div",
          { key: `ref-${entry.timestamp}-${idx}` },
          `• [${formatShortTime(entry.timestamp)} · ${entry.source}] ${entry.thought}`
        )
      )
    )
  );
}
function InteractionTab({ draft, patchDraft, schema, errors, status, reloadStatus }) {
  const ctx = usePluginContext2();
  return h3(
    "div",
    { style: STACK_STYLE },
    h3(LiveAffectSection, { ctx, status, reloadStatus }),
    h3(StickerLibrarySection, { ctx, reloadStatus }),
    h3(CollapsibleSchemaSection, {
      title: "拟真水群双态（潜水/活跃）、动态心情/兴致/好感、分群工作区覆写与互动设置",
      isDefaultOpen: true,
      schema,
      value: draft,
      onChange: (nextConfig) => patchDraft(() => nextConfig),
      errors,
      fields: ["presence", "affect", "workspaces", "chat"]
    })
  );
}

// webui-src/tabs/lorebook.js
import { createElement as h4, useCallback as useCallback2, useEffect as useEffect3, useRef as useRef2, useState as useState4 } from "react";
import { Icon as Icon3, usePluginContext as usePluginContext3 } from "@luckylillia/plugin-sdk/webui";
var JSON_EXT_REGEX = /\.json$/i;
function LorebookSimulatorSection({ ctx }) {
  const [testInput, setTestInput] = useState4("");
  const [testOutput, setTestOutput] = useState4(null);
  const [isTesting, setIsTesting] = useState4(false);
  const runSimulator = async () => {
    if (!testInput.trim()) return;
    setIsTesting(true);
    try {
      const response = await ctx.api("/api/luckygemini/lorebooks/test", {
        method: "POST",
        body: { text: testInput }
      });
      setTestOutput(response);
    } catch (error) {
      ctx.toast(getErrorMessage(error), "error");
    } finally {
      setIsTesting(false);
    }
  };
  return h4(
    "section",
    { className: "rounded-xl border border-theme-divider", style: CARD_SECTION_STYLE },
    h4("h4", { className: "font-semibold text-theme", style: { margin: 0 } }, "世界书实时触发模拟器"),
    h4(
      "div",
      { style: { display: "flex", gap: 8 } },
      h4("input", {
        type: "text",
        value: testInput,
        onChange: (event) => setTestInput(event.target.value),
        onKeyDown: (event) => event.key === "Enter" && runSimulator(),
        placeholder: "输入一段模拟群聊消息（如：店长来一杯月影冷萃），按回车测试触发…",
        style: INPUT_STYLE
      }),
      h4(
        "button",
        {
          type: "button",
          className: "btn-primary text-sm",
          disabled: isTesting,
          onClick: runSimulator,
          style: { flexShrink: 0 }
        },
        isTesting ? "扫描中…" : "测试触发"
      )
    ),
    testOutput && h4(
      "div",
      { style: STACK_SM_STYLE },
      h4(
        "div",
        { className: "text-xs text-theme-muted" },
        `共激活 ${testOutput.activated.length} 条词条 · 估算 ${testOutput.totalTokens} tokens${testOutput.budgetTruncated ? ` · 预算截断 ${testOutput.budgetTruncated} 条` : ""}`
      ),
      ...testOutput.activated.map(
        (item) => h4(
          "div",
          {
            key: `${item.bookId}:${item.uid}`,
            className: "rounded-lg bg-theme-item border border-theme-divider",
            style: { padding: 10, display: "grid", gap: 6 }
          },
          h4(
            "div",
            { style: ROW_BETWEEN_STYLE },
            h4("span", { className: "text-sm font-medium text-theme" }, item.comment),
            h4(
              "div",
              { style: ROW_STYLE },
              h4(PillBadge, {
                label: item.matchedBy === "recursion" ? `递归 L${item.recursionDepth}` : item.matchedBy,
                tone: item.matchedBy === "recursion" ? "purple" : item.matchedBy === "constant" ? "blue" : "green"
              }),
              h4(PillBadge, { label: `${item.position} · #${item.order}`, tone: "neutral" })
            )
          ),
          h4("div", { className: "text-xs text-theme-secondary", style: { lineHeight: 1.5 } }, item.content)
        )
      )
    )
  );
}
function LorebookTab({ draft, patchDraft, schema, errors, reloadStatus }) {
  const ctx = usePluginContext3();
  const [books, setBooks] = useState4([]);
  const fileInputRef = useRef2(null);
  const loadBooks = useCallback2(() => {
    ctx.api("/api/luckygemini/lorebooks").then((response) => setBooks(response?.books ?? []), () => {
    });
  }, [ctx]);
  useEffect3(() => {
    loadBooks();
  }, [loadBooks]);
  const reloadBooks = async () => {
    try {
      const response = await ctx.api("/api/luckygemini/lorebooks/reload", { method: "POST" });
      setBooks(response?.books ?? []);
      reloadStatus();
      ctx.toast(`热重载完成：${response.lorebooks} 本世界书`, "success");
    } catch (error) {
      ctx.toast(getErrorMessage(error), "error");
    }
  };
  const handleImport = async (event) => {
    const file = event.target.files?.[0];
    if (!file) return;
    try {
      const content = await readBrowserFileAsText(file);
      const response = await ctx.api("/api/luckygemini/lorebooks/import", {
        method: "POST",
        body: { filename: file.name.replace(JSON_EXT_REGEX, ""), content }
      });
      setBooks(response?.books ?? []);
      reloadStatus();
      ctx.toast(`已挂载世界书「${response.name}」(${response.entries} 条词条)`, "success");
    } catch (error) {
      ctx.toast(getErrorMessage(error), "error");
    } finally {
      if (fileInputRef.current) fileInputRef.current.value = "";
    }
  };
  return h4(
    "div",
    { style: STACK_STYLE },
    h4(
      "section",
      { className: "rounded-xl border border-theme-divider", style: CARD_SECTION_STYLE },
      h4(
        "div",
        { style: ROW_BETWEEN_STYLE },
        h4(
          "div",
          null,
          h4("h4", { className: "font-semibold text-theme", style: { margin: 0 } }, `已挂载的世界书 (${books.length})`),
          h4(
            "p",
            { className: "text-xs text-theme-muted", style: { margin: "4px 0 0" } },
            "完全兼容 SillyTavern V2/V3 导出的 World Info JSON（含递归、正则、选择性逻辑与深度注入）。"
          )
        ),
        h4(
          "div",
          { style: ROW_STYLE },
          h4("input", {
            ref: fileInputRef,
            type: "file",
            accept: ".json,application/json",
            style: { display: "none" },
            onChange: handleImport
          }),
          h4(
            "button",
            { type: "button", className: "btn-glass text-sm", onClick: () => fileInputRef.current?.click() },
            h4(Icon3, { name: "upload", size: 14 }),
            "导入 SillyTavern JSON"
          ),
          h4(
            "button",
            { type: "button", className: "btn-glass text-sm", onClick: reloadBooks },
            h4(Icon3, { name: "refresh-cw", size: 14 }),
            "热重载"
          )
        )
      ),
      books.length === 0 ? h4(
        "div",
        { className: "rounded-xl bg-theme-item text-theme-muted text-sm", style: { padding: 20, textAlign: "center" } },
        "暂未加载世界书，点击右上角「导入 SillyTavern JSON」或在下方配置内联词条。"
      ) : h4(
        "div",
        { style: { display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))", gap: 10 } },
        ...books.map(
          (book) => h4(
            "div",
            {
              key: book.id,
              className: "rounded-xl bg-theme-item border border-theme-divider",
              style: { padding: 12, display: "grid", gap: 6 }
            },
            h4(
              "div",
              { style: ROW_BETWEEN_STYLE },
              h4("span", { className: "font-medium text-sm text-theme" }, book.name),
              h4(PillBadge, { label: `${book.entries} 词条`, tone: "blue" })
            ),
            h4(
              "div",
              { className: "text-xs text-theme-muted" },
              `ID: ${book.id} · ${book.mountedGlobally ? "全局挂载" : "按群挂载"}`
            )
          )
        )
      )
    ),
    h4(LorebookSimulatorSection, { ctx }),
    h4(CollapsibleSchemaSection, {
      title: "扫描深度 / 预算与 WebUI 内联世界书编辑",
      schema,
      value: draft,
      onChange: (nextConfig) => patchDraft(() => nextConfig),
      errors,
      fields: ["lorebook"]
    })
  );
}

// webui-src/tabs/memory.js
import { createElement as h6, useCallback as useCallback3, useEffect as useEffect4, useMemo as useMemo2, useRef as useRef3, useState as useState5 } from "react";
import { Icon as Icon4, SelectInput as SelectInput3, usePluginContext as usePluginContext4 } from "@luckylillia/plugin-sdk/webui";

// webui-src/tabs/memory-forms.js
import { createElement as h5 } from "react";
import { SelectInput as SelectInput2 } from "@luckylillia/plugin-sdk/webui";
var GLOBAL_SCOPE_ID = "__global__";
var NEW_PROFILE_SENTINEL = "__new__";
var HEX_SCOPE_REGEX = /^(?:group|direct|channel):[0-9A-F]{32}$/i;
var MEMORY_IMPORTANCE_MIN = 1;
var MEMORY_IMPORTANCE_MAX = 10;
var MEMORY_DEFAULT_IMPORTANCE = 8;
var MEMORY_PINNED_DEFAULT_IMPORTANCE = 10;
var MEMORY_EDIT_DEFAULT_IMPORTANCE = 7;
var MEMORY_STABILITY_MIN_HOURS = 6;
var MEMORY_STABILITY_MAX_HOURS = 8760;
var MEMORY_DEFAULT_STABILITY_HOURS = 72;
var PROFILE_FAMILIARITY_MIN = 0;
var PROFILE_FAMILIARITY_MAX = 100;
var PROFILE_NEW_DEFAULT_FAMILIARITY = 20;
var PROFILE_EDIT_DEFAULT_FAMILIARITY = 10;
var PROFILE_AFFINITY_MIN = 0;
var PROFILE_AFFINITY_MAX = 100;
var PROFILE_DEFAULT_AFFINITY = 50;
var PROFILE_DEFAULT_WARMTH = 0;
var AFFINITY_BADGE_TIERS = [
  { min: 95, label: "灵魂羁绊", tone: "purple" },
  { min: 85, label: "挚友·偏爱", tone: "purple" },
  { min: 70, label: "亲近·熟络", tone: "green" },
  { min: 55, label: "友善", tone: "blue" },
  { min: 45, label: "中性", tone: "neutral" },
  { min: 30, label: "微冷", tone: "amber" },
  { min: 15, label: "戒备", tone: "red" },
  { min: 0, label: "排斥", tone: "red" }
];
var MEMORY_TYPE_OPTIONS = [
  { value: "fact", label: "事实 (fact)" },
  { value: "episode", label: "片段 (episode)" },
  { value: "preference", label: "偏好 (preference)" },
  { value: "inside_joke", label: "群梗 (inside_joke)" },
  { value: "relationship", label: "关系 (relationship)" },
  { value: "event", label: "事件 (event)" },
  { value: "commitment", label: "约定 (commitment)" },
  { value: "reflection", label: "感悟 (reflection)" }
];
var MEMORY_TYPE_LABEL = Object.fromEntries(
  MEMORY_TYPE_OPTIONS.map((option) => [option.value, option.label.split(" ")[0]])
);
var CLARITY_FILTER_OPTIONS = [
  { id: "all", label: "全部" },
  { id: "vivid", label: "清晰" },
  { id: "hazy", label: "模糊" },
  { id: "dormant", label: "沉睡" },
  { id: "pinned", label: "📌 仅固定" }
];
function getClarityTone(clarity) {
  return clarity === "vivid" ? "green" : clarity === "hazy" ? "amber" : "purple";
}
function getClarityLabel(clarity) {
  return clarity === "vivid" ? "清晰" : clarity === "hazy" ? "模糊" : "沉睡";
}
function resolveUiProfileAffinity(profile) {
  if (typeof profile?.effectiveAffinity === "number" && Number.isFinite(profile.effectiveAffinity)) {
    return Math.round(profile.effectiveAffinity * 10) / 10;
  }
  if (typeof profile?.affinity === "number" && Number.isFinite(profile.affinity)) {
    return Math.round(profile.affinity * 10) / 10;
  }
  const warmth = Number(profile?.warmth ?? 0);
  return Math.max(0, Math.min(100, Math.round((50 + warmth * 50) * 10) / 10));
}
function formatAffinityBadge(affinity) {
  const numeric = Math.max(0, Math.min(100, Number.isFinite(Number(affinity)) ? Number(affinity) : 50));
  const tier = AFFINITY_BADGE_TIERS.find((item) => numeric >= item.min) ?? AFFINITY_BADGE_TIERS[AFFINITY_BADGE_TIERS.length - 1];
  return {
    label: `好感 ${Math.round(numeric * 10) / 10}/${PROFILE_AFFINITY_MAX} · ${tier.label}`,
    shortTier: tier.label,
    tone: tier.tone
  };
}
function MemoryEditorForm({ draft, setDraft, isBusy, onSave, onCancel }) {
  return h5(
    "div",
    {
      className: "rounded-xl border border-theme-divider bg-theme-item",
      style: { padding: 14, display: "grid", gap: 10 }
    },
    h5(
      "div",
      { style: ROW_BETWEEN_STYLE },
      h5("span", { className: "text-sm font-semibold text-theme" }, "编辑记忆条目"),
      h5(
        "div",
        { style: ROW_STYLE },
        h5("button", { type: "button", className: "btn-glass text-xs", disabled: isBusy, onClick: onCancel }, "取消"),
        h5(
          "button",
          {
            type: "button",
            className: "btn-primary text-xs",
            disabled: isBusy || !draft.summary.trim(),
            onClick: onSave
          },
          isBusy ? "保存中…" : "保存修改"
        )
      )
    ),
    h5(
      FormField,
      { label: "清晰记忆内容 *" },
      h5("textarea", {
        value: draft.summary,
        onChange: (event) => setDraft((currentDraft) => ({ ...currentDraft, summary: event.target.value })),
        placeholder: "输入完整的记忆内容…",
        style: TEXTAREA_STYLE
      })
    ),
    h5(
      FormField,
      { label: "模糊印象（衰减后浮现的概括，留空将自动生成）" },
      h5("input", {
        type: "text",
        value: draft.gist,
        onChange: (event) => setDraft((currentDraft) => ({ ...currentDraft, gist: event.target.value })),
        placeholder: "如：隐约记得小明周末打算去爬山…",
        style: INPUT_STYLE
      })
    ),
    h5(
      "div",
      { style: { display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(150px, 1fr))", gap: 8 } },
      h5(
        FormField,
        { label: "记忆类型", isLabelElement: false },
        h5(SelectInput2, {
          value: draft.type,
          options: MEMORY_TYPE_OPTIONS,
          onChange: (type) => setDraft((currentDraft) => ({ ...currentDraft, type }))
        })
      ),
      h5(
        FormField,
        { label: `重要度 (${MEMORY_IMPORTANCE_MIN}–${MEMORY_IMPORTANCE_MAX})` },
        h5("input", {
          type: "number",
          min: MEMORY_IMPORTANCE_MIN,
          max: MEMORY_IMPORTANCE_MAX,
          value: draft.importance,
          onChange: (event) => setDraft((currentDraft) => ({ ...currentDraft, importance: event.target.value })),
          style: INPUT_STYLE
        })
      ),
      h5(
        FormField,
        { label: "记忆稳定度 (小时)" },
        h5("input", {
          type: "number",
          min: MEMORY_STABILITY_MIN_HOURS,
          max: MEMORY_STABILITY_MAX_HOURS,
          step: 1,
          value: draft.stabilityHours,
          onChange: (event) => setDraft((currentDraft) => ({ ...currentDraft, stabilityHours: event.target.value })),
          style: INPUT_STYLE
        })
      )
    ),
    h5(
      "div",
      { style: { display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(200px, 1fr))", gap: 8 } },
      h5(
        FormField,
        { label: "关键词 / 实体（逗号分隔）" },
        h5("input", {
          type: "text",
          value: draft.entities,
          onChange: (event) => setDraft((currentDraft) => ({ ...currentDraft, entities: event.target.value })),
          placeholder: "如：咖啡, 黑神话悟空",
          style: INPUT_STYLE
        })
      ),
      h5(
        FormField,
        { label: "关联 QQ 号（唯一标识，逗号分隔）" },
        h5("input", {
          type: "text",
          value: draft.participants,
          onChange: (event) => setDraft((currentDraft) => ({ ...currentDraft, participants: event.target.value })),
          placeholder: "如：10001, 10002",
          style: INPUT_STYLE
        })
      ),
      h5(
        FormField,
        { label: "附注昵称（仅参考，非标识）" },
        h5("input", {
          type: "text",
          value: draft.participantNames,
          onChange: (event) => setDraft((currentDraft) => ({ ...currentDraft, participantNames: event.target.value })),
          placeholder: "如：阿明, 小雪",
          style: INPUT_STYLE
        })
      )
    ),
    h5(
      "div",
      { style: { ...ROW_STYLE, gap: 16 } },
      h5(
        "label",
        { className: "text-xs text-theme-secondary", style: CHECKBOX_LABEL_STYLE },
        h5("input", {
          type: "checkbox",
          checked: draft.isPinned,
          onChange: (event) => setDraft((currentDraft) => ({ ...currentDraft, isPinned: event.target.checked }))
        }),
        "永久固定（不会自然遗忘）"
      ),
      h5(
        "label",
        { className: "text-xs text-theme-secondary", style: CHECKBOX_LABEL_STYLE },
        h5("input", {
          type: "checkbox",
          checked: draft.refreshRecall,
          onChange: (event) => setDraft((currentDraft) => ({ ...currentDraft, refreshRecall: event.target.checked }))
        }),
        "刷新记忆热度（重置遗忘计时，立即恢复清晰）"
      )
    )
  );
}
function ProfileEditorCard({ isNew, draft, setDraft, isBusy, onSave, onCancel }) {
  const affinityInfo = formatAffinityBadge(draft.affinity);
  const canSave = Boolean(draft.userId.trim());
  return h5(
    "div",
    {
      className: "rounded-xl border border-theme-divider bg-theme-item",
      style: { padding: 16, display: "grid", gap: 12, gridColumn: "1 / -1" }
    },
    h5(
      "div",
      { style: ROW_BETWEEN_STYLE },
      h5(
        "span",
        { className: "text-sm font-semibold text-theme" },
        isNew ? "新增角色画像" : `编辑角色画像 · QQ:${draft.userId}`
      ),
      h5(
        "div",
        { style: ROW_STYLE },
        h5("button", { type: "button", className: "btn-glass text-xs", disabled: isBusy, onClick: onCancel }, "取消"),
        h5(
          "button",
          {
            type: "button",
            className: "btn-primary text-xs",
            disabled: isBusy || !canSave,
            onClick: onSave
          },
          isBusy ? "保存中…" : isNew ? "创建画像" : "保存画像"
        )
      )
    ),
    h5(
      "div",
      { style: { display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))", gap: 10 } },
      isNew && h5(
        FormField,
        { label: "QQ 号 / 唯一标识 *" },
        h5("input", {
          type: "text",
          value: draft.userId,
          onChange: (event) => setDraft((currentDraft) => ({ ...currentDraft, userId: event.target.value })),
          placeholder: "如：10001",
          style: INPUT_STYLE
        })
      ),
      h5(
        FormField,
        { label: "用户昵称（QQ 昵称，正文参考）" },
        h5("input", {
          type: "text",
          value: draft.userNick,
          onChange: (event) => setDraft((currentDraft) => ({ ...currentDraft, userNick: event.target.value })),
          placeholder: "如：星辰",
          style: INPUT_STYLE
        })
      ),
      h5(
        FormField,
        { label: "群昵称 / 群名片（正文参考）" },
        h5("input", {
          type: "text",
          value: draft.groupNick,
          onChange: (event) => setDraft((currentDraft) => ({ ...currentDraft, groupNick: event.target.value })),
          placeholder: "如：摸鱼大王",
          style: INPUT_STYLE
        })
      ),
      h5(
        FormField,
        { label: "展示称呼（可选）" },
        h5("input", {
          type: "text",
          value: draft.displayName,
          onChange: (event) => setDraft((currentDraft) => ({ ...currentDraft, displayName: event.target.value })),
          placeholder: "留空自动使用群昵称/用户昵称",
          style: INPUT_STYLE
        })
      ),
      h5(
        FormField,
        { label: "曾用名 / 别名（逗号分隔）" },
        h5("input", {
          type: "text",
          value: draft.aliases,
          onChange: (event) => setDraft((currentDraft) => ({ ...currentDraft, aliases: event.target.value })),
          placeholder: "如：明明, 老明",
          style: INPUT_STYLE
        })
      ),
      h5(
        FormField,
        { label: "互动次数" },
        h5("input", {
          type: "number",
          min: 0,
          step: 1,
          value: draft.interactionCount,
          onChange: (event) => setDraft((currentDraft) => ({ ...currentDraft, interactionCount: event.target.value })),
          style: INPUT_STYLE
        })
      )
    ),
    h5(
      "div",
      { style: { display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))", gap: 12 } },
      h5(
        "label",
        { style: STACK_SM_STYLE },
        h5(
          "div",
          { style: ROW_BETWEEN_STYLE },
          h5("span", { className: "text-xs text-theme-muted" }, `熟悉度 (${PROFILE_FAMILIARITY_MIN}–${PROFILE_FAMILIARITY_MAX})`),
          h5(PillBadge, {
            label: `${Math.round(Number(draft.familiarity) || 0)}/${PROFILE_FAMILIARITY_MAX}`,
            tone: "blue"
          })
        ),
        h5("input", {
          type: "range",
          min: PROFILE_FAMILIARITY_MIN,
          max: PROFILE_FAMILIARITY_MAX,
          step: 1,
          value: Number(draft.familiarity) || 0,
          onChange: (event) => setDraft((currentDraft) => ({ ...currentDraft, familiarity: Number(event.target.value) })),
          style: { width: "100%" }
        })
      ),
      h5(
        "label",
        { style: STACK_SM_STYLE },
        h5(
          "div",
          { style: ROW_BETWEEN_STYLE },
          h5("span", { className: "text-xs text-theme-muted" }, `好感度 (${PROFILE_AFFINITY_MIN}–${PROFILE_AFFINITY_MAX}，50 为中性零点)`),
          h5(PillBadge, { label: affinityInfo.label, tone: affinityInfo.tone })
        ),
        h5("input", {
          type: "range",
          min: PROFILE_AFFINITY_MIN,
          max: PROFILE_AFFINITY_MAX,
          step: 1,
          value: Number(draft.affinity ?? PROFILE_DEFAULT_AFFINITY),
          onChange: (event) => {
            const nextAffinity = Number(event.target.value);
            const nextWarmth = Math.round((nextAffinity - 50) / 50 * 100) / 100;
            setDraft((currentDraft) => ({
              ...currentDraft,
              affinity: nextAffinity,
              warmth: nextWarmth
            }));
          },
          style: { width: "100%" }
        })
      )
    ),
    h5(
      FormField,
      { label: "关系定位 / 印象备注（可选，会随好感一起注入提示词）" },
      h5("input", {
        type: "text",
        value: draft.relationshipNote ?? "",
        onChange: (event) => setDraft((currentDraft) => ({ ...currentDraft, relationshipNote: event.target.value })),
        placeholder: "如：经常一起吐槽新番和游戏的熟络好友",
        style: INPUT_STYLE
      })
    ),
    h5(
      "div",
      { style: { display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))", gap: 10 } },
      h5(
        FormField,
        { label: "性格特点（逗号分隔）" },
        h5("input", {
          type: "text",
          value: draft.traits,
          onChange: (event) => setDraft((currentDraft) => ({ ...currentDraft, traits: event.target.value })),
          placeholder: "如：幽默, 夜猫子, 嘴硬心软",
          style: INPUT_STYLE
        })
      ),
      h5(
        FormField,
        { label: "兴趣偏好（逗号分隔）" },
        h5("input", {
          type: "text",
          value: draft.interests,
          onChange: (event) => setDraft((currentDraft) => ({ ...currentDraft, interests: event.target.value })),
          placeholder: "如：胶片摄影, 乌龙茶, 独立游戏",
          style: INPUT_STYLE
        })
      )
    ),
    h5(
      FormField,
      { label: "已知信息 / 关键事实（每行一条）" },
      h5("textarea", {
        value: draft.notableFacts,
        onChange: (event) => setDraft((currentDraft) => ({ ...currentDraft, notableFacts: event.target.value })),
        placeholder: "每行写一条关于该成员的重要事实或背景…",
        style: { ...TEXTAREA_STYLE, minHeight: 86 }
      })
    )
  );
}

// webui-src/tabs/memory.js
function useMemoryWorkspace(ctx, reloadStatus) {
  const [groupDetails, setGroupDetails] = useState5([]);
  const [groupId, setGroupId] = useState5("");
  const [groupMemoryData, setGroupMemoryData] = useState5(null);
  const [confirmKey, setConfirmKey] = useState5(null);
  const [isBusy, setIsBusy] = useState5(false);
  const [mergeTarget, setMergeTarget] = useState5("");
  const [isMergeBoxOpen, setIsMergeBoxOpen] = useState5(false);
  const loadRequestSeqRef = useRef3(0);
  const loadGroups = useCallback3(async () => {
    try {
      const response = await ctx.api("/api/luckygemini/groups");
      const details = Array.isArray(response?.groupDetails) ? response.groupDetails : [];
      setGroupDetails(details);
      setGroupId((previousGroupId) => previousGroupId || details[0]?.groupId || "");
    } catch {
    }
  }, [ctx]);
  const loadGroupData = useCallback3(
    async (targetGroupId) => {
      const requestSeq = ++loadRequestSeqRef.current;
      if (!targetGroupId) {
        setGroupMemoryData(null);
        return;
      }
      try {
        const response = await ctx.api(
          `/api/luckygemini/memories?groupId=${encodeURIComponent(targetGroupId)}`
        );
        if (requestSeq !== loadRequestSeqRef.current) return;
        setGroupMemoryData(response);
      } catch (error) {
        if (requestSeq !== loadRequestSeqRef.current) return;
        ctx.toast(getErrorMessage(error), "error");
      }
    },
    [ctx]
  );
  useEffect4(() => {
    loadGroups();
  }, [loadGroups]);
  useEffect4(() => {
    setConfirmKey(null);
    setIsMergeBoxOpen(false);
    setMergeTarget("");
    if (groupId) {
      void loadGroupData(groupId);
    } else {
      loadRequestSeqRef.current++;
      setGroupMemoryData(null);
    }
  }, [groupId, loadGroupData]);
  const submitGroupAction = useCallback3(
    async (path, body, okMessage, afterOk) => {
      if (!groupId) return false;
      setIsBusy(true);
      try {
        await ctx.api(path, { method: "POST", body: { groupId, ...body } });
        setConfirmKey(null);
        if (okMessage) ctx.toast(okMessage, "success");
        afterOk?.();
        await Promise.all([loadGroupData(groupId), loadGroups()]);
        reloadStatus?.();
        return true;
      } catch (error) {
        ctx.toast(getErrorMessage(error), "error");
        return false;
      } finally {
        setIsBusy(false);
      }
    },
    [ctx, groupId, loadGroupData, loadGroups, reloadStatus]
  );
  const handleMergeWorkspace = async () => {
    if (!groupId || !mergeTarget || groupId === mergeTarget || groupId === GLOBAL_SCOPE_ID) return;
    setIsBusy(true);
    try {
      await ctx.api("/api/luckygemini/groups/merge", {
        method: "POST",
        body: { sourceGroupId: groupId, targetGroupId: mergeTarget, createAlias: true }
      });
      ctx.toast("工作区已合并，并已自动绑定跨平台别名防止再次分裂", "success");
      setIsMergeBoxOpen(false);
      const nextTarget = mergeTarget;
      setMergeTarget("");
      setGroupId(nextTarget);
      await Promise.all([loadGroups(), loadGroupData(nextTarget)]);
      reloadStatus?.();
    } catch (error) {
      ctx.toast(getErrorMessage(error), "error");
    } finally {
      setIsBusy(false);
    }
  };
  const handleDeleteWorkspace = async () => {
    if (!groupId || groupId === GLOBAL_SCOPE_ID) return;
    setIsBusy(true);
    try {
      await ctx.api("/api/luckygemini/groups/delete", {
        method: "POST",
        body: { groupId }
      });
      ctx.toast(`已删除重复工作区 ${groupId}`, "success");
      setConfirmKey(null);
      setGroupId(GLOBAL_SCOPE_ID);
      await Promise.all([loadGroups(), loadGroupData(GLOBAL_SCOPE_ID)]);
      reloadStatus?.();
    } catch (error) {
      ctx.toast(getErrorMessage(error), "error");
    } finally {
      setIsBusy(false);
    }
  };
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
    handleDeleteWorkspace
  };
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
  onDeleteWorkspace
}) {
  const [newSummary, setNewSummary] = useState5("");
  const [newType, setNewType] = useState5("fact");
  const [newImportance, setNewImportance] = useState5(MEMORY_DEFAULT_IMPORTANCE);
  const [newIsPinned, setNewIsPinned] = useState5(false);
  const groupOptions = useMemo2(() => {
    if (groupDetails.length === 0) return [{ value: "", label: "暂无已记录群聊" }];
    return groupDetails.map((group) => {
      const rawId = String(group.groupId ?? "");
      const openIdHint = HEX_SCOPE_REGEX.test(rawId) ? " [QQ官方OpenID]" : "";
      const baseName = group.groupName ? `${group.groupName} (${rawId})` : rawId;
      return {
        value: rawId,
        label: `${baseName}${openIdHint} · ${group.memories}记 / ${group.profiles}画像`
      };
    });
  }, [groupDetails]);
  const mergeTargetOptions = useMemo2(() => {
    const others = groupDetails.filter(
      (group) => group.groupId && group.groupId !== GLOBAL_SCOPE_ID && group.groupId !== groupId
    );
    return [
      { value: "", label: "选择要归并到的主工作区…" },
      ...others.map((group) => ({
        value: group.groupId,
        label: group.groupName ? `${group.groupName} (${group.groupId})` : group.groupId
      }))
    ];
  }, [groupDetails, groupId]);
  const addManualMemory = async () => {
    if (!groupId || !newSummary.trim()) return;
    const defaultImportance = newIsPinned ? MEMORY_PINNED_DEFAULT_IMPORTANCE : MEMORY_DEFAULT_IMPORTANCE;
    const isSucceeded = await submitGroupAction(
      "/api/luckygemini/memories/add",
      {
        summary: newSummary.trim(),
        type: newType,
        isPinned: newIsPinned,
        importance: Number(newImportance) || defaultImportance
      },
      "已写入长期记忆"
    );
    if (isSucceeded) setNewSummary("");
  };
  return h6(
    "section",
    { className: "rounded-xl border border-theme-divider", style: CARD_SECTION_STYLE },
    h6(
      "div",
      { style: ROW_BETWEEN_STYLE },
      h6(
        "div",
        { style: { ...ROW_STYLE, flex: "1 1 260px" } },
        h6(SelectInput3, { value: groupId, options: groupOptions, onChange: setGroupId }),
        h6(
          "button",
          { type: "button", className: "btn-glass text-xs", onClick: onRefresh },
          h6(Icon4, { name: "refresh-cw", size: 13 }),
          "刷新"
        )
      ),
      h6(
        "div",
        { style: ROW_STYLE },
        h6(
          "button",
          {
            type: "button",
            className: "btn-glass text-xs",
            disabled: isBusy || !groupId,
            onClick: () => submitGroupAction("/api/luckygemini/memories/consolidate", {}, "记忆提炼已完成")
          },
          h6(Icon4, { name: "sparkles", size: 13 }),
          "立即提炼"
        ),
        h6(
          "button",
          {
            type: "button",
            className: "btn-glass text-xs",
            disabled: isBusy || !groupId,
            onClick: () => submitGroupAction("/api/luckygemini/memories/sweep", {}, "遗忘曲线维护已完成")
          },
          h6(Icon4, { name: "wind", size: 13 }),
          "执行遗忘维护"
        ),
        groupId && groupId !== GLOBAL_SCOPE_ID && mergeTargetOptions.length > 1 && h6(
          "button",
          {
            type: "button",
            className: "btn-glass text-xs",
            disabled: isBusy,
            onClick: () => setIsMergeBoxOpen((wasOpen) => !wasOpen)
          },
          h6(Icon4, { name: "git-merge", size: 13 }),
          "归并去重"
        ),
        groupId && groupId !== GLOBAL_SCOPE_ID && h6(ConfirmActionButton, {
          actionKey: "ws:delete",
          confirmKey,
          setConfirmKey,
          label: "删除工作区",
          isBusy,
          onConfirm: onDeleteWorkspace
        }),
        stats && stats.workingMessages > 0 && h6(ConfirmActionButton, {
          actionKey: "working:clear",
          confirmKey,
          setConfirmKey,
          label: "清空短期缓冲",
          confirmLabel: "确认清空缓冲",
          icon: "trash-2",
          isBusy,
          isDanger: false,
          onConfirm: () => submitGroupAction("/api/luckygemini/memories/working/clear", {}, "已清空短期工作缓冲")
        })
      )
    ),
    isMergeBoxOpen && groupId && groupId !== GLOBAL_SCOPE_ID && h6(
      "div",
      {
        className: "rounded-xl bg-theme-item border border-theme-divider",
        style: { padding: 12, display: "grid", gap: 8 }
      },
      h6(
        "div",
        { className: "text-xs text-theme-secondary" },
        `将重复工作区「${groupId}」的记忆与画像合并至主工作区，并自动绑定跨平台别名（防止 NTQQ 与 QQ 官方机器人再次拆成两份）：`
      ),
      h6(
        "div",
        { style: ROW_STYLE },
        h6(
          "div",
          { style: { flex: "1 1 240px" } },
          h6(SelectInput3, {
            value: mergeTarget,
            options: mergeTargetOptions,
            onChange: setMergeTarget
          })
        ),
        h6(
          "button",
          {
            type: "button",
            className: "btn-primary text-xs",
            disabled: isBusy || !mergeTarget,
            onClick: onMergeWorkspace
          },
          "确认合并并绑定别名"
        ),
        h6(
          "button",
          {
            type: "button",
            className: "btn-glass text-xs",
            disabled: isBusy,
            onClick: () => setIsMergeBoxOpen(false)
          },
          "取消"
        )
      )
    ),
    stats && h6(
      "div",
      { style: { display: "flex", flexWrap: "wrap", gap: 8 } },
      h6(PillBadge, { label: `短期缓冲 ${stats.workingMessages}`, tone: "neutral" }),
      h6(PillBadge, { label: `清晰 ${stats.vivid}`, tone: "green" }),
      h6(PillBadge, { label: `模糊 ${stats.hazy}`, tone: "amber" }),
      h6(PillBadge, { label: `沉睡 ${stats.dormant}`, tone: "purple" }),
      h6(PillBadge, { label: `📌 固定 ${stats.pinned}`, tone: "blue" }),
      h6(PillBadge, { label: `已遗忘归档 ${stats.archived}`, tone: "neutral" }),
      h6(PillBadge, { label: `角色画像 ${stats.profiles}`, tone: "blue" }),
      h6(PillBadge, { label: `群内氛围 ${stats.cultureNotes}`, tone: "purple" })
    ),
    groupId === GLOBAL_SCOPE_ID && globalAudit && globalAudit.privacyRiskCount + globalAudit.scopeRiskCount + globalAudit.profileIssueCount > 0 && h6(
      "div",
      {
        className: "rounded-xl bg-theme-item border border-theme-divider",
        style: { padding: 12, display: "grid", gap: 8 }
      },
      h6(
        "div",
        { style: ROW_BETWEEN_STYLE },
        h6(
          "div",
          { style: { display: "flex", flexWrap: "wrap", alignItems: "center", gap: 6 } },
          h6("span", { className: "text-xs font-semibold text-theme" }, "全局记忆隐私与隔离体检"),
          globalAudit.privacyRiskCount > 0 && h6(PillBadge, { label: `高危隐私/私聊来源 ${globalAudit.privacyRiskCount}`, tone: "red" }),
          globalAudit.scopeRiskCount > 0 && h6(PillBadge, { label: `单群不当晋升 ${globalAudit.scopeRiskCount}`, tone: "amber" }),
          globalAudit.profileIssueCount > 0 && h6(PillBadge, { label: `画像待清洗 ${globalAudit.profileIssueCount}`, tone: "purple" })
        ),
        h6(
          "div",
          { style: ROW_STYLE },
          h6(ConfirmActionButton, {
            actionKey: "global:prune:privacy",
            confirmKey,
            setConfirmKey,
            label: "清理隐私与清洗画像",
            confirmLabel: "确认清理高危项",
            icon: "shield-alert",
            isBusy,
            isDanger: false,
            onConfirm: () => submitGroupAction(
              "/api/luckygemini/memories/global/prune",
              { includeScopeRisks: false, sanitizeProfiles: true },
              "已归档高危隐私全局记忆并清洗画像"
            )
          }),
          h6(ConfirmActionButton, {
            actionKey: "global:prune:all",
            confirmKey,
            setConfirmKey,
            label: "清理隐私+单群不当项",
            confirmLabel: "确认全部清理",
            icon: "trash-2",
            isBusy,
            onConfirm: () => submitGroupAction(
              "/api/luckygemini/memories/global/prune",
              { includeScopeRisks: true, sanitizeProfiles: true },
              "已归档全部隐私与单群不当全局记忆并清洗画像"
            )
          })
        )
      ),
      h6(
        "div",
        { className: "text-xs text-theme-muted" },
        "清理会将风险条目移至全局归档区（不会影响原群工作区，📌 永久固定项默认保留），并自动移除全局画像中的单群名片与敏感记录。"
      )
    ),
    groupId && h6(
      "div",
      { style: { display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" } },
      h6("input", {
        type: "text",
        value: newSummary,
        onChange: (event) => setNewSummary(event.target.value),
        onKeyDown: (event) => event.key === "Enter" && addManualMemory(),
        placeholder: "手动写入一条长期记忆…",
        style: { ...INPUT_STYLE, flex: "1 1 220px" }
      }),
      h6(
        "div",
        { style: { width: 140 } },
        h6(SelectInput3, { value: newType, options: MEMORY_TYPE_OPTIONS, onChange: setNewType })
      ),
      h6(
        "label",
        {
          className: "text-xs text-theme-secondary",
          style: { display: "inline-flex", alignItems: "center", gap: 4 }
        },
        "重要度",
        h6("input", {
          type: "number",
          min: MEMORY_IMPORTANCE_MIN,
          max: MEMORY_IMPORTANCE_MAX,
          value: newImportance,
          onChange: (event) => setNewImportance(event.target.value),
          style: { ...INPUT_STYLE, width: 58, padding: "6px 8px" }
        })
      ),
      h6(
        "label",
        {
          className: "text-xs text-theme-secondary",
          style: { display: "inline-flex", alignItems: "center", gap: 4, cursor: "pointer" }
        },
        h6("input", {
          type: "checkbox",
          checked: newIsPinned,
          onChange: (event) => setNewIsPinned(event.target.checked)
        }),
        "永久固定"
      ),
      h6(
        "button",
        {
          type: "button",
          className: "btn-primary text-xs",
          disabled: isBusy || !newSummary.trim(),
          onClick: addManualMemory
        },
        "写入记忆"
      )
    )
  );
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
  submitGroupAction
}) {
  const [editingMemoryId, setEditingMemoryId] = useState5(null);
  const [memoryDraft, setMemoryDraft] = useState5(null);
  useEffect4(() => {
    setEditingMemoryId(null);
    setMemoryDraft(null);
  }, [groupId]);
  const filteredMemories = useMemo2(() => {
    const query = filter.trim().toLowerCase();
    return memories.filter((memory) => {
      if (clarityFilter === "pinned" && !memory.isPinned) return false;
      if (clarityFilter !== "all" && clarityFilter !== "pinned" && memory.clarity !== clarityFilter) {
        return false;
      }
      if (!query) return true;
      return memory.summary.toLowerCase().includes(query) || (memory.gist ?? "").toLowerCase().includes(query) || (memory.type ?? "").toLowerCase().includes(query) || (memory.id ?? "").toLowerCase().includes(query) || (memory.entities ?? []).some((entity) => entity.toLowerCase().includes(query)) || (memory.participants ?? []).some((uid) => uid.toLowerCase().includes(query)) || (memory.participantNames ?? []).some((name) => name.toLowerCase().includes(query));
    });
  }, [memories, filter, clarityFilter]);
  const startEditMemory = (memory) => {
    setConfirmKey(null);
    setEditingMemoryId(memory.id);
    setMemoryDraft({
      summary: memory.summary ?? "",
      gist: memory.gist ?? "",
      type: memory.type ?? "fact",
      importance: String(memory.importance ?? MEMORY_EDIT_DEFAULT_IMPORTANCE),
      stabilityHours: String(memory.stabilityHours ?? MEMORY_DEFAULT_STABILITY_HOURS),
      entities: (memory.entities ?? []).join(", "),
      participants: (memory.participants ?? []).join(", "),
      participantNames: (memory.participantNames ?? []).join(", "),
      isPinned: Boolean(memory.isPinned),
      refreshRecall: false
    });
  };
  const saveEditMemory = async () => {
    if (!editingMemoryId || !memoryDraft || !memoryDraft.summary.trim()) return;
    await submitGroupAction(
      "/api/luckygemini/memories/update",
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
        refreshRecall: Boolean(memoryDraft.refreshRecall)
      },
      "记忆已更新",
      () => {
        setEditingMemoryId(null);
        setMemoryDraft(null);
      }
    );
  };
  return h6(
    "div",
    { style: { display: "grid", gap: 10 } },
    h6(
      "div",
      { style: { display: "flex", flexWrap: "wrap", gap: 6 } },
      ...CLARITY_FILTER_OPTIONS.map(
        (option) => h6(
          "button",
          {
            key: option.id,
            type: "button",
            className: clarityFilter === option.id ? "btn-primary text-xs" : "btn-glass text-xs",
            style: { padding: "4px 10px", borderRadius: 999 },
            onClick: () => setClarityFilter(option.id)
          },
          option.label
        )
      )
    ),
    filteredMemories.length === 0 ? h6(
      "div",
      { className: "rounded-xl bg-theme-item text-theme-muted text-sm", style: { padding: 24, textAlign: "center" } },
      "当前没有符合条件的活跃记忆。"
    ) : h6(
      "div",
      { style: { display: "grid", gap: 10 } },
      ...filteredMemories.map((memory) => {
        if (editingMemoryId === memory.id && memoryDraft) {
          return h6(MemoryEditorForm, {
            key: memory.id,
            draft: memoryDraft,
            setDraft: setMemoryDraft,
            isBusy,
            onSave: saveEditMemory,
            onCancel: () => {
              setEditingMemoryId(null);
              setMemoryDraft(null);
            }
          });
        }
        const percent = Math.round((memory.retrievability ?? 0) * 100);
        const barColor = memory.clarity === "vivid" ? COLORS.green : memory.clarity === "hazy" ? COLORS.amber : COLORS.purple;
        return h6(
          "div",
          {
            key: memory.id,
            className: "rounded-xl border border-theme-divider",
            style: { padding: 14, display: "grid", gap: 8 }
          },
          h6(
            "div",
            { style: ROW_BETWEEN_STYLE },
            h6(
              "div",
              { style: ROW_STYLE },
              memory.isPinned && h6(PillBadge, { label: "📌 固定", tone: "blue" }),
              memory.scope === "global" && h6(PillBadge, { label: "🌐 全局", tone: "purple" }),
              memory.promotedToGlobalId && memory.scope !== "global" && h6(PillBadge, { label: "已升至全局", tone: "purple" }),
              memory.privacyRisk?.severity === "block_privacy" && h6(PillBadge, { label: "🔒 隐私风险", tone: "red" }),
              memory.privacyRisk?.severity === "block_scope" && memory.scope === "global" && h6(PillBadge, { label: "🏷️ 单群语境", tone: "amber" }),
              h6(PillBadge, {
                label: `${getClarityLabel(memory.clarity)} ${percent}%`,
                tone: getClarityTone(memory.clarity)
              }),
              h6(PillBadge, {
                label: MEMORY_TYPE_LABEL[memory.type] ?? memory.type,
                tone: "neutral"
              }),
              h6(
                "span",
                { className: "text-xs text-theme-muted" },
                `稳定度 ${memory.stabilityHours}h · 召回 ${memory.recallCount} 次 · 重要度 ${memory.importance}/${MEMORY_IMPORTANCE_MAX}${memory.createdAt ? ` · ${formatShortTime(memory.createdAt)}` : ""}`
              )
            ),
            h6(
              "div",
              { style: ROW_STYLE },
              groupId !== GLOBAL_SCOPE_ID && !memory.promotedToGlobalId && (memory.privacyRisk?.severity === "block_privacy" ? h6(ConfirmActionButton, {
                actionKey: `promote:${memory.id}`,
                confirmKey,
                setConfirmKey,
                label: "含隐私·慎升全局",
                confirmLabel: "确认强制升至全局",
                icon: "shield-alert",
                isBusy,
                onConfirm: () => submitGroupAction(
                  "/api/luckygemini/memories/promote",
                  { memoryId: memory.id, force: true },
                  "已强制上升至全局记忆工作区"
                )
              }) : h6(
                "button",
                {
                  type: "button",
                  className: "btn-glass text-xs",
                  disabled: isBusy,
                  onClick: () => submitGroupAction(
                    "/api/luckygemini/memories/promote",
                    { memoryId: memory.id },
                    "已上升至全局记忆工作区"
                  )
                },
                "升至全局"
              )),
              h6(
                "button",
                {
                  type: "button",
                  className: "btn-glass text-xs",
                  disabled: isBusy,
                  onClick: () => startEditMemory(memory)
                },
                "编辑"
              ),
              h6(
                "button",
                {
                  type: "button",
                  className: "btn-glass text-xs",
                  disabled: isBusy,
                  onClick: () => submitGroupAction(
                    "/api/luckygemini/memories/pin",
                    { memoryId: memory.id, isPinned: !memory.isPinned },
                    memory.isPinned ? "已取消固定" : "已永久固定"
                  )
                },
                memory.isPinned ? "取消固定" : "固定"
              ),
              h6(
                "button",
                {
                  type: "button",
                  className: "btn-glass text-xs",
                  disabled: isBusy,
                  onClick: () => submitGroupAction(
                    "/api/luckygemini/memories/forget",
                    { memoryId: memory.id },
                    "已手动遗忘并归档"
                  )
                },
                "遗忘归档"
              ),
              h6(ConfirmActionButton, {
                actionKey: `mem:${memory.id}`,
                confirmKey,
                setConfirmKey,
                label: "删除",
                isBusy,
                onConfirm: () => submitGroupAction(
                  "/api/luckygemini/memories/delete",
                  { memoryId: memory.id },
                  "已彻底删除该条记忆"
                )
              })
            )
          ),
          h6("div", { className: "text-sm text-theme", style: { lineHeight: 1.55 } }, memory.summary),
          memory.gist && h6("div", { className: "text-xs text-theme-muted" }, `模糊印象：${memory.gist}`),
          memory.privacyRisk && (memory.scope === "global" || memory.privacyRisk.severity === "block_privacy") && h6(
            "div",
            {
              className: "text-xs",
              style: {
                color: memory.privacyRisk.severity === "block_privacy" ? COLORS.red : COLORS.amber
              }
            },
            `跨群风险提示：${(memory.privacyRisk.labels ?? memory.privacyRisk.reasons ?? []).join("、")}`
          ),
          ((memory.entities?.length ?? 0) > 0 || (memory.participants?.length ?? 0) > 0 || (memory.participantNames?.length ?? 0) > 0) && h6(
            "div",
            { style: { display: "flex", flexWrap: "wrap", gap: 6 } },
            ...(memory.participants ?? []).map(
              (uid) => h6(PillBadge, { key: `qq:${uid}`, label: `QQ:${uid}`, tone: "blue" })
            ),
            ...(memory.participantNames ?? []).map(
              (name) => h6(PillBadge, { key: `p:${name}`, label: `@${name}`, tone: "neutral" })
            ),
            ...(memory.entities ?? []).map(
              (entity) => h6(PillBadge, { key: `e:${entity}`, label: `#${entity}`, tone: "neutral" })
            )
          ),
          h6(
            "div",
            { style: { height: 5, borderRadius: 999, background: COLORS.trackBg, overflow: "hidden" } },
            h6("div", {
              style: {
                width: `${percent}%`,
                height: "100%",
                background: barColor,
                transition: "width 0.3s ease"
              }
            })
          )
        );
      })
    )
  );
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
  submitGroupAction
}) {
  const filteredProfiles = useMemo2(() => {
    const query = profileFilter.trim().toLowerCase();
    if (!query) return profiles;
    return profiles.filter(
      (profile) => (profile.userId ?? "").toLowerCase().includes(query) || (profile.userNick ?? "").toLowerCase().includes(query) || (profile.groupNick ?? "").toLowerCase().includes(query) || (profile.displayName ?? "").toLowerCase().includes(query) || (profile.aliases ?? []).some((alias) => alias.toLowerCase().includes(query)) || (profile.traits ?? []).some((trait) => trait.toLowerCase().includes(query)) || (profile.interests ?? []).some((interest) => interest.toLowerCase().includes(query)) || (profile.notableFacts ?? []).some((fact) => fact.toLowerCase().includes(query))
    );
  }, [profiles, profileFilter]);
  const startEditProfile = (profile) => {
    setConfirmKey(null);
    setEditingProfileId(profile.userId);
    setProfileDraft({
      userId: profile.userId ?? "",
      userNick: profile.userNick ?? "",
      groupNick: profile.groupNick ?? "",
      displayName: profile.displayName ?? "",
      aliases: (profile.aliases ?? []).join(", "),
      traits: (profile.traits ?? []).join(", "),
      interests: (profile.interests ?? []).join(", "),
      notableFacts: (profile.notableFacts ?? []).join("\n"),
      familiarity: Number(profile.familiarity ?? PROFILE_EDIT_DEFAULT_FAMILIARITY),
      affinity: resolveUiProfileAffinity(profile),
      warmth: Number(profile.warmth ?? PROFILE_DEFAULT_WARMTH),
      relationshipNote: profile.relationshipNote ?? "",
      interactionCount: String(profile.interactionCount ?? 0)
    });
  };
  const saveProfile = async () => {
    if (!profileDraft || !profileDraft.userId.trim()) return;
    const isNew = editingProfileId === NEW_PROFILE_SENTINEL;
    await submitGroupAction(
      "/api/luckygemini/profiles/save",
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
        relationshipNote: (profileDraft.relationshipNote ?? "").trim(),
        interactionCount: Number(profileDraft.interactionCount)
      },
      isNew ? "角色画像已创建" : "角色画像已更新",
      () => {
        setEditingProfileId(null);
        setProfileDraft(null);
      }
    );
  };
  return h6(
    "div",
    { style: { display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(290px, 1fr))", gap: 12 } },
    editingProfileId === NEW_PROFILE_SENTINEL && profileDraft && h6(ProfileEditorCard, {
      key: NEW_PROFILE_SENTINEL,
      isNew: true,
      draft: profileDraft,
      setDraft: setProfileDraft,
      isBusy,
      onSave: saveProfile,
      onCancel: () => {
        setEditingProfileId(null);
        setProfileDraft(null);
      }
    }),
    filteredProfiles.length === 0 && editingProfileId !== NEW_PROFILE_SENTINEL ? h6(
      "div",
      {
        className: "rounded-xl bg-theme-item text-theme-muted text-sm",
        style: { padding: 24, textAlign: "center", gridColumn: "1 / -1" }
      },
      profiles.length === 0 ? "当前群暂无角色画像，群聊互动后会自动建立，也可以点击右上角「新增画像」手动创建。" : "没有匹配筛选条件的角色画像。"
    ) : null,
    ...filteredProfiles.map((profile) => {
      if (editingProfileId === profile.userId && profileDraft) {
        return h6(ProfileEditorCard, {
          key: profile.userId,
          isNew: false,
          draft: profileDraft,
          setDraft: setProfileDraft,
          isBusy,
          onSave: saveProfile,
          onCancel: () => {
            setEditingProfileId(null);
            setProfileDraft(null);
          }
        });
      }
      const affinityScore = resolveUiProfileAffinity(profile);
      const affinityBadge = formatAffinityBadge(affinityScore);
      const effectiveFam = Math.round(
        Number(profile.effectiveFamiliarity ?? profile.familiarity ?? 0)
      );
      const recentEvents = Array.isArray(profile.recentAffinityEvents) ? profile.recentAffinityEvents.slice(-3).reverse() : [];
      const profileLabel = profile.displayName || profile.groupNick || profile.userNick || profile.userId;
      return h6(
        "div",
        {
          key: profile.userId,
          className: "rounded-xl border border-theme-divider",
          style: { padding: 14, display: "grid", gap: 8, alignContent: "start" }
        },
        h6(
          "div",
          { style: ROW_BETWEEN_STYLE },
          h6(
            "div",
            { style: { display: "flex", alignItems: "baseline", gap: 6, flexWrap: "wrap", minWidth: 0 } },
            h6("span", { className: "font-semibold text-sm text-theme" }, `QQ:${profile.userId}`),
            profile.displayName && profile.displayName !== profile.userId && h6("span", { className: "text-xs text-theme-secondary" }, profile.displayName),
            profile.aliases?.length > 0 && h6("span", { className: "text-xs text-theme-muted" }, `(曾用名: ${profile.aliases.join(" / ")})`)
          ),
          h6(
            "div",
            { style: ROW_STYLE },
            h6(PillBadge, { label: affinityBadge.label, tone: affinityBadge.tone }),
            h6(PillBadge, {
              label: `熟悉 ${effectiveFam}/${PROFILE_FAMILIARITY_MAX}`,
              tone: "blue"
            })
          )
        ),
        h6(
          "div",
          { className: "text-xs text-theme-muted" },
          `${profile.relationshipStage ? `关系: ${profile.relationshipStage} · ` : ""}用户昵称: ${profile.userNick || "（空）"} · 群昵称: ${profile.groupNick || "（空）"} · 互动 ${profile.interactionCount} 次${profile.updatedAt ? ` · 更新于 ${formatShortTime(profile.updatedAt)}` : ""}`
        ),
        profile.relationshipNote && h6("div", { className: "text-xs text-theme-secondary", style: { lineHeight: 1.5 } }, `关系备注：${profile.relationshipNote}`),
        profile.traits?.length > 0 && h6("div", { className: "text-xs text-theme-secondary", style: { lineHeight: 1.5 } }, `性格：${profile.traits.join("、")}`),
        profile.interests?.length > 0 && h6("div", { className: "text-xs text-theme-secondary", style: { lineHeight: 1.5 } }, `兴趣：${profile.interests.join("、")}`),
        profile.notableFacts?.length > 0 && h6(
          "div",
          { className: "text-xs text-theme-muted", style: { display: "grid", gap: 3, lineHeight: 1.5 } },
          h6("span", null, "关键记录："),
          ...profile.notableFacts.map(
            (fact, index) => h6("div", { key: `${profile.userId}-f-${index}` }, `• ${fact}`)
          )
        ),
        recentEvents.length > 0 && h6(
          "div",
          { className: "text-xs text-theme-muted", style: { display: "grid", gap: 2, lineHeight: 1.45 } },
          h6("span", null, "近期好感变动："),
          ...recentEvents.map(
            (ev, index) => h6(
              "div",
              { key: `${profile.userId}-aff-${index}` },
              `• ${ev.delta > 0 ? `+${ev.delta}` : ev.delta} -> ${ev.resultingAffinity}${ev.reason ? ` (${ev.reason})` : ""}`
            )
          )
        ),
        !profile.traits?.length && !profile.interests?.length && !profile.notableFacts?.length && h6("div", { className: "text-xs text-theme-muted" }, "暂无性格/兴趣/事实印象，点击下方「编辑画像」补充。"),
        h6(
          "div",
          {
            style: {
              ...ROW_STYLE,
              justifyContent: "flex-end",
              paddingTop: 6,
              borderTop: `1px solid ${COLORS.borderSubtle}`
            }
          },
          h6(
            "button",
            {
              type: "button",
              className: "btn-glass text-xs",
              disabled: isBusy,
              onClick: () => startEditProfile(profile)
            },
            "编辑画像"
          ),
          h6(ConfirmActionButton, {
            actionKey: `prof:${profile.userId}`,
            confirmKey,
            setConfirmKey,
            label: "删除画像",
            isBusy,
            onConfirm: () => submitGroupAction(
              "/api/luckygemini/profiles/delete",
              { userId: profile.userId },
              `已删除「${profileLabel}」的角色画像`
            )
          })
        )
      );
    })
  );
}
function CultureAndArchiveSubTab({
  groupId,
  cultureList,
  archivedList,
  isBusy,
  confirmKey,
  setConfirmKey,
  submitGroupAction
}) {
  const [newCultureNote, setNewCultureNote] = useState5("");
  const [editingCultureIndex, setEditingCultureIndex] = useState5(-1);
  const [editingCultureText, setEditingCultureText] = useState5("");
  useEffect4(() => {
    setEditingCultureIndex(-1);
    setEditingCultureText("");
  }, [groupId]);
  const saveCultureList = async (items, okMessage) => {
    await submitGroupAction("/api/luckygemini/culture/update", { items }, okMessage, () => {
      setEditingCultureIndex(-1);
      setEditingCultureText("");
    });
  };
  const addCultureNote = async () => {
    const trimmed = newCultureNote.trim();
    if (!trimmed) return;
    const isSucceeded = await submitGroupAction(
      "/api/luckygemini/culture/update",
      { items: [...cultureList, trimmed] },
      "已添加群内氛围记录"
    );
    if (isSucceeded) setNewCultureNote("");
  };
  const commitCultureEdit = (index) => {
    const trimmed = editingCultureText.trim();
    if (!trimmed) return;
    const nextList = [...cultureList];
    nextList[index] = trimmed;
    void saveCultureList(nextList, "已更新群内氛围记录");
  };
  return h6(
    "div",
    { style: STACK_STYLE },
    h6(
      "section",
      { className: "rounded-xl border border-theme-divider", style: { padding: 14, display: "grid", gap: 10 } },
      h6(
        "div",
        { style: ROW_BETWEEN_STYLE },
        h6(
          "div",
          null,
          h6("h4", { className: "font-semibold text-sm text-theme", style: { margin: 0 } }, `群内氛围与梗 (${cultureList.length})`),
          h6(
            "p",
            { className: "text-xs text-theme-muted", style: { margin: "4px 0 0" } },
            "这些氛围与常用梗会随动态记忆一起注入对话上下文。"
          )
        )
      ),
      h6(
        "div",
        { style: { display: "flex", gap: 8 } },
        h6("input", {
          type: "text",
          value: newCultureNote,
          onChange: (event) => setNewCultureNote(event.target.value),
          onKeyDown: (event) => event.key === "Enter" && addCultureNote(),
          placeholder: "添加一条群内文化 / 常用梗…",
          style: INPUT_STYLE
        }),
        h6(
          "button",
          {
            type: "button",
            className: "btn-primary text-xs",
            disabled: isBusy || !newCultureNote.trim(),
            onClick: addCultureNote,
            style: { flexShrink: 0 }
          },
          "添加"
        )
      ),
      cultureList.length === 0 ? h6("div", { className: "text-xs text-theme-muted", style: { padding: "8px 0" } }, "暂无记录的群内文化与梗。") : h6(
        "div",
        { style: { display: "grid", gap: 6 } },
        ...cultureList.map(
          (note, index) => editingCultureIndex === index ? h6(
            "div",
            { key: `c-edit-${index}`, style: { display: "flex", gap: 6, alignItems: "center" } },
            h6("input", {
              type: "text",
              value: editingCultureText,
              onChange: (event) => setEditingCultureText(event.target.value),
              onKeyDown: (event) => event.key === "Enter" && commitCultureEdit(index),
              style: INPUT_STYLE
            }),
            h6(
              "button",
              {
                type: "button",
                className: "btn-primary text-xs",
                disabled: isBusy || !editingCultureText.trim(),
                onClick: () => commitCultureEdit(index)
              },
              "保存"
            ),
            h6(
              "button",
              {
                type: "button",
                className: "btn-glass text-xs",
                onClick: () => {
                  setEditingCultureIndex(-1);
                  setEditingCultureText("");
                }
              },
              "取消"
            )
          ) : h6(
            "div",
            {
              key: `c-${index}`,
              className: "rounded-lg bg-theme-item border border-theme-divider",
              style: { padding: "8px 12px", ...ROW_BETWEEN_STYLE }
            },
            h6("span", { className: "text-xs text-theme", style: { flex: 1, lineHeight: 1.5 } }, note),
            h6(
              "div",
              { style: ROW_STYLE },
              h6(
                "button",
                {
                  type: "button",
                  className: "btn-glass text-xs",
                  disabled: isBusy,
                  onClick: () => {
                    setEditingCultureIndex(index);
                    setEditingCultureText(note);
                  }
                },
                "编辑"
              ),
              h6(
                "button",
                {
                  type: "button",
                  className: "btn-glass text-xs text-red-500",
                  disabled: isBusy,
                  onClick: () => {
                    const nextList = cultureList.filter((_, itemIndex) => itemIndex !== index);
                    void saveCultureList(nextList, "已删除群内氛围记录");
                  }
                },
                "删除"
              )
            )
          )
        )
      )
    ),
    h6(
      "section",
      { className: "rounded-xl border border-theme-divider", style: { padding: 14, display: "grid", gap: 10 } },
      h6(
        "div",
        { style: ROW_BETWEEN_STYLE },
        h6(
          "div",
          null,
          h6("h4", { className: "font-semibold text-sm text-theme", style: { margin: 0 } }, `已遗忘归档 (${archivedList.length})`),
          h6(
            "p",
            { className: "text-xs text-theme-muted", style: { margin: "4px 0 0" } },
            "自然衰减遗忘或手动归档的旧记忆可在此恢复为活跃记忆或彻底清除。"
          )
        ),
        archivedList.length > 0 && h6(ConfirmActionButton, {
          actionKey: "arch:all",
          confirmKey,
          setConfirmKey,
          label: "清空归档",
          isBusy,
          onConfirm: () => submitGroupAction(
            "/api/luckygemini/memories/archive/delete",
            { clearAll: true },
            "已清空全部归档记忆"
          )
        })
      ),
      archivedList.length === 0 ? h6("div", { className: "text-xs text-theme-muted", style: { padding: "8px 0" } }, "归档区为空。") : h6(
        "div",
        { style: { display: "grid", gap: 8 } },
        ...archivedList.map(
          (archived) => h6(
            "div",
            {
              key: `${archived.id}-${archived.forgottenAt}`,
              className: "rounded-lg bg-theme-item border border-theme-divider",
              style: { padding: 10, display: "grid", gap: 6 }
            },
            h6(
              "div",
              { style: ROW_BETWEEN_STYLE },
              h6(
                "div",
                { style: ROW_STYLE },
                h6(PillBadge, {
                  label: MEMORY_TYPE_LABEL[archived.type] ?? archived.type,
                  tone: "neutral"
                }),
                h6(
                  "span",
                  { className: "text-xs text-theme-muted" },
                  `归档于 ${formatShortTime(archived.forgottenAt)} · 曾召回 ${archived.recallCount} 次`
                )
              ),
              h6(
                "div",
                { style: ROW_STYLE },
                h6(
                  "button",
                  {
                    type: "button",
                    className: "btn-glass text-xs",
                    disabled: isBusy,
                    onClick: () => submitGroupAction(
                      "/api/luckygemini/memories/archive/restore",
                      { memoryId: archived.id },
                      "已恢复为活跃记忆"
                    )
                  },
                  "恢复记忆"
                ),
                h6(ConfirmActionButton, {
                  actionKey: `arch:${archived.id}`,
                  confirmKey,
                  setConfirmKey,
                  label: "彻底删除",
                  isBusy,
                  onConfirm: () => submitGroupAction(
                    "/api/luckygemini/memories/archive/delete",
                    { memoryId: archived.id },
                    "已彻底删除归档记忆"
                  )
                })
              )
            ),
            h6("div", { className: "text-xs text-theme-secondary", style: { lineHeight: 1.5 } }, archived.summary)
          )
        )
      )
    )
  );
}
function MemoryTab({ draft, patchDraft, schema, errors, reloadStatus }) {
  const ctx = usePluginContext4();
  const workspace = useMemoryWorkspace(ctx, reloadStatus);
  const [subTab, setSubTab] = useState5("memories");
  const [filter, setFilter] = useState5("");
  const [clarityFilter, setClarityFilter] = useState5("all");
  const [profileFilter, setProfileFilter] = useState5("");
  const [editingProfileId, setEditingProfileId] = useState5(null);
  const [profileDraft, setProfileDraft] = useState5(null);
  useEffect4(() => {
    setEditingProfileId(null);
    setProfileDraft(null);
  }, [workspace.groupId]);
  const startCreateProfile = () => {
    workspace.setConfirmKey(null);
    setSubTab("profiles");
    setEditingProfileId(NEW_PROFILE_SENTINEL);
    setProfileDraft({
      userId: "",
      userNick: "",
      groupNick: "",
      displayName: "",
      aliases: "",
      traits: "",
      interests: "",
      notableFacts: "",
      familiarity: PROFILE_NEW_DEFAULT_FAMILIARITY,
      affinity: PROFILE_DEFAULT_AFFINITY,
      warmth: PROFILE_DEFAULT_WARMTH,
      relationshipNote: "",
      interactionCount: "0"
    });
  };
  const memories = workspace.groupMemoryData?.memories ?? [];
  const profiles = workspace.groupMemoryData?.profiles ?? [];
  const archivedList = workspace.groupMemoryData?.archivedMemories ?? [];
  const cultureList = workspace.groupMemoryData?.groupCulture ?? [];
  return h6(
    "div",
    { style: STACK_STYLE },
    h6(WorkspaceHeaderBar, {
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
      onRefresh: () => workspace.loadGroups().then(() => workspace.groupId && workspace.loadGroupData(workspace.groupId)),
      submitGroupAction: workspace.submitGroupAction,
      onMergeWorkspace: workspace.handleMergeWorkspace,
      onDeleteWorkspace: workspace.handleDeleteWorkspace
    }),
    workspace.groupId && h6(
      "div",
      { style: STACK_STYLE },
      h6(
        "div",
        { style: ROW_BETWEEN_STYLE },
        h6(
          "div",
          { style: ROW_STYLE },
          h6(
            "button",
            {
              type: "button",
              className: subTab === "memories" ? "btn-primary text-xs" : "btn-glass text-xs",
              onClick: () => setSubTab("memories")
            },
            `长期记忆 (${memories.length})`
          ),
          h6(
            "button",
            {
              type: "button",
              className: subTab === "profiles" ? "btn-primary text-xs" : "btn-glass text-xs",
              onClick: () => setSubTab("profiles")
            },
            `角色画像 (${profiles.length})`
          ),
          h6(
            "button",
            {
              type: "button",
              className: subTab === "archive" ? "btn-primary text-xs" : "btn-glass text-xs",
              onClick: () => setSubTab("archive")
            },
            `群氛围与归档 (${cultureList.length + archivedList.length})`
          )
        ),
        subTab === "memories" && h6("input", {
          type: "text",
          value: filter,
          onChange: (event) => setFilter(event.target.value),
          placeholder: "筛选记忆内容 / 实体 / 成员…",
          style: { ...INPUT_STYLE, width: 220 }
        }),
        subTab === "profiles" && h6(
          "div",
          { style: ROW_STYLE },
          h6("input", {
            type: "text",
            value: profileFilter,
            onChange: (event) => setProfileFilter(event.target.value),
            placeholder: "筛选昵称 / QQ / 性格 / 兴趣…",
            style: { ...INPUT_STYLE, width: 210 }
          }),
          h6(
            "button",
            {
              type: "button",
              className: "btn-primary text-xs",
              disabled: workspace.isBusy,
              onClick: startCreateProfile
            },
            h6(Icon4, { name: "plus", size: 13 }),
            "新增画像"
          )
        )
      ),
      subTab === "memories" && h6(ActiveMemoriesSubTab, {
        groupId: workspace.groupId,
        memories,
        filter,
        clarityFilter,
        setClarityFilter,
        isBusy: workspace.isBusy,
        confirmKey: workspace.confirmKey,
        setConfirmKey: workspace.setConfirmKey,
        submitGroupAction: workspace.submitGroupAction
      }),
      subTab === "profiles" && h6(MemberProfilesSubTab, {
        profiles,
        profileFilter,
        editingProfileId,
        setEditingProfileId,
        profileDraft,
        setProfileDraft,
        isBusy: workspace.isBusy,
        confirmKey: workspace.confirmKey,
        setConfirmKey: workspace.setConfirmKey,
        submitGroupAction: workspace.submitGroupAction
      }),
      subTab === "archive" && h6(CultureAndArchiveSubTab, {
        groupId: workspace.groupId,
        cultureList,
        archivedList,
        isBusy: workspace.isBusy,
        confirmKey: workspace.confirmKey,
        setConfirmKey: workspace.setConfirmKey,
        submitGroupAction: workspace.submitGroupAction
      })
    ),
    h6(CollapsibleSchemaSection, {
      title: "遗忘曲线阈值、提炼模式与记忆容量参数",
      schema,
      value: draft,
      onChange: (nextConfig) => patchDraft(() => nextConfig),
      errors,
      fields: ["memory"]
    })
  );
}

// webui-src/tabs/migration.js
import { createElement as h7, useCallback as useCallback4, useEffect as useEffect5, useRef as useRef4, useState as useState6 } from "react";
import { Icon as Icon5, usePluginContext as usePluginContext5 } from "@luckylillia/plugin-sdk/webui";
var MAX_BACKUP_UPLOAD_MB = 64;
var MAX_LOCAL_BACKUPS_RETAINED = 8;
var EMPTY_MIGRATION_COUNTS = {
  groupMemories: 0,
  globalMemories: 0,
  totalActiveMemories: 0,
  totalProfiles: 0,
  workspaceOverrides: 0,
  scopeAliases: 0,
  personaFiles: 0,
  lorebookFiles: 0,
  stickers: 0
};
var MIGRATION_SECTION_META = [
  { key: "config", label: "主配置", desc: "人设、风格、水群、心境、记忆参数等" },
  { key: "workspaces", label: "分群覆写与别名", desc: "各群独立配置及跨平台会话归并" },
  { key: "memories", label: "动态记忆库", desc: "全局记忆、分群记忆、群友画像与归档" },
  { key: "affect", label: "心情与兴趣状态", desc: "当前心情、群氛围与记忆回顾独白" },
  { key: "personas", label: "人设预设文件", desc: "personas/ 目录中的自定义 JSON 人设" },
  { key: "lorebooks", label: "世界书文件", desc: "lorebooks/ 目录中的 SillyTavern 世界书" },
  { key: "stickers", label: "表情包库", desc: "表情包索引及所有图片文件" }
];
function toggleSelectionKey(previousKeys, key) {
  return previousKeys.includes(key) ? previousKeys.filter((item) => item !== key) : [...previousKeys, key];
}
function useMigrationController(ctx, reloadStatus, applyImportedConfig) {
  const [summary, setSummary] = useState6(null);
  const [isLoadingSummary, setIsLoadingSummary] = useState6(false);
  const [exportSections, setExportSections] = useState6(
    () => MIGRATION_SECTION_META.map((item) => item.key)
  );
  const [shouldCompressExport, setShouldCompressExport] = useState6(true);
  const [shouldIncludeSecrets, setShouldIncludeSecrets] = useState6(false);
  const [isExporting, setIsExporting] = useState6(false);
  const [isSnapshotting, setIsSnapshotting] = useState6(false);
  const fileInputRef = useRef4(null);
  const [selectedFile, setSelectedFile] = useState6(null);
  const [inspection, setInspection] = useState6(null);
  const [inspectError, setInspectError] = useState6("");
  const [isInspecting, setIsInspecting] = useState6(false);
  const [isDragging, setIsDragging] = useState6(false);
  const [importMode, setImportMode] = useState6("replace");
  const [importSections, setImportSections] = useState6([]);
  const [shouldPreserveLocalPaths, setShouldPreserveLocalPaths] = useState6(true);
  const [isImporting, setIsImporting] = useState6(false);
  const [importResult, setImportResult] = useState6(null);
  const [confirmKey, setConfirmKey] = useState6(null);
  const [restoringFilename, setRestoringFilename] = useState6("");
  const loadSummary = useCallback4(async () => {
    setIsLoadingSummary(true);
    try {
      const response = await ctx.api("/api/luckygemini/migration/summary");
      setSummary(response);
    } catch (error) {
      ctx.toast(`读取迁移摘要失败：${getErrorMessage(error)}`, "error");
    } finally {
      setIsLoadingSummary(false);
    }
  }, [ctx]);
  useEffect5(() => {
    loadSummary();
  }, [loadSummary]);
  const finishImportRefresh = useCallback4(
    async (response, successLabel) => {
      if (response?.appliedConfig && applyImportedConfig) {
        const isConfigSaved = await applyImportedConfig(response.appliedConfig);
        if (!isConfigSaved) {
          ctx.toast("数据文件已导入，但主配置持久化未完成，请手动点击顶部「保存配置」", "warning");
        }
      }
      setImportResult(response);
      reloadStatus();
      await loadSummary();
      ctx.toast(successLabel, "success");
    },
    [applyImportedConfig, ctx, loadSummary, reloadStatus]
  );
  const handleExportDownload = async () => {
    if (exportSections.length === 0) {
      ctx.toast("请至少勾选一项要导出的内容", "warning");
      return;
    }
    setIsExporting(true);
    try {
      const response = await ctx.fetch("/api/luckygemini/migration/export", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          sections: exportSections,
          includeSecrets: shouldIncludeSecrets,
          includeStickers: exportSections.includes("stickers"),
          compress: shouldCompressExport
        })
      });
      if (!response.ok) {
        let message = `HTTP ${response.status}`;
        try {
          const payload = await response.json();
          if (payload?.message) message = payload.message;
        } catch {
        }
        throw new Error(message);
      }
      const blob = await response.blob();
      const headerFilename = response.headers.get("x-luckygemini-filename");
      const fallbackFilename = `luckygemini-backup.${shouldCompressExport ? "lgbackup.json.gz" : "lgbackup.json"}`;
      triggerBlobDownload(blob, headerFilename || fallbackFilename);
      ctx.toast(
        `迁移包已导出下载（${formatFileSize(blob.size)}），可直接复制到其他设备导入`,
        "success"
      );
    } catch (error) {
      ctx.toast(`导出失败：${getErrorMessage(error)}`, "error");
    } finally {
      setIsExporting(false);
    }
  };
  const handleCreateLocalSnapshot = async () => {
    setIsSnapshotting(true);
    try {
      const response = await ctx.api("/api/luckygemini/migration/backups/create", {
        method: "POST",
        body: {
          includeSecrets: false,
          includeStickers: true,
          compress: true
        }
      });
      ctx.toast(`已创建本地快照：${response.filename} (${formatFileSize(response.sizeBytes)})`, "success");
      loadSummary();
    } catch (error) {
      ctx.toast(`创建本地快照失败：${getErrorMessage(error)}`, "error");
    } finally {
      setIsSnapshotting(false);
    }
  };
  const inspectFile = async (file) => {
    if (!file) return;
    setSelectedFile(file);
    setInspection(null);
    setInspectError("");
    setImportResult(null);
    setConfirmKey(null);
    setIsInspecting(true);
    try {
      const form = new FormData();
      form.append("file", file);
      const report = await ctx.api("/api/luckygemini/migration/inspect", {
        method: "POST",
        body: form
      });
      setInspection(report);
      setImportSections(Array.isArray(report.availableSections) ? report.availableSections : []);
    } catch (error) {
      setInspectError(getErrorMessage(error));
    } finally {
      setIsInspecting(false);
    }
  };
  const handleExecuteImport = async () => {
    if (!selectedFile || !inspection) return;
    if (importSections.length === 0) {
      ctx.toast("请至少勾选一项要恢复的内容", "warning");
      return;
    }
    setIsImporting(true);
    setConfirmKey(null);
    try {
      const form = new FormData();
      form.append("file", selectedFile);
      form.append(
        "options",
        JSON.stringify({
          mode: importMode,
          sections: importSections,
          preserveLocalPaths: shouldPreserveLocalPaths,
          createAutoBackup: true
        })
      );
      const response = await ctx.api("/api/luckygemini/migration/import", {
        method: "POST",
        body: form
      });
      await finishImportRefresh(
        response,
        `迁移导入成功（${importMode === "replace" ? "覆盖模式" : "合并模式"}）`
      );
    } catch (error) {
      ctx.toast(`导入失败：${getErrorMessage(error)}`, "error");
    } finally {
      setIsImporting(false);
    }
  };
  const handleRestoreLocalBackup = async (filename) => {
    setRestoringFilename(filename);
    setConfirmKey(null);
    try {
      const response = await ctx.api("/api/luckygemini/migration/backups/restore", {
        method: "POST",
        body: {
          filename,
          mode: "replace",
          preserveLocalPaths: true,
          createAutoBackup: true
        }
      });
      await finishImportRefresh(response, `已从本地快照 ${filename} 回滚恢复`);
    } catch (error) {
      ctx.toast(`回滚恢复失败：${getErrorMessage(error)}`, "error");
    } finally {
      setRestoringFilename("");
    }
  };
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
    handleRestoreLocalBackup
  };
}
function MigrationExportCard({ controller, isDirty }) {
  return h7(
    "section",
    { className: "rounded-xl border border-theme-divider", style: { padding: 16, display: "grid", gap: 14 } },
    h7(
      "div",
      { style: ROW_BETWEEN_STYLE },
      h7(
        "div",
        null,
        h7("h4", { className: "font-semibold text-theme", style: { margin: 0 } }, "一键导出到其他设备"),
        h7(
          "p",
          { className: "text-xs text-theme-muted", style: { margin: "4px 0 0" } },
          "将当前设备的全部配置、分群工作区、全局/群聊记忆、心境、人设、世界书与表情包打包为单个带 SHA-256 校验的迁移包文件。"
        )
      ),
      h7(
        "div",
        { style: ROW_STYLE },
        h7(
          "button",
          {
            type: "button",
            className: "btn-glass text-sm",
            disabled: controller.isSnapshotting || controller.isLoadingSummary,
            onClick: controller.handleCreateLocalSnapshot
          },
          h7(Icon5, { name: "save", size: 14 }),
          controller.isSnapshotting ? "保存中…" : "存为本机快照"
        ),
        h7(
          "button",
          {
            type: "button",
            className: "btn-primary text-sm",
            disabled: controller.isExporting || controller.exportSections.length === 0,
            onClick: controller.handleExportDownload
          },
          h7(Icon5, { name: "download", size: 14 }),
          controller.isExporting ? "正在打包…" : "一键导出迁移包"
        )
      )
    ),
    isDirty && h7(
      "div",
      {
        className: "rounded-lg bg-theme-item text-xs",
        style: { padding: "8px 12px", borderLeft: `3px solid ${COLORS.amber}` }
      },
      "提示：顶部存在尚未保存的配置修改；导出将基于当前已生效的配置，如需包含最新修改请先点击右上角「保存配置」。"
    ),
    h7(
      "div",
      { style: STACK_SM_STYLE },
      h7("span", { className: "text-xs text-theme-muted" }, "导出包含模块（默认全选）"),
      h7(
        "div",
        { style: { display: "flex", flexWrap: "wrap", gap: 6 } },
        ...MIGRATION_SECTION_META.map((item) => {
          const isSelected = controller.exportSections.includes(item.key);
          return h7(
            "button",
            {
              key: item.key,
              type: "button",
              className: isSelected ? "btn-primary text-xs" : "btn-glass text-xs",
              style: { padding: "5px 11px", borderRadius: 999 },
              title: item.desc,
              onClick: () => controller.toggleExportSection(item.key)
            },
            `${isSelected ? "✓ " : ""}${item.label}`
          );
        })
      )
    ),
    h7(
      "div",
      { style: { display: "flex", flexWrap: "wrap", gap: 16, alignItems: "center" } },
      h7(
        "label",
        { className: "text-xs text-theme-secondary", style: CHECKBOX_LABEL_STYLE },
        h7("input", {
          type: "checkbox",
          checked: controller.shouldCompressExport,
          onChange: (event) => controller.setShouldCompressExport(event.target.checked)
        }),
        "使用 Gzip 压缩 (.lgbackup.json.gz，体积更小，推荐)"
      ),
      h7(
        "label",
        { className: "text-xs text-theme-secondary", style: CHECKBOX_LABEL_STYLE },
        h7("input", {
          type: "checkbox",
          checked: controller.shouldIncludeSecrets,
          onChange: (event) => controller.setShouldIncludeSecrets(event.target.checked)
        }),
        "包含敏感凭据（OpenAI 桥接 API Key、B 站 SESSDATA，默认脱敏排除）"
      )
    )
  );
}
function MigrationImportCard({ controller }) {
  const handleFileChange = (event) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (file) void controller.inspectFile(file);
  };
  const handleDropFile = (event) => {
    event.preventDefault();
    controller.setIsDragging(false);
    const file = event.dataTransfer?.files?.[0];
    if (file) void controller.inspectFile(file);
  };
  const handleDragLeave = (event) => {
    if (!event.currentTarget.contains(event.relatedTarget)) {
      controller.setIsDragging(false);
    }
  };
  const { inspection, importResult } = controller;
  return h7(
    "section",
    { className: "rounded-xl border border-theme-divider", style: { padding: 16, display: "grid", gap: 14 } },
    h7(
      "div",
      { style: ROW_BETWEEN_STYLE },
      h7(
        "div",
        null,
        h7("h4", { className: "font-semibold text-theme", style: { margin: 0 } }, "一键导入迁移包"),
        h7(
          "p",
          { className: "text-xs text-theme-muted", style: { margin: "4px 0 0" } },
          "上传其他设备导出的 .lgbackup.json.gz 或 .lgbackup.json 文件，校验预览后一键恢复配置与记忆；导入前会自动为本机创建一份回滚快照。"
        )
      ),
      h7(
        "button",
        {
          type: "button",
          className: "btn-glass text-sm",
          disabled: controller.isInspecting || controller.isImporting,
          onClick: () => controller.fileInputRef.current?.click()
        },
        h7(Icon5, { name: "upload", size: 14 }),
        controller.selectedFile ? "重新选择文件" : "选择迁移包文件"
      ),
      h7("input", {
        ref: controller.fileInputRef,
        type: "file",
        accept: ".gz,.json,.lgbackup.json,.lgbackup.json.gz,application/gzip,application/json",
        style: { display: "none" },
        onChange: handleFileChange
      })
    ),
    h7(
      "div",
      {
        onDragOver: (event) => {
          event.preventDefault();
          controller.setIsDragging(true);
        },
        onDragLeave: handleDragLeave,
        onDrop: handleDropFile,
        onClick: () => controller.fileInputRef.current?.click(),
        className: "rounded-xl bg-theme-item",
        style: {
          padding: "18px 16px",
          border: `1.5px dashed ${controller.isDragging ? COLORS.green : COLORS.borderInput}`,
          background: controller.isDragging ? COLORS.greenSoft : void 0,
          textAlign: "center",
          cursor: "pointer",
          display: "grid",
          gap: 6
        }
      },
      h7(
        "div",
        { className: "text-sm font-medium text-theme" },
        controller.isInspecting ? "正在校验迁移包完整性…" : controller.selectedFile ? `已选择：${controller.selectedFile.name} (${formatFileSize(controller.selectedFile.size)})` : "拖拽迁移包文件到这里，或点击选择文件"
      ),
      h7(
        "div",
        { className: "text-xs text-theme-muted" },
        `支持 .lgbackup.json.gz 与 .lgbackup.json（上限 ${MAX_BACKUP_UPLOAD_MB} MB），选择后先预览校验，不会立即覆盖本机数据`
      )
    ),
    controller.inspectError && h7(
      "div",
      {
        className: "rounded-lg bg-theme-item text-xs",
        style: { padding: "10px 12px", borderLeft: `3px solid ${COLORS.red}`, color: COLORS.red }
      },
      `❌ 迁移包校验失败：${controller.inspectError}`
    ),
    inspection && h7(
      "div",
      {
        className: "rounded-xl bg-theme-item border border-theme-divider",
        style: { padding: 14, display: "grid", gap: 12 }
      },
      h7(
        "div",
        { style: ROW_BETWEEN_STYLE },
        h7(
          "div",
          { style: ROW_STYLE },
          h7("strong", { className: "text-sm text-theme" }, "迁移包校验通过"),
          h7(PillBadge, { label: `v${inspection.pluginVersion}`, tone: "blue" }),
          h7(PillBadge, {
            label: inspection.checksumValid ? "SHA-256 完整" : "无校验和",
            tone: "green"
          }),
          h7(PillBadge, {
            label: `${inspection.compressed ? "Gzip" : "JSON"} · ${formatFileSize(inspection.sizeBytes)}`,
            tone: "neutral"
          })
        ),
        h7(
          "span",
          { className: "text-xs text-theme-muted" },
          `导出时间：${formatDateTime(inspection.exportedAt)}`
        )
      ),
      h7(
        "div",
        { style: { display: "flex", flexWrap: "wrap", gap: 6 } },
        h7(PillBadge, {
          label: `记忆 ${inspection.counts.totalActiveMemories} 条（全局 ${inspection.counts.globalMemories} / ${inspection.counts.groupMemories} 群）`,
          tone: "purple"
        }),
        h7(PillBadge, { label: `群友画像 ${inspection.counts.totalProfiles} 份`, tone: "blue" }),
        h7(PillBadge, {
          label: `群覆写 ${inspection.counts.workspaceOverrides} · 别名 ${inspection.counts.scopeAliases}`,
          tone: "neutral"
        }),
        h7(PillBadge, {
          label: `人设 ${inspection.counts.personaFiles} · 世界书 ${inspection.counts.lorebookFiles} · 表情包 ${inspection.counts.stickers}`,
          tone: "neutral"
        })
      ),
      inspection.warnings?.length > 0 && h7(
        "div",
        {
          className: "rounded-lg text-xs",
          style: {
            padding: "8px 10px",
            background: COLORS.amberTint,
            color: COLORS.amberDark,
            display: "grid",
            gap: 4
          }
        },
        ...inspection.warnings.map((message, index) => h7("div", { key: index }, `⚠ ${message}`))
      ),
      h7(
        "div",
        { style: STACK_SM_STYLE },
        h7("span", { className: "text-xs text-theme-muted" }, "导入模式"),
        h7(
          "div",
          { style: { display: "flex", flexWrap: "wrap", gap: 8 } },
          h7(
            "button",
            {
              type: "button",
              className: controller.importMode === "replace" ? "btn-primary text-xs" : "btn-glass text-xs",
              onClick: () => controller.setImportMode("replace")
            },
            "覆盖迁移（推荐用于新设备一键还原）"
          ),
          h7(
            "button",
            {
              type: "button",
              className: controller.importMode === "merge" ? "btn-primary text-xs" : "btn-glass text-xs",
              onClick: () => controller.setImportMode("merge")
            },
            "智能合并（保留本机记忆并去重合并）"
          )
        )
      ),
      h7(
        "div",
        { style: STACK_SM_STYLE },
        h7("span", { className: "text-xs text-theme-muted" }, "选择要恢复的数据项"),
        h7(
          "div",
          { style: { display: "flex", flexWrap: "wrap", gap: 6 } },
          ...MIGRATION_SECTION_META.filter(
            (item) => inspection.availableSections.includes(item.key)
          ).map((item) => {
            const isSelected = controller.importSections.includes(item.key);
            return h7(
              "button",
              {
                key: item.key,
                type: "button",
                className: isSelected ? "btn-primary text-xs" : "btn-glass text-xs",
                style: { padding: "5px 11px", borderRadius: 999 },
                onClick: () => controller.toggleImportSection(item.key)
              },
              `${isSelected ? "✓ " : ""}${item.label}`
            );
          })
        )
      ),
      h7(
        "label",
        { className: "text-xs text-theme-secondary", style: CHECKBOX_LABEL_STYLE },
        h7("input", {
          type: "checkbox",
          checked: controller.shouldPreserveLocalPaths,
          onChange: (event) => controller.setShouldPreserveLocalPaths(event.target.checked)
        }),
        "保留本机路径字段（agy.binaryPath、自定义人设/世界书目录；跨 Windows/Linux/macOS 迁移建议勾选）"
      ),
      h7(
        "div",
        { style: ROW_BETWEEN_STYLE },
        h7(
          "span",
          { className: "text-xs text-theme-muted" },
          "导入前会自动在 backups/ 创建本机当前数据的回滚快照"
        ),
        h7(ConfirmActionButton, {
          actionKey: "execute-import",
          confirmKey: controller.confirmKey,
          setConfirmKey: controller.setConfirmKey,
          label: controller.isImporting ? "正在导入…" : "一键导入并生效",
          confirmLabel: controller.importMode === "replace" ? "确认覆盖并导入" : "确认合并导入",
          icon: "upload",
          isBusy: controller.isImporting || controller.importSections.length === 0,
          isDanger: controller.importMode === "replace",
          onConfirm: controller.handleExecuteImport
        })
      )
    ),
    importResult && h7(
      "div",
      {
        className: "rounded-lg bg-theme-item text-xs",
        style: {
          padding: "10px 12px",
          borderLeft: `3px solid ${COLORS.green}`,
          display: "grid",
          gap: 4
        }
      },
      h7(
        "strong",
        { style: { color: COLORS.green } },
        `✅ 迁移导入完成（${importResult.mode === "replace" ? "覆盖模式" : "合并模式"}）`
      ),
      h7(
        "div",
        { className: "text-theme-secondary" },
        `主配置：${importResult.summary.configUpdated ? "已更新并热生效" : "未修改"} · 记忆：${importResult.summary.totalMemories} 条 / ${importResult.summary.totalProfiles} 份画像（${importResult.summary.memoryGroups} 个群） · 群覆写：${importResult.summary.workspaceGroups} · 人设：${importResult.summary.personaFiles} · 世界书：${importResult.summary.lorebookFiles} · 表情包：+${importResult.summary.stickersImported}${importResult.summary.stickersDeduplicated > 0 ? `（去重 ${importResult.summary.stickersDeduplicated}）` : ""}`
      ),
      importResult.autoBackupFilename && h7(
        "div",
        { className: "text-theme-muted" },
        `已自动保留导入前回滚快照：${importResult.autoBackupFilename}`
      )
    )
  );
}
function LocalBackupsCard({ ctx, controller }) {
  const { localBackups } = controller;
  return h7(
    "section",
    { className: "rounded-xl border border-theme-divider", style: CARD_SECTION_STYLE },
    h7(
      "div",
      { style: ROW_BETWEEN_STYLE },
      h7(
        "div",
        null,
        h7("h4", { className: "font-semibold text-theme", style: { margin: 0 } }, "本机备份快照与一键回滚"),
        h7(
          "p",
          { className: "text-xs text-theme-muted", style: { margin: "4px 0 0" } },
          `每次执行导入前会自动保存快照（自动保留最近 ${MAX_LOCAL_BACKUPS_RETAINED} 份）；也可通过聊天指令 /lg backup 快速生成。`
        )
      ),
      h7(
        "button",
        {
          type: "button",
          className: "btn-glass text-xs",
          disabled: controller.isLoadingSummary,
          onClick: controller.loadSummary
        },
        h7(Icon5, { name: "refresh-cw", size: 13 }),
        "刷新列表"
      )
    ),
    localBackups.length === 0 ? h7(
      "div",
      { className: "text-xs text-theme-muted", style: { padding: "8px 0" } },
      "暂无本地快照文件。点击上方「存为本机快照」或执行一次导入后会自动出现在此处。"
    ) : h7(
      "div",
      { style: STACK_SM_STYLE },
      ...localBackups.map(
        (item) => h7(
          "div",
          {
            key: item.filename,
            className: "rounded-lg bg-theme-item border border-theme-divider",
            style: { padding: "10px 12px", ...ROW_BETWEEN_STYLE }
          },
          h7(
            "div",
            { style: { display: "grid", gap: 3, minWidth: 0 } },
            h7(
              "div",
              { style: ROW_STYLE },
              h7(
                "span",
                { className: "text-xs font-medium text-theme", style: { wordBreak: "break-all" } },
                item.filename
              ),
              h7(PillBadge, { label: formatFileSize(item.sizeBytes), tone: "neutral" }),
              item.filename.startsWith("pre-import-") && h7(PillBadge, { label: "导入前自动保护", tone: "amber" })
            ),
            h7("span", { className: "text-xs text-theme-muted" }, formatDateTime(item.modifiedAt))
          ),
          h7(
            "div",
            { style: ROW_STYLE },
            h7(
              "a",
              {
                href: ctx.authUrl(
                  `/api/luckygemini/migration/backups/download/${encodeURIComponent(item.filename)}`
                ),
                download: item.filename,
                className: "btn-glass text-xs",
                style: { textDecoration: "none" }
              },
              h7(Icon5, { name: "download", size: 13 }),
              "下载"
            ),
            h7(ConfirmActionButton, {
              actionKey: `restore:${item.filename}`,
              confirmKey: controller.confirmKey,
              setConfirmKey: controller.setConfirmKey,
              label: controller.restoringFilename === item.filename ? "恢复中…" : "回滚恢复",
              confirmLabel: "确认回滚",
              icon: "rotate-ccw",
              isBusy: Boolean(controller.restoringFilename),
              isDanger: true,
              onConfirm: () => controller.handleRestoreLocalBackup(item.filename)
            })
          )
        )
      )
    )
  );
}
function MigrationTab({ reloadStatus, isDirty, applyImportedConfig }) {
  const ctx = usePluginContext5();
  const controller = useMigrationController(ctx, reloadStatus, applyImportedConfig);
  const { counts, localBackups } = controller;
  return h7(
    "div",
    { style: STACK_STYLE },
    h7(
      "div",
      { style: { display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(150px, 1fr))", gap: 12 } },
      h7(KpiCard, {
        icon: "brain",
        label: "动态记忆与群友档案",
        value: `${counts.totalActiveMemories} 条`,
        sub: `全局 ${counts.globalMemories} · ${counts.groupMemories} 个群 · ${counts.totalProfiles} 份画像`
      }),
      h7(KpiCard, {
        icon: "layers",
        label: "分群工作区覆写",
        value: `${counts.workspaceOverrides} 个群`,
        sub: `跨平台会话别名 ${counts.scopeAliases} 条`
      }),
      h7(KpiCard, {
        icon: "book-open",
        label: "人设与世界书文件",
        value: `${counts.personaFiles + counts.lorebookFiles} 份`,
        sub: `人设 ${counts.personaFiles} · 世界书 ${counts.lorebookFiles}`
      }),
      h7(KpiCard, {
        icon: "hard-drive",
        label: "表情包与本地快照",
        value: `${counts.stickers} 张`,
        sub: `本机自动快照 ${localBackups.length} 份`
      })
    ),
    h7(MigrationExportCard, { controller, isDirty }),
    h7(MigrationImportCard, { controller }),
    h7(LocalBackupsCard, { ctx, controller })
  );
}

// webui-src/tabs/overview.js
import { createElement as h8, useMemo as useMemo3, useState as useState7 } from "react";
import { Icon as Icon6, usePluginContext as usePluginContext6 } from "@luckylillia/plugin-sdk/webui";
var DEFAULT_BILIBILI_MAX_QUALITY = 1080;
var DEFAULT_BILIBILI_CACHE_TTL_DAYS = 3;
function OverviewTab({ draft, patchDraft, schema, errors, status, reloadStatus }) {
  const ctx = usePluginContext6();
  const [isTesting, setIsTesting] = useState7(false);
  const [testResult, setTestResult] = useState7(null);
  const [isDiscovering, setIsDiscovering] = useState7(false);
  const [discoveredModels, setDiscoveredModels] = useState7([]);
  const agy = draft?.agy ?? {};
  const chat = draft?.chat ?? {};
  const bilibili = draft?.bilibili ?? {};
  const stats = status?.stats ?? { calls: 0, failures: 0 };
  const successRate = stats.calls > 0 ? `${Math.round((stats.calls - stats.failures) / stats.calls * 100)}%` : "—";
  const runHealthTest = async () => {
    setIsTesting(true);
    setTestResult(null);
    try {
      const response = await ctx.api("/api/luckygemini/test", {
        method: "POST",
        body: { model: agy.defaultModel || void 0 }
      });
      setTestResult(response);
      ctx.toast(
        response.ok ? `连接正常 (${response.latency}ms)` : `测活失败：${response.error}`,
        response.ok ? "success" : "error"
      );
      reloadStatus();
    } catch (error) {
      ctx.toast(`测活请求失败：${getErrorMessage(error)}`, "error");
    } finally {
      setIsTesting(false);
    }
  };
  const discoverModels = async () => {
    setIsDiscovering(true);
    try {
      const response = await ctx.api("/api/luckygemini/models", { method: "POST" });
      const models = Array.isArray(response?.models) ? response.models : [];
      setDiscoveredModels(models);
      if (models.length > 0) {
        patchDraft((currentDraft) => ({
          ...currentDraft,
          agy: {
            ...currentDraft.agy,
            models: [.../* @__PURE__ */ new Set([...models, ...currentDraft.agy.models ?? []])]
          }
        }));
      }
      ctx.toast(`已从原生 agy-cli 获取 ${models.length} 个模型`, "success");
    } catch (error) {
      ctx.toast(`拉取模型失败：${getErrorMessage(error)}`, "error");
    } finally {
      setIsDiscovering(false);
    }
  };
  const modelChoices = useMemo3(
    () => [.../* @__PURE__ */ new Set([...discoveredModels, ...status?.service?.models ?? [], ...agy.models ?? []])].filter(
      (modelId) => Boolean(modelId) && !isBlockedClaudeModel(modelId)
    ),
    [discoveredModels, status, agy.models]
  );
  const isDefaultModelBlocked = isBlockedClaudeModel(agy.defaultModel);
  const isReactionBothEnabled = Boolean(chat.respondToReaction && chat.allowModelReactions);
  const isReactionPartiallyEnabled = Boolean(chat.respondToReaction) !== Boolean(chat.allowModelReactions);
  const reactionCardDesc = isReactionPartiallyEnabled ? `当前仅开启了${chat.respondToReaction ? "感知群友贴表情" : "模型主动贴表情"}；点击可一键同步开启双向互动` : "感知群友贴表情并在合适时让模型主动给消息贴表情";
  return h8(
    "div",
    { style: STACK_STYLE },
    h8(
      "div",
      { style: { display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(150px, 1fr))", gap: 12 } },
      h8(KpiCard, {
        icon: "cpu",
        label: "当前默认模型",
        value: agy.defaultModel || "agy 默认",
        sub: `服务名：${agy.serviceName || "agy-cli"}`
      }),
      h8(KpiCard, {
        icon: "activity",
        label: "累计调用 / 成功率",
        value: `${stats.calls} 次`,
        sub: `成功率 ${successRate}${stats.latency ? ` · 最近 ${stats.latency}ms` : ""}`
      }),
      h8(KpiCard, {
        icon: "book-open",
        label: "已挂载世界书",
        value: `${status?.lorebooks?.length ?? 0} 本`,
        sub: `活跃群聊记忆：${status?.groups?.length ?? 0} 个群`
      }),
      h8(KpiCard, {
        icon: "smile",
        label: "表情包库存",
        value: `${status?.stickersCount ?? 0} 张`,
        sub: chat.allowModelStickers ? "允许模型主动发送" : "仅手动查看"
      })
    ),
    h8(
      "section",
      { className: "rounded-xl border border-theme-divider", style: CARD_SECTION_STYLE },
      h8(
        "div",
        { style: ROW_BETWEEN_STYLE },
        h8(
          "div",
          null,
          h8("h4", { className: "font-semibold text-theme", style: { margin: 0 } }, "原生 AGY CLI 模型与连通性"),
          h8(
            "p",
            { className: "text-xs text-theme-muted", style: { margin: "4px 0 0" } },
            "点选任意模型即可设为默认模型，点击顶部「保存配置」立即热生效。"
          )
        ),
        h8(
          "div",
          { style: ROW_STYLE },
          h8(
            "button",
            { type: "button", className: "btn-glass text-sm", disabled: isDiscovering, onClick: discoverModels },
            h8(Icon6, { name: "refresh-cw", size: 14 }),
            isDiscovering ? "获取中…" : "拉取 agy models"
          ),
          h8(
            "button",
            { type: "button", className: "btn-primary text-sm", disabled: isTesting, onClick: runHealthTest },
            h8(Icon6, { name: "zap", size: 14 }),
            isTesting ? "测试中…" : "一键测活"
          )
        )
      ),
      isDefaultModelBlocked && h8(
        "div",
        {
          className: "rounded-lg bg-theme-item text-xs",
          style: {
            padding: "10px 12px",
            borderLeft: `3px solid ${COLORS.red}`
          }
        },
        `🚫 当前配置的默认模型 "${agy.defaultModel}" 属于已阻断的 Claude / Anthropic 模型（MITNC-1.0 策略），请改选下方其他模型或留空。`
      ),
      testResult && h8(
        "div",
        {
          className: "rounded-lg bg-theme-item text-xs",
          style: {
            padding: "10px 12px",
            borderLeft: `3px solid ${testResult.ok ? COLORS.green : COLORS.red}`
          }
        },
        testResult.ok ? `✅ 连通正常 · 模型 ${testResult.model} · 耗时 ${testResult.latency}ms · 返回：${testResult.text}` : `❌ 调用失败 (${testResult.latency}ms)：${testResult.error}`
      ),
      h8(
        "div",
        { style: { display: "flex", flexWrap: "wrap", gap: 6 } },
        h8(
          "button",
          {
            type: "button",
            onClick: () => patchDraft((currentDraft) => ({
              ...currentDraft,
              agy: { ...currentDraft.agy, defaultModel: "" }
            })),
            className: !agy.defaultModel ? "btn-primary text-xs" : "btn-glass text-xs",
            style: { padding: "5px 10px", borderRadius: 999 }
          },
          "跟随 agy 默认"
        ),
        ...modelChoices.map(
          (modelId) => h8(
            "button",
            {
              key: modelId,
              type: "button",
              onClick: () => patchDraft((currentDraft) => ({
                ...currentDraft,
                agy: { ...currentDraft.agy, defaultModel: modelId }
              })),
              className: agy.defaultModel === modelId ? "btn-primary text-xs" : "btn-glass text-xs",
              style: { padding: "5px 10px", borderRadius: 999 }
            },
            modelId
          )
        )
      )
    ),
    h8(
      "section",
      { style: { display: "grid", gap: 10 } },
      h8("h4", { className: "font-semibold text-theme", style: { margin: 0 } }, "原生能力与互动快捷开关"),
      h8(
        "div",
        { style: { display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(230px, 1fr))", gap: 10 } },
        h8(ToggleCard, {
          icon: "globe",
          title: "原生联网搜索",
          desc: "允许模型按需调用 agy-cli 内置 search_web 检索最新资讯",
          isChecked: Boolean(agy.enableWebSearch),
          onToggle: (isEnabled) => patchDraft((currentDraft) => ({
            ...currentDraft,
            agy: { ...currentDraft.agy, enableWebSearch: isEnabled }
          }))
        }),
        h8(ToggleCard, {
          icon: "image",
          title: "原生多模态识图与听语音",
          desc: "自动暂存 QQ 图片/表情包/语音(SILK/AMR 自动转码)/音视频并挂载给 agy-cli 直接理解",
          isChecked: Boolean(agy.enableMultimodal),
          onToggle: (isEnabled) => patchDraft((currentDraft) => ({
            ...currentDraft,
            agy: { ...currentDraft.agy, enableMultimodal: isEnabled }
          }))
        }),
        h8(ToggleCard, {
          icon: "video",
          title: "B 站视频解析缓存",
          desc: `解析聊天中的 B 站链接与小程序卡片，缓存最高 ${bilibili.maxQuality ?? DEFAULT_BILIBILI_MAX_QUALITY}P 视频（${bilibili.cacheTtlDays ?? DEFAULT_BILIBILI_CACHE_TTL_DAYS} 天）供 agy-cli 按需观看`,
          isChecked: bilibili.enabled !== false,
          onToggle: (isEnabled) => patchDraft((currentDraft) => ({
            ...currentDraft,
            bilibili: { ...currentDraft.bilibili ?? {}, enabled: isEnabled }
          }))
        }),
        h8(ToggleCard, {
          icon: "messages-square",
          title: "合并转发聊天记录读取",
          desc: "递归展开群聊合并转发卡片（含嵌套转发与附图）",
          isChecked: Boolean(chat.readForwardMessages),
          onToggle: (isEnabled) => patchDraft((currentDraft) => ({
            ...currentDraft,
            chat: { ...currentDraft.chat, readForwardMessages: isEnabled }
          }))
        }),
        h8(ToggleCard, {
          icon: "hand",
          title: "戳一戳自然反馈",
          desc: "被群友或好友戳一戳时按人设回应，并可自然反戳回去",
          isChecked: Boolean(chat.respondToPoke),
          onToggle: (isEnabled) => patchDraft((currentDraft) => ({
            ...currentDraft,
            chat: { ...currentDraft.chat, respondToPoke: isEnabled }
          }))
        }),
        h8(ToggleCard, {
          icon: "heart",
          title: "双向贴表情互动",
          desc: reactionCardDesc,
          isChecked: isReactionBothEnabled,
          onToggle: (isEnabled) => patchDraft((currentDraft) => ({
            ...currentDraft,
            chat: {
              ...currentDraft.chat,
              respondToReaction: isEnabled,
              allowModelReactions: isEnabled
            }
          }))
        }),
        h8(ToggleCard, {
          icon: "sticker",
          title: "主动表情包回复",
          desc: "允许模型在合适语境下从表情包库挑图回复群友",
          isChecked: Boolean(chat.allowModelStickers),
          onToggle: (isEnabled) => patchDraft((currentDraft) => ({
            ...currentDraft,
            chat: { ...currentDraft.chat, allowModelStickers: isEnabled }
          }))
        }),
        h8(ToggleCard, {
          icon: "shield",
          title: "危险工具隔离锁",
          desc: "群聊对话期间禁止 agy-cli 执行主机命令与写文件",
          isChecked: agy.denyDangerousTools !== false,
          onToggle: (isEnabled) => patchDraft((currentDraft) => ({
            ...currentDraft,
            agy: { ...currentDraft.agy, denyDangerousTools: isEnabled }
          }))
        })
      )
    ),
    h8(CollapsibleSchemaSection, {
      title: "高级服务参数、B 站视频缓存 & 本地 OpenAI 桥接设置",
      schema,
      value: draft,
      onChange: (nextConfig) => patchDraft(() => nextConfig),
      errors,
      fields: ["agy", "bilibili", "openaiBridge"]
    })
  );
}

// webui-src/tabs/persona.js
import { createElement as h9, useCallback as useCallback5, useEffect as useEffect6, useMemo as useMemo4, useRef as useRef5, useState as useState8 } from "react";
import { Icon as Icon7, SchemaForm as SchemaForm2, usePluginContext as usePluginContext7 } from "@luckylillia/plugin-sdk/webui";
var JSON_EXT_REGEX2 = /\.json$/i;
var DEFAULT_STYLE_MAX_CHARS_HINT = 140;
var PERSONA_CONTENT_FIELDS = [
  "name",
  "aliases",
  "description",
  "personality",
  "scenario",
  "systemPrompt",
  "postHistoryInstructions",
  "exampleDialogues"
];
var STYLE_CONTENT_FIELDS = [
  "name",
  "tone",
  "verbosity",
  "maxCharsHint",
  "catchphrases",
  "avoidPhrases",
  "formattingRules",
  "shouldAvoidAiCliche",
  "multiBubbleDelimiter"
];
function hasSectionFieldsChanged(previousSection, nextSection, fields) {
  for (const key of fields) {
    if (JSON.stringify(previousSection?.[key] ?? null) !== JSON.stringify(nextSection?.[key] ?? null)) {
      return true;
    }
  }
  return false;
}
function mergePersonaPreset(currentDraft, presetObj) {
  if (!currentDraft || !presetObj) return currentDraft;
  const persona = presetObj.persona ?? {};
  const nextPersona = {
    ...currentDraft.persona ?? {},
    preset: presetObj.id,
    name: typeof persona.name === "string" ? persona.name : "",
    aliases: Array.isArray(persona.aliases) ? [...persona.aliases] : [],
    description: typeof persona.description === "string" ? persona.description : "",
    personality: typeof persona.personality === "string" ? persona.personality : "",
    scenario: typeof persona.scenario === "string" ? persona.scenario : "",
    systemPrompt: typeof persona.systemPrompt === "string" ? persona.systemPrompt : "",
    postHistoryInstructions: typeof persona.postHistoryInstructions === "string" ? persona.postHistoryInstructions : "",
    exampleDialogues: Array.isArray(persona.exampleDialogues) ? persona.exampleDialogues.map((pair) => ({
      user: String(pair?.user ?? ""),
      assistant: String(pair?.assistant ?? "")
    })) : []
  };
  let nextStyle = currentDraft.style ?? {};
  if (presetObj.style && typeof presetObj.style === "object") {
    const style = presetObj.style;
    const shouldAvoidAiCliche = typeof style.shouldAvoidAiCliche === "boolean" ? style.shouldAvoidAiCliche : void 0;
    nextStyle = {
      ...nextStyle,
      preset: "custom",
      ...typeof style.name === "string" ? { name: style.name } : {},
      ...typeof style.tone === "string" ? { tone: style.tone } : {},
      ...typeof style.verbosity === "string" ? { verbosity: style.verbosity } : {},
      ...typeof style.maxCharsHint === "number" ? { maxCharsHint: style.maxCharsHint } : {},
      ...Array.isArray(style.catchphrases) ? { catchphrases: [...style.catchphrases] } : {},
      ...Array.isArray(style.avoidPhrases) ? { avoidPhrases: [...style.avoidPhrases] } : {},
      ...typeof style.formattingRules === "string" ? { formattingRules: style.formattingRules } : {},
      ...shouldAvoidAiCliche !== void 0 ? { shouldAvoidAiCliche } : {},
      multiBubbleDelimiter: typeof style.multiBubbleDelimiter === "string" ? style.multiBubbleDelimiter : ""
    };
  }
  return { ...currentDraft, persona: nextPersona, style: nextStyle };
}
function mergeStylePreset(currentDraft, styleObj) {
  if (!currentDraft || !styleObj) return currentDraft;
  return {
    ...currentDraft,
    style: {
      ...currentDraft.style ?? {},
      preset: styleObj.id,
      name: styleObj.name ?? "",
      tone: styleObj.tone ?? "",
      verbosity: styleObj.verbosity ?? "concise",
      maxCharsHint: typeof styleObj.maxCharsHint === "number" ? styleObj.maxCharsHint : DEFAULT_STYLE_MAX_CHARS_HINT,
      catchphrases: Array.isArray(styleObj.catchphrases) ? [...styleObj.catchphrases] : [],
      avoidPhrases: Array.isArray(styleObj.avoidPhrases) ? [...styleObj.avoidPhrases] : [],
      formattingRules: styleObj.formattingRules ?? "",
      shouldAvoidAiCliche: styleObj.shouldAvoidAiCliche !== false,
      multiBubbleDelimiter: typeof styleObj.multiBubbleDelimiter === "string" ? styleObj.multiBubbleDelimiter : ""
    }
  };
}
function applyPresetSwitch(nextDraft, displayDraft, presets) {
  const nextPersonaPreset = nextDraft.persona?.preset ?? "custom";
  const previousPersonaPreset = displayDraft.persona?.preset ?? "custom";
  if (nextPersonaPreset !== previousPersonaPreset) {
    const matchedPersona = nextPersonaPreset !== "custom" ? presets.personas.find((item) => item.id === nextPersonaPreset) : void 0;
    return {
      isHandled: true,
      nextValue: matchedPersona ? mergePersonaPreset(nextDraft, matchedPersona) : nextDraft,
      shouldBumpRevision: Boolean(matchedPersona)
    };
  }
  const nextStylePreset = nextDraft.style?.preset ?? "custom";
  const previousStylePreset = displayDraft.style?.preset ?? "custom";
  if (nextStylePreset !== previousStylePreset) {
    const matchedStyle = nextStylePreset !== "custom" ? presets.styles.find((item) => item.id === nextStylePreset) : void 0;
    return {
      isHandled: true,
      nextValue: matchedStyle ? mergeStylePreset(nextDraft, matchedStyle) : nextDraft,
      shouldBumpRevision: Boolean(matchedStyle)
    };
  }
  return { isHandled: false, nextValue: nextDraft, shouldBumpRevision: false };
}
function resolveAutoCustomSwitch(nextDraft, displayDraft, activePersonaObj) {
  const previousPersonaPreset = displayDraft.persona?.preset ?? "custom";
  const previousStylePreset = displayDraft.style?.preset ?? "custom";
  let adjustedDraft = nextDraft;
  const isPersonaEdited = hasSectionFieldsChanged(
    displayDraft.persona,
    nextDraft.persona,
    PERSONA_CONTENT_FIELDS
  );
  const isStyleEdited = hasSectionFieldsChanged(
    displayDraft.style,
    nextDraft.style,
    STYLE_CONTENT_FIELDS
  );
  if (isPersonaEdited && previousPersonaPreset !== "custom") {
    adjustedDraft = { ...adjustedDraft, persona: { ...adjustedDraft.persona, preset: "custom" } };
  }
  if (isStyleEdited) {
    if (previousStylePreset !== "custom") {
      adjustedDraft = { ...adjustedDraft, style: { ...adjustedDraft.style, preset: "custom" } };
    }
    if (previousPersonaPreset !== "custom" && activePersonaObj?.style) {
      adjustedDraft = { ...adjustedDraft, persona: { ...adjustedDraft.persona, preset: "custom" } };
    }
  }
  return adjustedDraft;
}
function PersonaTab({ draft, patchDraft, schema, errors }) {
  const ctx = usePluginContext7();
  const [presets, setPresets] = useState8({ personas: [], styles: [] });
  const [isImporting, setIsImporting] = useState8(false);
  const [formRevision, setFormRevision] = useState8(0);
  const fileInputRef = useRef5(null);
  const syncedPresetSignatureRef = useRef5("");
  const loadPresets = useCallback5(() => {
    ctx.api("/api/luckygemini/presets").then(setPresets, () => {
    });
  }, [ctx]);
  useEffect6(() => {
    loadPresets();
  }, [loadPresets]);
  const activePersonaPreset = draft?.persona?.preset ?? "custom";
  const activeStylePreset = draft?.style?.preset ?? "custom";
  const activePersonaObj = useMemo4(
    () => activePersonaPreset !== "custom" ? presets.personas.find((item) => item.id === activePersonaPreset) : void 0,
    [presets.personas, activePersonaPreset]
  );
  const activeStyleObj = useMemo4(
    () => activeStylePreset !== "custom" ? presets.styles.find((item) => item.id === activeStylePreset) : void 0,
    [presets.styles, activeStylePreset]
  );
  const displayDraft = useMemo4(() => {
    if (!draft) return draft;
    let resolvedDraft = draft;
    if (activePersonaObj) resolvedDraft = mergePersonaPreset(resolvedDraft, activePersonaObj);
    if (activeStyleObj) resolvedDraft = mergeStylePreset(resolvedDraft, activeStyleObj);
    return resolvedDraft;
  }, [draft, activePersonaObj, activeStyleObj]);
  useEffect6(() => {
    const signature = `${activePersonaObj?.id ?? ""}|${activeStyleObj?.id ?? ""}`;
    if (signature !== syncedPresetSignatureRef.current) {
      syncedPresetSignatureRef.current = signature;
      if (activePersonaObj || activeStyleObj) {
        setFormRevision((revision) => revision + 1);
      }
    }
  }, [activePersonaObj, activeStyleObj]);
  const selectPersonaPreset = (preset) => {
    patchDraft((currentDraft) => mergePersonaPreset(currentDraft, preset));
    setFormRevision((revision) => revision + 1);
  };
  const selectStylePreset = (style) => {
    patchDraft((currentDraft) => mergeStylePreset(currentDraft, style));
    setFormRevision((revision) => revision + 1);
  };
  const handleImportFile = async (event) => {
    const file = event.target.files?.[0];
    if (!file) return;
    setIsImporting(true);
    try {
      const content = await readBrowserFileAsText(file);
      const response = await ctx.api("/api/luckygemini/presets/import", {
        method: "POST",
        body: { filename: file.name.replace(JSON_EXT_REGEX2, ""), content }
      });
      if (response?.persona) {
        patchDraft((currentDraft) => mergePersonaPreset(currentDraft, response));
        setFormRevision((revision) => revision + 1);
      }
      ctx.toast(`已导入并载入人设预设「${response.label}」(ID: ${response.id})`, "success");
      loadPresets();
    } catch (error) {
      ctx.toast(getErrorMessage(error), "error");
    } finally {
      setIsImporting(false);
      if (fileInputRef.current) fileInputRef.current.value = "";
    }
  };
  const handleSchemaChange = (nextDraft) => {
    if (!nextDraft || !displayDraft) {
      patchDraft(() => nextDraft);
      return;
    }
    const presetSwitch = applyPresetSwitch(nextDraft, displayDraft, presets);
    if (presetSwitch.isHandled) {
      patchDraft(() => presetSwitch.nextValue);
      if (presetSwitch.shouldBumpRevision) setFormRevision((revision) => revision + 1);
      return;
    }
    patchDraft(() => resolveAutoCustomSwitch(nextDraft, displayDraft, activePersonaObj));
  };
  return h9(
    "div",
    { style: STACK_STYLE },
    h9(
      "section",
      { className: "rounded-xl border border-theme-divider", style: CARD_SECTION_STYLE },
      h9(
        "div",
        { style: ROW_BETWEEN_STYLE },
        h9(
          "div",
          null,
          h9("h4", { className: "font-semibold text-theme", style: { margin: 0 } }, "快速切换人设与语言风格预设"),
          h9(
            "p",
            { className: "text-xs text-theme-muted", style: { margin: "4px 0 0" } },
            "支持直接导入 LuckyGemini JSON 预设或 SillyTavern Character Card V2 角色卡 JSON；选择预设后会自动将内容填入下方表单，直接修改字段会自动切换为自定义模式。"
          )
        ),
        h9(
          "div",
          { style: ROW_STYLE },
          h9("input", {
            ref: fileInputRef,
            type: "file",
            accept: ".json,application/json",
            style: { display: "none" },
            onChange: handleImportFile
          }),
          h9(
            "button",
            {
              type: "button",
              className: "btn-glass text-sm",
              disabled: isImporting,
              onClick: () => fileInputRef.current?.click()
            },
            h9(Icon7, { name: "upload", size: 14 }),
            isImporting ? "导入中…" : "导入角色卡 JSON"
          )
        )
      ),
      h9(PresetPillSelector, {
        title: "人设预设：",
        customLabel: "自定义下方表单",
        activeId: activePersonaPreset,
        items: presets.personas,
        getLabel: (item) => `${item.label}${item.source === "file" ? " (文件)" : ""}`,
        onSelectCustom: () => patchDraft(() => ({
          ...displayDraft,
          persona: { ...displayDraft?.persona ?? {}, preset: "custom" }
        })),
        onSelectItem: selectPersonaPreset
      }),
      h9(PresetPillSelector, {
        title: "语言风格预设：",
        customLabel: "自定义风格",
        activeId: activeStylePreset,
        items: presets.styles,
        getLabel: (item) => item.name,
        onSelectCustom: () => patchDraft(() => ({
          ...displayDraft,
          style: { ...displayDraft?.style ?? {}, preset: "custom" }
        })),
        onSelectItem: selectStylePreset
      })
    ),
    h9(
      "section",
      { className: "rounded-xl border border-theme-divider", style: { padding: 16 } },
      h9(SchemaForm2, {
        key: `persona-form-${formRevision}`,
        schema,
        value: displayDraft,
        onChange: handleSchemaChange,
        errors,
        fields: ["persona", "style"]
      })
    )
  );
}

// webui-src/index.js
var WORKBENCH_TABS = [
  { id: "overview", label: "服务与能力", icon: "sparkles" },
  { id: "persona", label: "人设与风格", icon: "user-round" },
  { id: "lorebook", label: "世界书", icon: "book-open" },
  { id: "memory", label: "动态记忆库", icon: "brain" },
  { id: "interaction", label: "互动与表情包", icon: "smile" },
  { id: "migration", label: "迁移与备份", icon: "hard-drive" }
];
var TAB_COMPONENTS = {
  overview: OverviewTab,
  persona: PersonaTab,
  lorebook: LorebookTab,
  memory: MemoryTab,
  interaction: InteractionTab,
  migration: MigrationTab
};
var MODAL_TABS = [
  { id: "agy", label: "AGY 与能力", icon: "cpu", fields: ["agy", "bilibili"] },
  {
    id: "chat",
    label: "群聊与分群活跃度",
    icon: "messages-square",
    fields: ["presence", "affect", "workspaces", "chat"]
  },
  { id: "persona", label: "人设与风格", icon: "user-round", fields: ["persona", "style"] },
  { id: "lorebook", label: "世界书", icon: "book-open", fields: ["lorebook"] },
  { id: "memory", label: "动态记忆", icon: "brain", fields: ["memory"] },
  { id: "bridge", label: "OpenAI 桥接", icon: "plug", fields: ["openaiBridge"] }
];
function LuckyGeminiWorkbench() {
  const ctx = usePluginContext8();
  const config = usePluginConfig();
  const [tab, setTab] = useState9("overview");
  const [draft, setDraft] = useState9(null);
  const [isDirty, setIsDirty] = useState9(false);
  const [status, setStatus] = useState9(null);
  const hasDraftRef = useRef6(false);
  hasDraftRef.current = Boolean(draft);
  useEffect7(() => {
    if (config.value) {
      setDraft(config.value);
      setIsDirty(false);
    }
  }, [config.value]);
  const reloadStatus = useCallback6(() => {
    ctx.api("/api/luckygemini/status").then(setStatus, () => {
    });
  }, [ctx]);
  useEffect7(() => {
    reloadStatus();
  }, [reloadStatus]);
  const patchDraft = useCallback6((updater) => {
    if (!hasDraftRef.current) return;
    setDraft((previousDraft) => previousDraft ? updater(previousDraft) : previousDraft);
    setIsDirty(true);
  }, []);
  const handleSave = async () => {
    if (!draft) return;
    const isSaved = await config.save(draft, { message: "LuckyGemini 配置已保存并热生效" });
    if (isSaved) {
      setIsDirty(false);
      invalidateAisCache();
      reloadStatus();
    }
  };
  const applyImportedConfig = useCallback6(
    async (nextConfig) => {
      if (!nextConfig) return false;
      setDraft(nextConfig);
      const isSaved = await config.save(nextConfig, { message: "迁移配置已同步保存并热生效" });
      if (isSaved) {
        setIsDirty(false);
        invalidateAisCache();
        reloadStatus();
      }
      return isSaved;
    },
    [config, reloadStatus]
  );
  const ActiveTabComponent = TAB_COMPONENTS[tab] ?? InteractionTab;
  return h10(
    "div",
    { className: "card", style: { padding: 22, display: "grid", gap: 18 } },
    h10(
      "div",
      { style: ROW_BETWEEN_STYLE },
      h10(
        "div",
        { style: { display: "flex", alignItems: "center", gap: 12, minWidth: 0 } },
        h10(
          "div",
          {
            className: "gradient-primary-br text-white rounded-xl",
            style: { width: 46, height: 46, display: "grid", placeItems: "center", flexShrink: 0 }
          },
          h10(Icon8, { name: "sparkles", size: 22 })
        ),
        h10(
          "div",
          { style: { minWidth: 0 } },
          h10(
            "div",
            { style: ROW_STYLE },
            h10("h3", { className: "text-lg font-semibold text-theme", style: { margin: 0 } }, "LuckyGemini 工作台"),
            isDirty && h10(PillBadge, { label: "有未保存修改", tone: "amber" })
          ),
          h10(
            "p",
            { className: "text-xs text-theme-secondary", style: { margin: "4px 0 0" } },
            "原生 agy-cli 多模态与联网服务源 · 人设风格 · SillyTavern 世界书 · 拟真动态遗忘群聊记忆"
          )
        )
      ),
      h10(
        "div",
        { style: ROW_STYLE },
        isDirty && h10(
          "button",
          {
            type: "button",
            className: "btn-glass text-sm",
            onClick: () => {
              setDraft(config.value);
              setIsDirty(false);
            }
          },
          "撤销修改"
        ),
        h10(
          "button",
          {
            type: "button",
            className: "btn-primary text-sm",
            disabled: config.saving || !isDirty,
            onClick: handleSave
          },
          config.saving ? "保存中…" : "保存配置"
        )
      )
    ),
    h10(TabBar, { tabs: WORKBENCH_TABS, active: tab, onSelect: setTab }),
    config.error ? h10("p", { style: ERROR_TEXT_STYLE }, config.error) : !draft ? h10(
      "div",
      { className: "text-theme-muted text-sm", style: { padding: 24, textAlign: "center" } },
      "正在载入配置…"
    ) : h10(ActiveTabComponent, {
      draft,
      patchDraft,
      schema: config.schema,
      errors: config.errors,
      status,
      reloadStatus,
      isDirty,
      applyImportedConfig
    })
  );
}
function TabbedConfigEditor({ value, onChange, schema, errors }) {
  const ctx = usePluginContext8();
  const [tab, setTab] = useState9("agy");
  const activeTab = MODAL_TABS.find((item) => item.id === tab) ?? MODAL_TABS[0];
  const patchValue = useCallback6(
    (updater) => {
      if (value) onChange(updater(value));
    },
    [value, onChange]
  );
  return h10(
    "div",
    { style: STACK_STYLE },
    h10(
      "div",
      {
        className: "rounded-xl bg-theme-item border border-theme-divider",
        style: { padding: "10px 14px", ...ROW_BETWEEN_STYLE }
      },
      h10("span", { className: "text-xs text-theme-secondary" }, "想要可视化管理记忆库、测试世界书触发或上传表情包？"),
      h10(
        "a",
        { href: ctx.pageHref("workbench"), className: "btn-glass text-xs", style: { textDecoration: "none" } },
        "打开 LuckyGemini 工作台 →"
      )
    ),
    h10(TabBar, { tabs: MODAL_TABS, active: tab, onSelect: setTab }),
    tab === "persona" ? h10(PersonaTab, { draft: value, patchDraft: patchValue, schema, errors }) : tab === "memory" ? h10(MemoryTab, { draft: value, patchDraft: patchValue, schema, errors }) : h10(SchemaForm3, { schema, value, onChange, errors, fields: activeTab.fields })
  );
}
function DashboardOverviewCard() {
  const ctx = usePluginContext8();
  const [status, setStatus] = useState9(null);
  useEffect7(() => {
    ctx.api("/api/luckygemini/status").then(setStatus, () => {
    });
  }, [ctx]);
  if (!status) {
    return h10("div", { className: "text-xs text-theme-muted" }, "正在读取 LuckyGemini 状态…");
  }
  const capabilities = status.capabilities ?? {};
  return h10(
    "div",
    { style: { display: "grid", gap: 10 } },
    h10(
      "div",
      { style: ROW_BETWEEN_STYLE },
      h10("span", { className: "text-sm font-medium text-theme" }, status.service?.model || "agy 默认模型"),
      h10(PillBadge, { label: `${status.stats?.calls ?? 0} 次调用`, tone: "blue" })
    ),
    h10(
      "div",
      { style: { display: "flex", flexWrap: "wrap", gap: 6 } },
      capabilities.webSearch && h10(PillBadge, { label: "联网搜索", tone: "green" }),
      capabilities.multimodal && h10(PillBadge, { label: "原生多模态", tone: "green" }),
      capabilities.bilibiliParse && h10(PillBadge, { label: "B站视频解析", tone: "blue" }),
      capabilities.presenceMode && h10(PillBadge, { label: "拟真双态水群", tone: "blue" }),
      capabilities.affectMode && h10(PillBadge, { label: "动态心情兴趣", tone: "purple" }),
      capabilities.affinityMode && h10(PillBadge, { label: "人际好感系统", tone: "green" }),
      capabilities.forwardMessages && h10(PillBadge, { label: "合并转发", tone: "purple" }),
      h10(PillBadge, { label: `世界书 ${status.lorebooks?.length ?? 0}`, tone: "neutral" }),
      h10(PillBadge, { label: `表情包 ${status.stickersCount ?? 0}`, tone: "neutral" })
    ),
    h10(
      "a",
      {
        href: ctx.pageHref("workbench"),
        className: "btn-glass text-xs",
        style: { textAlign: "center", textDecoration: "none" }
      },
      "打开工作台管理记忆与表情包"
    )
  );
}
function apply(ctx) {
  ctx.config(TabbedConfigEditor);
  ctx.page({
    id: "workbench",
    title: "LuckyGemini",
    icon: "sparkles",
    component: LuckyGeminiWorkbench,
    settings: true,
    order: 45
  });
  ctx.slot("dashboard.cards", {
    id: "overview",
    title: "LuckyGemini",
    icon: "sparkles",
    size: "normal",
    component: DashboardOverviewCard
  });
  ctx.field("ai", AiField);
  ctx.field("ai-model", AiModelField);
}
export {
  apply as default
};
