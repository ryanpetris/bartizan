import { useLayoutEffect, useRef } from 'react';
import { Terminal, type ITheme } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { WebLinksAddon } from '@xterm/addon-web-links';
import { WebglAddon } from '@xterm/addon-webgl';
import { SearchAddon, type ISearchOptions } from '@xterm/addon-search';
import { shortcutKey, terminalInputInterrupted, type TerminalSession } from '../shared';
import { api, store, run, render, connectionOf, dialogOpen, onFocusRequest, setTerminalTitle, terminalName, terminalState, reconnect, reconnectPending, reconnectTerminal, failed, focusView } from './store';
import { Button, Icon, IconButton } from './ui';
import { terminalFontFamily, loadFontStyles } from './fonts';
import { operatorJoiner } from './ligatures';
import { activeTheme } from './themes';
import { localErrors } from './errors';
import { openMenu, connectionChanges } from './menu';
import { notifyTerminalBell } from './terminal-attention';

/**
 * `link` is the web link under the pointer; `recentLinks` holds recent OSC 8 hyperlink targets, oldest first. `font` is the
 * latest requested font, applied once `fontRequest` still matches after its styles load; a terminal opens only once
 * `fontReady`. `focusPending` records where focus was when focus was requested before the terminal opened; the terminal
 * takes focus when it opens only if focus is still there.
 */
type Entry = {
  terminal: Terminal;
  fit: FitAddon;
  element: HTMLElement;
  opened: boolean;
  session: TerminalSession;
  graphics?: Graphics;
  rendererAttempted?: boolean;
  /**
   * The DOM renderer took over while the terminal was hidden, so its letter spacing comes from a measurement that saw no
   * width; it is measured again when the terminal is next shown.
   */
  domSpacingStale?: boolean;
  link?: string;
  recentLinks: string[];
  font?: string;
  fontRequest: number;
  fontReady: boolean;
  focusPending?: { from: Element | null };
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
/** The pattern the web links addon underlines. */
const urlPattern = /(https?|HTTPS?):[/]{2}[^\s"'!*(){}|\\\^<>`]*[^\s"':,.!?{}|\\\^~\[\]`()<>]/g;
/** A link the browser can open: an HTTP or HTTPS URL of at most 8192 characters with a host, and no whitespace, control characters or credentials. */
function webLink(value: string | undefined): value is string {
  if (!value || value.length > 8192 || /[\s\x00-\x1f\x7f-\x9f]/.test(value)) return false;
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
  // Wrapped rows join into one logical line so a link that wraps is found whole.
  let y = buffer.viewportY;
  while (y > 0 && buffer.getLine(y)?.isWrapped) y--;
  let text = '';
  for (
    let line = buffer.getLine(y);
    line && (y < buffer.viewportY + terminal.rows || line.isWrapped);
    line = buffer.getLine(++y)
  ) {
    if (!line.isWrapped && text) {
      for (const match of text.matchAll(urlPattern)) add(match[0]);
      text = '';
    }
    text += line.translateToString(!buffer.getLine(y + 1)?.isWrapped);
  }
  for (const match of text.matchAll(urlPattern)) add(match[0]);
  for (const url of [...entry.recentLinks].reverse()) add(url);
  return found;
}
let webglFailed = false;
const graphicsErrorKey = (entry: Entry) => `webgl:${entry.session.id}`;
function reportGraphicsLoss(entry: Entry) {
  if (webglFailed) return;
  localErrors.setCurrent(graphicsErrorKey(entry), {
    source: 'webgl', connectionId: entry.session.connectionId, terminalId: entry.session.id,
    label: connectionOf(entry.session.connectionId)?.label ?? 'Connection',
    message: `WebGL rendering is disabled for ${terminalName(entry.session)}.`,
  });
}

/**
 * A terminal's WebGL renderer with the canvas and context the renderer itself created, kept so that disposing it can
 * free that context: a disposed renderer's context stays alive until it is lost, and the browser drops the oldest
 * context once too many are live. `detach` removes the loss reporting for a renderer being taken down deliberately.
 */
type Graphics = {
  addon: WebglAddon;
  canvas?: HTMLCanvasElement;
  context?: WebGL2RenderingContext;
  detach?: () => void;
};
/** The canvases a terminal's renderers draw on, which excludes the overview ruler outside the screen. */
const screenCanvases = (element: HTMLElement) =>
  element.querySelectorAll<HTMLCanvasElement>('.xterm-screen canvas');
/**
 * The canvas and context a renderer added to a terminal's screen. The renderer's own canvas carries no class, unlike
 * the layer canvases it draws on in 2D, so no canvas the renderer did not add is inspected.
 */
function ownedGraphics(addon: WebglAddon, element: HTMLElement, before: Set<Element>): Graphics {
  for (const canvas of screenCanvases(element)) {
    if (before.has(canvas) || canvas.className.includes('-layer')) continue;
    const context = canvas.getContext('webgl2');
    if (context) return { addon, canvas, context };
  }
  return { addon };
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
/** Disposes a renderer and frees the context it owns. Its own loss follows from this teardown, so it is not reported. */
function releaseGraphics(graphics: Graphics) {
  graphics.detach?.();
  graphics.addon.dispose();
  graphics.context?.getExtension('WEBGL_lose_context')?.loseContext();
}
/**
 * Terminals holding a live WebGL renderer, least recently shown first. Hidden terminals keep theirs, since taking a
 * renderer down while its terminal is in view redraws every row through the DOM renderer; the oldest hidden ones give
 * theirs up so the number stays well below the contexts the browser keeps live.
 */
const liveGraphics = new Set<Entry>();
const maxWebglContexts = 8;
function stopGraphics(entry: Entry) {
  if (!entry.graphics) return;
  releaseGraphics(entry.graphics);
  entry.graphics = undefined;
  entry.domSpacingStale = Boolean(entry.element.hidden);
  liveGraphics.delete(entry);
}
/** A hidden terminal whose context is lost gives up its renderer and starts a new one when next shown. */
function dropHiddenGraphics(entry: Entry) {
  stopGraphics(entry);
  entry.rendererAttempted = false;
  localErrors.setCurrent(graphicsErrorKey(entry));
}
/**
 * Draws a terminal with the WebGL renderer, reporting what the renderer does so the main process can record it. A
 * renderer that cannot load, or whose context is lost for good, leaves the terminal drawing through the DOM renderer.
 */
function startGraphics(entry: Entry) {
  entry.rendererAttempted = true;
  const before = new Set<Element>(screenCanvases(entry.element));
  let addon: WebglAddon | undefined;
  try {
    addon = new WebglAddon();
    entry.terminal.loadAddon(addon);
  } catch {
    // ponytail: bound retained addon listeners to one failed constructor; full cleanup needs an upstream fix.
    webglFailed = true;
    for (const terminal of entries.values()) localErrors.setCurrent(graphicsErrorKey(terminal));
    localErrors.setCurrent('webgl', { source: 'webgl', label: 'App', message: 'WebGL rendering is disabled.' });
    if (addon) releaseGraphics(ownedGraphics(addon, entry.element, before));
    for (const canvas of screenCanvases(entry.element)) if (!before.has(canvas)) canvas.remove();
    for (const other of liveGraphics) stopGraphics(other);
    api.graphics({ event: 'fallback' });
    return;
  }
  const graphics = ownedGraphics(addon, entry.element, before);
  entry.graphics = graphics;
  liveGraphics.add(entry);
  const { canvas } = graphics;
  // A context the browser takes away, such as when too many are live, is lost without the terminal asking for it.
  const lost = () => {
    api.graphics({ event: 'lost' });
    if (entry.element.hidden) dropHiddenGraphics(entry);
    else reportGraphicsLoss(entry);
  };
  const restored = () => {
    localErrors.setCurrent(graphicsErrorKey(entry));
    api.graphics({ event: 'restored' });
  };
  canvas?.addEventListener('webglcontextlost', lost);
  canvas?.addEventListener('webglcontextrestored', restored);
  graphics.detach = () => {
    canvas?.removeEventListener('webglcontextlost', lost);
    canvas?.removeEventListener('webglcontextrestored', restored);
  };
  // The renderer reports a loss it could not restore; the terminal then draws through the DOM renderer.
  addon.onContextLoss(() => {
    if (entry.graphics !== graphics) return;
    if (entry.element.hidden) return dropHiddenGraphics(entry);
    stopGraphics(entry);
    reportGraphicsLoss(entry);
    api.graphics({ event: 'fallback' });
    fitVisible();
  });
  localErrors.setCurrent(graphicsErrorKey(entry));
  api.graphics({ event: 'started', backend: backendOf(graphics.context) });
}

const dark = matchMedia('(prefers-color-scheme: dark)');
/** Terminal colours come from the chosen theme and follow the appearance. */
const theme = () => activeTheme().terminal[store.state.settings.appearance === 'system' ? (dark.matches ? 'dark' : 'light') : store.state.settings.appearance];
export function applyTheme() {
  host.style.backgroundColor = theme().background!;
  for (const entry of entries.values()) entry.terminal.options.theme = theme();
}
dark.addEventListener('change', applyTheme);

/**
 * A terminal's font: its connection's override, taken when it connected, or the global setting, with its size changed
 * by the terminal's own zoom.
 */
function effectiveFont(session: TerminalSession, zoom = 0) {
  const settings = store.state.settings,
    terminal = connectionOf(session.connectionId)?.terminal,
    size = terminal?.font_size ?? settings.terminalFontSize;
  return {
    family: terminalFontFamily(terminal?.font ?? settings.terminalFont),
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
  connectionOf(session.connectionId)?.terminal.ligatures ?? store.state.settings.terminalLigatures;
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
  void loadFontStyles(family, size).then(() => {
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
  const terminal = new Terminal({
    scrollback: connectionOf(session.connectionId)?.terminal.scrollback ?? 5000,
    fontSize: effectiveFont(session).size,
    lineHeight: 1,
    fontFamily: effectiveFont(session).family,
    theme: theme(),
    allowProposedApi: true,
    linkHandler: { activate: openLink, hover, leave },
    windowOptions: { pushTitle: true, popTitle: true },
  });
  const fit = new FitAddon();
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
    search: new SearchAddon({ highlightLimit: findLimit + 1 }),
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
  terminal.loadAddon(new WebLinksAddon(openLink, { hover, leave }));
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
      openMenu({ x: event.clientX, y: event.clientY }, [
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
  if (chunks.length > 512) acknowledge(id, chunks.shift()!.length);
  pending.set(id, chunks);
}

/** A connection's WebGL override, or the live global setting when inherited. */
const effectiveWebgl = (session: TerminalSession) =>
  connectionOf(session.connectionId)?.terminal.webgl ?? store.state.settings.terminalWebgl;

function fitVisible() {
  const entry = visibleEntry();
  // Cell metrics come from the font, so a terminal opens only once its font has loaded.
  if (!entry || !entry.fontReady || host.clientWidth === 0 || host.clientHeight === 0) return;
  if (!entry.opened) {
    entry.terminal.open(entry.element);
    entry.opened = true;
    syncLigatures(entry);
    if (entry.focusPending && entry.focusPending.from === document.activeElement && !dialogOpen())
      entry.terminal.focus();
    entry.focusPending = undefined;
  }
  const before = [entry.terminal.cols, entry.terminal.rows];
  if (entry.graphics) {
    liveGraphics.delete(entry);
    liveGraphics.add(entry);
  } else if (effectiveWebgl(entry.session) && !entry.rendererAttempted && !webglFailed) {
    for (const oldest of liveGraphics) {
      if (liveGraphics.size < maxWebglContexts) break;
      stopGraphics(oldest);
      oldest.rendererAttempted = false;
    }
    startGraphics(entry);
  }
  if (entry.domSpacingStale) {
    entry.domSpacingStale = false;
    // Any option change makes the DOM renderer measure its letter spacing again, now that the terminal is in view.
    if (!entry.graphics) {
      const cursorWidth = entry.terminal.options.cursorWidth ?? 1;
      entry.terminal.options.cursorWidth = cursorWidth + 1;
      entry.terminal.options.cursorWidth = cursorWidth;
    }
  }
  entry.fit.fit();
  if (!entry.element.dataset.sized || before[0] !== entry.terminal.cols || before[1] !== entry.terminal.rows) {
    entry.element.dataset.sized = 'true';
    api.resize(entry.session.id, entry.terminal.cols, entry.terminal.rows, entry.repaint);
    entry.repaint = false;
  }
}
function visibleEntry() {
  return store.selection?.kind === 'terminal' ? entries.get(store.selection.id) : undefined;
}

const host = document.createElement('div');
host.className = 'terminal-host';
applyTheme();
/**
 * The strip over a terminal that is not connected, and how it reconnects: with its connection when that has closed,
 * which starts again only the terminals the connection cut off, or alone on a connection that is up. It does not
 * reconnect while its connection is reconnecting.
 */
function stripOf(terminal: TerminalSession) {
  const state = terminalState(terminal),
    connection = connectionOf(terminal.connectionId);
  if (state.status === 'connected') return;
  if (state.status === 'connecting') return { status: state.status, label: 'Connecting', failed: false };
  if (connection?.status === 'closed')
    return {
      status: state.status,
      label: failed(connection) ? 'Connection failed' : 'Connection closed',
      failed: failed(connection),
      retry: reconnectPending(connection.id) ? undefined : () => reconnect(connection.id),
    };
  return {
    status: state.status,
    label: failed(state) ? 'Terminal failed' : 'Terminal closed',
    failed: failed(state),
    retry: connection?.status === 'connected' ? () => reconnectTerminal(terminal) : undefined,
  };
}
let findField: HTMLInputElement | null = null;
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
  const { yellow = '#e5b96a', background = '#000000' } = theme();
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
let focusFind = false;
/** Opens a terminal's find bar, or returns to it, with its text selected. */
function openFind(entry: Entry) {
  if (entry.find && findField) {
    findField.focus();
    findField.select();
    return;
  }
  entry.find ??= { text: '', index: -1, count: 0 };
  focusFind = true;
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
          findField?.select();
        }
      }}
    >
      <label className="find-field">
        <Icon name="search" />
        <input
          ref={(node) => {
            findField = node;
            if (node && focusFind) {
              focusFind = false;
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

/**
 * The terminal in view, with a strip above it while it is not connected. The strip stays in the accessibility tree
 * while the terminal is connected, so that its label is announced from the first change; the label is announced as it
 * changes for the same terminal, but not when another terminal comes into view.
 */
export function Terminals() {
  const ref = useRef<HTMLElement>(null),
    frame = useRef<HTMLDivElement>(null),
    announced = useRef<string>(undefined);
  useLayoutEffect(() => {
    frame.current!.append(host);
    return () => {
      host.remove();
    };
  }, []);
  const session = current(),
    strip = session && stripOf(session),
    retry = strip?.retry,
    quiet = announced.current !== session?.id;
  useLayoutEffect(() => {
    update();
    ref.current!.hidden = !session;
    announced.current = session?.id;
  });
  return (
    <section ref={ref} className="view terminal-view" aria-labelledby="view-title">
      <div className="terminal-strip" data-shown={strip ? '' : undefined} data-failed={strip?.failed ? '' : undefined}>
        {strip && <span className="status-dot" data-status={strip.status} data-failed={strip.failed ? '' : undefined} aria-hidden="true" />}
        <p className="terminal-strip-label" role="status" aria-live={quiet ? 'off' : 'polite'}>
          {strip?.label}
        </p>
        {retry && (
          <Button
            icon="reload"
            data-tooltip="Reconnect"
            onClick={() => {
              retry();
              focusView();
            }}
          >
            Reconnect
          </Button>
        )}
      </div>
      <FindBar entry={session && entries.get(session.id)} />
      <div ref={frame} className="terminal-frame" />
    </section>
  );
}

const current = () => {
  const s = store.selection;
  return s?.kind === 'terminal' ? store.state.terminals.find((t) => t.id === s.id) : undefined;
};

new ResizeObserver(() => requestAnimationFrame(fitVisible)).observe(host);
onFocusRequest(() => {
  const entry = visibleEntry();
  if (!entry || dialogOpen()) return;
  fitVisible();
  if (entry.opened) entry.terminal.focus();
  else entry.focusPending = { from: document.activeElement };
});

/**
 * The terminal a primary press landed in, and whether the press selects: xterm starts a new selection with every press
 * unless mouse reporting is on, where only Shift forces one. A press the terminal replaces keeps the original's record.
 */
let press: { entry: Entry; selecting: boolean } | undefined;
// Text a press selects is copied, unless it is blank, and stays selected. xterm finishes a selection in its document
// mouseup listener, which runs before this one. A press outside the terminals, as in a menu, leaves a selection alone.
window.addEventListener('mousedown', (event) => {
  if (!event.isTrusted) return;
  const entry = event.button === 0 ? [...entries.values()].find(({ element }) => element.contains(event.target as Node)) : undefined;
  press = entry && { entry, selecting: event.shiftKey || entry.terminal.modes.mouseTrackingMode === 'none' };
}, true);
window.addEventListener('mouseup', (event) => {
  const pressed = press;
  if (event.button !== 0 || !pressed) return;
  press = undefined;
  const { terminal, session } = pressed.entry;
  if (!pressed.selecting || !terminal.hasSelection()) return;
  const text = terminal.getSelection();
  if (text.trim()) void run('clipboard', api.copy(text), session.connectionId);
});

function update() {
  const live = new Set(store.state.terminals.map((t) => t.id));
  for (const [id, entry] of entries)
    if (!live.has(id)) {
      // Disposing the terminal takes the renderer down with it; the context it owns is freed after that.
      localErrors.setCurrent(graphicsErrorKey(entry));
      entry.terminal.dispose();
      stopGraphics(entry);
      entry.element.remove();
      entries.delete(id);
      retired.add(id);
      pending.delete(id);
      processed.delete(id);
    }
  for (const id of pending.keys()) if (retired.has(id)) pending.delete(id);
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
    if (!effectiveWebgl(session)) {
      stopGraphics(entry);
      entry.rendererAttempted = false;
      localErrors.setCurrent(graphicsErrorKey(entry));
    }
  }
  if (webglFailed) localErrors.setCurrent('webgl', [...entries.values()].some(entry => effectiveWebgl(entry.session))
    ? { source: 'webgl', label: 'App', message: 'WebGL rendering is disabled.' } : undefined);
  const session = current();
  for (const [id, entry] of entries) {
    const shown = id === session?.id;
    if (!shown) {
      // A hidden terminal keeps a healthy renderer; a lost one is dropped so the terminal tries again when next shown.
      if (entry.graphics?.context?.isContextLost()) stopGraphics(entry);
      if (!entry.graphics) entry.rendererAttempted = false;
      entry.link = undefined;
      entry.focusPending = undefined;
    }
    entry.element.hidden = !shown;
  }
  if (session) requestAnimationFrame(fitVisible);
}
