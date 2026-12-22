import { useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react';
import { withSettings, type SettingsPatch } from '../shared';
import { NumberField, moveFocus, wholeNumber } from './ui';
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
    document.documentElement.style.setProperty('--font-ui', interfaceFontFamily(current.ui.font));
  }, [current.ui.font]);
  return opened ? <SettingsDialog /> : <ClosedDialog name="settings" />;
}
type SectionId = 'appearance' | 'terminal' | 'general';
const sections: readonly (readonly [SectionId, string])[] = [
  ['appearance', 'Appearance'],
  ['terminal', 'Terminal'],
  ['general', 'General'],
];
/** Text typed into a field that is saved once confirmed. */
const ranges = { font_size: [8, 32], scrollback: [0, 100000] } as const;
type Numeric = keyof typeof ranges;
type Drafts = Partial<Record<'ui' | 'terminal' | Numeric, string>>;
function valid(key: Numeric, text: string) {
  const value = wholeNumber(text);
  const [min, max] = ranges[key];
  return value >= min && value <= max;
}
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
    sizeInput = useRef<HTMLInputElement>(null),
    scrollbackInput = useRef<HTMLInputElement>(null);
  /** Changes on their way to settings.yaml, shown until the saved settings arrive. */
  const [pending, setPending] = useState<SettingsPatch[]>([]);
  const [drafts, setDrafts] = useState<Drafts>({});
  const [failure, setFailure] = useState('');
  const [section, setSection] = useState<SectionId>('appearance');
  const settings = pending.reduce(withSettings, store.state.settings);
  const latest = useRef(drafts);
  latest.current = drafts;
  function save(patch: SettingsPatch) {
    setPending((previous) => [...previous, patch]);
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
        setPending((previous) => previous.filter((item) => item !== patch));
      });
  }
  /** Saves a confirmed draft; an invalid size returns to the saved value. */
  function commit(key: keyof Drafts) {
    const text = latest.current[key];
    if (text === undefined) return;
    latest.current = { ...latest.current, [key]: undefined };
    setDrafts(latest.current);
    const saved = store.state.settings;
    if (key === 'ui' || key === 'terminal') {
      if (text.trim() !== saved[key].font) save({ [key]: { font: text.trim() } });
    } else if (valid(key, text) && wholeNumber(text) !== saved.terminal[key]) {
      save({ terminal: { [key]: wholeNumber(text) } });
    }
  }
  useLayoutEffect(() => {
    openModal(dialog.current!, dialog.current!.querySelector<HTMLElement>('[role="radio"][aria-checked="true"]')!);
    const size = sizeInput.current!, scrollback = scrollbackInput.current!;
    const confirmSize = () => commit('font_size'), confirmScrollback = () => commit('scrollback');
    size.addEventListener('change', confirmSize);
    scrollback.addEventListener('change', confirmScrollback);
    return () => {
      size.removeEventListener('change', confirmSize);
      scrollback.removeEventListener('change', confirmScrollback);
    };
  }, []);
  const picker = (key: 'ui' | 'terminal', id: string, bundled: string) => (
    <FontPicker
      id={id}
      label="Font"
      bundled={bundled}
      terminal={key === 'terminal'}
      value={drafts[key] ?? settings[key].font}
      onChange={(value, typed) => {
        if (typed) setDrafts((previous) => ({ ...previous, [key]: value ?? '' }));
        else save({ [key]: { font: value ?? '' } });
      }}
      onCommit={() => commit(key)}
    />
  );
  const colorMode = (key: 'ui' | 'terminal', id: string) => {
    const choices = [key === 'ui' ? ['system', 'System'] : ['match', 'Match App'], ['light', 'Light'], ['dark', 'Dark']] as const;
    return (
      <Field label="Color Mode" id={id} group>
        <div className="segmented" role="radiogroup" aria-labelledby={`${id}-label`} onKeyDown={radioKeys}>
          {choices.map(([mode, label]) => (
            <button
              key={mode}
              type="button"
              role="radio"
              aria-checked={settings[key].color_mode === mode}
              tabIndex={settings[key].color_mode === mode ? 0 : -1}
              onClick={() => settings[key].color_mode !== mode && save({ [key]: { color_mode: mode } })}
            >
              {label}
            </button>
          ))}
        </div>
      </Field>
    );
  };
  const numeric = (key: Numeric, label: string, id: string, unit: string) => {
    const value = drafts[key] ?? String(settings.terminal[key]);
    const invalid = !valid(key, value);
    const [min, max] = ranges[key];
    return (
      <Field label={label} id={id} className={invalid ? 'invalid' : ''}>
        <div className="with-unit">
          <NumberField
            inputRef={key === 'font_size' ? sizeInput : scrollbackInput}
            id={id}
            min={min}
            max={max}
            value={value}
            aria-invalid={invalid || undefined}
            onValue={(text, stepped) => {
              latest.current = { ...latest.current, [key]: text };
              setDrafts(latest.current);
              if (stepped) commit(key);
            }}
          />
          <span className="unit">{unit}</span>
        </div>
      </Field>
    );
  };
  const panel = (id: SectionId) => {
    if (id === 'appearance')
      return (
        <>
          {colorMode('ui', 'settings-appearance')}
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
                    aria-checked={settings.ui.theme === id}
                    tabIndex={settings.ui.theme === id ? 0 : -1}
                    onClick={() => settings.ui.theme !== id && save({ ui: { theme: id } })}
                  >
                    <Preview />
                    <span>{themes[id].name}</span>
                  </button>
                );
              })}
            </div>
          </Field>
          {themes[settings.ui.theme].interfaceFont !== false && (
            <Field label="Font" id="settings-interface-font">
              {picker('ui', 'settings-interface-font', bundledInterfaceFont)}
            </Field>
          )}
        </>
      );
    if (id === 'terminal')
      return (
        <>
          {colorMode('terminal', 'settings-terminal-appearance')}
          <Field label="Font" id="settings-font">
            {picker('terminal', 'settings-font', bundledTerminalFont)}
          </Field>
          {numeric('font_size', 'Font Size', 'settings-font-size', 'px')}
          {numeric('scrollback', 'Scrollback', 'settings-scrollback', 'lines')}
          <Field label="Ligatures" id="settings-ligatures">
            <Switch id="settings-ligatures" checked={settings.terminal.ligatures} onChange={(on) => save({ terminal: { ligatures: on } })} />
          </Field>
          <Field label="WebGL Rendering" id="settings-webgl">
            <Switch id="settings-webgl" checked={settings.terminal.webgl} onChange={(on) => save({ terminal: { webgl: on } })} />
          </Field>
          <pre
            className={`font-sample${settings.terminal.ligatures ? '' : ' no-ligatures'}`}
            aria-hidden="true"
            style={{ fontFamily: terminalFontFamily(settings.terminal.font), fontSize: settings.terminal.font_size }}
          >
            {'AaBbCc 0O 1lI {}[]()\n-> => == != <= >= === !== && ||\n─┬─┼─┴─ ▁▃▅▇█ ░▒▓'}
          </pre>
        </>
      );
    return (
      <>
        <Field label="Always Show Focus Outlines" id="settings-focus-outlines">
          <Switch id="settings-focus-outlines" checked={settings.ui.focus_outlines === 'always'} onChange={(on) => save({ ui: { focus_outlines: on ? 'always' : 'auto' } })} />
        </Field>
        <Field label="Remote Sessions" id="settings-remote-sessions">
          <Switch
            id="settings-remote-sessions"
            checked={settings.remote_sessions}
            onChange={(on) => save({ remote_sessions: on })}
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
        commit('ui');
        commit('terminal');
        commit('font_size');
        commit('scrollback');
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
