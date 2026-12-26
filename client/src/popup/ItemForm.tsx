import { currencyLabel, currencyOf, editable, type FieldDef, inSentence, type ItemDraft, parseTotp, typeInfo } from "@keepwire/shared";
import { Generator } from "@keepwire/shared/ui";
import { useEffect, useId, useState } from "react";
import { send } from "../messages.ts";
import { memory, type SavedDraft } from "../store.ts";
import { Field, IconButton, useAction } from "../ui.tsx";
import type { Conflict } from "../vault.ts";
import { ConflictBox } from "./ConflictBox.tsx";
import { useEscape } from "./useEscape.ts";

interface Props {
  draft: SavedDraft;
  canSave: boolean;
  onClose: () => Promise<void>;
  onNotice: (text: string) => void;
}

export function ItemForm({ draft, canSave, onClose, onNotice }: Props) {
  // The revision stays the one this draft was based on. Saving it again after the popup was closed then
  // finds the same conflict, instead of writing over the other version without a word.
  const { id, revision } = draft;
  const [item, setItem] = useState<ItemDraft>(draft.item);
  const [generating, setGenerating] = useState(false);
  const [conflict, setConflict] = useState<Conflict | null>(null);
  const { busy, error, run } = useAction();
  const change = (part: Partial<ItemDraft>) => setItem((i) => ({ ...i, ...part }));
  useEscape(onClose);

  // Clicking the page closes the popup, so the draft waits in memory until it is saved or cancelled.
  useEffect(() => {
    void memory.set({ draft: { id, revision, item: editable(item) } });
  }, [id, revision, item]);

  const save = (baseRevision: number) =>
    run(async () => {
      if (item.totp.trim()) parseTotp(item.totp);
      const found = await send("save", id, baseRevision, item);
      setConflict(found);
      if (found) return;
      onNotice("Saved");
      await onClose();
    });

  const copy = () =>
    run(async () => {
      await send("clearLater", item.password);
      await navigator.clipboard.writeText(item.password);
      onNotice("Password copied. The clipboard is cleared in 30 seconds");
    });

  return (
    <form style={{ display: "contents" }} onSubmit={(e) => { e.preventDefault(); void save(revision); }}>
      <div className="bar">
        <IconButton icon="back" label="Cancel" onClick={() => void onClose()} />
        <h1>{`Edit ${draft.item.name}`}</h1>
        <IconButton icon="star" label="Favourite" pressed={item.favorite} onClick={() => change({ favorite: !item.favorite })} />
        <button className="add" disabled={busy || !canSave || conflict !== null}>Save</button>
      </div>
      {conflict && (
        <ConflictBox
          conflict={conflict}
          mine={item}
          labels={
            conflict.theirs
              ? { mine: "Keep my version", theirs: "Use the other version" }
              : { mine: "Save mine again", theirs: "Leave it deleted" }
          }
          busy={busy}
          onMine={() => void save(conflict.revision)}
          onTheirs={() => void onClose()}
        />
      )}
      <div className="scroll pad stack">
        {error && <p className="error" role="alert">{error}</p>}
        <Field label="Name">
          <input autoFocus required value={item.name} onChange={(e) => change({ name: e.target.value })} />
        </Field>
        {item.type === "login" && (
          <>
            <Field label="Username">
              <input
                autoComplete="off"
                spellCheck={false}
                value={item.username}
                onChange={(e) => change({ username: e.target.value })}
              />
            </Field>
            <SecretInput label="Password" value={item.password} reveal={generating} onChange={(password) => change({ password })} onCopy={() => void copy()} />
            <button type="button" aria-expanded={generating} onClick={() => setGenerating(!generating)}>
              {generating ? "Done" : "Generate a password"}
            </button>
            {generating && <Generator onPassword={(password) => change({ password })} />}
            <Field label="Websites, one per line">
              <textarea
                rows={2}
                spellCheck={false}
                value={item.urls.join("\n")}
                onChange={(e) => change({ urls: e.target.value.split("\n") })}
              />
            </Field>
            <SecretInput label="One-time code setup key" value={item.totp} onChange={(totp) => change({ totp })} />
          </>
        )}
        {typeInfo(item.type).fields.map((def) => (
          <TypedInput
            key={def.key}
            def={def}
            value={item.fields[def.key] ?? ""}
            onChange={(value) => setItem((i) => ({ ...i, fields: { ...i.fields, [def.key]: value } }))}
          />
        ))}
        <Field label="Notes">
          <textarea rows={2} value={item.notes} onChange={(e) => change({ notes: e.target.value })} />
        </Field>
      </div>
    </form>
  );
}

interface InputProps {
  label: string;
  value: string;
  onChange: (value: string) => void;
}

function SecretInput({ label, value, onChange, reveal = false, block, onCopy }: InputProps & { reveal?: boolean; block?: boolean | undefined; onCopy?: () => void }) {
  const id = useId();
  const [shown, setShown] = useState(reveal);
  useEffect(() => setShown(reveal), [reveal]);
  const props = { id, autoComplete: "off", spellCheck: false, value, onChange: (e: { target: { value: string } }) => onChange(e.target.value) };
  return (
    <div className="field">
      <label htmlFor={id}><span>{label}</span></label>
      <div className="inline">
        {block ? (
          <textarea {...props} rows={3} className={shown ? "mono" : "mono masked"} />
        ) : (
          <input {...props} type={shown ? "text" : "password"} className="mono" />
        )}
        <IconButton icon={shown ? "eyeOff" : "eye"} label={`${shown ? "Hide" : "Show"} ${inSentence(label)}`} onClick={() => setShown(!shown)} />
        {value && onCopy && <IconButton icon="copy" label={`Copy ${inSentence(label)}`} onClick={onCopy} />}
      </div>
    </div>
  );
}

function TypedInput({ def, value, onChange }: { def: FieldDef } & Omit<InputProps, "label">) {
  if (def.secret) return <SecretInput label={def.label} value={value} onChange={onChange} block={def.block} />;
  if (def.choices) {
    return (
      <Field label={def.label}>
        <select value={value} onChange={(e) => onChange(e.target.value)}>
          <option value="">Not set</option>
          {def.choices.map((c) => <option key={c} value={c}>{def.choiceName ? def.choiceName(c) : c}</option>)}
        </select>
        {def.key === "country" && currencyOf(value) && <span>Currency: {currencyLabel(currencyOf(value))}</span>}
      </Field>
    );
  }
  const props = { autoComplete: "off", spellCheck: false, value, onChange: (e: { target: { value: string } }) => onChange(e.target.value) };
  return <Field label={def.label}>{def.block ? <textarea {...props} rows={3} className="mono" /> : <input {...props} />}</Field>;
}
