import { useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react';
import type { Settings as SettingsValue } from '../shared';
import { NumberField, moveFocus } from './ui';
import { themeIds, themes } from '../themes';
import { registry } from './themes';
import { api, store, render, report } from './store';
import { openModal } from './dialogs';
import { ClosedDialog, Field, FormDialog, Sections } from './form-dialog';
import {
  FontPicker,
  interfaceFontFamily,
  terminalFontFamily,
  bundledInterfaceFont,
  bundledTerminalFont,
} from './fonts';
let opened = false;
export function openSettings() {
  if (!opened) {
    opened = true;
    render();
  }
}
export function Settings() {
  const current = store.state.settings;
  useLayoutEffect(() => {
    document.documentElement.style.setProperty('--font-ui', interfaceFontFamily(current.interfaceFont));
  }, [current.interfaceFont]);
  return opened ? <SettingsDialog /> : <ClosedDialog name="settings" />;
}
type SectionId = 'appearance' | 'terminal' | 'advanced';
const sections: readonly (readonly [SectionId, string])[] = [
  ['appearance', 'Appearance'],
  ['terminal', 'Terminal'],
  ['advanced', 'Advanced'],
];
/** Text typed into a field that is saved once confirmed. */
type Drafts = { interfaceFont?: string; terminalFont?: string; terminalFontSize?: string };
const validSize = (text: string) => /^\s*\d+\s*$/.test(text) && Number(text) >= 8 && Number(text) <= 32;
/** The arrow keys, Home and End move a radio group's choice, as they move a group of radio buttons'. */
function radioKeys(event: KeyboardEvent<HTMLElement>) {
  const options = [...event.currentTarget.querySelectorAll<HTMLElement>('[role="radio"]')];
  const key = { ArrowLeft: 'ArrowUp', ArrowRight: 'ArrowDown' }[event.key] ?? event.key;
  if (!moveFocus(options, key, true)) return;
  event.preventDefault();
  (event.currentTarget.ownerDocument.activeElement as HTMLElement).click();
}
/** A switch for a setting that applies as it changes. */
function Switch({ id, checked, onChange }: { id: string; checked: boolean; onChange(checked: boolean): void }) {
  return (
    <input id={id} type="checkbox" role="switch" className="switch" checked={checked} onChange={(e) => onChange(e.target.checked)} />
  );
}
function SettingsDialog() {
  const dialog = useRef<HTMLDialogElement>(null),
    sizeInput = useRef<HTMLInputElement>(null);
  /** Changes on their way to the configuration file, shown until the saved settings arrive. */
  const [pending, setPending] = useState<Partial<SettingsValue>>({});
  const [drafts, setDrafts] = useState<Drafts>({});
  const [failure, setFailure] = useState('');
  const [section, setSection] = useState<SectionId>('appearance');
  const settings = { ...store.state.settings, ...pending };
  const latest = useRef(drafts);
  latest.current = drafts;
  function save(patch: Partial<SettingsValue>) {
    setPending((previous) => ({ ...previous, ...patch }));
    void api
      .settings(patch)
      .then(
        () => {
          setFailure('');
        },
        () => {
          // A save confirmed by closing the dialog can fail after it has closed.
          const message = `Could not save settings\n${store.state.file}`;
          if (dialog.current?.open) setFailure(message);
          else report('settings', message);
        },
      )
      .finally(() => {
        setPending((previous) =>
          Object.fromEntries(
            Object.entries(previous).filter(([key, value]) => patch[key as keyof SettingsValue] !== value),
          ),
        );
      });
  }
  /** Saves a confirmed draft; an invalid size returns to the saved value. */
  function commit(key: keyof Drafts) {
    const text = latest.current[key];
    if (text === undefined) return;
    latest.current = { ...latest.current, [key]: undefined };
    setDrafts(latest.current);
    const saved = store.state.settings;
    if (key !== 'terminalFontSize') {
      if (text.trim() !== saved[key]) save({ [key]: text.trim() });
    } else if (validSize(text) && Number(text) !== saved.terminalFontSize) save({ terminalFontSize: Number(text) });
  }
  useLayoutEffect(() => {
    openModal(dialog.current!, dialog.current!.querySelector<HTMLElement>('[role="radio"][aria-checked="true"]')!);
    // The size changes on each step, and when typing is confirmed.
    const input = sizeInput.current!,
      confirm = () => commit('terminalFontSize');
    input.addEventListener('change', confirm);
    return () => input.removeEventListener('change', confirm);
  }, []);
  const picker = (key: 'interfaceFont' | 'terminalFont', id: string, label: string, bundled: string) => (
    <FontPicker
      id={id}
      label={label}
      bundled={bundled}
      terminal={key === 'terminalFont'}
      value={drafts[key] ?? settings[key]}
      onChange={(value, typed) => {
        if (typed) setDrafts((previous) => ({ ...previous, [key]: value ?? '' }));
        else save({ [key]: value ?? '' });
      }}
      onCommit={() => commit(key)}
    />
  );
  const colorMode = (key: 'appearance' | 'terminalAppearance', id: string) => {
    const choices = [key === 'appearance' ? ['system', 'System'] : ['match', 'Match App'], ['light', 'Light'], ['dark', 'Dark']] as const;
    return (
      <Field label="Color Mode" id={id} group>
        <div className="segmented" role="radiogroup" aria-labelledby={`${id}-label`} onKeyDown={radioKeys}>
          {choices.map(([mode, label]) => (
            <button
              key={mode}
              type="button"
              role="radio"
              aria-checked={settings[key] === mode}
              tabIndex={settings[key] === mode ? 0 : -1}
              onClick={() => settings[key] !== mode && save({ [key]: mode })}
            >
              {label}
            </button>
          ))}
        </div>
      </Field>
    );
  };
  const size = drafts.terminalFontSize ?? String(settings.terminalFontSize);
  const invalid = drafts.terminalFontSize !== undefined && !validSize(drafts.terminalFontSize);
  const panel = (id: SectionId) => {
    if (id === 'appearance')
      return (
        <>
          {colorMode('appearance', 'settings-appearance')}
          <Field label="Theme" id="settings-theme" group>
            <div className="theme-picker" role="radiogroup" aria-labelledby="settings-theme-label" onKeyDown={radioKeys}>
              {themeIds.map((id) => {
                const { Preview } = registry[id];
                return (
                  <button
                    key={id}
                    type="button"
                    role="radio"
                    id={`settings-theme-${id}`}
                    className="theme-option"
                    aria-checked={settings.theme === id}
                    tabIndex={settings.theme === id ? 0 : -1}
                    onClick={() => settings.theme !== id && save({ theme: id })}
                  >
                    <Preview />
                    <span>{themes[id].name}</span>
                  </button>
                );
              })}
            </div>
          </Field>
          {themes[settings.theme].interfaceFont !== false && (
            <Field label="Interface Font" id="settings-interface-font">
              {picker('interfaceFont', 'settings-interface-font', 'Interface Font', bundledInterfaceFont)}
            </Field>
          )}
        </>
      );
    if (id === 'terminal')
      return (
        <>
          {colorMode('terminalAppearance', 'settings-terminal-appearance')}
          <Field label="Terminal Font" id="settings-font">
            {picker('terminalFont', 'settings-font', 'Terminal Font', bundledTerminalFont)}
          </Field>
          <Field label="Terminal Font Size" id="settings-font-size" className={invalid ? 'invalid' : ''}>
            <div className="with-unit">
              <NumberField
                inputRef={sizeInput}
                id="settings-font-size"
                min={8}
                max={32}
                value={size}
                aria-invalid={invalid || undefined}
                onValue={(text, stepped) => {
                  latest.current = { ...latest.current, terminalFontSize: text };
                  setDrafts(latest.current);
                  if (stepped) commit('terminalFontSize');
                }}
              />
              <span className="unit">px</span>
            </div>
          </Field>
          <Field label="Terminal Ligatures" id="settings-ligatures">
            <Switch id="settings-ligatures" checked={settings.terminalLigatures} onChange={(on) => save({ terminalLigatures: on })} />
          </Field>
          <pre
            className={`font-sample${settings.terminalLigatures ? '' : ' no-ligatures'}`}
            aria-hidden="true"
            style={{ fontFamily: terminalFontFamily(settings.terminalFont), fontSize: settings.terminalFontSize }}
          >
            {'AaBbCc 0O 1lI {}[]()\n-> => == != <= >= === !== && ||\n─┬─┼─┴─ ▁▃▅▇█ ░▒▓'}
          </pre>
        </>
      );
    return (
      <>
        <Field label="WebGL Rendering" id="settings-webgl">
          <Switch id="settings-webgl" checked={settings.terminalWebgl} onChange={(on) => save({ terminalWebgl: on })} />
        </Field>
        <Field label="Always Show Focus Outlines" id="settings-focus-outlines">
          <Switch id="settings-focus-outlines" checked={settings.alwaysShowFocusOutlines} onChange={(on) => save({ alwaysShowFocusOutlines: on })} />
        </Field>
        <Field label="Remote Sessions" id="settings-remote-sessions">
          <Switch
            id="settings-remote-sessions"
            checked={settings.remoteSessionIntegration}
            onChange={(on) => save({ remoteSessionIntegration: on })}
          />
        </Field>
      </>
    );
  };
  return (
    <FormDialog
      name="settings"
      dialog={dialog}
      icon="settings"
      title="Settings"
      closeButton
      actions={
        failure ? (
          <>
            <p className="form-error" role="alert">
              {failure}
            </p>
            <span className="spacer" />
          </>
        ) : undefined
      }
      onClose={() => {
        commit('interfaceFont');
        commit('terminalFont');
        commit('terminalFontSize');
        opened = false;
        render();
      }}
    >
      <Sections<SectionId> name="settings" label="Sections" sections={sections} active={section} onActivate={setSection}>
        {panel}
      </Sections>
    </FormDialog>
  );
}
