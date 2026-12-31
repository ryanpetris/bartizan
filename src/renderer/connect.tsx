import { useEffect, useRef, useState } from 'react';
import type { PublicProfile as Profile } from '../config-schema';
import { parseDestination } from '../shared';
import { Button, Icon, IconButton, Tags } from './ui';
import { Notice, Picker, type PickerPosition, type PickerRow } from './picker';
import {
  api,
  store,
  run,
  describeError,
  statusText,
  profileName,
  endpointParts,
  profileEndpoint,
  activeConnection,
  matchProfiles,
  savedTabIcon,
  tabType,
  connectTarget,
} from './store';
import { pageName } from './chrome';
import { openConnection, connectProfile } from './connection-form';
import { Identicon, destinationSeed } from './identicon';
import './connect.css';

/** An endpoint's parts, each set apart so the user, host and port read at a glance. */
function Endpoint({ parts }: { parts: ReturnType<typeof endpointParts> }) {
  return (
    <>
      {parts.username && (
        <>
          <span className="endpoint-user">{parts.username}</span>
          <span className="endpoint-separator">@</span>
        </>
      )}
      <span className="endpoint-host">{parts.address}</span>
      {parts.port !== undefined && (
        <>
          <span className="endpoint-separator">:</span>
          <span className="endpoint-port">{parts.port}</span>
        </>
      )}
    </>
  );
}
/** A profile's identicon and status, its name, its endpoint and its tags. */
function ProfileSummary({ profile }: { profile: Profile }) {
  const active = activeConnection(profile.id);
  const parts = profileEndpoint(profile);
  return (
    <>
      <span className="tile" aria-hidden="true">
        <Identicon seed={profile.id} />
        <span className="status-dot" hidden={!active} data-status={active?.status} />
      </span>
      <span className="item-titles">
        <span className="profile-identity">
          <span className="item-label">{profileName(profile)}</span>
          <span className="item-detail endpoint mono">{parts && <Endpoint parts={parts} />}</span>
        </span>
        <Tags tags={profile.tags} />
      </span>
    </>
  );
}
/** A direct connection to what the search names, with its endpoint as it will be used, defaults included. */
function DestinationSummary({ destination }: { destination: NonNullable<ReturnType<typeof parseDestination>> }) {
  const { host } = destination,
    defaults = store.state.defaults;
  const username = destination.user ?? defaults.user ?? undefined;
  const parts = endpointParts(host, username, destination.port ?? defaults.port ?? undefined, destination.port !== undefined);
  return (
    <>
      <span className="tile" aria-hidden="true">
        <Identicon seed={destinationSeed(host, username)} />
      </span>
      <span className="destination-label" data-tooltip={`Connect to ${parts.text}`} data-tooltip-on-parent-focus="">
        Connect to{' '}
        <span className="destination-target endpoint mono">
          <Endpoint parts={parts} />
        </span>
      </span>
    </>
  );
}
/**
 * How long a connection that was made has to take the view before the page offers itself again: long enough for a new
 * terminal to open over SSH, which is what the page can be waiting on once the connection itself is there.
 */
const hold = 1500;
export function Connect() {
  const [position] = useState<PickerPosition>({ query: '', top: 0 });
  const [expanded, setExpanded] = useState(new Map<string, boolean>());
  return store.selection?.kind === 'connect' ? <ConnectPage position={position} expanded={expanded} setExpanded={setExpanded} /> : null;
}
/**
 * The page the New Connection button shows: the profiles that match the search, each with Edit, then a direct
 * connection when the search names a destination. Choosing a row connects to it.
 */
function ConnectPage({ position, expanded, setExpanded }: {
  position: PickerPosition;
  expanded: Map<string, boolean>;
  setExpanded(value: Map<string, boolean>): void;
}) {
  const [query, setQuery] = useState(position.query),
    [connecting, setConnecting] = useState(false),
    [failure, setFailure] = useState<unknown>();
  // The page takes one choice at a time, held by a ref because a second press can land before the first has rendered.
  // A connection that was made takes the view from the page; one that failed, and one that has not shown anything
  // within `hold`, leave the page ready for the next choice.
  const pending = useRef(false),
    held = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(held.current), []);
  const start = (connect: () => Promise<boolean>) => {
    if (pending.current) return;
    pending.current = true;
    setConnecting(true);
    const ready = () => {
      pending.current = false;
      setConnecting(false);
    };
    void connect().then((made) => (made ? (held.current = setTimeout(ready, hold)) : ready()), ready);
  };
  const destination = parseDestination(query);
  const rows: PickerRow[] = [
    ...matchProfiles(query).flatMap(({ profile, matches, context }): PickerRow[] => {
      const connection = activeConnection(profile.id);
      const key = `profile:${profile.id}`;
      const open = expanded.get(profile.id) ?? !!matches.length;
      const tabs = matches.length ? matches : profile.tabs ?? [];
      const parent: PickerRow = {
        key, context: context && open,
        expand: tabs.length ? { open, toggle: () => setExpanded(new Map(expanded).set(profile.id, !open)), name: profileName(profile) } : undefined,
        className: 'profile-row',
        disabled: connecting,
        row: { 'data-id': profile.id },
        item: { className: 'profile-item', 'aria-description': connection && statusText(connection) },
        content: <ProfileSummary profile={profile} />,
        choose: () => start(() => connectProfile(profile.id)),
        action: (tabIndex) => (
          <IconButton
            icon="sliders"
            label={`Edit ${profileName(profile)}`}
            tooltip="Edit"
            className="profile-edit"
            tabIndex={tabIndex}
            onClick={() => openConnection(profile.id)}
          />
        ),
      };
      if (!open) return [parent];
      return [parent, ...tabs.map((tab): PickerRow => ({
        key: `tab:${profile.id}:${tab.id}`, parent: key, className: 'saved-row', disabled: connecting,
        item: { 'aria-label': `${tab.name}, ${tabType[tab.type]}, ${profileName(profile)}` },
        content: <>
          <Icon name={savedTabIcon(tab)} />
          <span className="item-label">{tab.name}</span>
          <span className="item-detail">{tabType[tab.type]}</span>
        </>,
        choose: () => start(() => connectProfile(profile.id, tab.id)),
      }))];
    }),
    ...(destination
      ? [
          {
            key: 'destination',
            className: 'destination-row',
            disabled: connecting,
            item: { className: 'destination-item' },
            content: <DestinationSummary destination={destination} />,
            choose: () => start(() => run('session', connectTarget(destination)).then(Boolean)),
          } satisfies PickerRow,
        ]
      : []),
  ];
  const message = failure || store.state.configError ? describeError(failure || store.state.configError).message : '';
  return (
    <Picker
      name="connect"
      className="connect"
      title={pageName.connect}
      searchLabel="Profile or Host"
      selectOnFocus
      placeholder="Search or enter user@host"
      position={position}
      query={query}
      onQuery={value => { setQuery(value); setExpanded(new Map()); }}
      rows={rows}
      busy={connecting}
      notices={message ? <Notice>{message}</Notice> : undefined}
      empty={
        <div className="empty-state" hidden={!!store.state.profiles.length || !!query.trim()}>
          <p>No Profiles</p>
          <div className="empty-actions">
            <Button icon="plus" onClick={() => openConnection()}>
              New Profile
            </Button>
          </div>
        </div>
      }
      actions={
        <>
          <IconButton
            icon="reload"
            label="Reload Configuration"
            onClick={() => void api.reloadConfig().then(() => setFailure(undefined), setFailure)}
          />
          <IconButton icon="plus" label="New Profile" onClick={() => openConnection()} />
        </>
      }
    />
  );
}
