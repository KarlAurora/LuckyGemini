import type { MemoryNode, MemoryType } from './types.js'

/** Structured privacy & workspace-boundary risk categories detected before global promotion or cross-group recall. */
export type GlobalPrivacyCategory =
  | 'pii_contact'
  | 'secret_credential'
  | 'explicit_confidential'
  | 'sensitive_personal'
  | 'private_dm_scope'
  | 'group_scoped_context'
  | 'ephemeral_trivial'

/** Overall verdict returned by the global memory safety guard. */
export type GlobalPrivacySeverity = 'allow' | 'block_scope' | 'block_privacy'

/** Assessment result explaining whether a candidate memory/fact is safe for cross-group global memory. */
export interface GlobalPrivacyAssessment {
  allowedForAuto: boolean
  allowedForManualWithoutForce: boolean
  severity: GlobalPrivacySeverity
  categories: GlobalPrivacyCategory[]
  reasons: string[]
}

/** Allowed memory types for automatic / AI-triggered global promotion (never group jokes, reflections, or casual episodes). */
export const AUTO_GLOBAL_PROMOTABLE_TYPES: ReadonlySet<MemoryType> = new Set<MemoryType>([
  'relationship',
  'event',
  'fact',
  'preference',
])

const DIRECT_SCOPE_PREFIX = 'direct:'
const QQ_ID_TAG_STRIP_REGEX = /\[?\b(?:qq|uid|user_id|userid)\s*[:：]\s*[A-Za-z0-9_, -]+\]?/gi
const IDENTITY_PAREN_TAG_STRIP_REGEX =
  /\bqq\s*[:：]\s*[A-Za-z0-9_-]+\s*[（(](?:(?:用户昵称|群昵称|昵称)\s*[:：][^）)]+)[）)]/gi

// 1. Hard PII: phone numbers, ID cards, email, payment/bank accounts, detailed physical addresses, real-name disclosure
const CN_MOBILE_REGEX = /(?<!\d)1[3-9]\d{9}(?!\d)/
const PHONE_CONTEXT_REGEX = /(?:手机号?|电话号?|联系电话|座机|手机|tel|phone)\s*(?:是|为|:|：)?\s*\+?\d[\d\s-]{6,16}\d/i
const CN_ID_CARD_REGEX =
  /(?<!\d)[1-9]\d{5}(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dXx](?!\d)/
const EMAIL_REGEX = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/
const BANK_OR_PAYMENT_REGEX =
  /(?:银行卡号?|卡号|储蓄卡|信用卡|支付宝账号?|微信(?:号|账号)|vx号?|微信号)\s*(?:是|为|:|：)?\s*[A-Za-z0-9_.-]{5,24}/i
const LONG_CARD_NUMBER_REGEX = /(?<!\d)(?:62|4\d|5[1-5])\d{14,17}(?!\d)/
const DETAILED_ADDRESS_REGEX =
  /(?:家庭住址|家庭地址|详细地址|收货地址|快递地址|门牌号|地址\s*(?:是|为|:|：).{2,24}(?:省|市|区|县|路|街|号|栋|室|楼|小区)|住在.{0,12}(?:小区|公寓|街道|路|巷|弄|号楼|栋|单元|室)|(?:省|市|区|县).{1,12}(?:路|街|道|巷|弄|小区|广场|大厦|公寓).{0,10}(?:\d+号|\d+栋|\d+单元|\d+室)|宿舍.{0,6}(?:\d+号?楼|\d{3,4}室?))/
const REAL_NAME_DISCLOSURE_REGEX =
  /(?:真名\s*(?:叫|是|为|:|：)|本名\s*(?:叫|是|为|:|：)|实名\s*(?:叫|是|为|:|：)|身份证(?:上)?叫|大名叫|真实姓名\s*(?:是|为|叫|:|：))\s*[\u4e00-\u9fff·]{2,6}/

// 2. Hard secrets / credentials / internal network endpoints
const API_KEY_TOKEN_REGEX =
  /\b(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})\b/
const PEM_KEY_REGEX = /-----BEGIN [A-Z0-9 ]+ KEY-----/
const PASSWORD_SECRET_REGEX =
  /(?:登录密码|账号密码|开机密码|服务器密码|wifi密码|支付密码|密码(?:是|为|:|：)|验证码(?:是|为|:|：)?\s*\d{4,8}|(?:api[_ -]?key|access[_ -]?key|secret[_ -]?key|client[_ -]?secret|private[_ -]?key|refresh[_ -]?token|sessdata|cookie)\s*[=＝:：]\s*\S{4,}|(?:私钥|密钥|口令)\s*(?:是|为|:|：)\s*\S{3,})/i
const PRIVATE_IP_ENDPOINT_REGEX =
  /\b(?:192\.168\.\d{1,3}\.\d{1,3}|10\.\d{1,3}\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3})(?::\d{2,5})?\b/

// 3. Explicit confidentiality / do-not-share instructions
const CONFIDENTIAL_REQUEST_REGEX =
  /别告诉(?:别人|大家|其他人|群里|他们)|不要告诉(?:别人|大家|其他人|群里)|别外传|不要外传|别说出去|不要说出去|别传出去|千万别说|帮我保密|请保密|要保密|保密哦|私下说|私下聊|偷偷告诉你|悄悄告诉你|只告诉你|仅限本群|别在(?:别的|其他)群|不要泄露|别泄露|这是秘密/

// 4. Sensitive personal privacy (health, finances, private drama/gossip)
const HEALTH_PRIVACY_REGEX =
  /(?:确诊|诊断为|患有|得了).{0,8}(?:抑郁|焦虑|双相|精神|肿瘤|癌|艾滋|乙肝|心理疾病)|(?:住院|手术|吃精神药|抗抑郁药|心理咨询|看心理医生|病历|体检报告异常|自残|轻生|想自杀)/
const FINANCE_PRIVACY_REGEX =
  /(?:月薪|年薪|工资|收入|存款|负债|欠债|欠款|贷款|网贷|花呗|借呗|信用卡欠).{0,10}(?:\d+[万千百kKwW]?元?|好几万|十几万|几十万)|(?:欠了.{0,8}(?:钱|债|贷款|网贷)|借钱周转|破产了)/
const PRIVATE_DRAMA_REGEX =
  /(?:暗恋|偷偷喜欢|背着.{1,8}说|私下吐槽|说.{1,8}坏话|出轨|劈腿|家暴|父母离婚|家庭矛盾|家庭暴力|分手内幕|讨厌群里(?:的)?)/

// 5. Group-scoped / single-workspace bound references
const GROUP_BOUND_CONTEXT_REGEX =
  /(?:本群|这个群|咱们群|咱群|群里|群内|群主|群管|管理员|群规|群公告|群名片|群昵称|群号|被禁言|禁言了|踢出群|退群|进群|群友们|群聊|水群|群暗号|群梗|专属暗号|专属秘密|秘密暗号|(?:^|[\s，。])[A-Za-z0-9\u4e00-\u9fff]{1,6}群(?:专属|内部|里|的)|在.{1,10}群(?:里|聊|点|说|发))/

// 6. Ephemeral / trivial daily chatter not worth global storage
const EPHEMERAL_CHATTER_REGEX =
  /(?:今天中午|今天晚上|今晚吃|刚才吃|午饭吃|晚饭吃|点(?:了)?外卖|黄焖鸡|明天早上|待会儿|等一下|一会儿去|这周末去|下周交|打卡|签到|刚起床|准备睡觉|去洗澡|摸鱼中|在摸鱼)/

const CATEGORY_LABELS: Record<GlobalPrivacyCategory, string> = {
  pii_contact: '个人隐私/联系方式/住址/实名信息',
  secret_credential: '密码/密钥/Token/内网凭证',
  explicit_confidential: '明确要求保密或私下告知的内容',
  sensitive_personal: '敏感个人隐私（健康/财务/情感八卦）',
  private_dm_scope: '来自一对一私聊（默认禁止跨群同步）',
  group_scoped_context: '单群专属语境/群梗/群内事件',
  ephemeral_trivial: '短期琐碎日常或临时计划',
}

/** Formats human-readable Chinese labels for a list of detected privacy/scope categories. */
export function formatPrivacyCategoryLabels(categories: readonly GlobalPrivacyCategory[]): string[] {
  return categories.map((category) => CATEGORY_LABELS[category] ?? category)
}

function stripIdentityTagsForNumericChecks(text: string): string {
  return text.replace(QQ_ID_TAG_STRIP_REGEX, ' ')
}

/**
 * Evaluates whether a piece of memory text (plus optional metadata and source scope)
 * is safe and appropriate to ascend into or be shared via the Global Memory Workspace.
 */
export function assessGlobalPromotionSafety(params: {
  summary: string
  gist?: string
  entities?: readonly string[]
  type?: MemoryType
  sourceGroupId?: string
  /** If true, allows private-chat (`direct:*`) origins when content itself has no privacy risk. */
  allowDirectSource?: boolean
  /** If true, skips ephemeral/non-durable type checks (used for owner manual promotion checks). */
  isManual?: boolean
}): GlobalPrivacyAssessment {
  const combinedText = [params.summary, params.gist ?? '', ...(params.entities ?? [])]
    .filter(Boolean)
    .join(' ')
    .trim()
  const numericSafeText = stripIdentityTagsForNumericChecks(combinedText)
  const scopeSafeText = combinedText.replace(IDENTITY_PAREN_TAG_STRIP_REGEX, ' ')

  const categories = new Set<GlobalPrivacyCategory>()
  const reasons: string[] = []

  const addFinding = (category: GlobalPrivacyCategory, reason: string) => {
    categories.add(category)
    if (!reasons.includes(reason)) reasons.push(reason)
  }

  // Hard privacy checks (block BOTH automatic and unforced manual promotion)
  if (
    CN_MOBILE_REGEX.test(numericSafeText) ||
    PHONE_CONTEXT_REGEX.test(numericSafeText) ||
    CN_ID_CARD_REGEX.test(numericSafeText) ||
    EMAIL_REGEX.test(combinedText) ||
    BANK_OR_PAYMENT_REGEX.test(numericSafeText) ||
    LONG_CARD_NUMBER_REGEX.test(numericSafeText) ||
    DETAILED_ADDRESS_REGEX.test(combinedText) ||
    REAL_NAME_DISCLOSURE_REGEX.test(combinedText)
  ) {
    addFinding('pii_contact', '包含疑似手机号、身份证、邮箱、账号、详细住址或真实姓名等个人隐私')
  }

  if (
    API_KEY_TOKEN_REGEX.test(combinedText) ||
    PEM_KEY_REGEX.test(combinedText) ||
    PASSWORD_SECRET_REGEX.test(combinedText) ||
    PRIVATE_IP_ENDPOINT_REGEX.test(numericSafeText)
  ) {
    addFinding('secret_credential', '包含疑似密码、API Key、Token、Cookie 或内网地址等敏感凭证')
  }

  if (CONFIDENTIAL_REQUEST_REGEX.test(combinedText)) {
    addFinding('explicit_confidential', '包含明确要求保密、私下告知或仅限本群的约束语')
  }

  if (
    HEALTH_PRIVACY_REGEX.test(combinedText) ||
    FINANCE_PRIVACY_REGEX.test(combinedText) ||
    PRIVATE_DRAMA_REGEX.test(combinedText)
  ) {
    addFinding('sensitive_personal', '涉及健康病历、薪资负债或私密情感/八卦等敏感隐私')
  }

  if (
    !params.allowDirectSource &&
    params.sourceGroupId &&
    params.sourceGroupId.startsWith(DIRECT_SCOPE_PREFIX)
  ) {
    addFinding('private_dm_scope', '来源于一对一私聊工作区，默认禁止上升至跨群全局记忆')
  }

  // Scope & durability checks (block automatic/AI promotion; warn on manual audit)
  if (GROUP_BOUND_CONTEXT_REGEX.test(scopeSafeText)) {
    addFinding('group_scoped_context', '包含本群/群主/群规/暗号等单群专属语境，不适合跨群共享')
  }

  if (params.type && !AUTO_GLOBAL_PROMOTABLE_TYPES.has(params.type)) {
    if (params.type === 'inside_joke' || params.type === 'reflection') {
      addFinding('group_scoped_context', `记忆类型「${params.type}」属于单群语境/主观碎碎念，不宜自动升至全局`)
    } else if (!params.isManual) {
      addFinding('ephemeral_trivial', `记忆类型「${params.type}」多为短期事件或临时计划，不宜自动升至全局`)
    }
  }

  if (!params.isManual && EPHEMERAL_CHATTER_REGEX.test(combinedText)) {
    addFinding('ephemeral_trivial', '包含短期日常琐事或临时安排线索，无需上升至全局记忆')
  }

  const categoryList = [...categories]
  const hasPrivacyBlock = categoryList.some(
    (category) =>
      category === 'pii_contact' ||
      category === 'secret_credential' ||
      category === 'explicit_confidential' ||
      category === 'sensitive_personal' ||
      category === 'private_dm_scope',
  )
  const hasScopeBlock = categoryList.some(
    (category) => category === 'group_scoped_context' || category === 'ephemeral_trivial',
  )

  const severity: GlobalPrivacySeverity = hasPrivacyBlock
    ? 'block_privacy'
    : hasScopeBlock
      ? 'block_scope'
      : 'allow'

  return {
    allowedForAuto: severity === 'allow',
    allowedForManualWithoutForce: !hasPrivacyBlock,
    severity,
    categories: categoryList,
    reasons,
  }
}

/**
 * Convenience wrapper assessing an existing `MemoryNode` for cross-group safety.
 */
export function assessMemoryNodeForGlobal(
  node: Pick<MemoryNode, 'summary' | 'gist' | 'entities' | 'type' | 'sourceGroupId' | 'groupId'>,
  options: { allowDirectSource?: boolean; isManual?: boolean; sourceGroupIdOverride?: string } = {},
): GlobalPrivacyAssessment {
  const sourceGroupId =
    options.sourceGroupIdOverride ??
    node.sourceGroupId ??
    (node.groupId !== '__global__' ? node.groupId : undefined)
  return assessGlobalPromotionSafety({
    summary: node.summary,
    gist: node.gist,
    entities: node.entities,
    type: node.type,
    sourceGroupId,
    allowDirectSource: options.allowDirectSource,
    isManual: options.isManual,
  })
}

/**
 * Checks whether a single profile text item (trait, interest, fact, note, event reason)
 * is safe to carry into the cross-group Global Memory Workspace.
 */
export function isProfileSnippetSafeForGlobal(text: string): boolean {
  const trimmed = text.trim()
  if (!trimmed) return false
  const assessment = assessGlobalPromotionSafety({
    summary: trimmed,
    allowDirectSource: true,
    isManual: false,
  })
  return assessment.allowedForAuto
}
