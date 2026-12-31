import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { API, Connection, RemoteProcess } from '../shared';
import { api, store, select, connectionOf, endpointParts, statusText, failed, onViewActivated, describeError, run } from './store';
import { Identicon, destinationSeed } from './identicon';
import { Icon, IconButton } from './ui';
import { pageName } from './chrome';

type ConnectionDetails = Awaited<ReturnType<API['details']>>;
export const openDetails = (id: string) => select({ kind: 'details', id });
const methods = { none: 'None', publickey: 'Public key', password: 'Password', 'keyboard-interactive': 'Keyboard-interactive' };
function duration(seconds: number) {
  return [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60]
    .map(value => String(value).padStart(2, '0')).join(':');
}

function Session({ info }: { info: ConnectionDetails }) {
  return <>
    <div className="details-route">
      <div className="details-endpoint">
        <span><Icon name="display" />Local endpoint</span>
        <span className="mono">{info.localAddress}</span>
      </div>
      <div className="details-path" aria-hidden="true"><Icon name={info.status === 'connected' ? 'lock' : 'link'} /></div>
      <div className="details-endpoint">
        <span><Icon name="terminal" />Remote endpoint</span>
        <span className="mono">{info.remoteAddress}</span>
      </div>
    </div>
    {info.fingerprint && <section aria-labelledby="identity-title">
      <h3 id="identity-title">Server identity</h3>
      <dl className="details-identity">
        {info.server && <><dt>SSH server</dt><dd className="mono">{info.server}</dd></>}
        <dt>Host key fingerprint</dt>
        <dd className="details-copy mono">
          <span>{info.fingerprint}</span>
          <IconButton icon="clipboard" label="Copy host key fingerprint" onClick={() => void run('clipboard', api.copy(info.fingerprint!))} />
        </dd>
      </dl>
    </section>}
    {info.kex && <section aria-labelledby="security-title">
      <h3 id="security-title">SSH session</h3>
      <dl className="details-settings">
        {info.authentication && <div><dt>{info.multiStep ? 'Final sign-in method' : 'Authentication'}</dt><dd>{methods[info.authentication]}</dd></div>}
        <div><dt>Host key algorithm</dt><dd className="mono">{info.hostKey}</dd></div>
        <div><dt>Key exchange</dt><dd className="mono">{info.kex}</dd></div>
        <div><dt>Cipher</dt><dd className="mono">{info.cipher}</dd></div>
        <div><dt>MAC</dt><dd className="mono">{info.mac ?? 'Integrated (AEAD)'}</dd></div>
        <div><dt>Compression</dt><dd>{info.compression}</dd></div>
      </dl>
    </section>}
  </>;
}

const processLabels = { starting: 'Starting', running: 'Running', retrying: 'Retrying', stopping: 'Stopping', failed: 'Failed' };
function ProcessRow({ process }: { process: RemoteProcess }) {
  return <li className="process-row" data-status={process.status} data-id={process.id}>
    <span className="process-name">{process.name}</span>
    <span className="process-status"><span className="status-dot" aria-hidden="true" />{processLabels[process.status]}</span>
    <span className="process-pid mono">{process.pid === undefined ? '' : `PID ${process.pid}`}</span>
    {process.message && <span className="process-message">{process.message}</span>}
  </li>;
}
export function Details() {
  const connection = store.selection?.kind === 'details' ? connectionOf(store.selection.id) : undefined;
  return connection ? <DetailsPage key={connection.id} connection={connection} /> : null;
}
function DetailsPage({ connection }: { connection: Connection }) {
  const page = useRef<HTMLElement>(null);
  useLayoutEffect(() => onViewActivated(() => page.current?.focus()), []);
  return <section ref={page} tabIndex={-1} className="view page connection-details" aria-label={pageName.details}>
    <DetailsContent key={connection.fileSession ?? connection.status} connection={connection} />
  </section>;
}

function DetailsContent({ connection }: { connection: Connection }) {
  const [info, setInfo] = useState<ConnectionDetails>();
  const [error, setError] = useState<string>();
  useEffect(() => {
    let pending = false;
    const read = async () => {
      if (pending) return;
      pending = true;
      try { setInfo(await api.details(connection.id)); setError(undefined); }
      catch (error) { setError(describeError(error).message); }
      finally { pending = false; }
    };
    void read();
    if (connection.status !== 'connected') return;
    const timer = setInterval(read, 2000);
    return () => clearInterval(timer);
  }, [connection.id, connection.status]);

  const address = endpointParts(connection.host, info?.username ?? connection.username, connection.port, true).text;
  return <div className="details-content">
    <header className="details-header">
      <div className="tile"><Identicon seed={connection.profileId ?? destinationSeed(connection.host, connection.username)} /></div>
      <div>
        <h2>{connection.label}</h2>
        <div className="details-copy mono">
          <span>{address}</span>
          <IconButton icon="clipboard" label="Copy address" onClick={() => void run('clipboard', api.copy(address), connection.id)} />
        </div>
      </div>
      <div className="details-state">
        <span className="details-status">
          <span className="status-dot" data-status={connection.status} data-failed={failed(connection) ? '' : undefined} aria-hidden="true" />
          {statusText(connection)}
        </span>
        {info?.duration !== undefined && <span className="details-duration mono"><Icon name="clock" /><span className="hidden-text">Connected for </span>{duration(info.duration)}</span>}
      </div>
    </header>
    {connection.failure && <p className="form-error" role="alert">{connection.failure}</p>}
    {error && <p className="form-error" role="alert">{error}</p>}
    {info?.localAddress && <>
      {connection.status === 'closed' && <h3>{info.authentication ? 'Last connection' : 'Last connection attempt'}</h3>}
      <Session info={info} />
    </>}
    {connection.processes.length > 0 && <section className="details-processes" aria-labelledby="processes-title">
      <h3 id="processes-title">Remote processes</h3>
      <ul className="process-list">
        {connection.processes.map(process => <ProcessRow key={process.id} process={process} />)}
      </ul>
    </section>}
  </div>;
}
