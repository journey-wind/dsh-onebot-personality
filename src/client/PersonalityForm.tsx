import { useEffect, useId, useRef, useState } from 'react';
import type S from '@deepseek-ai/schemastery';
import type { ConfigPageForm } from '@deepseek-ai/dsh-client-ui-plugin-manager/client';
import { PlainConfig, parseConfig } from '../config.js';
import { at, canSave, checkDraft, editDraft, editToken, isConflict, resetDraft, startDraft } from './draft.js';
import type { Draft, Json, Path } from './draft.js';
import { errorText, fieldLabel, sectionHints } from './copy.js';

const sections = Object.keys(PlainConfig.dict!);
interface Editor {
  value: Json;
  user: unknown;
  disabled: boolean;
  zh: boolean;
  change: (path: Path, value: Json) => void;
  reset: (path: Path) => void;
  token: (text: string) => void;
  tokenAction: 'keep' | 'set' | 'empty' | 'inherit';
}
const parseTools = (text: string) => text.split(',').map(name => name.trim()).filter(Boolean);
function ToolAllowlist({ id, disabled, value, change, zh }: {
  id: string; disabled: boolean; value: unknown; change: (names: string[]) => void; zh: boolean;
}) {
  const names = Array.isArray(value) ? value as string[] : [];
  const encoded = JSON.stringify(names);
  const [text, setText] = useState(() => names.join(', '));
  useEffect(() => {
    // Preserve the comma/spaces being typed; only external changes replace the draft.
    setText(current => JSON.stringify(parseTools(current)) === encoded ? current : (JSON.parse(encoded) as string[]).join(', '));
  }, [encoded]);
  return <textarea id={id} disabled={disabled} aria-describedby={`${id}-hint`} rows={4}
    value={text} placeholder={zh ? '用英文逗号分隔，例如 web_search, web_fetch' : 'Comma-separated, e.g. web_search, web_fetch'}
    onChange={event => { setText(event.target.value); change(parseTools(event.target.value)); }} />;
}
function Field({ schema, path, editor }: { schema: S; path: Path; editor: Editor }) {
  const id = useId();
  const { zh, disabled } = editor;
  const text = (cn: string, en: string) => zh ? cn : en;
  const key = path.at(-1)!;
  const label = fieldLabel(key, zh);
  const value = at(editor.value, path);
  const isSecret = schema.meta.role === 'secret';
  const hint = zh && typeof schema.meta.description === 'string' ? schema.meta.description : '';
  const overridden = at(editor.user, path) !== undefined;
  const reset = <button type="button" className="obp-link" disabled={disabled} onClick={() => editor.reset(path)}>
    {text('恢复继承', 'Inherit')}
  </button>;
  if (schema.type === 'object') {
    return <details className="obp-group" open={path.length === 1 || undefined}>
      <summary>{label}</summary>
      <div className="obp-fields">{Object.entries(schema.dict ?? {}).map(([name, child]) =>
        <Field key={name} schema={child} path={[...path, name]} editor={editor} />)}</div>
    </details>;
  }
  if (schema.type === 'array' && schema.inner?.type === 'object') {
    const list = Array.isArray(value) ? value : [];
    const add = () => {
      let item: Json;
      if (key === 'personalities') {
        const defaults = parseConfig().personalities[0]!;
        let n = list.length + 1;
        while (list.some(p => at(p, ['id']) === `personality-${n}`)) n++;
        item = { ...structuredClone(defaults), id: `personality-${n}`, name: text(`人格 ${n}`, `Personality ${n}`), aliases: [] } as unknown as Json;
      } else item = { id: '', personalityId: String(at(editor.value, ['bindings', 'defaultPersonalityId']) ?? '') };
      editor.change(path, [...list, item]);
    };
    return <section className="obp-array" aria-label={label}>
      <div className="obp-row"><strong>{label} · {list.length}</strong>{reset}</div>
      {list.length === 0 && <p className="obp-muted">{text('暂无条目。', 'No entries yet.')}</p>}
      {list.map((item, i) => <div className="obp-array-item" key={i}>
        <div className="obp-row"><strong>{String(at(item, ['name']) ?? at(item, ['id']) ?? `#${i + 1}`)}</strong>
          <button type="button" className="obp-link obp-danger" disabled={disabled} onClick={() => editor.change(path, list.filter((_, index) => index !== i))}>
            {text('移除', 'Remove')} #{i + 1}
          </button></div>
        <div className="obp-fields">{Object.entries(schema.inner!.dict ?? {}).map(([name, child]) =>
          <Field key={name} schema={child} path={[...path, String(i), name]} editor={editor} />)}</div>
      </div>)}
      <button type="button" disabled={disabled || list.length >= (schema.meta.max ?? Infinity)} onClick={add}>
        + {text('添加', 'Add')} {label}
      </button>
    </section>;
  }
  const choices = schema.type === 'union' ? (schema.list ?? []).filter(node => node.type === 'const').map(node => String(node.value)) : [];
  const linkedPersonality = ['personalityId', 'defaultPersonalityId'].includes(key);
  const common = { id, disabled, 'aria-describedby': `${id}-hint` };
  const choicesText = (choice: string) => !zh ? choice : ({
    inherit: '继承上层路由', explicit: '显式指定模型', 'source-restricted': '按来源隔离（推荐）',
    'fully-shared': '完全共享（需安全确认）', 'metadata-only': '仅元数据', bearer: 'Bearer 令牌',
  } as Record<string, string>)[choice] ?? choice;
  let control;
  if (isSecret) control = <>
    <input {...common} type="password" autoComplete="new-password" value={String(value ?? '')}
      placeholder={text('留空保持现有令牌，不显示已保存值', 'Leave blank to keep the stored token')}
      onChange={event => editor.token(event.target.value)} />
    <p className="obp-muted" role="status">{editor.tokenAction === 'empty'
      ? text('保存后将写入空令牌，覆盖已有或继承的值。', 'Saving will explicitly replace the token with an empty value.')
      : editor.tokenAction === 'inherit'
        ? text('保存后恢复继承；上层若有令牌，仍会生效。', 'Saving will restore inheritance; an inherited token may still apply.')
        : editor.tokenAction === 'set'
          ? text('保存后将替换令牌。', 'Saving will replace the token.')
          : text('未修改令牌；已保存值不会回显。', 'Token unchanged; stored values are never echoed.')}</p>
    <div className="obp-row"><span className="obp-muted">{text('只写字段；不会回显或持久保存在浏览器。', 'Write-only; never echoed or persisted in the browser.')}</span>
      <button type="button" className="obp-link obp-danger" disabled={disabled} onClick={() => editor.change(path, '')}>
        {text('清空令牌', 'Empty token')}
      </button>{reset}</div>
  </>;
  else if (schema.type === 'boolean') control = <label className="obp-checkbox">
    <input {...common} type="checkbox" checked={value === true} onChange={event => editor.change(path, event.target.checked)} />
    <span>{value === true ? text('已开启', 'On') : text('已关闭', 'Off')}</span>
  </label>;
  else if (choices.length || linkedPersonality) {
    const values = linkedPersonality && Array.isArray(at(editor.value, ['personalities']))
      ? (at(editor.value, ['personalities']) as Json[]).map(item => String(at(item, ['id']) ?? '')) : choices;
    control = <select {...common} value={String(value ?? '')} onChange={event => editor.change(path, event.target.value)}>
      {!values.includes(String(value ?? '')) && <option value={String(value ?? '')}>{String(value ?? '') || text('请选择', 'Choose')}</option>}
      {values.map((choice, i) => <option key={`${choice}-${i}`} value={choice}>{choicesText(choice)}</option>)}
    </select>;
  } else if (schema.type === 'const') control = <input {...common} value={String(schema.value)} readOnly />;
  else if (schema.type === 'number') control = <input {...common} type="number" min={schema.meta.min} max={schema.meta.max} step={schema.meta.step ?? 1}
    value={typeof value === 'number' || typeof value === 'string' ? value : ''}
    onChange={event => editor.change(path, event.target.value === '' ? '' : Number(event.target.value))} />;
  else if (key === 'allowedTools' && schema.type === 'array') control = <ToolAllowlist
    id={id} disabled={disabled} value={value} zh={zh} change={names => editor.change(path, names)} />;
  else if (schema.type === 'array') control = <textarea {...common} rows={4} value={Array.isArray(value) ? value.join('\n') : ''}
    placeholder={text('每行一项', 'One item per line')}
    onChange={event => editor.change(path, event.target.value.split(/\r?\n/).filter(line => line !== ''))} />;
  else if (['systemPrompt', 'background', 'style'].includes(key)) control = <textarea {...common} rows={key === 'systemPrompt' ? 5 : 3}
    value={String(value ?? '')} onChange={event => editor.change(path, event.target.value)} />;
  else control = <input {...common} type="text" autoComplete="off" value={String(value ?? '')}
    onChange={event => editor.change(path, event.target.value)} />;
  return <div className={`obp-field${isSecret ? ' obp-secret' : ''}`}>
    <div className="obp-row"><label htmlFor={id}>{label}</label>
      {!isSecret && overridden && <span className="obp-muted">{text('已覆盖', 'Override')}</span>}
      {!isSecret && schema.type !== 'const' && reset}
    </div>
    {control}
    <p id={`${id}-hint`} className="obp-hint">{hint || <code>{path.join('.')}</code>}</p>
    {key === 'allowedTools' && <p className="obp-alert" role="note">{text(
      '填写具体工具名（如 read、write、edit、pwsh），不是插件或分组 ID（tool-fs、persistent-shell、compaction）。文件与命令工具需在“回复执行”中选择提供这些能力的 Agent preset（如 standard）。仅开放白名单工具。直接开放 knowledge_* 不经过插件来源过滤；写入、网络及后台工具可能产生不可回滚的副作用。',
      'Enter tool names (read, write, edit, pwsh), not plugin or group IDs (tool-fs, persistent-shell, compaction). For file and shell tools, select an Agent preset such as standard under Reply Execution. Only listed tools are allowed. Direct knowledge_* tools access Host knowledge without plugin source filtering; write, network and background tools may have irreversible side effects.',
    )}</p>}
  </div>;
}

export function PersonalityForm({ form, zh }: { form: ConfigPageForm | undefined; zh: boolean }) {
  const [active, setActive] = useState('onebot');
  const [draft, setDraft] = useState<Draft>();
  const [saving, setSaving] = useState(false);
  const [uncertain, setUncertain] = useState(false);
  const [notice, setNotice] = useState('');
  const [enableConfirmed, setEnableConfirmed] = useState(false);
  const mounted = useRef(true);
  const saveLock = useRef(false);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const text = (cn: string, en: string) => zh ? cn : en;
  const state = form?.state;
  if (!state || state.status !== 'ready' || !state.value || state.revision === undefined) {
    return <p role="status">{state?.status === 'loading' ? text('正在读取配置…', 'Loading configuration…') : text('Host 未提供此行的可编辑配置。请检查权限及插件状态。', 'The Host has not exposed this row configuration. Check access and plugin availability.')}</p>;
  }
  const visible = draft ?? startDraft(state);
  const disabled = saving || !state.writable;
  const conflict = draft && isConflict(draft, state);
  const validation = draft ? checkDraft(draft).error : undefined;
  const enabling = at(visible.value, ['onebot', 'enabled']) === true && at(visible.original, ['onebot', 'enabled']) !== true;
  const update = (apply: (current: Draft) => Draft) => {
    if (disabled) return;
    setDraft(current => apply(current ?? startDraft(state)));
    setNotice('');
  };
  const tokenOperation = visible.operations.find(op => op.path.join('.') === 'onebot.token');
  const editor: Editor = {
    tokenAction: !tokenOperation ? 'keep' : tokenOperation.op === 'unset' ? 'inherit' : tokenOperation.value === '' ? 'empty' : 'set',
    value: visible.value, user: state.user, zh, disabled,
    change: (path, value) => update(current => editDraft(current, path, value)),
    reset: path => update(current => resetDraft(current, path)),
    token: value => update(current => editToken(current, value)),
  };
  const discard = () => { setDraft(undefined); setNotice(''); setEnableConfirmed(false); };
  const save = async () => {
    if (!form || saveLock.current || uncertain || !canSave(draft, state) || !draft || (enabling && !enableConfirmed)) return;
    saveLock.current = true;
    setSaving(true); setNotice('');
    try {
      const accepted = await form.mutate(draft.operations, draft.revision);
      if (!mounted.current) return;
      if (accepted) { setDraft(undefined); setEnableConfirmed(false); setNotice(text('配置已保存。运行情况请以 Host 状态为准。', 'Configuration saved. Check the Host for runtime status.')); }
      else setNotice(text('Host 未接受本次保存（可能是校验、权限或版本冲突）。草稿已保留，请检查或放弃后重做。', 'The Host refused the save (validation, permissions or revision). Drafts were kept; check them or discard and redo.'));
    } catch {
      if (mounted.current) {
        setUncertain(true);
        setNotice(text('连接异常，保存结果未知。请刷新页面核对 Host 配置，勿盲目重试。', 'Connection failed; the save outcome is unknown. Refresh to verify Host values before retrying.'));
      }
    } finally {
      saveLock.current = false;
      if (mounted.current) setSaving(false);
    }
  };
  const configuredEnabled = at(state.value, ['onebot', 'enabled']) === true;
  return <div className="obp-config">
    <div className="obp-overview">
      <div><strong>{text('连接与记忆配置', 'Connection & memory configuration')}</strong>
        <p className="obp-muted">{text('仅保存时写入；离开配置页会丢弃未保存修改。', 'Changes are written only on save. Leaving this page discards unsaved edits.')}</p></div>
      <span className={`obp-badge${configuredEnabled ? ' obp-badge-on' : ''}`}>
        {configuredEnabled ? text('配置：已启用', 'Configured: enabled') : text('配置：已禁用', 'Configured: disabled')}
      </span>
    </div>
    <p className="obp-muted">{text('上方显示已保存的启用配置，不代表 WebSocket 或 Host 的实时运行状态。', 'The badge reflects saved configuration, not live WebSocket or Host status.')}</p>
    {!state.writable && <p className="obp-alert" role="status">{text('当前配置只读，无法保存。', 'This configuration is read-only.')}</p>}
    {conflict && <p className="obp-alert" role="alert">{text('配置已被其他页面或 Host 修改。为避免覆盖，已禁止保存；请放弃修改并重新编辑。', 'Configuration changed elsewhere. Saving is blocked to avoid overwriting it; discard and edit again.')}</p>}
    <div className="obp-layout">
      <nav className="obp-nav" aria-label={text('配置分组', 'Configuration sections')}>
        {sections.map(section => <button type="button" key={section} aria-current={active === section ? 'page' : undefined}
          onClick={() => setActive(section)}>{fieldLabel(section, zh)}</button>)}
      </nav>
      <section className="obp-content" aria-label={fieldLabel(active, zh)}>
        <p className="obp-section-hint">{sectionHints[active]?.[zh ? 0 : 1]}</p>
        <Field key={active} schema={PlainConfig.dict![active]!} path={[active]} editor={editor} />
      </section>
    </div>
    {uncertain && <p className="obp-alert" role="alert">{text('上次保存结果未知，已禁止再次提交。请刷新页面核对配置后再编辑。', 'The last save outcome is unknown. Further saves are blocked; refresh and verify the configuration first.')}</p>}
    {validation && <p className="obp-alert" role="alert">{errorText(validation, zh)}</p>}
    {enabling && <label className="obp-alert obp-checkbox">
      <input type="checkbox" checked={enableConfirmed} disabled={disabled} onChange={event => setEnableConfirmed(event.target.checked)} />
      <span>{text('我已确认允许列表、身份、私有目录及独立授权；保存后 Host 可能立即连接并处理 QQ 消息。', 'I have verified allowlists, identity, private storage and separate authorizations. Saving may immediately connect and process QQ messages.')}</span>
    </label>}
    <div className="obp-actions">
      <span role="status" aria-live="polite">{saving ? text('正在保存…', 'Saving…') : notice || (draft?.operations.length ? text('有未保存的修改', 'Unsaved changes') : text('与 Host 配置同步', 'Synced with Host configuration'))}</span>
      <button type="button" disabled={saving || !draft} onClick={discard}>{text('放弃修改', 'Discard')}</button>
      <button type="button" className="obp-primary" disabled={saving || uncertain || !canSave(draft, state) || (enabling && !enableConfirmed)} onClick={() => { void save(); }}>
        {text('保存配置', 'Save configuration')}
      </button>
    </div>
  </div>;
}
