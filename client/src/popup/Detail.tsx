import { inSentence, itemRows, matchUrl, type Row, type VaultItem } from "@keepwire/shared";
import { CardFace, OneTimeCode, PasswordText, Tag } from "@keepwire/shared/ui";
import { useCallback, useEffect, useState } from "react";
import { send } from "../messages.ts";
import type { SavedDraft } from "../store.ts";
import { IconButton, useAction } from "../ui.tsx";
import type { Conflict } from "../vault.ts";
import type { Page } from "./App.tsx";
import { ConflictBox } from "./ConflictBox.tsx";
import type { Copy } from "./copy.ts";
import { useEscape } from "./useEscape.ts";

interface Props {
  id: string;
  page: Page;
  canEdit: boolean;
  onFill: (id: string) => Promise<void>;
  onCopy: Copy;
  onEdit: (draft: SavedDraft) => void;
  onBack: () => Promise<void>;
}

export function Detail({ id, page, canEdit, onFill, onCopy, onEdit, onBack }: Props) {
  const [loaded, setLoaded] = useState<{ revision: number; item: VaultItem } | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [conflict, setConflict] = useState<Conflict | null>(null);
  const { busy, error, run } = useAction();
  const load = useCallback(() => run(async () => setLoaded(await send("item", id))), [id, run]);
  useEffect(() => void load(), [load]);
  useEscape(onBack);

  const remove = (revision: number) =>
    run(async () => {
      const found = await send("remove", id, revision);
      if (found) setConflict(found);
      else await onBack();
    });

  const item = loaded?.item;
  const fits = item?.urls.some((u) => matchUrl(u, page.url)) ?? false;
  return (
    <>
      <div className="bar">
        <IconButton icon="back" label="Back" onClick={() => void onBack()} />
        {item && <Tag type={item.type} name={item.name} />}
        <h1>{item?.name || "Untitled"}</h1>
        {loaded && (
          <button
            disabled={!canEdit}
            onClick={() => onEdit({ id, revision: loaded.revision, item: loaded.item })}
          >
            Edit
          </button>
        )}
      </div>
      {conflict && item && (
        <ConflictBox
          conflict={conflict}
          mine={item}
          labels={{ mine: "Delete anyway", theirs: "Keep it" }}
          busy={busy}
          onMine={() => void remove(conflict.revision)}
          onTheirs={() => { setConflict(null); setConfirming(false); void load(); }}
        />
      )}
      <div className="scroll pad stack">
        {error && <p className="error" role="alert">{error}</p>}
        {fits && <button className="primary" autoFocus onClick={() => void onFill(id)}>Fill on this page</button>}
        {item?.type === "card" && <CardFace item={item} />}
        {item && itemRows(item).map((row) => <Line key={row.key} row={row} onCopy={() => void onCopy(id, row.key)} />)}
        {item && item.urls.length > 0 && (
          <div className="field">
            <span>Websites</span>
            {item.urls.map((u) => <span className="value" key={u}>{u}</span>)}
          </div>
        )}
        {item?.notes && <div className="field"><span>Notes</span><p className="value">{item.notes}</p></div>}
        {loaded && !conflict && (
          <div className="inline">
            {confirming ? (
              <>
                <button className="danger" disabled={busy} onClick={() => void remove(loaded.revision)}>Delete for good</button>
                <button onClick={() => setConfirming(false)}>Cancel</button>
              </>
            ) : (
              <button className="danger" disabled={!canEdit} onClick={() => setConfirming(true)}>Delete</button>
            )}
          </div>
        )}
      </div>
    </>
  );
}

function Line({ row: { key, label, value, shown, secret, block }, onCopy }: { row: Row; onCopy: () => void }) {
  const [open, setOpen] = useState(false);
  const isCode = key === "totp";
  const text = isCode ? <OneTimeCode value={value} /> : secret ? open ? <PasswordText value={shown} /> : "••••••••••" : shown;
  return (
    <div className="field line">
      <span>{label}</span>
      <div className="inline">
        <span className={block ? "value mono long" : "value"}>{text}</span>
        {secret && !isCode && (
          <IconButton icon={open ? "eyeOff" : "eye"} label={`${open ? "Hide" : "Show"} ${inSentence(label)}`} onClick={() => setOpen(!open)} />
        )}
        <IconButton icon="copy" label={`Copy ${inSentence(label)}`} onClick={onCopy} />
      </div>
    </div>
  );
}
