import type { ThemeManifest } from './index';

export const rail: ThemeManifest = {
  name: 'Rail',
  axis: 'vertical',
  controls: {
    height: 44,
    dark: { color: '#1a1c23', symbolColor: '#dcdee6', modalSymbolColor: '#6c6d74' },
    light: { color: '#fcfcfd', symbolColor: '#23252f', modalSymbolColor: '#1d2233' },
  },
  // Toasts sit at the foot of the panel beside the rail, which a page view never covers; the home page, which has no page view, lies under them.
  // Beside a thin panel, the renderer's theme puts them over the view.
  toasts: { overlay: false, position: 'bottom-left', offset: { bottom: 12, left: 69 }, width: 'calc(var(--panel-width) - 19px)' },
};
