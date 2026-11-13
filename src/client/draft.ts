import type S from '@deepseek-ai/schemastery';
import { PlainConfig, parseConfig } from '../config.js';
import type { PluginConfig } from '../config.js';

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
export type Path = string[];
export type Operation = { op: 'set'; path: Path; value: Json } | { op: 'unset'; path: Path };
export interface FormSource {
  value: Record<string, unknown> | undefined;
  base: unknown;
  revision: number | undefined;
}
export interface Draft {
  revision: number;
  original: Json;
  value: Json;
  base: Json;
  operations: Operation[];
}
const tokenPath = ['onebot', 'token'];
const samePath = (a: Path, b: Path) => a.length === b.length && a.every((key, i) => key === b[i]);
const prefix = (a: Path, b: Path) => a.length <= b.length && a.every((key, i) => key === b[i]);

export function at(value: unknown, path: Path): unknown {
  let result = value;
  for (const key of path) {
    if (!result || typeof result !== 'object' || !Object.hasOwn(result, key)) return undefined;
    result = (result as Record<string, unknown>)[key];
  }
  return result;
}
function put(root: Json, path: Path, value: Json): void {
  if (!path.length || path.some(key => ['__proto__', 'constructor', 'prototype'].includes(key))) throw new Error('invalid-path');
  let parent = root as Record<string, Json>;
  for (const key of path.slice(0, -1)) {
    if (!parent[key] || typeof parent[key] !== 'object') parent[key] = {};
    parent = parent[key] as Record<string, Json>;
  }
  parent[path.at(-1)!] = structuredClone(value);
}
/** Never seed a credential literal from a Host response, even an incorrectly unredacted one. */
function safeValue(value: unknown): Json {
  const result = structuredClone(value ?? {}) as Json;
  put(result, tokenPath, '');
  return result;
}
export function startDraft(source: FormSource): Draft {
  if (!source.value || source.revision === undefined) throw new Error('form-not-ready');
  const value = safeValue(source.value);
  return { revision: source.revision, original: structuredClone(value), value,
    base: safeValue(source.base), operations: [] };
}
/** An array is one schema field; never send numeric paths to the Host object-path API. */
function writePath(value: Json, path: Path): Path {
  for (let i = 1; i < path.length; i++) if (Array.isArray(at(value, path.slice(0, i)))) return path.slice(0, i);
  return path;
}
export function editDraft(previous: Draft, path: Path, value: Json, reset = false): Draft {
  // Redacted containers cannot be written back without destroying their hidden credentials.
  if (prefix(path, tokenPath) && !samePath(path, tokenPath)) throw new Error('secret-container-write-forbidden');
  const draft = structuredClone(previous);
  const target = writePath(draft.value, path);
  put(draft.value, path, value);
  const op: Operation = reset && samePath(target, path)
    ? { op: 'unset', path: target }
    : { op: 'set', path: target, value: structuredClone(at(draft.value, target)) as Json };
  draft.operations = draft.operations.filter(item => !prefix(target, item.path));
  // Array edits are always coalesced at their outer array root.
  draft.operations.push(op);
  return draft;
}
type ResetValue =
  | { available: true; value: Json }
  | { available: false };



/** 只接受规范的非负数组索引，拒绝 -1、01、1.5 等形式。 */
function isArrayIndex(key: string): boolean {
  return /^(?:0|[1-9][0-9]*)$/.test(key)
    && Number.isSafeInteger(Number(key));
}

/**
 * 根据配置路径定位 schema。
 *
 * 对象属性走 dict，数组索引走 inner。
 * 不检查该索引是否已有实际条目，因此新增的第二、第三个人格
 * 也能取得 aliases、models 等字段的 schema。
 */
export function schemaAtPath(path: Path): S | undefined {
  let schema: S = PlainConfig;

  for (const key of path) {
    if (schema.type === 'object') {
      const fields = schema.dict;

      if (!fields || !Object.hasOwn(fields, key)) {
        return undefined;
      }

      schema = fields[key]!;
      continue;
    }

    if (schema.type === 'array') {
      if (!isArrayIndex(key) || !schema.inner) {
        return undefined;
      }

      schema = schema.inner;
      continue;
    }

    // 叶字段后不能继续访问子路径。
    return undefined;
  }

  return schema;
}

/**
 * 从基础配置读取可继承值。
 *
 * - 普通对象按字段名读取。
 * - 人格、绑定等带 id 的对象数组，按当前条目的稳定 id 匹配。
 * - 不按数字索引匹配对象条目，避免删除或重排后串用其他条目的配置。
 * - 原始值数组按索引读取，例如 aliases[0]。
 * - 没有对应条目或字段时返回 undefined，由调用方尝试 schema 默认值。
 *
 * 返回值可能引用 draft.base；调用方应在写入前 structuredClone。
 */
export function inheritedValueByIdentity(
  draft: Draft,
  path: Path,
): unknown {
  let current: unknown = draft.value;
  let inherited: unknown = draft.base;
  let schema: S = PlainConfig;

  for (const key of path) {
    if (schema.type === 'object') {
      const fields = schema.dict;

      if (!fields || !Object.hasOwn(fields, key)) {
        return undefined;
      }

      current = at(current, [key]);
      inherited = at(inherited, [key]);
      schema = fields[key]!;
      continue;
    }

    if (schema.type === 'array') {
      if (
        !isArrayIndex(key)
        || !schema.inner
        || !Array.isArray(current)
        || !Array.isArray(inherited)
      ) {
        return undefined;
      }

      const currentItem = at(current, [key]);
      const itemSchema = schema.inner;

      if (itemSchema.type === 'object') {
        // 当前支持的人格、群绑定、私聊绑定均以 id 标识条目。
        if (!itemSchema.dict || !Object.hasOwn(itemSchema.dict, 'id')) {
          return undefined;
        }

        const id = at(currentItem, ['id']);

        if (typeof id !== 'string' || id.length === 0) {
          return undefined;
        }

        const matches = inherited.filter(
          item => at(item, ['id']) === id,
        );

        // 没有对应条目，或基础数据中的身份不唯一，都不猜测。
        if (matches.length !== 1) {
          return undefined;
        }

        inherited = matches[0];
      } else {
        inherited = at(inherited, [key]);
      }

      current = currentItem;
      schema = itemSchema;
      continue;
    }

    return undefined;
  }

  return inherited;
}


function resolveResetValue(draft: Draft, path: Path): ResetValue {
  // 人格、绑定数组内部按稳定 id 匹配基础条目。
  // 普通对象路径直接读取基础配置。
  const inherited = inheritedValueByIdentity(draft, path);

  if (inherited !== undefined) {
    return { available: true, value: structuredClone(inherited) as Json };
  }

  const schema = schemaAtPath(path);

  try {
    // 使用 schema 自身的默认值和验证，不猜测字段类型。
    const value = schema?.(undefined);
    return value === undefined
      ? { available: false }
      : { available: true, value: structuredClone(value) as Json };
  } catch {
    // id/name/systemPrompt 等无默认值的必填字段不允许恢复。
    return { available: false };
  }
}

export function resetDraft(previous: Draft, path: Path): Draft {
  const reset = resolveResetValue(previous, path);
  if (!reset.available) return previous;

  return editDraft(previous, path, reset.value, true);
}
/** An untouched/emptied password input preserves the stored secret. Clearing is an explicit action. */
export function editToken(previous: Draft, text: string): Draft {
  if (text !== '') return editDraft(previous, tokenPath, text);
  const draft = structuredClone(previous);
  put(draft.value, tokenPath, '');
  draft.operations = draft.operations.filter(op => !samePath(op.path, tokenPath));
  return draft;
}
export function checkDraft(draft: Draft): { config?: PluginConfig; error?: string } {
  try { return { config: parseConfig(draft.value) }; }
  catch (error) { return { error: error instanceof Error && /^[a-z-]+$/.test(error.message) ? error.message : 'invalid-config-shape' }; }
}
export function isConflict(draft: Draft, source: FormSource): boolean {
  return source.revision !== undefined && draft.revision !== source.revision;
}
export function canSave(draft: Draft | undefined, source: FormSource & { writable: boolean; status: string }): boolean {
  return !!draft?.operations.length && source.status === 'ready' && source.writable && !isConflict(draft, source) && !checkDraft(draft).error;
}
