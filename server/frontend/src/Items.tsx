import { type DecryptedItem, type ItemType, ITEM_TYPES, inSentence, matchesWords, searchText, subtitle } from "@keepwire/shared";
import { Icon, Tag, TYPE_ICONS } from "@keepwire/shared/ui";
import { type KeyboardEvent, type RefObject, useEffect, useMemo, useRef, useState } from "react";
import { ItemEditor } from "./ItemEditor.tsx";
import { ItemView } from "./ItemView.tsx";
import { type AddRequest, setAddRequest, useAddRequest } from "./addRequest.ts";
import { plural } from "./format.ts";
import { type Filter, FILTERS, passes } from "./items.ts";
import type { Vault, VaultState } from "./vault.ts";

const PAGE_SIZE = 300;

interface Editing {
  id: string;
  /** The version the editor started from, or null for a new item. */
  original: DecryptedItem | null;
  /** null while the person is choosing what to add. */
  type: ItemType | null;
  /** What the extension's popup asked to add. */
  request?: AddRequest;
}

interface Props {
  vault: Vault;
  state: VaultState;
  filter: Filter;
  onFilter: (filter: Filter) => void;
  dirty: RefObject<boolean>;
  mayLeave: () => boolean;
}

/** Makes the browser's back button or swipe close the open item instead of leaving, and so locking, the page. */
function useBackToClose(open: boolean, close: () => boolean) {
  const closeRef = useRef(close);
  closeRef.current = close;
  useEffect(() => {
    if (!open) return;
    history.pushState("open-item", "");
    const onBack = () => {
      if (!closeRef.current()) history.pushState("open-item", "");
    };
    window.addEventListener("popstate", onBack);
    return () => {
      window.removeEventListener("popstate", onBack);
      if (history.state === "open-item") history.back();
    };
  }, [open]);
}

export function Items({ vault, state, filter, onFilter, dirty, mayLeave }: Props) {
  const [query, setQuery] = useState("");
  const [sort, setSort] = useState<"name" | "changed">("name");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [editing, setEditing] = useState<Editing | null>(null);
  const [limit, setLimit] = useState(PAGE_SIZE);
  const search = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);

  const selected = state.items.find((i) => i.id === selectedId) ?? null;
  const open = editing !== null || selected !== null;

  const words = query.trim();
  const found = useMemo(() => {
    const kept = state.items.filter(({ item }) => passes(item, filter) && (!words || matchesWords(searchText(item), words)));
    return sort === "name" ? kept : kept.sort((a, b) => b.item.updatedAt.localeCompare(a.item.updatedAt));
  }, [state.items, words, filter, sort]);
  useEffect(() => setLimit(PAGE_SIZE), [words, filter]);
  // Only when the filter changes, so an item stays open when its star is taken off under Favourites.
  useEffect(() => {
    if (selected && !passes(selected.item, filter)) setSelectedId(null);
  }, [filter]);

  function show(id: string | null) {
    if (!mayLeave()) return false;
    const previous = selectedId;
    setEditing(null);
    setSelectedId(id);
    // On a phone the list was hidden, so put the keyboard and screen reader back where they were.
    if (id === null && previous) {
      requestAnimationFrame(() => list.current?.querySelector<HTMLElement>(`[data-id="${previous}"]`)?.focus());
    }
    return true;
  }
  useBackToClose(open, () => show(null));

  const filterType = Object.hasOwn(ITEM_TYPES, filter) ? (filter as ItemType) : null;
  function edit(type: ItemType | null, original: DecryptedItem | null = null) {
    if (mayLeave()) setEditing({ id: original?.id ?? crypto.randomUUID(), original, type });
  }

  const request = useAddRequest();
  useEffect(() => {
    if (!request) return;
    setAddRequest(null);
    // A generated password can only be for a login. Otherwise ask what to add.
    if (mayLeave()) setEditing({ id: crypto.randomUUID(), original: null, type: request.password ? "login" : null, request });
  }, [request, mayLeave]);

  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent) => {
      const typing = e.target instanceof Element && e.target.closest("input, textarea, select, dialog");
      if (e.key !== "/" || typing || e.ctrlKey || e.metaKey || e.altKey) return;
      e.preventDefault();
      search.current?.focus();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  function onListKey(e: KeyboardEvent) {
    if (e.key === "Escape" && query) {
      setQuery("");
      search.current?.focus();
      return;
    }
    if ((e.key !== "ArrowDown" && e.key !== "ArrowUp") || e.target instanceof HTMLSelectElement) return;
    const stops = [search.current!, ...list.current!.querySelectorAll<HTMLElement>("[data-id]")];
    const at = stops.indexOf(document.activeElement as HTMLElement);
    if (at < 0) return;
    e.preventDefault();
    stops[at + (e.key === "ArrowDown" ? 1 : -1)]?.focus();
  }

  const label = FILTERS.find((f) => f.id === filter)!.label;
  const nothing = () => {
    if (state.rollback) return <p>Nothing to show until you choose.</p>;
    if (state.items.length === 0) return <p>No items yet. Add your first one, or use Import to bring in a CSV file.</p>;
    if (words) return <p>Nothing matches “{words}”{filter !== "all" && ` in ${inSentence(label)}`}.</p>;
    if (filter === "favorite") return <p>No favourites yet. Open an item and press the star.</p>;
    if (filter === "code") return <p>No one-time codes yet. Edit a login and paste the site’s setup key.</p>;
    return <p>No {inSentence(label)} yet.</p>;
  };

  return (
    <main className={open ? "items open" : "items"}>
      <div className="list" ref={list} onKeyDown={onListKey}>
        <div className="list-tools">
          <div className="search">
            <Icon name="search" />
            <input
              ref={search}
              type="search"
              aria-label="Search"
              placeholder={filter === "all" ? "Search" : `Search ${inSentence(label)}`}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              autoComplete="off"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              enterKeyHint="search"
            />
          </div>
          <button className="primary" onClick={() => edit(filterType)}>
            <Icon name="plus" />
            {filterType ? `New ${inSentence(ITEM_TYPES[filterType].one)}` : "New"}
          </button>
        </div>
        <div className="list-head">
          <p className="hint" role="status">
            {plural(found.length, words ? "match" : "item", words ? "matches" : "items")}
          </p>
          <select aria-label="Sort by" value={sort} onChange={(e) => setSort(e.target.value as typeof sort)}>
            <option value="name">By name</option>
            <option value="changed">Last changed first</option>
          </select>
        </div>
        <ul>
          {found.slice(0, limit).map(({ id, item }) => (
            <li key={id}>
              <button data-id={id} className="item" aria-current={id === (editing ? editing.id : selectedId) ? "true" : undefined} onClick={() => show(id)}>
                <Tag type={item.type} name={item.name} />
                <span className="name">{item.name}</span>
                <span className="sub">{subtitle(item)}</span>
                {item.favorite && <Icon name="star" filled />}
              </button>
            </li>
          ))}
        </ul>
        {found.length > limit && (
          <button className="quiet" onClick={() => setLimit(Infinity)}>
            Show all {found.length.toLocaleString()}
          </button>
        )}
        {found.length === 0 && (
          <div className="nothing">
            {nothing()}
            {filter !== "all" && state.items.length > 0 && (
              <button className="quiet" onClick={() => onFilter("all")}>
                {words ? "Search all items" : "Show all items"}
              </button>
            )}
          </div>
        )}
      </div>

      <div className="detail">
        {editing?.type === null ? (
          <TypePicker onPick={(type) => setEditing({ ...editing, type })} onCancel={() => setEditing(null)} />
        ) : editing ? (
          <ItemEditor
            key={editing.id}
            id={editing.id}
            original={editing.original}
            type={editing.type}
            request={editing.request}
            vault={vault}
            dirty={dirty}
            onDone={() => {
              setEditing(null);
              setSelectedId(editing.id);
            }}
            onCancel={() => {
              if (mayLeave()) setEditing(null);
            }}
          />
        ) : selected ? (
          <ItemView
            key={selected.id}
            vault={vault}
            entry={selected}
            onEdit={() => edit(selected.item.type, selected)}
            onBack={() => show(null)}
          />
        ) : (
          <p className="placeholder">
            Pick an item to see it here. Press <kbd>/</kbd> to search, and use the arrow keys to move through the list.
          </p>
        )}
      </div>
    </main>
  );
}

const EXAMPLES: Record<ItemType, string> = {
  login: "Username, password, one-time code",
  card: "Credit, debit or prepaid",
  bank: "Account number, branch code, IBAN",
  sshKey: "Key pair, passphrase, server",
  apiKey: "Key, token or client secret",
  note: "Any text, encrypted",
};

function TypePicker({ onPick, onCancel }: { onPick: (type: ItemType) => void; onCancel: () => void }) {
  return (
    <section className="picker">
      <h1>What do you want to add?</h1>
      <ul>
        {(Object.keys(ITEM_TYPES) as ItemType[]).map((type, i) => (
          <li key={type}>
            <button onClick={() => onPick(type)} autoFocus={i === 0}>
              <span className="tag tag-kind large">
                <Icon name={TYPE_ICONS[type]} />
              </span>
              <span className="name">{ITEM_TYPES[type].one}</span>
              <span className="sub">{EXAMPLES[type]}</span>
            </button>
          </li>
        ))}
      </ul>
      <button className="quiet" onClick={onCancel}>
        Cancel
      </button>
    </section>
  );
}
