import type { ItemType } from "../types.ts";
import { Icon, TYPE_ICONS } from "./Icon.tsx";

const COLOURS = 6;

/** The same name always gets the same colour. */
export function tagColour(name: string): string {
  let hash = 0;
  for (const char of name.toLowerCase()) hash = (hash * 31 + char.codePointAt(0)!) >>> 0;
  return `tag-${hash % COLOURS}`;
}

/** A key tag. Logins show their first letter, everything else its kind. Site icons are never fetched, since that would tell the sites. */
export function Tag({ type, name, large }: { type: ItemType; name: string; large?: boolean }) {
  const letter = /[\p{L}\p{N}]/u.exec(name)?.[0].toUpperCase();
  const isLogin = type === "login";
  return (
    <span className={`tag ${isLogin ? tagColour(name) : "tag-kind"}${large ? " large" : ""}`} aria-hidden="true">
      {isLogin && letter ? letter : <Icon name={TYPE_ICONS[type] ?? "note"} />}
    </span>
  );
}
