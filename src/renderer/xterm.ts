import { Terminal, type ILinkProvider } from '@xterm/xterm';
export { FitAddon } from '@xterm/addon-fit';
export { WebLinksAddon } from '@xterm/addon-web-links';
export { SearchAddon } from '@xterm/addon-search';
export { moveTerminal, createWebgl, drawWithDom, pauseRendering } from './webgl';

// The web links addon registers its provider on activation. The keyboard menu uses the same provider as the pointer.
export class LinkedTerminal extends Terminal {
  webLinks?: ILinkProvider;
  override registerLinkProvider(provider: ILinkProvider) {
    this.webLinks = provider;
    return super.registerLinkProvider(provider);
  }
}
