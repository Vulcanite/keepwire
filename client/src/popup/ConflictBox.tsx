import { inSentence, type ItemDraft, itemRows } from "@keepwire/shared";
import { shortTime } from "../ui.tsx";
import type { Conflict } from "../vault.ts";

/** The names of the fields that differ. */
function differences(mine: ItemDraft, theirs: ItemDraft): string[] {
  const read = (i: ItemDraft) =>
    new Map([
      ["Name", i.name.trim()],
      ...itemRows(i).map((r) => [r.label, r.value] as const),
      ["Websites", i.urls.map((u) => u.trim()).filter(Boolean).join("\n")],
      ["Notes", i.notes],
      ["Favourite", String(i.favorite)],
    ]);
  const [a, b] = [read(mine), read(theirs)];
  return [...new Set([...a.keys(), ...b.keys()])].filter((label) => a.get(label) !== b.get(label)).map(inSentence);
}

interface Props {
  conflict: Conflict;
  mine: ItemDraft;
  /** What the two buttons say, for a save or a delete. */
  labels: { mine: string; theirs: string };
  busy: boolean;
  onMine: () => void;
  onTheirs: () => void;
}

export function ConflictBox({ conflict, mine, labels, busy, onMine, onTheirs }: Props) {
  const { theirs, updatedAt } = conflict;
  const changed = theirs ? differences(mine, theirs) : [];
  return (
    <div className="banner" role="alert">
      <strong>
        {theirs ? "Changed" : "Deleted"} on another device at {shortTime(updatedAt)}
      </strong>
      {changed.length > 0 && <p>Different there: {changed.join(", ")}.</p>}
      <div className="inline">
        <button type="button" className="primary" disabled={busy} onClick={onMine}>{labels.mine}</button>
        <button type="button" disabled={busy} onClick={onTheirs}>{labels.theirs}</button>
      </div>
    </div>
  );
}
