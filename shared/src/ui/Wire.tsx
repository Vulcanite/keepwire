import type { ItemType } from "../types.ts";
import { Icon, TYPE_ICONS } from "./Icon.tsx";

const HUNG: { type: ItemType; colour: string; tilt: number }[] = [
  { type: "bank", colour: "tag-3", tilt: -4 },
  { type: "login", colour: "tag-0", tilt: 3 },
  { type: "sshKey", colour: "tag-1", tilt: -2 },
  { type: "card", colour: "tag-2", tilt: 5 },
  { type: "apiKey", colour: "tag-5", tilt: -3 },
  { type: "note", colour: "tag-4", tilt: 4 },
];

/** Decoration for the screens outside the vault: one tag on a wire for each kind of item it keeps. */
export const Wire = () => (
  <div className="wire" aria-hidden="true">
    <svg viewBox="0 0 1200 100" preserveAspectRatio="none">
      <path d="M0 8Q600 130 1200 8" />
    </svg>
    <div className="wire-tags">
      {HUNG.map(({ type, colour, tilt }) => (
        <span key={type} className={`wire-tag ${colour}`} style={{ rotate: `${tilt}deg` }}>
          <Icon name={TYPE_ICONS[type]} />
        </span>
      ))}
    </div>
  </div>
);

/** The KeepWire mark. client/scripts/icon.svg holds the same drawing. */
export const Logo = () => (
  <svg className="logo" viewBox="0 0 32 32" aria-hidden="true">
    <path className="logo-wire" d="M1 7q15 6 30 0" />
    <path className="logo-tag" fillRule="evenodd" d="M12 12.5 16 8.5l4 4c1 1 1.5 2 1.5 3.3V25a3 3 0 0 1-3 3h-5a3 3 0 0 1-3-3v-9.2c0-1.3.5-2.3 1.5-3.3ZM16 13.4a1.9 1.9 0 1 0 0 3.8 1.9 1.9 0 0 0 0-3.8Z" />
  </svg>
);
