/**
 * 结构化输出用的 JSON Schema 子集，与 DSH 的约定一致：
 * 只支持 type、oneOf、properties、required、布尔型 additionalProperties、items、
 * 标量的 enum / const，外加 description / title / default / examples 四种注解。
 * 超出子集的关键字 DSH 会在启动时拒绝，所以这里在加载阶段就查出来。
 */

const SCALAR_TYPES = new Set(['string', 'number', 'integer', 'boolean', 'null'])
const ALL_TYPES = new Set(['object', 'array', ...SCALAR_TYPES])
const SUPPORTED_KEYS = new Set([
  'type',
  'oneOf',
  'properties',
  'required',
  'additionalProperties',
  'items',
  'enum',
  'const',
  'description',
  'title',
  'default',
  'examples',
])

export interface JsonSchema {
  readonly type?: 'object' | 'array' | 'string' | 'number' | 'integer' | 'boolean' | 'null'
  readonly oneOf?: readonly JsonSchema[]
  readonly properties?: Readonly<Record<string, JsonSchema>>
  readonly required?: readonly string[]
  readonly additionalProperties?: boolean
  readonly items?: JsonSchema
  readonly enum?: readonly (string | number | boolean | null)[]
  readonly const?: string | number | boolean | null
  readonly description?: string
  readonly title?: string
  readonly default?: unknown
  readonly examples?: unknown
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** 检查一份 schema 是否落在支持的子集内，返回所有违规（空数组表示合格）。 */
export function schemaViolations(node: unknown, path = '$'): string[] {
  if (!isRecord(node)) return [`${path}: schema 必须是对象`]
  const out: string[] = []
  for (const key of Object.keys(node)) {
    if (!SUPPORTED_KEYS.has(key)) out.push(`${path}: 不支持的关键字 ${key}`)
  }

  const type = node.type
  if (type !== undefined && (typeof type !== 'string' || !ALL_TYPES.has(type))) {
    out.push(`${path}: 不支持的 type ${JSON.stringify(type) ?? ''}`)
  }
  if (type !== undefined && node.oneOf !== undefined) out.push(`${path}: type 与 oneOf 不能同时出现`)

  const onlyWith = (owner: string | undefined, keys: readonly string[], ownerName: string): void => {
    if (type === owner) return
    for (const key of keys) {
      if (node[key] !== undefined) out.push(`${path}: ${key} 只能用在 ${ownerName} 上`)
    }
  }
  onlyWith('object', ['properties', 'required', 'additionalProperties'], 'object')
  onlyWith('array', ['items'], 'array')
  if (!(typeof type === 'string' && SCALAR_TYPES.has(type))) onlyWith(undefined, ['enum', 'const'], '标量')
  if (node.additionalProperties !== undefined && typeof node.additionalProperties !== 'boolean') {
    out.push(`${path}: additionalProperties 只能是布尔值`)
  }

  if (node.properties !== undefined) {
    if (!isRecord(node.properties)) out.push(`${path}.properties: 必须是对象`)
    else for (const [name, child] of Object.entries(node.properties)) out.push(...schemaViolations(child, `${path}.properties.${name}`))
  }
  if (node.required !== undefined) {
    if (!Array.isArray(node.required) || node.required.some((name) => typeof name !== 'string')) {
      out.push(`${path}.required: 必须是字符串数组`)
    } else if (isRecord(node.properties)) {
      for (const name of node.required as string[]) {
        if (!(name in node.properties)) out.push(`${path}.required: ${name} 没有出现在 properties 里`)
      }
    }
  }
  if (node.items !== undefined) out.push(...schemaViolations(node.items, `${path}.items`))
  if (node.oneOf !== undefined) {
    if (!Array.isArray(node.oneOf) || node.oneOf.length < 2) out.push(`${path}.oneOf: 至少两个分支`)
    else node.oneOf.forEach((branch, index) => out.push(...schemaViolations(branch, `${path}.oneOf[${index}]`)))
  }
  return out
}

function matchesType(type: NonNullable<JsonSchema['type']>, value: unknown): boolean {
  switch (type) {
    case 'object':
      return isRecord(value)
    case 'array':
      return Array.isArray(value)
    case 'string':
      return typeof value === 'string'
    case 'number':
      return typeof value === 'number' && Number.isFinite(value)
    case 'integer':
      return typeof value === 'number' && Number.isInteger(value)
    case 'boolean':
      return typeof value === 'boolean'
    case 'null':
      return value === null
  }
}

/** 按子集校验一个值，返回所有违规（空数组表示合格）。 */
export function validateValue(schema: JsonSchema, value: unknown, path = '$'): string[] {
  const out: string[] = []
  if (schema.type !== undefined && !matchesType(schema.type, value)) {
    return [`${path}: 应为 ${schema.type}，实际是 ${value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value}`]
  }
  if (schema.enum !== undefined && !schema.enum.some((option) => option === value)) {
    out.push(`${path}: 取值必须是 ${schema.enum.map((option) => JSON.stringify(option)).join(' / ')}`)
  }
  if (schema.const !== undefined && schema.const !== value) {
    out.push(`${path}: 必须等于 ${JSON.stringify(schema.const)}`)
  }
  if (schema.oneOf !== undefined) {
    const hits = schema.oneOf.filter((branch) => validateValue(branch, value, path).length === 0)
    if (hits.length !== 1) out.push(`${path}: 必须恰好符合 oneOf 的一个分支，实际符合 ${hits.length} 个`)
  }
  if (isRecord(value) && schema.properties !== undefined) {
    for (const [name, child] of Object.entries(schema.properties)) {
      if (name in value) out.push(...validateValue(child, value[name], `${path}.${name}`))
    }
  }
  if (isRecord(value) && schema.required !== undefined) {
    for (const name of schema.required) {
      if (!(name in value)) out.push(`${path}.${name}: 缺少必填字段`)
    }
  }
  if (isRecord(value) && schema.additionalProperties === false && schema.properties !== undefined) {
    for (const name of Object.keys(value)) {
      if (!(name in schema.properties)) out.push(`${path}.${name}: 契约里没有这个字段`)
    }
  }
  if (Array.isArray(value) && schema.items !== undefined) {
    value.forEach((item, index) => out.push(...validateValue(schema.items as JsonSchema, item, `${path}[${index}]`)))
  }
  return out
}
