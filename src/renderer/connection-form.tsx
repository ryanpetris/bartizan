import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { Spec } from '../core/config';
import { builtins, profileIdPattern, type ProfileDraft, type ProfileChanges } from '../shared';
import { Icon, IconButton, Button, NumberField, notNumber, useUnsavedNotice } from './ui';
import { api, store, render, run, describeError, report, profileName, activeConnection, focusConnection } from './store';
import { openModal } from './dialogs';
import { openMenu } from './menu';
import { ClosedDialog, Field, FormDialog, Sections } from './form-dialog';
import { FontPicker, bundledTerminalFont } from './fonts';
import { Select } from './select';
import {
  sections,
  algorithmKeys,
  labels,
  settings,
  setting,
  get,
  set,
  format,
  formatCommand,
  type SectionId,
} from './spec-format';

type Method = NonNullable<NonNullable<Spec['auth']>['method']>;
type FieldValue = {
  mode: string;
  text: string;
  items: string[];
  pending: string;
  defined: boolean;
};
type Definition = {
  kind?: 'choice' | 'list' | 'secret' | 'agent' | 'font';
  choices?: string[];
  boolean?: boolean;
  methods?: Method[];
  number?: [number, number];
  /** Whether a number field has buttons that step it. */
  steps?: boolean;
  unit?: string;
  mono?: boolean;
  /** An empty value is a value of its own, shown with this placeholder. */
  empty?: string;
  placeholder?: string;
  browse?: boolean;
  required?: string;
};
const definitions: Record<string, Definition> = {
  remote_sessions: { kind: 'choice', boolean: true },
  label: {},
  host: { mono: true },
  username: { mono: true, empty: '' },
  port: { number: [1, 65535], steps: false },
  'auth.method': { kind: 'choice', choices: ['auto', 'agent', 'key', 'password', 'keyboard-interactive'] },
  'auth.identity_files': { kind: 'list', placeholder: 'Path', browse: true, methods: ['auto', 'key'] },
  'auth.agent': { kind: 'agent', methods: ['auto', 'agent'] },
  'auth.password': { kind: 'secret', methods: ['auto', 'password'] },
  'auth.passphrase': { kind: 'secret', methods: ['auto', 'key'] },
  'host_keys.policy': { kind: 'choice', choices: ['ask', 'strict', 'accept-new', 'off'] },
  'host_keys.fingerprints': { kind: 'list', placeholder: 'Fingerprint', required: 'Add at least one fingerprint' },
  'host_keys.public_keys': { kind: 'list', placeholder: 'Public key', required: 'Add at least one public key' },
  'terminal.font': { kind: 'font' },
  'terminal.font_size': { number: [8, 32], unit: 'px' },
  'terminal.ligatures': { kind: 'choice', boolean: true },
  'terminal.webgl': { kind: 'choice', boolean: true },
  'terminal.scrollback': { number: [0, 100000], unit: 'lines' },
  'ssh.ConnectTimeout': { number: [0, 86400], unit: 'seconds', steps: false },
  'ssh.ServerAliveInterval': { number: [0, 86400], unit: 'seconds', steps: false },
  'ssh.ServerAliveCountMax': { number: [0, 1000], steps: false },
  'ssh.ForwardAgent': { kind: 'choice', boolean: true },
  'ssh.Compression': { kind: 'choice', boolean: true },
  'ssh.TCPKeepAlive': { kind: 'choice', boolean: true },
  'ssh.AddressFamily': { kind: 'choice', choices: ['any', 'inet', 'inet6'] },
  'ssh.LogLevel': { kind: 'choice', choices: ['QUIET', 'FATAL', 'ERROR', 'INFO', 'VERBOSE'] },
  ...Object.fromEntries(algorithmKeys.map((key) => [`ssh.${key}`, { mono: true, empty: 'OpenSSH Default' }])),
};
const same = (a: unknown, b: unknown): boolean =>
  a === b ||
  (typeof a === 'object' &&
    typeof b === 'object' &&
    a !== null &&
    b !== null &&
    Array.isArray(a) === Array.isArray(b) &&
    Object.keys(a).length === Object.keys(b).length &&
    Object.entries(a).every(([key, value]) => same(value, (b as Record<string, unknown>)[key])));
const idFor = (path: string) => `field-${path.replace(/[^A-Za-z0-9]/g, '-')}`;
function initial(path: string, value: unknown): FieldValue {
  const kind = definitions[path].kind;
  const result: FieldValue = { mode: '', text: '', items: [], pending: '', defined: value !== undefined };
  if (value === undefined) return result;
  if (kind === 'list') {
    result.items = value as string[];
    result.mode = result.items.length ? 'custom' : 'none';
  } else if (kind === 'secret') {
    const secret = value as { source: string; path?: string };
    result.mode = secret.source;
    result.text = secret.path ?? '';
  } else if (kind === 'agent') {
    result.mode = ['SSH_AUTH_SOCK', 'none'].includes(String(value)) ? String(value) : 'path';
    result.text = result.mode === 'path' ? String(value) : '';
  } else if (kind === 'choice') result.mode = String(value);
  else result.text = String(value);
  return result;
}
const listValues = (value: Pick<FieldValue, 'items' | 'pending'>) =>
  value.pending.trim() && !value.items.includes(value.pending.trim())
    ? [...value.items, value.pending.trim()]
    : [...value.items];
function read(path: string, value: FieldValue, baseline: unknown): unknown {
  const def = definitions[path];
  if (def.kind === 'font') return value.defined ? value.text.trim() : undefined;
  if (!def.kind) {
    if (def.number) {
      if (notNumber(value.text)) throw new Error('Enter a number');
      if (!value.text.trim()) return undefined;
      const number = Number(value.text),
        [min, max] = def.number;
      if (!Number.isInteger(number) || number < min || number > max)
        throw new Error(`Enter a whole number from ${min} to ${max}`);
      return number;
    }
    return value.text.trim() || (def.empty !== undefined && value.defined ? '' : undefined);
  }
  if (!value.mode) return undefined;
  if (def.kind === 'choice') return def.boolean ? value.mode === 'true' : value.mode;
  if (def.kind === 'agent') {
    if (value.mode !== 'path') return value.mode;
    if (!value.text.trim()) throw new Error('Enter a socket path');
    return value.text.trim();
  }
  if (def.kind === 'secret') {
    if (value.mode === 'prompt') return { source: 'prompt' };
    if (value.mode === 'literal')
      return value.text === '' && (baseline as { source?: string } | undefined)?.source === 'literal'
        ? { source: 'literal' }
        : { source: 'literal', value: value.text };
    return { source: 'file', path: value.text.trim() };
  }
  if (value.mode === 'none') return [];
  const items = listValues(value);
  if (!items.length && def.required) throw new Error(def.required);
  return items;
}
let opening = false,
  shown: { draft: ProfileDraft; error?: unknown } | undefined;
export function openConnection(profileId?: string, error?: unknown) {
  if (shown || opening) return;
  opening = true;
  void api
    .profileDraft(profileId)
    .then(
      (draft) => {
        if (!shown) {
          shown = { draft, error };
          render();
        }
      },
      (failure) => report('session', failure),
    )
    .finally(() => {
      opening = false;
    });
}
export function ConnectionForm() {
  return shown ? (
    <Editor key={shown.draft.token} draft={shown.draft} initialError={shown.error} />
  ) : (
    <ClosedDialog name="connection" />
  );
}
function ItemList({
  value,
  onChange,
  label,
  placeholder,
  mono = false,
  browse = false,
}: {
  value: Pick<FieldValue, 'items' | 'pending'>;
  onChange(value: Pick<FieldValue, 'items' | 'pending'>): void;
  label: string;
  placeholder: string;
  mono?: boolean;
  browse?: boolean;
}) {
  const input = useRef<HTMLInputElement>(null),
    latest = useRef(value);
  latest.current = value;
  const add = (text: string) => {
    const entry = text.trim(),
      current = latest.current;
    onChange({
      items: entry && !current.items.includes(entry) ? [...current.items, entry] : current.items,
      pending: '',
    });
  };
  return (
    <div className="item-editor">
      <ul className="item-list">
        {value.items.map((item, index) => (
          <li key={item} className="item">
            <span className={`item-text${mono ? ' mono' : ''}`}>{item}</span>
            <IconButton
              icon="close"
              label={`Remove ${item}`}
              onClick={() => {
                onChange({ ...value, items: value.items.filter((_, i) => i !== index) });
                input.current!.focus();
              }}
            />
          </li>
        ))}
      </ul>
      <div className="item-add">
        <input
          ref={input}
          className={`input${mono ? ' mono' : ''}`}
          type="text"
          placeholder={placeholder}
          aria-label={label}
          autoComplete="off"
          spellCheck={false}
          value={value.pending}
          onChange={(e) => onChange({ ...value, pending: e.target.value })}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              add(value.pending);
            }
          }}
        />
        <Button
          onClick={() => {
            add(value.pending);
            input.current!.focus();
          }}
        >
          Add
        </Button>
        {browse && store.state.capabilities.nativeFilePicker && (
          <Button
            className="browse"
            onClick={() =>
              void api.chooseFile().then((file) => {
                if (file) add(file);
              })
            }
          >
            Browse…
          </Button>
        )}
      </div>
    </div>
  );
}
/** Adds trimmed tags that are new without regard to case, keeping each tag's first spelling. */
function addTags(items: string[], entries: string[]) {
  const result = [...items];
  for (const entry of entries.map((text) => text.trim()))
    if (entry && !result.some((item) => item.toLowerCase() === entry.toLowerCase())) result.push(entry);
  return result;
}
/**
 * Tags as chips beside the text of the next one. Enter adds the text as a tag, and so does leaving the field; Backspace
 * in an empty field takes the last tag back into it. Pasted lines become a tag each.
 */
function TagEditor({
  value,
  onChange,
  id,
}: {
  value: Pick<FieldValue, 'items' | 'pending'>;
  onChange(value: Pick<FieldValue, 'items' | 'pending'>): void;
  id: string;
}) {
  const input = useRef<HTMLInputElement>(null);
  const add = (entries: string[]) => onChange({ items: addTags(value.items, entries), pending: '' });
  return (
    <div
      className="input tag-editor"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) {
          event.preventDefault();
          input.current!.focus();
        }
      }}
    >
      {value.items.map((tag, index) => (
        <span key={tag} className="tag-chip">
          <span className="tag-chip-text">{tag}</span>
          <button
            type="button"
            className="tag-chip-remove"
            tabIndex={-1}
            aria-label={`Remove ${tag}`}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => {
              onChange({ ...value, items: value.items.filter((_, i) => i !== index) });
              input.current!.focus();
            }}
          >
            <Icon name="close" />
          </button>
        </span>
      ))}
      <input
        ref={input}
        id={id}
        type="text"
        placeholder={value.items.length ? '' : 'Tag'}
        autoComplete="off"
        spellCheck={false}
        value={value.pending}
        onChange={(e) => onChange({ ...value, pending: e.target.value })}
        onBlur={() => {
          if (value.pending.trim()) add([value.pending]);
        }}
        onPaste={(e) => {
          const text = e.clipboardData.getData('text');
          if (!text.includes('\n')) return;
          e.preventDefault();
          // The pasted text replaces the selection, and the text after it joins the last pasted line.
          const { selectionStart: start, selectionEnd: end } = e.currentTarget;
          add((value.pending.slice(0, start!) + text + value.pending.slice(end!)).split(/\r?\n/));
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && value.pending.trim()) {
            e.preventDefault();
            add([value.pending]);
          } else if (e.key === 'Backspace' && !value.pending && value.items.length) {
            e.preventDefault();
            onChange({ items: value.items.slice(0, -1), pending: value.items.at(-1)! });
          }
        }}
      />
    </div>
  );
}
function Control({
  path,
  value,
  update,
  inherited,
  inheritLabel,
  baseline,
  method,
  error,
}: {
  path: string;
  value: FieldValue;
  update(patch: Partial<FieldValue>): void;
  inherited: unknown;
  inheritLabel: string;
  baseline: unknown;
  method: Method;
  error?: string;
}) {
  const def = definitions[path],
    id = idFor(path),
    label = setting(path)[1];
  const validity = { 'aria-invalid': error ? true : undefined, 'aria-describedby': error ? `${id}-error` : undefined };
  const host = useRef<HTMLDivElement>(null);
  const focusDetail = () =>
    requestAnimationFrame(() => host.current?.querySelector<HTMLInputElement>('input:not([hidden])')?.focus());
  const select = (options: [string, string][], extra?: (mode: string) => void) => (
    <Select
      {...validity}
      id={id}
      name={path}
      value={value.mode}
      options={[{ value: '', label: inheritLabel }, ...options.map(([key, text]) => ({ value: key, label: text }))]}
      onChange={(mode) => {
        update({ mode });
        extra?.(mode);
      }}
    />
  );
  if (!def.kind) {
    // A number shows what it takes without a value of its own: the default's, or the built-in one.
    const fallback = inherited ?? (def.number ? get(builtins, path) : undefined);
    const placeholder = def.empty !== undefined && value.defined ? def.empty : format(path, fallback) || def.empty;
    const input = def.number ? (
      <NumberField
        {...validity}
        id={id}
        name={path}
        min={def.number[0]}
        max={def.number[1]}
        steps={def.steps}
        value={value.text}
        placeholder={placeholder}
        onValue={(text) => update({ text, defined: true })}
      />
    ) : (
      <input
        {...validity}
        id={id}
        name={path}
        className={`input${def.mono ? ' mono' : ''}`}
        type="text"
        autoComplete="off"
        spellCheck={false}
        value={value.text}
        placeholder={placeholder}
        aria-required={(path === 'host' && inherited === undefined) || undefined}
        onChange={(e) => update({ text: e.target.value, defined: true })}
      />
    );
    return def.unit ? (
      <div className="with-unit">
        {input}
        <span className="unit">{def.unit}</span>
      </div>
    ) : (
      input
    );
  }
  if (def.kind === 'font')
    return (
      <FontPicker
        error={error}
        id={id}
        name={path}
        label={label}
        bundled={bundledTerminalFont}
        inherit={inheritLabel}
        value={value.defined ? value.text : undefined}
        onChange={(font) => update({ defined: font !== undefined, text: font ?? '' })}
      />
    );
  if (def.kind === 'choice')
    return select((def.choices ?? ['true', 'false']).map((key) => [key, (labels[path] ?? labels.boolean)[key] ?? key]));
  if (def.kind === 'agent')
    return (
      <div ref={host} className="stack">
        {select(
          [
            ['SSH_AUTH_SOCK', 'SSH_AUTH_SOCK'],
            ['none', 'None'],
            ['path', 'Socket Path'],
          ],
          (mode) => {
            if (mode === 'path') focusDetail();
          },
        )}
        <input
          className="input mono"
          type="text"
          placeholder="Path"
          aria-label="Agent Socket Path"
          autoComplete="off"
          spellCheck={false}
          hidden={value.mode !== 'path'}
          value={value.text}
          onChange={(e) => update({ text: e.target.value })}
        />
      </div>
    );
  if (def.kind === 'secret')
    return (
      <div ref={host} className="stack">
        {select(Object.entries(labels.secret), (mode) => {
          update({ mode, text: '' });
          if (['literal', 'file'].includes(mode)) focusDetail();
        })}
        <div className="inline" hidden={!['literal', 'file'].includes(value.mode)}>
          <input
            className={`input${value.mode === 'literal' ? '' : ' mono'}`}
            type={value.mode === 'literal' ? 'password' : 'text'}
            autoComplete="off"
            spellCheck={false}
            name={`${path}.value`}
            aria-label={value.mode === 'file' ? `${label} File Path` : `${label} Value`}
            placeholder={
              value.mode === 'file'
                ? 'Path'
                : (baseline as { source?: string } | undefined)?.source === 'literal'
                  ? '••••••••'
                  : ''
            }
            value={value.text}
            onChange={(e) => update({ text: e.target.value })}
          />
          <Button
            className="browse"
            hidden={value.mode !== 'file' || !store.state.capabilities.nativeFilePicker}
            onClick={() =>
              void api.chooseFile().then((file) => {
                if (file) update({ text: file });
              })
            }
          >
            Browse…
          </Button>
        </div>
      </div>
    );
  return (
    <div ref={host} className="stack">
      {select(
        [
          ['none', format(path, [], method)],
          ['custom', 'Custom'],
        ],
        (mode) => {
          if (mode === 'custom') focusDetail();
        },
      )}
      <div hidden={value.mode !== 'custom'}>
        <ItemList
          value={value}
          onChange={update}
          mono
          placeholder={def.placeholder!}
          label={`Add ${label}`}
          browse={def.browse}
        />
      </div>
    </div>
  );
}
/** An error under the field at `path`, or for the whole form. `blur` marks a field's own check as focus leaves it. */
type FormError = { path?: string; message: string; blur?: boolean };
function Editor({ draft, initialError }: { draft: ProfileDraft; initialError?: unknown }) {
  const editing = draft.id !== undefined;
  const dialog = useRef<HTMLDialogElement>(null),
    mounted = useRef(true),
    pending = useRef(false),
    focusError = useRef(false);
  const [values, setValues] = useState(() =>
    Object.fromEntries(settings.map(([path]) => [path, initial(path, get(draft.spec, path))])),
  );
  const latestValues = useRef(values);
  latestValues.current = values;
  const [touched, setTouched] = useState(new Set<string>()),
    [tags, setTags] = useState({ items: draft.tags, pending: '' }),
    [tagsEdited, setTagsEdited] = useState(false);
  const [profileId, setProfileId] = useState(''),
    [section, setSection] = useState<SectionId>('connection');
  const [errors, setErrors] = useState<FormError[]>([]),
    [busy, setBusy] = useState<string>();
  const [previewOpen, setPreviewOpen] = useState(false),
    [preview, setPreview] = useState<{ text: string; error: boolean; inputs?: unknown[] }>({ text: '', error: false });
  const [unsavedNotice, hold] = useUnsavedNotice(),
    unsaved = useRef(false);
  const inherited = (path: string) =>
    get(store.state.defaults, path) ??
    (
      {
        remote_sessions: store.state.settings.remoteSessionIntegration,
        'terminal.font': store.state.settings.terminalFont,
        'terminal.font_size': store.state.settings.terminalFontSize,
        'terminal.ligatures': store.state.settings.terminalLigatures,
        'terminal.webgl': store.state.settings.terminalWebgl,
      } as Record<string, unknown>
    )[path];
  const method = (read('auth.method', values['auth.method'], undefined) ??
    inherited('auth.method') ??
    'auto') as Method;
  const relevant = (path: string) => !definitions[path]?.methods || definitions[path].methods!.includes(method);
  const inheritLabel = (path: string) => {
    const value = inherited(path);
    return value === undefined ? 'Inherit' : `Inherit (${format(path, value, method)})`;
  };
  const update = (path: string, patch: Partial<FieldValue>) => {
    setValues((previous) => ({ ...previous, [path]: { ...previous[path], ...patch } }));
    setTouched((previous) => new Set([...previous, path]));
  };
  const tagValues = addTags(tags.items, [tags.pending]);
  function collect(): { changes: Omit<ProfileChanges, 'token'>; errors: FormError[] } {
    const changed: Record<string, unknown> = {},
      reset: string[] = [],
      issues: FormError[] = [];
    for (const [path] of settings) {
      if (!relevant(path) || !touched.has(path)) continue;
      try {
        const value = read(path, values[path], get(draft.spec, path));
        if (same(value, get(draft.spec, path))) continue;
        if (value === undefined) reset.push(path);
        else set(changed, path, value);
      } catch (error) {
        issues.push({ path, message: (error as Error).message });
      }
    }
    return {
      changes: {
        values: changed as Spec,
        reset,
        ...(!tagsEdited || same(tagValues, draft.tags) ? {} : { tags: tagValues }),
      },
      errors: issues,
    };
  }
  const suggestedId = () => {
    const source = String(read('label', values.label, undefined) ?? read('host', values.host, undefined) ?? '');
    const base =
      source
        .toLowerCase()
        .replace(/[^a-z0-9_-]+/g, '-')
        .replace(/^-+|-+$/g, '') || 'profile';
    let id = base;
    for (let n = 2; store.state.profiles.some((profile) => profile.id === id); n++) id = `${base}-${n}`;
    return id;
  };
  function showErrors(issues: FormError[]) {
    focusError.current = true;
    setErrors(issues);
    const first = issues.find((issue) => issue.path && relevant(issue.path));
    if (first?.path) {
      setSection(first.path === 'id' ? 'connection' : setting(first.path)[2]);
    }
  }
  useLayoutEffect(() => {
    if (!focusError.current) return;
    focusError.current = false;
    const first = errors.find((issue) => issue.path && relevant(issue.path));
    if (first?.path) dialog.current?.ownerDocument.getElementById(first.path === 'id' ? 'field-profile-id' : idFor(first.path))?.focus();
  }, [errors]);
  /** The errors a request failed with, each under the field it names. */
  function fieldIssues(fields: Record<string, string>): FormError[] {
    const byPath = (path: string) =>
      settings.find(([field]) => path === field || path.startsWith(`${field}.`))?.[0] ??
      (path === 'id' && !editing ? 'id' : undefined);
    return Object.entries(fields).map(([issue, message]) => {
      const key = issue.replace(/^values\./, ''),
        path = byPath(key);
      return { path, message: path ? message : `${key}: ${message}` };
    });
  }
  function rejected(error: unknown, saving = false) {
    const { message, fields } = describeError(error);
    const mapped = fieldIssues(fields);
    showErrors(mapped.length ? mapped : [{ message: saving ? `${message}\n${draft.file}` : message }]);
  }
  const setFieldError = (path: string, message?: string) =>
    setErrors((previous) => [
      ...previous.filter((error) => error.path !== path),
      ...(message ? [{ path, message, blur: true }] : []),
    ]);
  /**
   * Checks a changed field as focus leaves it, as the form and then the command preview would on submit. The preview's
   * answer counts only while the field still has the value it checked.
   */
  function validate(path: string) {
    if (!touched.has(path)) return;
    const value = values[path];
    try {
      read(path, value, get(draft.spec, path));
    } catch (error) {
      setFieldError(path, (error as Error).message);
      return;
    }
    const settle = (message?: string) => {
      if (latestValues.current[path] === value) setFieldError(path, message);
    };
    void api.profilePreview({ token: draft.token, ...collect().changes }).then(
      () => settle(),
      (error) => settle(fieldIssues(describeError(error).fields).find((issue) => issue.path === path)?.message),
    );
  }
  useLayoutEffect(() => {
    openModal(
      dialog.current!,
      dialog.current!.querySelector<HTMLElement>(editing ? '[type="submit"]' : '[name="host"]')!,
      () => (unsaved.current ? hold() : dialog.current!.close()),
    );
    if (initialError !== undefined) rejected(initialError);
    return () => {
      mounted.current = false;
    };
  }, []);
  // A preview is current, and so can be copied, only while the form has the inputs it was made from.
  // State events include a fresh defaults object even when only another session has changed.
  const previewInputs = [values, JSON.stringify(tagValues), touched, JSON.stringify(store.state.defaults)];
  const previewCurrent = previewInputs.every((input, index) => input === preview.inputs?.[index]);
  useEffect(() => {
    if (!previewOpen) return;
    const inputs = previewInputs;
    let active = true;
    const timer = setTimeout(() => {
      const { changes, errors } = collect();
      if (errors.length) {
        setPreview({ text: errors.map((e) => e.message).join('\n'), error: true, inputs });
        return;
      }
      void api.profilePreview({ token: draft.token, ...changes }).then(
        (args) => {
          if (active) setPreview({ text: formatCommand(args), error: false, inputs });
        },
        (error) => {
          if (active) setPreview({ text: describeError(error).message, error: true, inputs });
        },
      );
    }, 250);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [previewOpen, ...previewInputs]);
  function closeThen(next: () => void) {
    if (!mounted.current || !dialog.current?.open) return;
    dialog.current.addEventListener('close', next, { once: true });
    dialog.current.close();
  }
  async function submit(action: 'connect' | 'save' | 'save-connect') {
    if (pending.current) return;
    const { changes, errors } = collect();
    if (errors.length) {
      showErrors(errors);
      return;
    }
    showErrors([]);
    pending.current = true;
    setBusy(action);
    try {
      if (action === 'connect') {
        const id = await api.profileConnect({ token: draft.token, ...changes });
        closeThen(() => focusConnection(id));
        return;
      }
      const result = await api.profileSave({
        token: draft.token,
        ...changes,
        ...(editing ? {} : { id: profileId.trim() || suggestedId() }),
        connect: action === 'save-connect',
      });
      if (result.connectionError !== undefined) {
        if (mounted.current) closeThen(() => openConnection(result.profileId, result.connectionError));
        else report('session', result.connectionError, result.connectionId);
      } else
        closeThen(() => {
          if (result.connectionId) focusConnection(result.connectionId);
        });
    } catch (error) {
      if (mounted.current) rejected(error, action !== 'connect');
      else report('session', error);
    } finally {
      pending.current = false;
      if (mounted.current) setBusy(undefined);
    }
  }
  const counts = new Map<SectionId, number>();
  const overridden = (path: string) => {
    try {
      return read(path, values[path], get(draft.spec, path)) !== undefined;
    } catch {
      return true;
    }
  };
  for (const [path, , section] of settings)
    if (relevant(path) && overridden(path)) counts.set(section, (counts.get(section) ?? 0) + 1);
  const { changes, errors: invalid } = collect();
  unsaved.current =
    Object.keys(changes.values).length > 0 ||
    changes.reset.length > 0 ||
    changes.tags !== undefined ||
    invalid.length > 0 ||
    profileId.trim() !== '';
  const retained = store.state.connections.find((connection) => connection.profileId === draft.id);
  const reconnectNotice =
    editing &&
    retained &&
    retained.status !== 'closed' &&
    (Object.keys(changes.values).length > 0 || changes.reset.length > 0 || invalid.length > 0);
  const general = errors
    .filter((error) => !error.path || (!error.blur && !relevant(error.path)))
    .map((error) => error.message)
    .join('\n');
  const errorFor = (path: string) => errors.find((error) => error.path === path && relevant(path))?.message;
  const source = store.state.profiles.find((profile) => profile.id === draft.id);
  function reset(path: string) {
    setValues((previous) => ({ ...previous, [path]: initial(path, undefined) }));
    setTouched((previous) => new Set([...previous, path]));
    requestAnimationFrame(() => dialog.current?.ownerDocument.getElementById(idFor(path))?.focus());
  }
  const panel = (id: SectionId) => (
    <>
      {settings
        .filter(([, , section]) => section === id)
        .map(([path, label]) => {
          const error = errorFor(path),
            over = overridden(path);
          return (
            <Field
              key={path}
              label={label}
              id={idFor(path)}
              className={`${over ? 'overridden' : ''}${error ? ' invalid' : ''}`.trim()}
              error={error}
              data-path={path}
              hidden={!relevant(path)}
              required={path === 'host' && inherited(path) === undefined}
              onBlur={(event) => {
                if (!event.currentTarget.contains(event.relatedTarget)) validate(path);
              }}
              trailing={
                <IconButton
                  icon="undo"
                  label={`Reset ${label}`}
                  className="field-reset"
                  disabled={!over}
                  onClick={() => reset(path)}
                />
              }
            >
              <Control
                path={path}
                value={values[path]}
                update={(patch) => update(path, patch)}
                inherited={inherited(path)}
                inheritLabel={inheritLabel(path)}
                baseline={get(draft.spec, path)}
                method={method}
                error={error}
              />
            </Field>
          );
        })}
      {id === 'connection' && (
        <Field label="Tags" id="field-tags" trailing={<span className="field-reset-space" />}>
          <TagEditor
            id="field-tags"
            value={tags}
            onChange={(value) => {
              setTags(value);
              setTagsEdited(true);
            }}
          />
        </Field>
      )}
      {id === 'connection' && !editing && (
        <Field
          label="Profile ID"
          id="field-profile-id"
          className={errorFor('id') ? 'invalid' : ''}
          error={errorFor('id')}
          trailing={<span className="field-reset-space" />}
        >
          <input
            id="field-profile-id"
            name="profile-id"
            className="input mono"
            type="text"
            autoComplete="off"
            spellCheck={false}
            placeholder={suggestedId()}
            value={profileId}
            onChange={(e) => setProfileId(e.target.value)}
            onBlur={() => {
              const id = profileId.trim();
              setFieldError('id', !id || profileIdPattern.test(id) ? undefined : 'Invalid profile ID');
            }}
            aria-invalid={!!errorFor('id') || undefined}
            aria-describedby={errorFor('id') ? 'field-profile-id-error' : undefined}
          />
        </Field>
      )}
    </>
  );
  return (
    <FormDialog
      name="connection"
      dialog={dialog}
      icon="terminal"
      title={source ? profileName(source) : (draft.id ?? 'New Profile')}
      context={editing ? draft.id : undefined}
      onSubmit={() => void submit(editing ? 'save' : 'save-connect')}
      onClose={() => {
        shown = undefined;
        render();
      }}
      actions={
        <>
          <Button
            className="ghost"
            aria-expanded={previewOpen}
            aria-controls="command-preview"
            onClick={() => setPreviewOpen(!previewOpen)}
          >
            Preview Command
          </Button>
          {unsavedNotice}
          <p className="form-error" role="alert" hidden={!general}>
            {general}
          </p>
          <span className="spacer" />
          <Button onClick={() => dialog.current!.close()}>Cancel</Button>
          {editing ? (
            <button type="submit" className="button primary" disabled={!!busy}>
              {busy ? 'Saving…' : 'Save'}
            </button>
          ) : (
            <div className="split-button primary">
              <button type="submit" className="button primary" disabled={!!busy}>
                {busy === 'save' ? 'Saving…' : busy ? 'Connecting…' : 'Save and Connect'}
              </button>
              <button
                type="button"
                className="button primary split-more"
                aria-label="More Actions"
                aria-haspopup="menu"
                disabled={!!busy}
                onClick={(event) =>
                  openMenu(event.currentTarget, [
                    { label: 'Save', action: () => void submit('save') },
                    { label: 'Connect', action: () => void submit('connect') },
                  ])
                }
              >
                <Icon name="down" />
              </button>
            </div>
          )}
        </>
      }
    >
      <Sections<SectionId>
        name="connection"
        label="Settings"
        sections={sections}
        active={section}
        onActivate={setSection}
        badge={(id) => counts.get(id)}
        invalid={(id) =>
          errors.some(
            (error) =>
              error.path &&
              relevant(error.path) &&
              (error.path === 'id' ? 'connection' : setting(error.path)[2]) === id,
          )
        }
      >
        {panel}
      </Sections>
      <section className="command-preview" id="command-preview" hidden={!previewOpen}>
        <pre className={`command mono${preview.error ? ' error' : ''}`} tabIndex={0} aria-label="Command">
          {preview.text}
        </pre>
        <IconButton
          icon="clipboard"
          label="Copy Command"
          className="command-copy"
          hidden={preview.error || !preview.text}
          disabled={!previewCurrent}
          onClick={() => void run('clipboard', api.copy(preview.text))}
        />
      </section>
      <div className="form-notice" hidden={!reconnectNotice}>
        <p role="status">Changes will apply when you reconnect.</p>
      </div>
    </FormDialog>
  );
}
const launching = new Set<string>();
/** Connects a profile and shows it, resolving to whether a connection was made. */
export function connectProfile(profileId: string): Promise<boolean> {
  const active = activeConnection(profileId);
  if (active) {
    focusConnection(active.id);
    return Promise.resolve(true);
  }
  if (launching.has(profileId)) return Promise.resolve(true);
  launching.add(profileId);
  return api
    .connect({ profileId })
    .then(
      (id) => {
        focusConnection(id);
        return true;
      },
      (error: unknown) => {
        if (shown) report('session', error);
        else openConnection(profileId, error);
        return false;
      },
    )
    .finally(() => launching.delete(profileId));
}
