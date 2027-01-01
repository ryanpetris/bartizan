import { createPortal } from 'react-dom';
import { useLayoutEffect, useRef } from 'react';
import type { ITheme } from '@xterm/xterm';
import type { ISearchOptions } from '@xterm/addon-search';
import type { LinkedTerminal, FitAddon, SearchAddon } from './xterm';
import { shortcutKey, terminalInputInterrupted, type TerminalSession } from '../shared';
import { mainSelection, popouts, type Popout, api, store, run, render, connectionOf, dialogOpen, onViewActivated, setTerminalTitle, terminalName } from './store';
import { Icon, IconButton } from './ui';
import { terminalFontFamily, loadFontStyles } from './fonts';
import { operatorJoiner } from './ligatures';
import { activeTheme } from './themes';
import { localErrors } from './errors';
import { openMenu, connectionChanges } from './menu';
import { notifyTerminalBell } from './terminal-attention';

let xterm: typeof import('./xterm');
let loading: Promise<void> | undefined;
let focusPending: { id: string; from: Element | null } | undefined;

/**
 * `link` is the web link under the pointer; `recentLinks` holds recent OSC 8 hyperlink targets, oldest first. `font` is the
 * latest requested font, applied once `fontRequest` still matches after its styles load; a terminal opens only once
 * `fontReady`. `focusPending` records where focus was when focus was requested before the terminal opened; the terminal
 * takes focus when it opens only if focus is still there.
 */
type Entry = {
  terminal: LinkedTerminal;
  fit: FitAddon;
  element: HTMLElement;
  opened: boolean;
  session: TerminalSession;
  link?: string;
  recentLinks: string[];
  font?: string;
  fontRequest: number;
  fontReady: boolean;
  /** The registered ligature joiner while ligatures are on for an opened terminal. */
  joiner?: number;
  repaint?: boolean;
  /** Output was dropped, which may have ended inside an escape sequence; the next output written first cancels it. */
  discarded?: boolean;
  /** Output written to xterm that it has yet to parse. */
  unparsed: number;
  /** The cursor is hidden while the terminal is closed, so it does not look ready for input. */
  cursorHidden?: boolean;
  search: SearchAddon;
  /** The search while the find bar is open: its text, the active match from 0 (-1 for none) and the match count. */
  find?: { text: string; index: number; count: number };
  /** How many pixels this terminal's font is enlarged, or reduced when negative, from its effective size. */
  zoom: number;
};
const hideCursor = '\x18\x1b[?25l';
/**
 * Hides a closed terminal's cursor once its output so far is parsed. A program cut off in the alternate screen, or with
 * mouse reporting on, leaves the terminal there; the normal screen holds the scrollback, and selecting text needs the
 * mouse back.
 */
function settleClosed(entry: Entry) {
  entry.terminal.write(hideCursor, () => {
    if (!entry.cursorHidden) return;
    const { terminal } = entry;
    const reset = `${terminal.buffer.active.type === 'alternate' ? '\x1b[?1049l' : ''}${terminal.modes.mouseTrackingMode === 'none' ? '' : '\x1b[?1000l'}`;
    if (reset) terminal.write(reset);
  });
}
const entries = new Map<string, Entry>();
const retired = new Set<string>();
const pending = new Map<string, string[]>();
/**
 * Output processed since the last acknowledgement, by terminal. The backend pauses a terminal while this page is too far
 * behind, so every chunk received is acknowledged once xterm has parsed it, or when it is dropped; hidden terminals parse
 * output too. Acknowledgements go in batches, smaller than the backlog at which a paused terminal resumes.
 */
const processed = new Map<string, number>();
const acknowledgeEvery = 16 * 1024;
/** Changes when the page loses or regains its link to the backend. */
let transportEpoch = 0;
/** A hidden page parses output rarely, so it acknowledges output on arrival while less than this awaits parsing. */
const hiddenAllowance = 4 * 1024 * 1024;
/** Output arriving while this much awaits parsing is dropped, short of the backlog at which xterm's own write throws. */
const discardAbove = 32 * 1024 * 1024;
function acknowledge(id: string, size: number) {
  const total = (processed.get(id) ?? 0) + size;
  if (total < acknowledgeEvery) processed.set(id, total);
  else {
    processed.delete(id);
    api.acknowledge(id, total);
  }
}
/** Writes output to a terminal, acknowledging it once parsed, or on arrival while the page is hidden. */
function writeOutput(entry: Entry, data: string) {
  if (entry.unparsed + data.length > discardAbove) {
    entry.discarded = true;
    acknowledge(entry.session.id, data.length);
    return;
  }
  const epoch = transportEpoch, early = document.hidden && entry.unparsed + data.length <= hiddenAllowance;
  entry.unparsed += data.length;
  if (early) acknowledge(entry.session.id, data.length);
  entry.terminal.write(entry.discarded ? `\x18${data}` : data, () => {
    entry.unparsed -= data.length;
    if (!early && epoch === transportEpoch) acknowledge(entry.session.id, data.length);
  });
  entry.discarded = false;
  // Output that arrives after a terminal closed, such as a reset before its report, would otherwise show the cursor again.
  if (entry.cursorHidden) entry.terminal.write(hideCursor);
}
export function detached() {
  transportEpoch++;
  processed.clear();
  // Output during the gap is never replayed, so what follows it is a gap too.
  for (const entry of entries.values()) entry.discarded = true;
}
/**
 * Once the page reaches the backend again, each fitted terminal sends its size with a repaint, which redraws full-screen
 * programs: the visible one now, the others when next shown.
 */
export function reattached() {
  transportEpoch++;
  for (const entry of entries.values())
    if (entry.element.dataset.sized) {
      delete entry.element.dataset.sized;
      entry.repaint = true;
    }
  fitVisible();
}
/** A link the browser can open: an HTTP or HTTPS URL with a host, and no whitespace, control characters or credentials. */
function webLink(value: string | undefined): value is string {
  if (!value || /[\s\x00-\x1f\x7f-\x9f]/.test(value)) return false;
  try {
    const url = new URL(value);
    return (
      (url.protocol === 'http:' || url.protocol === 'https:') && Boolean(url.hostname) && !url.username && !url.password
    );
  } catch {
    return false;
  }
}
const linkLimit = 64;
const mac = /^Mac/.test(navigator.platform);
/** A press opens a link only with the platform's link modifier, so a plain press and drag selects text. */
const linkModifier = (event: MouseEvent) => (mac ? event.metaKey : event.ctrlKey);

type Command = 'copy' | 'find' | 'zoom-in' | 'zoom-out' | 'zoom-reset';
/**
 * The terminal command a key press asks for. None of these keys sends anything to the shell, so a terminal takes them
 * all: Ctrl+C without Shift, or Ctrl+Shift+- for ^_, stays with the shell. Cmd+C, Cmd+V and Cmd+A on macOS, and
 * Ctrl+Shift+V elsewhere, already copy, paste and select through the browser and xterm.
 */
function terminalCommand(event: KeyboardEvent): Command | undefined {
  const { ctrlKey: control, metaKey: meta, altKey: alt, shiftKey: shift } = event;
  if (alt || event.isComposing) return;
  const key = shortcutKey(event);
  if (control && shift && !meta && (key === 'c' || key === 'f')) return key === 'c' ? 'copy' : 'find';
  if (!(mac ? meta && !control : control && !meta)) return;
  if (mac && key === 'f' && !shift) return 'find';
  return key === '=' || key === '+' ? 'zoom-in' : key === '-' ? 'zoom-out' : key === '0' ? 'zoom-reset' : undefined;
}
/** The keys the terminal menu shows for its commands on this platform; Select All has none outside macOS. */
const menuShortcuts: { copy: string; paste: string; selectAll?: string; find: string } = mac
  ? { copy: '⌘C', paste: '⌘V', selectAll: '⌘A', find: '⌘F' }
  : { copy: 'Ctrl+Shift+C', paste: 'Ctrl+Shift+V', find: 'Ctrl+Shift+F' };
/** The font sizes Settings offers, which a terminal's zoom stays within. */
const fontSizes = { min: 8, max: 32 };

/** Links offered from the keyboard: the hovered link, web links in the visible rows, then recent hyperlinks, newest first. */
function keyboardLinks(entry: Entry): string[] {
  const { terminal } = entry,
    buffer = terminal.buffer.active;
  const found: string[] = [];
  const add = (url: string | undefined) => {
    if (webLink(url) && !found.includes(url) && found.length < linkLimit) found.push(url);
  };
  add(entry.link);
  for (let y = buffer.viewportY + 1; y <= buffer.viewportY + terminal.rows && found.length < linkLimit; y++) {
    terminal.webLinks?.provideLinks(y, links => {
      for (const link of links ?? []) add(link.text);
    });
  }
  for (const url of [...entry.recentLinks].reverse()) add(url);
  return found;
}
const graphicsErrorKey = (entry: Entry) => `webgl:${entry.session.id}`;
function reportGraphicsLoss(entry: Entry) {
  localErrors.setCurrent(graphicsErrorKey(entry), {
    source: 'webgl', connectionId: entry.session.connectionId, terminalId: entry.session.id,
    label: connectionOf(entry.session.connectionId)?.label ?? 'Connection',
    message: `WebGL rendering is disabled for ${terminalName(entry.session)}.`,
  });
}

/** The graphics backend drawing a context, as the driver names it. */
function backendOf(context: WebGL2RenderingContext | undefined): string | undefined {
  try {
    const info = context?.getExtension('WEBGL_debug_renderer_info');
    const name = context?.getParameter(info ? info.UNMASKED_RENDERER_WEBGL : context.RENDERER);
    return typeof name === 'string' ? name.replace(/\s+/g, ' ').trim().slice(0, 256) : undefined;
  } catch {
    return undefined;
  }
}
// Chromium evicts a context at 17 on the shared renderer thread. The main window keeps one slot.
const popoutSlots = 15;
const screens = new Map<string, ReturnType<typeof createScreen>>();
const waiting = new Set<string>();

function createScreen(host: HTMLElement, child?: Popout) {
  let webglFailed = false;
  let graphics: ReturnType<typeof xterm.createWebgl> | undefined;
  let drawing: { entry: Entry; mode: 'webgl' | 'dom' | 'fallback' } | undefined;

  function releaseGraphics() {
    graphics?.dispose();
    graphics = undefined;
  }

  function detachGraphics() {
    graphics!.detach();
    if (graphics!.context.isContextLost()) releaseGraphics();
  }

  function pauseDrawing() {
    if (!drawing) return;
    if (drawing.mode === 'webgl') detachGraphics();
    xterm.pauseRendering(drawing.entry.terminal);
    drawing = undefined;
  }

  function startGraphics(entry: Entry) {
    try {
      graphics = xterm.createWebgl(entry.terminal);
    } catch {
      webglFailed = true;
      if (child) reportGraphicsLoss(entry);
      else {
        for (const [id, terminal] of entries) if (!screens.has(id)) localErrors.setCurrent(graphicsErrorKey(terminal));
        localErrors.setCurrent('webgl', { source: 'webgl', label: 'App', message: 'WebGL rendering is disabled.' });
      }
      api.graphics({ event: 'fallback' });
      return;
    }
    const { canvas, context } = graphics;
    canvas.addEventListener('webglcontextlost', () => {
      if (graphics?.canvas !== canvas) return;
      api.graphics({ event: 'lost' });
      if (drawing?.mode === 'webgl') reportGraphicsLoss(drawing.entry);
      else releaseGraphics();
    });
    canvas.addEventListener('webglcontextrestored', () => {
      if (graphics?.canvas !== canvas) return;
      if (drawing?.mode === 'webgl') localErrors.setCurrent(graphicsErrorKey(drawing.entry));
      api.graphics({ event: 'restored' });
    });
    // The addon gives the browser a chance to restore the context before reporting a permanent loss.
    graphics.onContextLoss(() => {
      if (drawing?.mode !== 'webgl') return;
      const { entry } = drawing;
      detachGraphics();
      xterm.drawWithDom(entry.terminal);
      drawing = { entry, mode: 'fallback' };
      reportGraphicsLoss(entry);
      api.graphics({ event: 'fallback' });
      render();
    });
    api.graphics({ event: 'started', backend: backendOf(context) });
  }

  function draw(entry: Entry, allowed: boolean) {
    if (allowed) {
      if (drawing?.mode === 'webgl' || drawing?.mode === 'fallback') return;
      if (!graphics) startGraphics(entry);
      if (graphics) {
        graphics.attach(entry.terminal);
        localErrors.setCurrent(graphicsErrorKey(entry));
        drawing = { entry, mode: 'webgl' };
        return;
      }
    }
    if (drawing?.mode === 'dom') return;
    if (drawing?.mode === 'webgl') detachGraphics();
    if (drawing?.mode !== 'fallback') xterm.drawWithDom(entry.terminal);
    drawing = { entry, mode: 'dom' };
  }

  return {
    host, child, draw, pauseDrawing, releaseGraphics,
    get drawing() { return drawing; },
    get allocated() { return !!graphics; },
    get failed() { return webglFailed; },
  };
}

let palette: ITheme;
export function applyTheme(app: 'light' | 'dark', mode: 'light' | 'dark') {
  for (const screen of screens.values()) {
    screen.host.classList.toggle('contrasting', mode !== app);
    screen.host.style.colorScheme = mode;
  }
  host.classList.toggle('contrasting', mode !== app);
  host.style.colorScheme = mode;
  const colors = activeTheme().terminal[mode];
  if (palette === colors) return;
  palette = colors;
  const root = document.documentElement;
  root.style.setProperty('--terminal-background', colors.background!);
  root.style.setProperty('--terminal-foreground', colors.foreground!);
  for (const entry of entries.values()) entry.terminal.options.theme = colors;
}

/**
 * A terminal's font: its connection's override, taken when it connected, or the global setting, with its size changed
 * by the terminal's own zoom.
 */
function effectiveFont(session: TerminalSession, zoom = 0) {
  const settings = store.state.settings,
    terminal = connectionOf(session.connectionId)?.terminal,
    size = terminal?.font_size ?? settings.terminal.font_size;
  return {
    family: terminalFontFamily(terminal?.font ?? settings.terminal.font),
    size: Math.min(Math.max(size + zoom, fontSizes.min), fontSizes.max),
    base: size,
  };
}
/** Zooms a terminal's font in or out by a pixel, or back to its effective size; settings and profiles stay as they are. */
function zoom(entry: Entry, step?: number) {
  const { size, base } = effectiveFont(entry.session, entry.zoom);
  entry.zoom = step === undefined ? 0 : Math.min(Math.max(size + step, fontSizes.min), fontSizes.max) - base;
  syncFont(entry);
}
/** Whether a terminal draws ligatures: its connection's override, taken when it connected, or the global setting. */
const effectiveLigatures = (session: TerminalSession) =>
  connectionOf(session.connectionId)?.terminal.ligatures ?? store.state.settings.terminal.ligatures;
/** Registers or removes an opened terminal's ligature joiner to match its setting, redrawing the visible rows. */
function syncLigatures(entry: Entry) {
  if (!entry.opened || effectiveLigatures(entry.session) === (entry.joiner !== undefined)) return;
  if (entry.joiner === undefined) entry.joiner = entry.terminal.registerCharacterJoiner(operatorJoiner(entry.terminal));
  else {
    entry.terminal.deregisterCharacterJoiner(entry.joiner);
    entry.joiner = undefined;
  }
  entry.terminal.refresh(0, entry.terminal.rows - 1);
}
/** Applies a terminal's effective font once all four of its styles have loaded; only the terminal's latest request applies. */
function syncFont(entry: Entry) {
  const { family, size } = effectiveFont(entry.session, entry.zoom);
  const font = `${size}px ${family}`;
  if (font === entry.font) return;
  entry.font = font;
  const request = ++entry.fontRequest;
  void loadFontStyles(family, size, entry.element.ownerDocument.fonts).then(() => {
    if (request !== entry.fontRequest || entries.get(entry.session.id) !== entry) return;
    entry.terminal.options.fontFamily = family;
    entry.terminal.options.fontSize = size;
    entry.fontReady = true;
    requestAnimationFrame(fitVisible);
  });
}

function create(session: TerminalSession): Entry {
  const element = document.createElement('div');
  element.className = 'terminal-surface';
  element.hidden = true;
  host.append(element);
  // A press and release on a link with the link modifier opens it, unless the press selected text to copy.
  const openLink = (event: MouseEvent, uri: string) => {
    if (linkModifier(event) && webLink(uri) && !(press?.entry === entry && press.selecting && terminal.hasSelection()))
      void run('browser', api.openLink(session.id, uri), session.connectionId);
  };
  const hover = (_event: MouseEvent, url: string) => {
    entry.link = webLink(url) ? url : undefined;
  };
  const leave = () => {
    entry.link = undefined;
    pressedLink = undefined;
  };
  const terminal = new xterm.LinkedTerminal({
    scrollback: connectionOf(session.connectionId)?.terminal.scrollback ?? store.state.settings.terminal.scrollback,
    fontSize: effectiveFont(session).size,
    lineHeight: 1,
    fontFamily: effectiveFont(session).family,
    theme: palette,
    allowProposedApi: true,
    linkHandler: { activate: openLink, hover, leave },
    windowOptions: { pushTitle: true, popTitle: true },
  });
  const fit = new xterm.FitAddon();
  terminal.loadAddon(fit);
  // A fresh view needs a full frame even when the remote terminal already has its fitted size.
  const entry: Entry = {
    terminal,
    fit,
    element,
    opened: false,
    session,
    recentLinks: [],
    fontRequest: 0,
    fontReady: false,
    repaint: true,
    unparsed: 0,
    search: new xterm.SearchAddon({ highlightLimit: findLimit + 1 }),
    zoom: 0,
  };
  terminal.loadAddon(entry.search);
  entry.search.onDidChangeResults(({ resultIndex, resultCount }) => {
    if (!entry.find) return;
    entry.find = { ...entry.find, index: resultIndex, count: resultCount };
    render();
  });
  terminal.onBell(() => notifyTerminalBell(session.id));
  /** The link a right press landed on, until its context menu opens or output or scrolling moves it. */
  let pressedLink: string | undefined;
  terminal.loadAddon(new xterm.WebLinksAddon(openLink, { hover, leave }));
  // Output or scrolling can move text away from the pointer, so the hovered link no longer applies.
  terminal.onWriteParsed(leave);
  terminal.onScroll(leave);
  // Recent hyperlink targets let the keyboard offer OSC 8 links; the built-in handler still handles each sequence.
  terminal.parser.registerOscHandler(8, (data) => {
    const url = data.slice(data.indexOf(';') + 1);
    if (webLink(url)) {
      const index = entry.recentLinks.indexOf(url);
      if (index >= 0) entry.recentLinks.splice(index, 1);
      entry.recentLinks.push(url);
      if (entry.recentLinks.length > linkLimit) entry.recentLinks.shift();
    }
    return false;
  });
  const tracking = () => terminal.modes.mouseTrackingMode !== 'none';
  const copy = (text: string) => run('clipboard', api.copy(text), session.connectionId);
  // Copying leaves the selection in place, so it can be copied again or extended.
  const copySelection = () => {
    const text = terminal.getSelection();
    if (text) void copy(text);
  };
  const inputFailed = (message: string) => localErrors.report({
    source: 'terminal', message, label: connectionOf(session.connectionId)?.label ?? 'App',
    connectionId: session.connectionId, terminalId: session.id,
  });
  // A right press on a link, or a Shift+right press, opens a menu; neither the press nor its release reaches the
  // application's mouse reporting.
  let rightTaken = false;
  element.addEventListener(
    'mousedown',
    (event) => {
      if (event.button === 0 && event.shiftKey && event.isTrusted && (!tracking() || mac)) {
        // Shift+drag selects like a plain drag instead of extending from the last click. With mouse reporting on, xterm
        // forces a selection for Shift itself, except on macOS, where only an Option press can force one, so the
        // replacement press holds Option while forcing is on.
        event.preventDefault();
        event.stopPropagation();
        const force = tracking();
        const { view, detail, screenX, screenY, clientX, clientY, ctrlKey, altKey, metaKey, buttons } = event;
        const init = { view, detail, screenX, screenY, clientX, clientY, ctrlKey, altKey: altKey || force, metaKey, buttons };
        terminal.options.macOptionClickForcesSelection = force;
        event.target?.dispatchEvent(new MouseEvent('mousedown', { ...init, bubbles: true, cancelable: true, composed: true }));
        terminal.options.macOptionClickForcesSelection = false;
        return;
      }
      if (event.button !== 2) return;
      pressedLink = entry.link;
      rightTaken = Boolean(pressedLink) || (event.shiftKey && tracking());
      if (rightTaken) {
        event.preventDefault();
        event.stopPropagation();
      }
    },
    true,
  );
  element.addEventListener(
    'mouseup',
    (event) => {
      if (event.button !== 2 || !rightTaken) return;
      rightTaken = false;
      event.preventDefault();
      event.stopPropagation();
    },
    true,
  );
  element.addEventListener(
    'contextmenu',
    (event) => {
      const pointer = event.button === 2,
        url = pointer ? (pressedLink ?? entry.link) : undefined;
      pressedLink = undefined;
      if (!pointer || (!url && tracking() && !event.shiftKey)) return;
      event.preventDefault();
      event.stopPropagation();
      if (url) {
        void run('browser', api.linkMenu(session.id, url, { x: event.clientX, y: event.clientY }), session.connectionId);
        return;
      }
      terminal.focus();
      const paste = () => {
        const epoch = transportEpoch, attempt = entry.session.attempt;
        return run('clipboard', api.readClipboard().then(text => {
          if (!attempt || entry.session.attempt !== attempt || transportEpoch !== epoch || entries.get(session.id) !== entry) {
            inputFailed(terminalInputInterrupted);
          } else terminal.paste(text);
        }), session.connectionId);
      };
      openMenu({ x: event.clientX, y: event.clientY, ownerDocument: element.ownerDocument }, [
        { label: 'Copy', shortcut: menuShortcuts.copy, disabled: !terminal.hasSelection(), action: copySelection },
        { label: 'Paste', shortcut: menuShortcuts.paste, disabled: entry.session.status !== 'connected', action: () => void paste() },
        { label: 'Select All', shortcut: menuShortcuts.selectAll, action: () => terminal.selectAll() },
        { separator: true },
        { label: 'Find…', shortcut: menuShortcuts.find, action: () => openFind(entry) },
      ], { stale: connectionChanges(session.connectionId) });
    },
    true,
  );
  terminal.parser.registerOscHandler(52, async (data) => {
    const separator = data.indexOf(';');
    const selection = data.slice(0, separator);
    const payload = data.slice(separator + 1);
    // OSC 52 is write-only; primary selections and clipboard queries are ignored.
    if (
      separator < 0 ||
      !/^[cpqs0-7]*$/.test(selection) ||
      (selection !== '' && !/[cs]/.test(selection)) ||
      payload === '?' ||
      payload.length > 1398104
    )
      return true;
    try {
      const bytes = Uint8Array.from(atob(payload), (character) => character.charCodeAt(0));
      if (bytes.length > 1024 * 1024) return true;
      const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
      await copy(text);
    } catch {
      /* Invalid clipboard data is ignored. */
    }
    return true;
  });
  // Shift+F10 or the context menu key offers the terminal's links; with none, the key goes to the application.
  let menuKey = false;
  terminal.attachCustomKeyEventHandler((event) => {
    const command = terminalCommand(event);
    if (command) {
      if (event.type === 'keydown') {
        event.preventDefault();
        if (command === 'copy' && !event.repeat) copySelection();
        else if (command === 'find' && !event.repeat) openFind(entry);
        else if (command !== 'copy' && command !== 'find') zoom(entry, command === 'zoom-in' ? 1 : command === 'zoom-out' ? -1 : undefined);
      }
      return false;
    }
    if (
      event.key === 'ContextMenu' ||
      (event.key === 'F10' && event.shiftKey && !event.ctrlKey && !event.altKey && !event.metaKey)
    ) {
      if (event.type === 'keydown') {
        const links = keyboardLinks(entry);
        menuKey = links.length > 0;
        if (menuKey) {
          event.preventDefault();
          // The menu opens at the cursor, where the terminal keeps its input.
          const cursor = terminal.textarea?.getBoundingClientRect();
          void run(
            'browser',
            api.linkMenu(session.id, links.length === 1 ? links[0] : links, { x: cursor?.left ?? 0, y: cursor?.bottom ?? 0 }),
            session.connectionId,
          );
        }
      }
      return !menuKey;
    }
    return true;
  });
  terminal.onData(data => {
    const { attempt } = entry.session;
    if (!attempt) return;
    void api.input(session.id, data, attempt).catch(error => inputFailed(error.message));
  });
  terminal.onResize(({ cols, rows }) => api.resize(session.id, cols, rows));
  terminal.onTitleChange((title) => setTerminalTitle(session.id, title));
  for (const chunk of pending.get(session.id) ?? []) writeOutput(entry, chunk);
  pending.delete(session.id);
  entries.set(session.id, entry);
  return entry;
}

export function write(id: string, data: string) {
  const entry = entries.get(id);
  if (entry) {
    writeOutput(entry, data);
    return;
  }
  if (retired.has(id)) return;
  const chunks = pending.get(id) ?? [];
  chunks.push(data);
  pending.set(id, chunks);
}

/** A connection's WebGL override, or the live global setting when inherited. */
const effectiveWebgl = (session: TerminalSession) =>
  connectionOf(session.connectionId)?.terminal.webgl ?? store.state.settings.terminal.webgl;

function fitVisible() {
  if (!xterm) return;
  const children = [...screens.values()].filter(screen => screen.child);
  for (const screen of screens.values()) {
    const id = screen.child?.row.id ?? current()?.id;
    const entry = id && entries.get(id);
    if (!entry || !entry.fontReady || screen.child && !screen.child.visible) continue;
    if (screen.drawing?.mode === 'fallback' && effectiveWebgl(entry.session)) {
      fit(screen, entry, true);
      continue;
    }
    const wants = effectiveWebgl(entry.session) && !screen.failed;
    fit(screen, entry, wants && (!screen.child || screen.allocated));
    if (screen.child && wants && !screen.allocated) waiting.add(entry.session.id);
  }
  for (const id of waiting) {
    const screen = screens.get(id)!;
    if (children.filter(s => s.allocated).length >= popoutSlots) {
      const idle = children.find(s => s.allocated && !s.child!.visible);
      if (!idle) break;
      idle.releaseGraphics();
    }
    waiting.delete(id);
    fit(screen, entries.get(id)!, true);
  }
}

function fit(screen: ReturnType<typeof createScreen>, entry: Entry, allowed: boolean) {
  const { host } = screen;
  // Cell metrics come from the font, so a terminal opens only once its font has loaded.
  if (!entry || entry.element.hidden || !entry.fontReady || host.clientWidth === 0 || host.clientHeight === 0) return;
  if (!entry.opened) {
    entry.terminal.open(entry.element);
    entry.opened = true;
    syncLigatures(entry);
    if (screen.child || focusPending?.id === entry.session.id && focusPending.from === document.activeElement && !dialogOpen())
      entry.terminal.focus();
    if (!screen.child) focusPending = undefined;
  }
  const before = [entry.terminal.cols, entry.terminal.rows];
  screen.draw(entry, allowed);
  entry.fit.fit();
  if (!entry.element.dataset.sized || before[0] !== entry.terminal.cols || before[1] !== entry.terminal.rows) {
    entry.element.dataset.sized = 'true';
    api.resize(entry.session.id, entry.terminal.cols, entry.terminal.rows, entry.repaint);
    entry.repaint = false;
  }
}
function visibleEntry() {
  const session = current();
  return session && entries.get(session.id);
}
export const findOpen = () => !!visibleEntry()?.find;

const host = document.createElement('div');
host.className = 'terminal-host';

/**
 * The most matches the find bar counts. The search addon tracks one more, from the top of the scrollback, so that a
 * count above the limit shows as more, and the active match's position only while it is among those counted.
 */
const findLimit = 1000;
/** The find bar's count: the active match and the number of matches, or only that there are more than the limit. */
function findCount({ index, count }: { index: number; count: number }) {
  if (count <= findLimit) return `${index + 1}/${count}`;
  return index >= 0 && index < findLimit ? `${index + 1}/${findLimit}+` : `${findLimit}+`;
}
/** Matches show in the theme's yellow over the terminal background, the active one stronger and outlined. */
function findOptions(): ISearchOptions {
  const { yellow = '#e5b96a', background = '#000000' } = palette;
  const mix = (amount: number) =>
    `#${[1, 3, 5].map((at) => Math.round(parseInt(yellow.slice(at, at + 2), 16) * amount + parseInt(background.slice(at, at + 2), 16) * (1 - amount)).toString(16).padStart(2, '0')).join('')}`;
  return {
    decorations: {
      matchBackground: mix(0.3),
      activeMatchBackground: mix(0.55),
      activeMatchBorder: yellow,
      matchOverviewRuler: yellow,
      activeMatchColorOverviewRuler: yellow,
    },
  };
}
/** Whether the find bar's field takes the keyboard as it mounts, which follows a keypress before the next one. */
let focusFind: Entry | undefined;
/** Opens a terminal's find bar, or returns to it, with its text selected. */
function openFind(entry: Entry) {
  const findField = entry.element.closest('.terminal-view')?.querySelector<HTMLInputElement>('.find-input');
  if (entry.find && findField) {
    findField.focus();
    findField.select();
    return;
  }
  entry.find ??= { text: '', index: -1, count: 0 };
  focusFind = entry;
  render();
}
/** Searches a terminal's scrollback upwards, towards older output, or downwards, wrapping at either end. */
function searchFor(entry: Entry, text: string, up: boolean) {
  if (!entry.find) return;
  entry.find = { ...entry.find, text };
  render();
  if (up) entry.search.findPrevious(text, findOptions());
  else entry.search.findNext(text, findOptions());
}
function closeFind(entry: Entry) {
  entry.find = undefined;
  entry.search.clearDecorations();
  render();
  entry.terminal.focus();
}
/**
 * Enter selects the previous match and Shift+Enter selects the next. Escape returns focus to the terminal.
 */
function FindBar({ entry }: { entry: Entry | undefined }) {
  const state = entry?.find;
  if (!entry || !state) return null;
  return (
    <div
      className="find-bar"
      role="search"
      onKeyDown={(event) => {
        if (event.key === 'Escape') {
          event.preventDefault();
          event.stopPropagation();
          closeFind(entry);
        } else if (terminalCommand(event.nativeEvent) === 'find') {
          event.preventDefault();
          event.currentTarget.querySelector<HTMLInputElement>('.find-input')?.select();
        }
      }}
    >
      <label className="find-field">
        <Icon name="search" />
        <input
          ref={(node) => {
            if (node && focusFind === entry) {
              focusFind = undefined;
              node.focus();
              node.select();
            }
          }}
          className="input find-input"
          type="text"
          aria-label="Find in Terminal"
          placeholder="Find"
          spellCheck={false}
          autoComplete="off"
          value={state.text}
          onChange={(event) => searchFor(entry, event.target.value, true)}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing || event.keyCode === 229 || event.key !== 'Enter') return;
            event.preventDefault();
            if (state.text) searchFor(entry, state.text, !event.shiftKey);
          }}
        />
      </label>
      <span className="find-count" role="status" hidden={!state.text}>
        {findCount(state)}
      </span>
      <IconButton icon="up" label="Previous Match" disabled={!state.count} onClick={() => searchFor(entry, state.text, true)} />
      <IconButton icon="down" label="Next Match" disabled={!state.count} onClick={() => searchFor(entry, state.text, false)} />
      <IconButton icon="close" label="Close Find" onClick={() => closeFind(entry)} />
    </div>
  );
}

export function Terminals() {
  useLayoutEffect(update);
  return <>
    <TerminalView />
    {[...popouts.values()].filter(child => child.row.kind === 'terminal').map(child =>
      createPortal(<TerminalView child={child} />, child.content, child.key))}
  </>;
}

function TerminalView({ child }: { child?: Popout }) {
  const frame = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const id = child?.row.id ?? '';
    const target = child ? host.cloneNode(false) as HTMLElement : host;
    const screen = createScreen(target, child);
    screens.set(id, screen);
    frame.current!.append(target);
    const view = target.ownerDocument.defaultView!;
    const observer = new view.ResizeObserver(() => view.requestAnimationFrame(fitVisible));
    observer.observe(target);
    const events = new AbortController();
    observeSelection(view, events.signal);
    return () => {
      events.abort();
      observer.disconnect();
      screen.pauseDrawing();
      screen.releaseGraphics();
      screens.delete(id);
      waiting.delete(id);
      target.remove();
    };
  }, [child]);
  const id = child?.row.id ?? current()?.id;
  return (
    <section className="view terminal-view" aria-labelledby="view-title" hidden={!id}>
      <FindBar entry={id ? entries.get(id) : undefined} />
      <div ref={frame} className="terminal-frame" />
    </section>
  );
}

const current = () => {
  const s = mainSelection();
  return s?.kind === 'terminal' ? store.state.terminals.find((t) => t.id === s.id) : undefined;
};

onViewActivated(() => {
  const session = current();
  if (!session) return;
  fitVisible();
  const entry = entries.get(session.id);
  if (entry?.opened) entry.terminal.focus();
  else focusPending = { id: session.id, from: document.activeElement };
});

/**
 * The terminal a primary press landed in, and whether the press selects: xterm starts a new selection with every press
 * unless mouse reporting is on, where only Shift forces one. A press the terminal replaces keeps the original's record.
 */
let press: { entry: Entry; selecting: boolean } | undefined;
// Text a press selects is copied, unless it is blank, and stays selected. xterm finishes a selection in its document
// mouseup listener, which runs before this one. A press outside the terminals, as in a menu, leaves a selection alone.
function observeSelection(window: Window, signal: AbortSignal) {
  window.addEventListener('mousedown', (event) => {
    if (!event.isTrusted) return;
    const entry = event.button === 0 ? [...entries.values()].find(({ element }) => element.contains(event.target as Node)) : undefined;
    press = entry && { entry, selecting: event.shiftKey || entry.terminal.modes.mouseTrackingMode === 'none' };
  }, { capture: true, signal });
  window.addEventListener('mouseup', (event) => {
    const pressed = press;
    if (event.button !== 0 || !pressed) return;
    press = undefined;
    const { terminal, session } = pressed.entry;
    if (!pressed.selecting || !terminal.hasSelection()) return;
    const text = terminal.getSelection();
    if (text.trim()) void run('clipboard', api.copy(text), session.connectionId);
  }, { signal });
}

export function syncSessions(previous: TerminalSession[]) {
  // A tab can close while xterm loads, before its buffered output has an entry.
  const live = new Set(store.state.terminals.map(t => t.id));
  for (const { id } of previous) {
    if (live.has(id)) continue;
    retired.add(id);
    pending.delete(id);
    processed.delete(id);
  }
  if (live.size) {
    loading ??= run('terminal', import('./xterm').then(module => {
      xterm = module;
      render();
    }));
  }
}

function update() {
  const session = current();
  if (focusPending?.id !== session?.id) focusPending = undefined;
  if (!xterm) return;
  for (const [id, screen] of screens) {
    const entry = entries.get(id || session?.id || '');
    if (screen.drawing && (screen.drawing.entry !== entry || screen.child?.visible === false)) screen.pauseDrawing();
    if (!screen.child) continue;
    if (screen.allocated && (!entry || !effectiveWebgl(entry.session))) {
      screen.pauseDrawing();
      screen.releaseGraphics();
    }
    if (!screen.child.visible || !entry || !effectiveWebgl(entry.session)) waiting.delete(id);
  }
  for (const [id, entry] of entries)
    if (retired.has(id)) {
      localErrors.setCurrent(graphicsErrorKey(entry));
      entry.terminal.dispose();
      entry.element.remove();
      entries.delete(id);
    }
  for (const session of store.state.terminals) {
    const entry = entries.get(session.id) ?? create(session);
    entry.session = session;
    const ended = session.status === 'closed';
    if (ended !== Boolean(entry.cursorHidden)) {
      entry.cursorHidden = ended;
      if (ended) settleClosed(entry);
      else entry.terminal.write('\x1b[?25h');
    }
    syncFont(entry);
    syncLigatures(entry);
    if (!effectiveWebgl(session)) localErrors.setCurrent(graphicsErrorKey(entry));
  }
  const enabled = [...entries.values()].some(entry => effectiveWebgl(entry.session));
  const main = screens.get('')!;
  if (!enabled && main.allocated) {
    main.pauseDrawing();
    main.releaseGraphics();
  }
  if (main.failed) localErrors.setCurrent('webgl', enabled
    ? { source: 'webgl', label: 'App', message: 'WebGL rendering is disabled.' } : undefined);
  for (const [id, entry] of entries) {
    const child = screens.get(id);
    const shown = !!child || id === session?.id;
    const target = child?.host ?? host;
    if (!shown) entry.link = undefined;
    entry.element.hidden = !shown;
    if (entry.element.parentElement !== target) {
      target.append(entry.element);
      entry.font = undefined;
      syncFont(entry);
      if (entry.opened) {
        xterm.moveTerminal(entry.terminal, entry.element);
        if (shown) entry.terminal.focus();
      }
    }
  }
  if (session || screens.size > 1) requestAnimationFrame(fitVisible);
}
