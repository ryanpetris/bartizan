import type { HelperEnvelope, HelperMessage } from './helper-messages';
import { terminalInputInterrupted, type API } from './shared';
import { maxTerminalInputChunk, type Transport } from './transport';
export function createClient(transport: Transport, requestAttention: API['requestAttention'] = () => {}): API {
  let nextId = 0;
  const invoke = async (request: Transport['request'], method: string, ...args: unknown[]): Promise<any> => {
    while (args.length && args.at(-1) === undefined) args.pop();
    const response = await request({ id: ++nextId, method, args });
    if (response.fields) throw { message: response.error, fields: response.fields };
    if (response.error !== undefined) throw new Error(response.error);
    return response.result;
  };
  const call = (method: string, ...args: unknown[]) => invoke(transport.request, method, ...args);
  const notify = (method: string, ...args: unknown[]) => {
    void call(method, ...args).catch(error => console.error(`${method}:`, error));
  };
  const inputs = new Map<string, { attempt?: string; done: Promise<string> }>();
  const desktopOnly = async () => { throw new Error('VNC is available only in the desktop app'); };
return {
  capabilities: () => call('capabilities'),
  requestAttention,
  graphics: event => notify('graphics', event),
  reportError: input => call('report-error', input),
  clearErrors: () => call('clear-errors'),
  answerCertificate: (id, allow) => call('certificate-answer', id, allow),
  profileDraft: id => call('profile-draft', id),
  profilePreview: input => call('profile-preview', input),
  profileConnect: input => call('profile-connect', input),
  profileSave: input => call('profile-save', input),
  reloadConfig: () => call('reload-config'),
  chooseFile: () => call('choose-file'),
  activatedWithin: milliseconds => call('activated-within', milliseconds),
  askingToQuit: () => notify('asking-to-quit'),
  quit: () => notify('quit'),
  answerQuestion: (id, proceed) => notify('answer-question', id, proceed),
  setFullscreen: mode => call('set-fullscreen', mode),
  settings: patch => call('settings', patch),
  details: id => call('details', id),
  connect: target => call('connect', target),
  disconnect: id => call('disconnect', id),
  removeConnection: id => call('remove-connection', id),
  reconnect: id => call('reconnect', id),
  sendHelperMessage: (id, message) => call('helper-message', id, message),
  onHelperMessage: (type, callback) => transport.onEvent(event => {
    if (event.type === 'helper' && event.message.type === type) {
      try { callback(structuredClone(event) as unknown as HelperEnvelope<Extract<HelperMessage, { type: typeof type }>>); }
      catch (error) { console.error(error); }
    }
  }),
  resumeRemoteSessions: (id, keys, takeover) => call('resume-remote-sessions', id, keys, takeover),
  killRemoteSession: (id, key) => call('kill-remote-session', id, key),
  newTerminal: id => call('new-terminal', id),
  reconnectTerminal: id => call('reconnect-terminal', id),
  closeTerminal: id => call('close-terminal', id),
  newVnc: (connectionId, destination) => call('new-vnc', connectionId, destination),
  reconnectVnc: (connectionId, id) => call('reconnect-vnc', connectionId, id),
  closeVnc: (connectionId, id) => call('close-vnc', connectionId, id),
  stopVnc: (connectionId, id, attempt) => call('stop-vnc', connectionId, id, attempt),
  readVnc: transport.readVnc ?? desktopOnly,
  writeVnc: transport.writeVnc ?? desktopOnly,
  newApplication: (id, application) => call('new-application', id, application),
  retryApplication: id => call('retry-application', id),
  respondApplication: (id, consentId, accepted) => call('respond-application', id, consentId, accepted),
  newBrowser: id => call('new-browser', id),
  newBrowserTab: (id, session) => call('new-browser-tab', id, session),
  renameBrowser: (id, name) => call('rename-browser', id, name),
  openLink: (id, url) => call('open-link', id, url),
  linkMenu: (id, url, at) => call('link-menu', id, url, at),
  orderItems: (id, keys) => notify('order-items', id, keys),
  copy: text => call('copy', text),
  readClipboard: () => call('read-clipboard'),
  menuChosen: (id, item) => notify('menu-chosen', id, item),
  async input(id, data, expected) {
    if (typeof id !== 'string' || id.length > 36 || typeof data !== 'string' ||
        expected !== undefined && (typeof expected !== 'string' || expected.length > 36)) throw new Error('Invalid terminal input');
    if (!data.length) return;
    const active = inputs.get(id);
    const previous = active && (!active.attempt || !expected || active.attempt === expected) ? active.done : undefined;
    const request = transport.captureRequest?.() ?? transport.request;
    const send = async (): Promise<string> => {
      const earlier = previous ? await previous : undefined;
      let attempt = expected ?? earlier;
      for (let start = 0; start < data.length;) {
        let end = Math.min(start + maxTerminalInputChunk, data.length);
        if (end < data.length && /[\uD800-\uDBFF]/.test(data[end - 1])) end--;
        attempt = await invoke(request, 'input', id, data.slice(start, end), attempt);
        start = end;
      }
      return attempt!;
    };
    const delivery = send();
    const queued = previous || data.length > maxTerminalInputChunk ? { attempt: expected, done: delivery } : undefined;
    if (queued) inputs.set(id, queued);
    try { await delivery; }
    catch { throw new Error(terminalInputInterrupted); }
    finally { if (queued && inputs.get(id) === queued) inputs.delete(id); }
  },
  resize: (id, cols, rows, repaint) => notify('resize', id, cols, rows, repaint),
  acknowledge: (id, size) => notify('acknowledge', id, size),
  answer: (id, value) => call('answer', id, value),
  browser: (id, action, tab, url) => call('browser', id, action, tab, url),
  find: (id, tab, request) => call('find', id, tab, request),
  download: (id, action, download) => call('download', id, action, download),
  showBrowser: (id, bounds, tools) => notify('show-browser', id, bounds, tools),
  overlay: (name, bounds) => notify('overlay', name, bounds),
  onEvent: transport.onEvent,
};
}
