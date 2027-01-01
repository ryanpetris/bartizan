import { WebglAddon } from '@xterm/addon-webgl';
import type { IDisposable, Terminal } from '@xterm/xterm';

// The WebGL addon takes its renderer and services from xterm's private core. Keep that
// interface here so an xterm upgrade has one place to check.
type Listen = (listener: (event: unknown) => void) => IDisposable;
type Point = [number, number] | undefined;
interface Renderer extends IDisposable {
  dimensions: object;
  onRequestRedraw: Listen;
  handleResize(cols: number, rows: number): void;
  handleDevicePixelRatioChange(): void;
  handleCharSizeChanged(): void;
  handleBlur(): void;
  handleFocus(): void;
  handleCursorMove(): void;
  handleSelectionChanged(start: Point, end: Point, column: boolean): void;
  renderRows(start: number, end: number): void;
  clearTextureAtlas?(): void;
  clear(): void;
}

interface WebglRenderer extends Renderer {
  _model: object;
  _rectangleRenderer: { value: { updateBackgrounds(model: object): void } };
}

type Color = { rgba: number };
interface Core {
  _document: Document;
  screenElement: HTMLElement;
  buffer: unknown;
  buffers: unknown;
  unicodeService: unknown;
  linkifier: { onShowLinkUnderline: Listen; onHideLinkUnderline: Listen };
  _renderService: {
    dimensions: object;
    setRenderer(renderer: Renderer): void;
    _selectionState: { start: Point; end: Point; columnSelectMode: boolean };
  };
  _createRenderer(): Renderer;
  _logService: unknown;
  _characterJoinerService: { getJoinedCharacters(row: number): unknown };
  _charSizeService: { width: number; height: number };
  _coreBrowserService: { isFocused: boolean; dpr: number };
  coreService: { decPrivateModes: { synchronizedOutput: boolean }; isCursorInitialized: boolean; isCursorHidden: boolean };
  _decorationService: { forEachDecorationAtCell(...args: unknown[]): void };
  optionsService: { rawOptions: unknown; onOptionChange: Listen };
  _themeService: {
    colors: { foreground: Color; background: Color; cursor: Color; ansi: Color[] };
    onChangeColors: Listen;
  };
}
const coreOf = (terminal: Terminal) => (terminal as Terminal & { _core: Core })._core;

/** Reopening updates xterm's window, but its mouse reporting still listens on the original document. */
export function moveTerminal(terminal: Terminal, element: HTMLElement) {
  terminal.open(element);
  coreOf(terminal)._document = element.ownerDocument;
}

// xterm owns and disposes this binding. A hidden terminal keeps its cell metrics for
// scrolling, but even a selection refresh during output must never draw hidden rows.
function bind(terminal: Terminal, renderer?: WebglRenderer) {
  const service = coreOf(terminal)._renderService;
  let redraw: IDisposable | undefined;
  service.setRenderer({
    dimensions: renderer?.dimensions ?? structuredClone(service.dimensions),
    onRequestRedraw(listener) {
      redraw = renderer?.onRequestRedraw(listener);
      return { dispose: () => redraw?.dispose() };
    },
    handleResize(cols, rows) {
      if (!renderer) return;
      renderer.handleResize(cols, rows);
      // If a prompt takes focus before the next paint, the old block cursor stretches with the canvas.
      renderer._rectangleRenderer.value.updateBackgrounds(renderer._model);
    },
    handleDevicePixelRatioChange: () => renderer?.handleDevicePixelRatioChange(),
    handleCharSizeChanged: () => renderer?.handleCharSizeChanged(),
    handleBlur: () => renderer?.handleBlur(),
    handleFocus: () => renderer?.handleFocus(),
    handleCursorMove: () => renderer?.handleCursorMove(),
    handleSelectionChanged: (start, end, column) => renderer?.handleSelectionChanged(start, end, column),
    renderRows: (start, end) => renderer?.renderRows(start, end),
    clearTextureAtlas: () => renderer?.clearTextureAtlas?.(),
    clear: () => renderer?.clear(),
    dispose: () => redraw?.dispose(),
  });
}

export function pauseRendering(terminal: Terminal) {
  bind(terminal);
}

export function drawWithDom(terminal: Terminal) {
  const core = coreOf(terminal);
  core._renderService.setRenderer(core._createRenderer());
}

function channel() {
  const listeners = new Set<(event: unknown) => void>();
  const listen: Listen = listener => {
    listeners.add(listener);
    return { dispose: () => listeners.delete(listener) };
  };
  return { listen, fire: (event: unknown) => { for (const listener of listeners) listener(event); } };
}

// Resizing the addon resets both canvases and uploads the glyph atlas again.
// Keep the existing surface when the grid, font, and palette match.
function surface(terminal: Terminal) {
  const { _charSizeService: cell, _coreBrowserService: browser, _themeService: { colors } } = coreOf(terminal);
  return {
    grid: [terminal.cols, terminal.rows, terminal.options.fontFamily, terminal.options.fontSize, cell.width, cell.height, browser.dpr],
    palette: [colors.foreground.rgba, colors.background.rgba, colors.cursor.rgba, ...colors.ansi.map(color => color.rgba)],
  };
}

/** The addon owns one screen. Its services read the selected terminal, including
 * the buffer, cursor, selection colors, decorations, and ligature joiners. */
export function createWebgl(initial: Terminal) {
  const document = initial.element!.ownerDocument;
  const addon = new WebglAddon();
  const screen: HTMLElement = document.createElement('div');
  const colors = channel(), options = channel(), show = channel(), hide = channel();
  let active: Terminal | undefined = initial;
  let previous: ReturnType<typeof surface> | undefined;
  const core = () => coreOf(active!);
  let renderer!: WebglRenderer;
  let subscriptions: IDisposable[] = [];
  const view = {
    get element() { return active!.element; },
    get cols() { return active!.cols; },
    get rows() { return active!.rows; },
    get buffer() { return active!.buffer; },
    get options() { return active!.options; },
    _core: {
      // Disposing the shared view must not install a DOM renderer on a session.
      _store: { _isDisposed: false },
      _renderService: { setRenderer(value: typeof renderer) { renderer = value; } },
      _logService: core()._logService,
      screenElement: screen,
      get cols() { return active!.cols; },
      get rows() { return active!.rows; },
      get options() { return active!.options; },
      get buffer() { return core().buffer; },
      get buffers() { return core().buffers; },
      get unicodeService() { return core().unicodeService; },
      linkifier: { onShowLinkUnderline: show.listen, onHideLinkUnderline: hide.listen },
      _themeService: { get colors() { return core()._themeService.colors; }, onChangeColors: colors.listen },
      optionsService: { get rawOptions() { return core().optionsService.rawOptions; }, onOptionChange: options.listen },
      _charSizeService: {
        get width() { return core()._charSizeService.width; },
        get height() { return core()._charSizeService.height; },
      },
      _coreBrowserService: {
        window: document.defaultView!, mainDocument: document, onWindowChange: () => ({ dispose() {} }),
        get dpr() { return core()._coreBrowserService.dpr; },
        get isFocused() { return core()._coreBrowserService.isFocused; },
      },
      coreService: {
        get decPrivateModes() { return core().coreService.decPrivateModes; },
        get isCursorInitialized() { return core().coreService.isCursorInitialized; },
        get isCursorHidden() { return core().coreService.isCursorHidden; },
      },
      _characterJoinerService: { getJoinedCharacters: (row: number) => core()._characterJoinerService.getJoinedCharacters(row) },
      _decorationService: { forEachDecorationAtCell: (...args: unknown[]) => core()._decorationService.forEachDecorationAtCell(...args) },
    },
  };
  addon.activate(view as unknown as Terminal);
  const layers = [...screen.querySelectorAll('canvas')];
  const canvas = screen.querySelector<HTMLCanvasElement>('canvas:not(.xterm-link-layer)')!;
  const context = canvas.getContext('webgl2')!;
  return {
    canvas, context, onContextLoss: addon.onContextLoss,
    attach(next: Terminal) {
      active = next;
      const core = coreOf(next);
      view._core.screenElement = core.screenElement;
      core.screenElement.append(...layers);
      subscriptions = [
        core._themeService.onChangeColors(colors.fire), core.optionsService.onOptionChange(options.fire),
        core.linkifier.onShowLinkUnderline(show.fire), core.linkifier.onHideLinkUnderline(hide.fire),
      ];
      const { grid, palette } = surface(next);
      const samePalette = palette.every((value, i) => value === previous?.palette[i]);
      const { synchronizedOutput } = core.coreService.decPrivateModes;
      const reuse = samePalette && grid.every((value, i) => value === previous?.grid[i]) && !synchronizedOutput;
      if (reuse) {
        core.screenElement.style.width = canvas.style.width;
        core.screenElement.style.height = canvas.style.height;
      } else {
        renderer.handleDevicePixelRatioChange();
        renderer.handleResize(next.cols, next.rows);
        if (!samePalette) colors.fire(core._themeService.colors);
      }
      renderer.clear();
      // A blank buffer matches the cleared model, so xterm skips rebuilding the
      // background rectangles and would draw the previous terminal's colors.
      renderer._rectangleRenderer.value.updateBackgrounds(renderer._model);
      const { start, end, columnSelectMode } = core._renderService._selectionState;
      renderer.handleSelectionChanged(start, end, columnSelectMode);
      // Paint before xterm's visibility observer schedules its first refresh.
      if (!synchronizedOutput) renderer.renderRows(0, next.rows - 1);
      bind(next, renderer);
    },
    detach() {
      renderer.handleBlur();
      for (const subscription of subscriptions) subscription.dispose();
      subscriptions = [];
      screen.append(...layers);
      view._core.screenElement = screen;
      previous = surface(active!);
      active = undefined;
    },
    dispose() {
      view._core._store._isDisposed = true;
      addon.dispose();
      context.getExtension('WEBGL_lose_context')?.loseContext();
    },
  };
}
