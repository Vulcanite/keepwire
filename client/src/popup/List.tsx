import { ITEM_TYPES, matchesWords, matchUrl, typeInfo, type UrlMatch } from "@keepwire/shared";
import { Icon, Tag } from "@keepwire/shared/ui";
import { type KeyboardEvent, useRef, useState } from "react";
import { send } from "../messages.ts";
import { IconButton, shortTime } from "../ui.tsx";
import type { Summary, View } from "../vault.ts";
import type { Page } from "./App.tsx";
import { type Copy, quickCopies } from "./copy.ts";

const MAX_ROWS = 100;

interface Props {
  view: Extract<View, { state: "open" }>;
  page: Page;
  onFill: (id: string) => Promise<void>;
  onCopy: Copy;
  onOpen: (id: string) => void;
  onSync: () => Promise<void>;
}

const bestMatch = (item: Summary, url: string): UrlMatch => {
  const matches = item.urls.map((u) => matchUrl(u, url));
  return matches.includes("exact") ? "exact" : matches.includes("site") ? "site" : null;
};

/** The saved address behind a "site" match, so the user sees where the login was meant for. */
const savedHost = (item: Summary, url: string) =>
  item.urls.find((u) => matchUrl(u, url))?.replace(/^https?:\/\//i, "").split("/")[0] ?? "";

export function List({ view, page, onFill, onCopy, onOpen, onSync }: Props) {
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState("all");
  const [syncing, setSyncing] = useState(false);
  const root = useRef<HTMLDivElement>(null);

  const words = query.trim();
  const textOf = (i: Summary) => [i.name, i.detail, typeInfo(i.type).one, ...i.urls].join(" ").toLowerCase();
  const passes = (i: Summary) => filter === "all" || (filter === "favorite" ? i.favorite : i.type === filter);
  const found = view.items.filter((i) => passes(i) && (!words || matchesWords(textOf(i), words)));
  const groups = { exact: [] as Summary[], site: [] as Summary[], rest: [] as Summary[] };
  for (const i of found) groups[bestMatch(i, page.url) ?? "rest"].push(i);
  groups.rest.sort((a, b) => Number(b.favorite) - Number(a.favorite));
  const host = /^https?:/.test(page.url) ? new URL(page.url).host : "";

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    e.preventDefault();
    const stops = [...root.current!.querySelectorAll<HTMLElement>("[data-stop]")];
    const at = stops.findIndex((s) => s === document.activeElement || s.parentElement?.contains(document.activeElement));
    stops[Math.min(Math.max(at + (e.key === "ArrowDown" ? 1 : -1), 0), stops.length - 1)]?.focus();
  };

  const row = (i: Summary, match: UrlMatch) => (
    <li className={match ? "row match" : "row"} key={i.id}>
      <button type="button" className="main" data-stop onClick={() => (match ? void onFill(i.id) : onOpen(i.id))}>
        <Tag type={i.type} name={i.name} />
        <span className="text">
          <span>{i.name || "Untitled"}{i.favorite && <Icon name="star" filled />}</span>
          <span className={`muted small ${match === "site" ? "whole" : ""}`}>
            {match === "site" ? `Saved for ${savedHost(i, page.url)}` : i.detail}
          </span>
        </span>
        {match && <span className="action">Fill</span>}
      </button>
      {quickCopies(i).map((q) => (
        <IconButton key={q.key} icon={q.icon} label={`Copy ${q.what} for ${i.name}`} onClick={() => void onCopy(i.id, q.key)} />
      ))}
      {match && <IconButton icon="more" label={`Details of ${i.name}`} onClick={() => onOpen(i.id)} />}
    </li>
  );

  return (
    <div ref={root} onKeyDown={onKeyDown} style={{ display: "contents" }}>
      <form
        className="bar"
        role="search"
        onSubmit={(e) => {
          e.preventDefault();
          root.current?.querySelector<HTMLElement>("li [data-stop]")?.click();
        }}
      >
        <div className="search">
          <Icon name="search" />
          <input
            type="search"
            aria-label="Search all items"
            placeholder="Search all items"
            autoFocus
            data-stop
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </div>
      </form>
      <div className="list-head">
        <select aria-label="Show" value={filter} onChange={(e) => setFilter(e.target.value)}>
          <option value="all">All items</option>
          <option value="favorite">Favourites</option>
          {Object.entries(ITEM_TYPES).map(([type, info]) => <option key={type} value={type}>{info.many}</option>)}
        </select>
        <span className="muted small">{view.link === "ok" && view.syncedAt ? `Synced ${shortTime(view.syncedAt)}` : ""}</span>
        <IconButton icon="sync" label="Sync now" className={syncing ? "turning" : ""} onClick={() => { setSyncing(true); void onSync().finally(() => setSyncing(false)); }} />
      </div>
      <div className="scroll">
        {groups.exact.length > 0 && <h2>{host}</h2>}
        <ul>{groups.exact.map((i) => row(i, "exact"))}</ul>
        {groups.site.length > 0 && <h2>Same site, different address</h2>}
        <ul>{groups.site.map((i) => row(i, "site"))}</ul>
        {host && !query && filter === "all" && groups.exact.length + groups.site.length === 0 && (
          <p className="muted pad">No login saved for {host}</p>
        )}
        {groups.rest.length > 0 && groups.rest.length < found.length && <h2>{query ? "Other results" : "Everything else"}</h2>}
        <ul>{groups.rest.slice(0, MAX_ROWS).map((i) => row(i, null))}</ul>
        {groups.rest.length > MAX_ROWS && (
          <p className="muted pad">{groups.rest.length - MAX_ROWS} more. Search to find them</p>
        )}
        {!query && filter !== "all" && found.length === 0 && <p className="muted pad">Nothing here yet</p>}
        {query && found.length === 0 && <p className="muted pad">Nothing matches "{query}"</p>}
      </div>
    </div>
  );
}

/** The worker does the rest, since this popup closes as soon as the tab opens. */
export const FullVaultButton = ({ onError }: { onError: (message: string) => void }) => (
  <button type="button" onClick={() => void send("openFullVault", null).catch((e: Error) => onError(e.message))}>
    <Icon name="open" />
    Open full vault
  </button>
);
