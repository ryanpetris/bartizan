import { useLayoutEffect, useRef, useState, type ButtonHTMLAttributes, type CSSProperties, type HTMLAttributes, type ReactNode } from 'react';
import { useViewFocus } from './store';
import { Icon } from './ui';
import { activeResultTooltip } from './tooltip';

export type PickerPosition = { query: string; top: number; key?: string };

/** A row of a picker: what it shows, what choosing it does, and the heading it falls under. */
export type PickerRow = {
  key: string;
  /** The heading the row falls under; rows sharing one follow the first of them. */
  group?: string;
  context?: boolean;
  parent?: string;
  expand?: { name: string; open: boolean; toggle(): void };
  className?: string;
  /** Whether choosing the row does nothing, as while the page is busy; the row keeps its place in the focus order. */
  disabled?: boolean;
  /** Attributes of the row, such as its data and its context menu. */
  row?: HTMLAttributes<HTMLElement> & { [data: `data-${string}`]: string | undefined };
  /** Attributes of the row's own button. */
  item?: ButtonHTMLAttributes<HTMLButtonElement>;
  content: ReactNode;
  /** A control beside the row that Right and Left reach, which takes the `tabIndex` it is given. */
  action?: (tabIndex: number) => ReactNode;
  choose(): void;
};
/** The button of a row's result, or of its action where it has one. */
const button = (row: Element | undefined, action: boolean) =>
  (action && row?.querySelector<HTMLElement>('.row-actions button')) || row?.querySelector<HTMLElement>('.picker-item');

/**
 * A page of results a search narrows, as a grid. One result is current: the first once the search has text, until Up
 * and Down in the search or a moving pointer choose another. Tab takes focus to the current result, and in the grid Up
 * and Down move through the results, Right and Left between a result and its action, and Escape returns to the search.
 * Enter in the search chooses the current result. The search is the page's, so the page decides what matches it.
 */
export function Picker({
  name,
  title,
  searchLabel,
  selectOnFocus = false,
  placeholder = 'Search',
  query,
  onQuery,
  position,
  rows,
  actions,
  notices,
  empty,
  busy,
  className = '',
}: {
  /** Names the page's focus group and its elements. */
  name: string;
  /** What the page is called; the bar over the view shows it, and it names the page and its results. */
  title: string;
  searchLabel: string;
  selectOnFocus?: boolean;
  placeholder?: string;
  query: string;
  onQuery(query: string): void;
  position?: PickerPosition;
  rows: PickerRow[];
  /** Controls beside the search. */
  actions?: ReactNode;
  /** Alerts above the results. */
  notices?: ReactNode;
  /** What stands in for the results while the page has none of its own to show. */
  empty?: ReactNode;
  busy?: boolean;
  className?: string;
}) {
  const search = useRef<HTMLInputElement>(null),
    keptFocus = useRef(false),
    selectOnClick = useRef(false),
    body = useRef<HTMLDivElement>(null),
    list = useRef<HTMLDivElement>(null);
  const [current, setCurrent] = useState<{ key: string; action: boolean } | undefined>(position?.key ? { key: position.key, action: false } : undefined),
    [pointing, setPointing] = useState(false);
  // The page is in view while its picker stands, so the search takes the focus the view is given.
  useViewFocus(search);
  // The result made current, while it remains; otherwise the first once the search has text.
  const found = current ? rows.findIndex((row) => row.key === current.key) : -1;
  const chosen = found >= 0 ? found : query.trim() ? rows.findIndex(row => !row.context) : -1;
  // Tab reaches the current result, or its action if that had focus last; with none, the first result.
  const stop = Math.max(chosen, 0),
    stopAction = found >= 0 && current!.action && !!rows[stop]?.action;
  const chosenKey = rows[chosen]?.key;
  useLayoutEffect(() => {
    if (!position) return;
    const results = body.current!;
    if (position.top) results.scrollTop = position.top;
    return () => { position.top = results.scrollTop; };
  }, [position]);
  useLayoutEffect(() => {
    if (position) {
      position.query = query;
      // With an empty search, Enter needs a fresh choice on each visit.
      position.key = query.trim() ? chosenKey : undefined;
    }
    if (found < 0) {
      list.current!.querySelector('[data-chosen]')?.scrollIntoView({ block: 'nearest' });
    }
  }, [position, query, chosenKey, found]);
  const changeQuery = (value: string) => {
    body.current!.scrollTop = 0;
    setCurrent(undefined);
    onQuery(value);
  };
  const choose = (row: PickerRow) => {
    if (!row.disabled) row.choose();
  };
  const horizontal = (index: number, key: string, editing: boolean) => {
    const row = rows[index];
    if (!row || (key !== 'ArrowRight' && key !== 'ArrowLeft')) return false;
    const right = key === 'ArrowRight';
    if (row.expand && row.expand.open !== right) {
      row.expand.toggle();
      return true;
    }
    const next = row.parent && !right ? rows.findIndex(r => r.key === row.parent)
      : editing && row.expand && right ? index + 1 : -1;
    if (next < 0) return false;
    setCurrent({ key: rows[next].key, action: false });
    const cell = list.current!.ownerDocument.getElementById(cellId(next));
    cell?.scrollIntoView({ block: 'nearest' });
    if (!editing) cell?.querySelector('button')?.focus();
    return true;
  };
  const cellId = (index: number) => `${name}-item-${index}`;
  return (
    <section
      className={`view page picker ${className}`.trim()}
      aria-label={title}
      aria-busy={busy}
      data-focus-group={name}
      data-focus-items=".picker-search .input, .picker-item"
      onKeyDown={() => {
        if (pointing) setPointing(false);
      }}
    >
      <header className="page-toolbar">
        <label className="picker-search">
          <Icon name="search" />
          <input
            ref={search}
            className="input"
            type="text"
            role="combobox"
            aria-label={searchLabel}
            aria-haspopup="grid"
            aria-expanded={rows.length > 0}
            aria-controls={`${name}-results`}
            aria-autocomplete="list"
            aria-activedescendant={rows[chosen] && cellId(chosen)}
            placeholder={placeholder}
            autoComplete="off"
            spellCheck={false}
            value={query}
            onChange={(event) => changeQuery(event.target.value)}
            // Let a drag set its own selection before deciding whether to select the whole query.
            onMouseDown={(event) => {
              selectOnClick.current = selectOnFocus && event.currentTarget.ownerDocument.activeElement !== event.currentTarget;
            }}
            onClick={(event) => {
              const field = event.currentTarget;
              if (selectOnClick.current && field.selectionStart === field.selectionEnd) field.select();
            }}
            // Switching windows leaves the field active. Keep the user's selection when they switch back.
            onBlur={(event) => {
              keptFocus.current = event.currentTarget.ownerDocument.activeElement === event.currentTarget;
              selectOnClick.current = false;
            }}
            onFocus={(event) => {
              if (selectOnFocus && !keptFocus.current && !selectOnClick.current) event.currentTarget.select();
              // Back in the search, Tab returns to the current result itself.
              if (current?.action) setCurrent({ ...current, action: false });
            }}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing || event.keyCode === 229) return;
              if (event.shiftKey || event.ctrlKey || event.altKey || event.metaKey) return;
              const last = rows.length - 1;
              if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
                if (last < 0) return;
                const down = event.key === 'ArrowDown';
                const next = chosen < 0 ? (down ? 0 : last) : Math.min(last, Math.max(0, chosen + (down ? 1 : -1)));
                setCurrent({ key: rows[next]!.key, action: false });
                const cell = event.currentTarget.ownerDocument.getElementById(cellId(next));
                cell?.scrollIntoView({ block: 'nearest' });
                activeResultTooltip(cell);
              } else if (event.key === 'ArrowRight' || event.key === 'ArrowLeft') {
                const field = event.currentTarget;
                if (field.selectionStart !== field.value.length || !horizontal(chosen, event.key, true)) return;
              } else if (event.key === 'Enter') {
                if (rows[chosen]) choose(rows[chosen]);
              } else if (event.key === 'Escape') {
                if (!query) return;
                changeQuery('');
              } else return;
              event.preventDefault();
            }}
          />
        </label>
        {actions}
      </header>
      <div ref={body} className="picker-body">
        {notices && <div className="picker-notices">{notices}</div>}
        <div
          ref={list}
          className="picker-list"
          id={`${name}-results`}
          role="grid"
          aria-label={title}
          hidden={!rows.length}
          // The pointer hides the focus ring until a key is pressed.
          data-pointing={pointing || undefined}
          onPointerDown={() => setPointing(true)}
          onPointerLeave={(event) => {
            if (pointing && !query.trim() && !list.current!.contains(event.currentTarget.ownerDocument.activeElement)) setCurrent(undefined);
          }}
          onPointerMove={(event) => {
            // Rows that appear under a still pointer get a move with no movement; only a moving pointer chooses.
            if (!event.movementX && !event.movementY) return;
            const row = (event.target as Element).closest<HTMLElement>('[role="row"]');
            if (!row) return;
            setPointing(true);
            if (row.dataset.key !== chosenKey && search.current === event.currentTarget.ownerDocument.activeElement) activeResultTooltip(null);
            if (current?.key !== row.dataset.key) setCurrent({ key: row.dataset.key!, action: false });
            // Focus in the results follows the pointer to the result or action under it, so keys act on what it chose.
            const focused = event.currentTarget.ownerDocument.activeElement,
              target = button(row, !!(event.target as Element).closest('.row-actions'));
            if (list.current!.contains(focused) && target !== focused) target?.focus({ preventScroll: true });
          }}
          // The result or action that takes focus becomes current.
          onFocus={(event) => {
            const row = (event.target as Element).closest<HTMLElement>('[role="row"]');
            if (row) setCurrent({ key: row.dataset.key!, action: !!(event.target as Element).closest('.row-actions') });
          }}
          onKeyDown={(event) => {
            if (event.shiftKey || event.ctrlKey || event.altKey || event.metaKey) return;
            if (event.key === 'Escape') {
              search.current!.focus();
              event.preventDefault();
              return;
            }
            const cells = [...list.current!.querySelectorAll(':scope > [role="row"]')];
            const row = (event.target as Element).closest('[role="row"]')!,
              index = cells.indexOf(row),
              action = !!(event.target as Element).closest('.row-actions');
            if (!action && horizontal(index, event.key, false)) { event.preventDefault(); return; }
            const to = { ArrowDown: index + 1, ArrowUp: index - 1, Home: 0, End: cells.length - 1 }[event.key];
            let target: HTMLElement | null | undefined;
            if (to !== undefined) target = button(cells[Math.min(cells.length - 1, Math.max(0, to))], action);
            else if (event.key === 'ArrowRight' || event.key === 'ArrowLeft') target = button(row, event.key === 'ArrowRight');
            else return;
            event.preventDefault();
            target?.focus();
          }}
        >
          {rows.map((row, index) => (
            <Row key={row.key} row={row} heading={row.group !== rows[index - 1]?.group ? row.group : undefined}>
              <div role="gridcell" id={cellId(index)} aria-selected={index === chosen || undefined}>
                <button
                  type="button"
                  data-id={row.key}
                  aria-expanded={row.expand?.open}
                  {...row.item}
                  className={`picker-item ${row.item?.className ?? ''}`.trim()}
                  data-chosen={index === chosen || undefined}
                  tabIndex={index === stop && !stopAction ? 0 : -1}
                  aria-disabled={row.disabled || undefined}
                  onClick={() => choose(row)}
                >
                  {row.content}
                </button>
                {row.expand && (
                  <button type="button" className="profile-toggle" tabIndex={-1}
                    aria-expanded={row.expand.open}
                    aria-label={`${row.expand.open ? 'Collapse' : 'Expand'} ${row.expand.name}`}
                    onClick={row.expand.toggle}>
                    <Icon name={row.expand.open ? 'down' : 'right'} />
                  </button>
                )}
              </div>
              {row.action && (
                <span role="gridcell" className="row-actions">
                  {row.action(index === stop && stopAction ? 0 : -1)}
                </span>
              )}
            </Row>
          ))}
        </div>
        {empty}
        <div className="empty-state" hidden={!query.trim() || !!rows.length}>
          <p>No Results Found</p>
        </div>
      </div>
    </section>
  );
}
/** A result's row, under the heading of the group it starts. */
function Row({ row, heading, children }: { row: PickerRow; heading?: string; children: ReactNode }) {
  return (
    <>
      {heading && (
        <h3 className="picker-group" aria-hidden="true">
          {heading}
        </h3>
      )}
      <div
        role="row"
        style={row.action ? ({ '--actions': 1 } as CSSProperties) : undefined}
        {...row.row}
        className={`row picker-row ${row.className ?? ''}`.trim()}
        data-key={row.key}
      >
        {children}
      </div>
    </>
  );
}
/** An alert above a page's results. */
export function Notice({ title, children }: { title?: string; children: ReactNode }) {
  return (
    <div className="notice" role="alert">
      <Icon name="alert" />
      <div className="notice-body">
        {title && <div className="notice-title">{title}</div>}
        <p className="notice-message">{children}</p>
      </div>
    </div>
  );
}
