import { type ItemDraft, itemRows } from "@keepwire/shared";
import { PasswordText } from "@keepwire/shared/ui";
import { useEffect, useRef, useState } from "react";
import { dateTime } from "./format.ts";
import { Banner } from "./ui.tsx";
import type { ConflictError } from "./vault.ts";

/** The two versions side by side, for the fields that differ. */
function differences(mine: ItemDraft, other: ItemDraft) {
  const read = (i: ItemDraft) =>
    new Map([
      ["Name", { text: i.name.trim(), secret: false }],
      ...itemRows(i).map((r) => [r.label, { text: r.shown, secret: r.secret }] as const),
      ["Websites", { text: i.urls.map((u) => u.trim()).filter(Boolean).join("\n"), secret: false }],
      ["Notes", { text: i.notes, secret: false }],
      ["Favourite", { text: i.favorite ? "Yes" : "No", secret: false }],
    ]);
  const [a, b] = [read(mine), read(other)];
  return [...new Set([...a.keys(), ...b.keys()])]
    .map((label) => ({
      label: label === "One-time code" ? "One-time code setup key" : label,
      mine: a.get(label)?.text ?? "",
      other: b.get(label)?.text ?? "",
      secret: (a.get(label) ?? b.get(label))!.secret,
    }))
    .filter((d) => d.mine !== d.other);
}

interface Props {
  mine: ItemDraft;
  conflict: ConflictError;
  busy: boolean;
  error: string;
  onKeepMine: () => void;
  onTakeOther: () => void;
  onBack: () => void;
}

export function Conflict({ mine, conflict, busy, error, onKeepMine, onTakeOther, onBack }: Props) {
  const [shown, setShown] = useState(false);
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    window.scrollTo(0, 0);
    heading.current?.focus();
  }, []);
  const other = conflict.item;
  const differing = other ? differences(mine, other) : [];

  const cell = (secret: boolean, value: string) => {
    if (value === "") return <span className="muted">Empty</span>;
    if (!secret) return value;
    return shown ? <PasswordText value={value} /> : "••••••••••";
  };

  return (
    <section className="conflict" aria-labelledby="conflict-title">
      <h1 id="conflict-title" ref={heading} tabIndex={-1}>
        {conflict.deleted ? "Deleted on another device" : "Changed on another device"}
      </h1>
      <p>
        {conflict.deleted
          ? "Another device deleted this item while you were editing it. Your text is not saved yet."
          : "Another device saved this item while you were editing it. Your text is not saved yet. Choose which version to keep."}
      </p>
      {!other && !conflict.deleted && <Banner kind="error">The other version cannot be read, so it cannot be shown.</Banner>}
      {other && (
        <>
          <table className="compare">
            <thead>
              <tr>
                <th scope="col">Field</th>
                <th scope="col">Yours</th>
                <th scope="col">Other device, {dateTime(other.updatedAt)}</th>
              </tr>
            </thead>
            <tbody>
              {differing.map(({ label, mine, other, secret }) => (
                <tr key={label}>
                  <th scope="row">{label}</th>
                  <td data-label="Yours">{cell(secret, mine)}</td>
                  <td data-label="Other device">{cell(secret, other)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {differing.some((d) => d.secret) && (
            <button className="quiet" onClick={() => setShown(!shown)}>
              {shown ? "Hide secrets" : "Show secrets"}
            </button>
          )}
        </>
      )}
      {error && <Banner kind="error">{error}</Banner>}
      <div className="actions">
        <button className="primary" onClick={onKeepMine} disabled={busy}>
          Keep mine
        </button>
        <button onClick={onTakeOther} disabled={busy}>
          {conflict.deleted ? "Leave it deleted" : "Use the other version"}
        </button>
        <button className="quiet" onClick={onBack} disabled={busy}>
          Back to editing
        </button>
      </div>
      {other?.password && other.password !== mine.password && (
        <p className="hint">If you keep yours, the other password is added to this item&rsquo;s earlier passwords.</p>
      )}
    </section>
  );
}
