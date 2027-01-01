import { useEffect, useRef, useState } from 'react';
import type { GPU, Pair, Readings, Sample, Sensor } from '../monitor';
import { formatBytes } from '../shared';
import { api, connectionOf, describeError, useViewFocus, store, statusText } from './store';
import { Icon } from './ui';
import { pageName } from './chrome';
import './monitor.css';

const percent = (value: number | null | undefined) => value == null ? '—' : `${Number(value.toFixed(1))}%`;
function capacity(bytes: number) {
  if (bytes < 1024) return `${bytes} B`;
  const power = Math.min(4, Math.floor(Math.log2(bytes) / 10));
  return `${Number((bytes / 1024 ** power).toFixed(1))} ${['B', 'KiB', 'MiB', 'GiB', 'TiB'][power]}`;
}
const usage = ([used, total]: Pair) => `${capacity(used)} / ${capacity(total)}`;
function uptime(seconds: number) {
  const days = Math.floor(seconds / 86400);
  return `${days ? days + 'd ' : ''}${Math.floor(seconds / 3600) % 24}h ${Math.floor(seconds / 60) % 60}m`;
}

type Series = (point: Readings) => number | null | undefined;
function Graph({ sample, read, max = 100 }: { sample: Sample; read: Series; max?: number }) {
  const lines: Pair[][] = [];
  let line: Pair[] | undefined;
  for (const { age, values } of sample.history) {
    const value = read(values);
    if (value == null) { line = undefined; continue; }
    if (!line) lines.push(line = []);
    line.push([300 * (1 - age / sample.historySeconds), 59 - 58 * value / max]);
  }
  return <svg className="monitor-graph" viewBox="0 0 300 60" preserveAspectRatio="none" aria-hidden="true">
    {lines.map((points, i) => <g key={i}>
      <polygon points={`${points[0][0]},60 ${points.join(' ')} ${points.at(-1)![0]},60`} fill="currentColor" opacity=".12" />
      <polyline points={points.join(' ')} fill="none" stroke="currentColor" strokeWidth="1.75" vectorEffect="non-scaling-stroke" />
    </g>)}
  </svg>;
}

function Meter({ label, pair }: { label: string; pair: Pair }) {
  return <div className="monitor-meter">
    <span>{label}</span><meter aria-label={label} value={pair[0]} max={pair[1]} />
    <span>{usage(pair)}</span>
  </div>;
}

const labels: Record<string, string> = {
  sclk: 'GPU clock', mclk: 'Memory clock', edge: 'Edge', junction: 'Junction', mem: 'Memory', PPT: 'Package power',
};
function Sensors({ items }: { items: Sensor[] }) {
  return <dl className="monitor-sensors">{items.map(({ label, value, unit }, i) =>
    <div key={i}><dt>{labels[label] ?? label}</dt><dd>{Number(value.toFixed(unit === 'V' ? 3 : 1))} {unit === 'C' ? '°C' : unit}</dd></div>,
  )}</dl>;
}

function Graphics({ card, sample }: { card: GPU; sample: Sample }) {
  const busy = card.suspended ? null : card.busy;
  const extra = card.sensors.length > 0 || card.link || card.memoryBusy != null || (card.gttUsed != null && !!card.gttTotal);
  return <article className="monitor-gpu">
    <header>
      <div><h4>{card.name}</h4><span className="mono">{[card.driver, card.id].filter(Boolean).join(' · ')}</span></div>
      {card.suspended ? <span>Suspended</span> : busy != null &&
        <strong aria-label={`GPU utilization ${percent(busy)}`}>{percent(busy)}</strong>}
    </header>
    {busy != null && <Graph sample={sample} read={p => p.gpu[card.id]} />}
    {card.used != null && !!card.total && <Meter label="VRAM" pair={[card.used, card.total]} />}
    {extra && <details>
      <summary>Device metrics</summary>
      {card.gttUsed != null && !!card.gttTotal && <Meter label="GTT" pair={[card.gttUsed, card.gttTotal]} />}
      <div className="monitor-facts">
        {card.memoryBusy != null && <span>Memory activity <b>{percent(card.memoryBusy)}</b></span>}
        {card.link && <span>{card.link}</span>}
      </div>
      <Sensors items={card.sensors} />
    </details>}
  </article>;
}

function Throughput({ sample, kind }: { sample: Sample; kind: 'network' | 'disks' }) {
  const devices = Object.entries(sample.history.at(-1)!.values[kind]);
  if (!devices.length) return null;
  const network = kind === 'network';
  return <section>
    <h3>{network ? 'Network' : 'Disk activity'}</h3>
    {devices.map(([name, rates]) => {
      const max = Math.max(1, ...sample.history.map(p => Math.max(...(p.values[kind][name] ?? []))));
      return <article key={name} className="monitor-throughput">
        <h4 className="mono">{name}</h4>
        {(network ? ['Receive', 'Send'] : ['Read', 'Write']).map((label, i) => <div key={label}>
          <span>{label}</span>
          <Graph sample={sample} max={max} read={p => p[kind][name]?.[i]} />
          <b>{rates ? `${formatBytes(rates[i])}/s` : '—'}</b>
        </div>)}
      </article>;
    })}
  </section>;
}

function Dashboard({ sample, name }: { sample: Sample; name: string }) {
  const { history, memory, swap, model, frequency, load, pressure, gpus, sensors, filesystems } = sample;
  const current = history.at(-1)!.values;
  const cpu = Object.entries(sample.cores).sort(([a], [b]) => Number(a.slice(3)) - Number(b.slice(3)));
  const charts = [
    ['cpu', 'CPU', cpu.length ? `${cpu.length} logical CPUs` : ''],
    ['memory', 'Memory', memory && usage(memory)],
    ['swap', 'Swap', swap && usage(swap)],
  ] as const;
  const io = Object.keys(current.network).length + Object.keys(current.disks).length;
  if (!model && !cpu.length && current.cpu === undefined && !memory && !swap && !gpus.length && !io && !load && sample.uptime == null &&
      !frequency && !Object.keys(pressure).length && !Object.keys(sensors).length && !Object.keys(filesystems).length) {
    return <div className="empty-state"><Icon name="monitor" />No system metrics available</div>;
  }
  return <div className="monitor-content">
    <header className="monitor-header">
      <h2>{name}</h2>
      {sample.uptime != null && <span>Up {uptime(sample.uptime)}</span>}
      <span><i className="status-dot" data-status="connected" />Live · {sample.historySeconds}s window</span>
    </header>
    <div className="monitor-charts">
      {charts.map(([key, label, detail]) => (key === 'cpu' ? current.cpu !== undefined : current[key] != null) && <section key={key} data-metric={key}>
        <h3>{label}<strong>{percent(current[key])}</strong></h3>
        <span>{detail}</span>
        <Graph sample={sample} read={p => p[key]} />
      </section>)}
    </div>
    {(model || load || frequency || cpu.length > 0) && <section className="monitor-processor">
      <h3>{model || 'Processor'}</h3>
      <div className="monitor-facts">
        {frequency && <span>Frequency <b>{[...new Set(frequency.map(mhz => (mhz / 1000).toFixed(2)))].join(' – ')} GHz</b></span>}
        {load && <span>Load average {load.map((value, i) => <span key={i}>{[1, 5, 15][i]}m <b>{value.toFixed(2)}</b></span>)}</span>}
      </div>
      {cpu.length > 0 && <div className="monitor-cores">
        {cpu.map(([id, value]) => <meter key={id} aria-label={id} aria-hidden={value === null} data-tooltip={`CPU ${id.slice(3)} · ${percent(value)}`} value={value ?? 0} max={100} />)}
      </div>}
    </section>}
    {gpus.length > 0 && <section>
      <h3>Graphics</h3>
      {gpus.map(card => <Graphics key={card.id} card={card} sample={sample} />)}
    </section>}
    {io > 0 && <div className="monitor-io">
      <Throughput kind="network" sample={sample} />
      <Throughput kind="disks" sample={sample} />
    </div>}
    {Object.keys(filesystems).length > 0 && <section>
      <h3>Filesystems</h3>
      {Object.entries(filesystems).map(([path, pair]) => <Meter key={path} label={path} pair={pair} />)}
    </section>}
    {Object.keys(pressure).length > 0 && <section>
      <h3>Resource pressure <small>10s average</small></h3>
      <div className="monitor-facts">{Object.entries(pressure).map(([key, value]) =>
        <span key={key}>{key === 'cpu' ? 'CPU' : key === 'memory' ? 'Memory' : 'I/O'} <b>{percent(value)}</b></span>)}</div>
    </section>}
    {Object.keys(sensors).length > 0 && <section>
      <h3>Hardware sensors</h3>
      {Object.entries(sensors).map(([label, items]) => <article key={label}>
        <h4 className="mono">{label}</h4>
        <Sensors items={items} />
      </article>)}
    </section>}
  </div>;
}

export function SystemMonitor({ connectionId, visible }: { connectionId: string; visible: boolean }) {
  const page = useRef<HTMLElement>(null);
  const connection = connectionOf(connectionId)!;
  const [sample, setSample] = useState<Sample>();
  const [error, setError] = useState<string>();
  useViewFocus(page);
  useEffect(() => {
    if (connection.status !== 'connected') return;
    const scope = store.state.capabilities.embeddedBrowser ? connectionId : undefined;
    const active = () => visible && (scope !== undefined || !document.hidden);
    const visibility = () => {
      setSample(undefined);
      setError(undefined);
      void api.monitor(active() ? connectionId : null, scope).catch(e => setError(describeError(e).message));
    };
    const unsubscribe = api.onEvent(event => {
      if (event.type === 'monitor' && event.connectionId === connectionId && active()) {
        setSample(event.sample);
        setError(event.error);
      }
      if (event.type === 'transport') {
        if (event.error) { setSample(undefined); setError(event.error); }
        else visibility();
      }
    });
    visibility();
    if (!scope) document.addEventListener('visibilitychange', visibility);
    return () => {
      if (!scope) document.removeEventListener('visibilitychange', visibility);
      unsubscribe();
      void api.monitor(null, scope).catch(() => {});
    };
  }, [connectionId, connection.status, connection.fileSession, visible]);
  return <section ref={page} tabIndex={-1} className="view page system-monitor" aria-label={pageName.monitor}>
    {connection.status === 'connected' && sample ? <Dashboard sample={sample} name={connection.label} /> :
      <div className="empty-state"><Icon name="monitor" />{connection.status !== 'connected' ? statusText(connection) : error || 'Reading system metrics…'}</div>}
  </section>;
}
