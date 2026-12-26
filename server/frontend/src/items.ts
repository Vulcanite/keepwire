import { type ItemType, type VaultItem, ITEM_TYPES } from "@keepwire/shared";
import { type IconName, TYPE_ICONS } from "@keepwire/shared/ui";

/** What the list is narrowed down to. */
export type Filter = "all" | "favorite" | "code" | ItemType;

export const FILTERS: { id: Filter; label: string; icon: IconName }[] = [
  { id: "all", label: "All items", icon: "all" },
  { id: "favorite", label: "Favourites", icon: "star" },
  { id: "code", label: "One-time codes", icon: "clock" },
  ...(Object.keys(ITEM_TYPES) as ItemType[]).map((id) => ({ id, label: ITEM_TYPES[id].many, icon: TYPE_ICONS[id] })),
];

export function passes(item: VaultItem, filter: Filter): boolean {
  if (filter === "all") return true;
  if (filter === "favorite") return item.favorite;
  if (filter === "code") return item.totp !== "";
  return item.type === filter;
}

/** A link that is safe to open, or null. Saved addresses often lack https://. */
export function webUrl(text: string): string | null {
  try {
    const url = new URL(/^[a-z][a-z0-9+.-]*:/i.test(text) && !/^[^/]+:\d+(\/|$)/.test(text) ? text : `https://${text}`);
    return url.protocol === "https:" || url.protocol === "http:" ? url.href : null;
  } catch {
    return null;
  }
}
