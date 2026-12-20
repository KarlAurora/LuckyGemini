# LuckyGemini

将原生 **[Antigravity CLI (`agy`)](https://antigravity.google/docs/cli/reference)** 直接接入 **[LuckyLilliaBot (LLBot)](https://github.com/LuckyLilliaDev/LuckyLilliaBot)** 作为 AI 服务源的官方 SDK 插件，并内置：

- **原生 `agy-cli` 服务源 (`ctx.ai`)**：基于 `@luckylillia/plugin-sdk`（Cordis 架构）直接实现 `ai` 服务，兼容 `@luckylillia/plugin-aiprovider` 的 `ctx.ai` 接口（`list / get / chat / stream / request`）与 WebUI `.role('ai-model')` 下拉模型选择，并支持原生多模态（图片/表情包/音视频）与原生联网搜索（`search_web`），同时可选开启本地 OpenAI 兼容 HTTP 桥接。
- **可视化 LuckyGemini WebUI 工作台 (`webui/index.js`)**：提供独立侧边栏工作台、仪表盘状态卡片与分标签配置弹窗，支持一键测活、一键拉取 `agy models`、快捷能力开关、SillyTavern 角色卡/世界书拖拽导入、世界书实时触发模拟器、群聊动态记忆与群友档案可视化管理，以及表情包库在线预览/上传/打标。
- **富媒体与拟人互动能力**：支持自动递归展开并读取合并转发聊天记录（含转发内附图与表情包）、接收理解群友图片与表情包、对戳一戳（含反戳）与贴表情做出自然反馈，以及让模型在合适时机主动使用表情包回复、行内 QQ 表情或给消息贴表情。
- **拟真双态水群引擎（潜水 / 活跃）与动态心情/兴趣系统**：模拟人类真实水群节奏——潜水时按固定周期结合一日作息曲线、星期倍率、无聊倍率与心境倍率概率触发近期短上下文窥屏扫描，自主决定沉默、加入闲聊或暖冷群；发言或被 `@`/引用后进入活跃状态，全量上下文扫描并完全解禁自主选话题、选对象、`[[at:...]]`、`[[reply:m编号]]`、多气泡 `[[next]]`、贴表情、戳一戳、发表情包与自主 `[[leave]]` 退回潜水；同时维护单群与全局**心情值与发言兴趣值**，根据群聊历史氛围、互动反馈与聊天之外的**定时记忆回顾**动态演变，持续调节发言频率与语气风格。
- **可热配置模型人设与语言风格**：支持 WebUI 表单、JSON 预设文件（兼容 SillyTavern Character Card V2）、按群聊独立覆写、少样本对话示例、去 AI 腔规则、宏展开（`{{char}}` / `{{user}}` / `{{group}}` / `{{time}}`）以及自然多气泡分条发送。
- **类 SillyTavern 世界知识（World Info / Lorebook）挂载**：兼容 SillyTavern V2/V3 导出 JSON，支持常驻词条、主/次关键词与 `AND_ANY / AND_ALL / NOT_ANY / NOT_ALL` 选择性逻辑、`/regex/i` 正则、递归扫描、Sticky 持续、Cooldown 冷却、Delay 延迟、互斥组（Inclusion Groups）、插入位置（`before_char` / `after_char` / `before_an` / `after_an` / `at_depth`）及 Token 预算裁剪。
- **拟真动态遗忘记忆系统（全局工作区 + 严格隔离群工作区）**：不同群的记忆与群友档案按群工作区完全隔离、互不串行；仅当 AI 主动认定某条记忆跨群非常必要（提炼标记 `promoteToGlobal` 或对话标签 `[[remember_global:...]]`），或某条记忆/群友印象经过长期反复回忆与高情绪强度沉淀达到严格门槛时，才自动上升至全局记忆工作区（`memory/global.json`）。
- **全局与分群工作区配置继承**：所有 AI 活跃度（潜水周期、基础窥屏概率、作息曲线、无聊倍率、冷群暖场/活跃超时、消息防抖）、动态心境与兴趣、人设/风格与互动开关均支持在继承全局配置的基础上按群单独覆写并持久化（支持 WebUI、`config.workspaces.groups` 与 `/lg ws` 指令）。

---

## 前置要求

1. 已安装并完成一次交互式登录认证的原生 **`agy-cli`**（在终端执行 `agy` 完成认证，执行 `agy models` 可列出可用模型）。
2. Node.js >= 22.15.0 与 LuckyLilliaBot (LLBot 9.x) 运行环境。

---

## 构建与安装到 LuckyLilliaBot（统一安装方式）

本插件遵循统一的 LuckyLilliaBot 插件安装规范，支持以下两种等价方式：

### 方式一：一键本地部署（开发调试推荐）

```bash
npm install
npm test
npm run deploy:local
```

- 脚本会自动构建并将 `package.json` 中 `files` 声明的运行产物部署到标准路径 `<LuckyLilliaBot>/data/plugins/luckylillia-plugin-lucky-gemini/`。
- 可通过参数 `--llbot <LLBot根目录>` 或环境变量 `LLBOT_ROOT` 指定自定义 LLBot 路径（默认 `D:\LuckyLillia\bin\llbot`）。
- 若位于多插件工作区根目录（`d:\llbot-plugin`），也可直接运行 `npm run deploy -- LuckyGemini` 或 `npm run deploy`。
- 随后在 LuckyLilliaBot WebUI -> **插件** -> 扫描本地插件，信任并启用 **LuckyGemini** 即可。

### 方式二：打包标准 `.tgz` 后通过 WebUI「本地安装」（分发安装推荐）

```bash
npm install
npm run pack:plugin
```

- 将自动构建并在 `dist/`（工作区根目录 `npm run pack -- LuckyGemini` 则输出到 `dist-packages/`）生成经校验的标准 `luckylillia-plugin-lucky-gemini-<version>.tgz`。
- 在 LuckyLilliaBot WebUI -> **插件** -> **本地安装** 中上传该 `.tgz` 即可自动校验、安装并重载。

> **两种接入方式自由选择：**
> 1. **直接作为原生 `ctx.ai` 服务源（推荐）**：LuckyGemini 声明 `llbot.service.implements: ["ai"]`，可直接替代 `@luckylillia/plugin-aiprovider`，让所有依赖 `inject: ['ai']` 的 LLBot 插件直接调用原生 `agy-cli`。
> 2. **与 `@luckylillia/plugin-aiprovider` 共存（OpenAI 兼容桥接）**：若你已在 LLBot 中使用 `@luckylillia/plugin-aiprovider` 管理多家模型，可单独启动本仓库自带的本地桥接：
>    ```bash
>    npm run bridge
>    # 默认监听 http://127.0.0.1:18790/v1
>    ```
>    然后在 `@luckylillia/plugin-aiprovider` 中添加该地址作为 OpenAI 兼容服务源即可。

---

## 核心模块架构

```text
src/
├── index.ts                 # LuckyLilliaBot 插件入口（Cordis 生命周期、服务与指令注册）
├── config.ts                # Schemastery WebUI 配置 Schema
├── agy/
│   ├── driver.ts            # 原生 agy-cli 进程驱动（--print=<prompt> 安全传参、并发信号量、超时/中断、流式 NDJSON）
│   ├── parser.ts            # JSON / stream-json / agy models 解析与 <think> 过滤
│   └── types.ts
├── provider/
│   ├── service.ts           # 兼容 @luckylillia/plugin-aiprovider 的原生 ctx.ai 服务实现
│   └── webui-routes.ts      # /api/aiprovider/* 与 /api/luckygemini/* 路由
├── persona/
│   ├── presets.ts           # 内置人设/风格预设 + JSON/SillyTavern V2 角色卡加载器
│   ├── compiler.ts          # 人设、语言风格、少样本示例与宏编译
│   └── types.ts
├── lorebook/
│   ├── loader.ts            # SillyTavern World Info V2/V3 JSON 解析与目录热加载
│   ├── engine.ts            # 关键词/正则/选择性逻辑/递归/Sticky/Cooldown/互斥组/Token 预算引擎
│   └── types.ts
├── memory/
│   ├── forgetting.ts        # 艾宾浩斯遗忘曲线、情绪显著性、间隔重复强化、四档清晰度退化
│   ├── retriever.ts         # 中英混合分词检索 + 参与者加权 + 沉睡线索唤醒 + 一跳联想扩散
│   ├── extractor.ts         # agy-cli 结构化 JSON Schema 记忆提炼 + 本地零开销启发式降级
│   ├── store.ts             # 零原生依赖原子化 JSON 持久化（按群隔离）
│   ├── manager.ts           # 群聊记忆全生命周期管理（观察、召回、提炼、合并、遗忘扫描）
│   └── types.ts
├── prompt/
│   └── assembler.ts         # 类 SillyTavern 分层提示词装配器
├── workspace/
│   └── config.ts            # 全局 + 群工作区配置继承与持久化覆写管理
├── bot/
│   ├── presence.ts          # 拟真水群双态状态机（潜水/活跃）与作息/星期/无聊概率模型
│   ├── affect.ts            # 单群与全局心情/兴趣状态机、群氛围感知、自然平复与离线记忆回顾
│   ├── actions.ts           # 自主互动/心境反馈标签解析与多气泡/引用/@/QQ表情渲染器
│   ├── chat-handler.ts      # Satori 群聊/私聊观察器、潜水短扫、活跃全量扫描与回复执行
│   ├── events.ts            # 戳一戳与贴表情事件联动处理
│   └── commands.ts          # /lg 管理指令集（含 /lg mode 水群状态查看与切换）
└── bridge/
    ├── openai-server.ts     # 本地 OpenAI 兼容 HTTP/SSE 服务
    └── cli.ts               # 独立桥接命令行入口
```

---

## 动态记忆与遗忘机制说明

每条从群聊提炼的记忆节点维护稳定性 $S$（小时），可提取度随时间自然衰减：

$$R(t) = \exp\left(-\frac{\Delta t \cdot \text{rate}}{S}\right)$$

- **初始稳定性分化**：情绪起伏强烈、重要性高、或属于群梗/偏好/关系类的记忆初始稳定性远高于普通流水账；
- **四档渐进退化**：
  - `vivid`（$R \ge 0.60$）：清晰记忆，可直接自然提及细节；
  - `hazy`（$0.25 \le R < 0.60$）：模糊印象，仅向模型提供压缩后的 `gist`，让角色像真人一样说出“我好像隐约记得…”；
  - `dormant`（$0.08 \le R < 0.25$）：沉睡记忆，平时不再主动浮现，但当群聊出现强相关关键词时会被**线索唤醒**（“经你一说我突然想起来了”）；
  - `forgotten`（$R < 0.08$）：在定期维护扫描时归档遗忘（已 `pin` 的核心记忆永久豁免）。
- **间隔重复强化（Spacing Effect）**：短时间连续刷屏提及几乎不增加长期稳定性，但在记忆开始淡忘的黄金间隔被自然提起时，稳定性显著提升，逐步固化为长期记忆。
- **冲突更新（Superseding）**：当群友改变偏好或新事实推翻旧事实时，旧记忆被标记覆盖并加速衰减，避免“新旧记忆打架”。

---

## 群聊管理指令

| 指令 | 说明 |
| --- | --- |
| `lg help` | 查看指令帮助 |
| `lg status` | 查看 `agy-cli` 状态、当前群工作区覆写、水群状态/窥屏概率、人设、世界书与本群/全局记忆统计 |
| `lg ws [status\|list\|set <项> <值>\|unset <项>\|reset]` | 查看或单独覆写当前群的 AI 活跃度/心境/互动配置（未覆写项自动继承全局） |
| `lg mode [status\|active\|lurk\|scan]` | 查看当前群潜水/活跃状态与概率拆解、手动切活跃/潜水，或立即触发一次窥屏扫描 |
| `lg mood [status\|reflect\|set [global] <心情> <兴趣>\|reset]` | 查看当前群与全局心情/兴趣与近期回忆感想、手动触发离线记忆回顾或调节心境数值 |
| `lg models` | 实时运行 `agy models` 获取可用模型列表 |
| `lg persona [预设名\|描述\|reset]` | 查看、切换或临时修改当前群人设 |
| `lg style [风格名\|语气\|reset]` | 切换当前群语言风格（内置 `casual`/`witty`/`gentle`/`scholarly`/`nyan`） |
| `lg lore <list\|reload\|mount\|unmount\|test>` | 查看、热重载、按群挂载/卸载或测试 SillyTavern 世界书触发 |
| `lg memory <stats\|list\|search\|remember\|pin\|forget\|promote\|global\|consolidate\|sweep\|profile>` | 查看本群与全局记忆统计、搜索、手动记录/固定/遗忘、手动升至全局、管理全局工作区或提炼记忆 |
| `lg reset` | 清空当前群短期工作记忆缓冲（保留长期记忆与群友档案） |

---

## 示例配置

- 人设与风格预设示例：[`examples/persona-lillia.json`](./examples/persona-lillia.json)
- SillyTavern V2/V3 世界书示例：[`examples/lorebook-example.json`](./examples/lorebook-example.json)

将自定义的 `.json` 文件放入插件数据目录下的 `personas/` 或 `lorebooks/` 文件夹，执行 `lg lore reload` 即可热加载生效。

## License

MIT + NO CLAUDE License (MITNC-1.0, `LicenseRef-MITNC-1.0`) — 详见 [LICENSE](./LICENSE)。

> **模型接入策略**：为贯彻 MITNC-1.0 协议要求，本插件在 `agy-cli` 驱动层、`ctx.ai` 服务层、OpenAI 兼容桥接层及 WebUI 模型发现列表中全面阻断 Claude / Anthropic 相关模型（含 `claude` / `anthropic` / `sonnet` / `opus` / `haiku` 等）的发现与调用。
