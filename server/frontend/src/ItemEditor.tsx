import {
  applyEdit, cardBrand, contentKey, currencyLabel, currencyOf, type DecryptedItem, emptyDraft, type FieldDef, inSentence, isCardNumber, type ItemDraft, type ItemType,
  parseTotp, typeInfo, type VaultItem,
} from "@keepwire/shared";
import { Generator, OneTimeCode, useOneTimeCode } from "@keepwire/shared/ui";
import { type ClipboardEvent, type KeyboardEvent, type RefObject, type SubmitEvent, useEffect, useRef, useState } from "react";
import { Conflict } from "./Conflict.tsx";
import type { AddRequest } from "./addRequest.ts";
import { errorText } from "./format.ts";
import { AreaField, Banner, Field, IconButton, PasswordField, SelectField, useNotify } from "./ui.tsx";
import { ConflictError, type Vault } from "./vault.ts";

interface Props {
  vault: Vault;
  id: string;
  original: DecryptedItem | null;
  type: ItemType;
  request: AddRequest | undefined;
  dirty: RefObject<boolean>;
  onDone: () => void;
  onCancel: () => void;
}

export function ItemEditor({ vault, id, original, type, request, dirty, onDone, onCancel }: Props) {
  const notify = useNotify();
  const form = useRef<HTMLFormElement>(null);
  const [start] = useState<ItemDraft>(() => {
    const item = original?.item ?? emptyDraft(type);
    if (item.type === "login" && request) {
      const { url, password } = request;
      return { ...item, name: url && new URL(url).hostname.replace(/^www\./, ""), urls: [url], password };
    }
    return item.type === "login" && item.urls.length === 0 ? { ...item, urls: [""] } : item;
  });
  const [draft, setDraft] = useState(start);
  const [generating, setGenerating] = useState(false);
  const [made, setMade] = useState("");
  const [conflict, setConflict] = useState<ConflictError | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const change = (part: Partial<ItemDraft>) => setDraft((d) => ({ ...d, ...part }));
  const setUrl = (at: number, url: string) => change({ urls: draft.urls.map((u, i) => (i === at ? url : u)) });

  useEffect(() => {
    // A password handed over by the extension exists nowhere else yet.
    dirty.current = contentKey(draft) !== contentKey(start) || Boolean(request?.password);
  }, [draft, start, dirty, request]);
  useEffect(() => () => void (dirty.current = false), [dirty]);

  async function save(baseRevision: number, previous: VaultItem | null) {
    setBusy(true);
    setError("");
    try {
      if (draft.totp.trim()) parseTotp(draft.totp);
      await vault.save(id, baseRevision, applyEdit(previous, draft));
      dirty.current = false;
      notify("Saved.");
      onDone();
    } catch (e) {
      if (e instanceof ConflictError) setConflict(e);
      else setError(errorText(e));
      setBusy(false);
    }
  }

  function submit(e: SubmitEvent) {
    e.preventDefault();
    void save(original?.revision ?? 0, original?.item ?? null);
  }

  function onKeyDown(e: KeyboardEvent) {
    if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) form.current?.requestSubmit();
    if (e.key === "Escape") onCancel();
  }

  if (conflict) {
    return (
      <Conflict
        mine={draft}
        conflict={conflict}
        busy={busy}
        error={error}
        // Their password goes into the history, so keeping mine does not destroy it.
        onKeepMine={() => save(conflict.revision, conflict.item ?? original?.item ?? null)}
        onTakeOther={() => {
          dirty.current = false;
          notify(conflict.deleted ? "Left deleted." : "Kept the other version.");
          onDone();
        }}
        onBack={() => setConflict(null)}
      />
    );
  }

  const noun = inSentence(typeInfo(type).one);
  return (
    <form ref={form} onSubmit={submit} onKeyDown={onKeyDown} autoComplete="off" className="editor">
      <div className="title">
        <h1 className="title-text">{original ? `Edit ${noun}` : `New ${noun}`}</h1>
        <IconButton icon="star" filled={draft.favorite} pressed={draft.favorite} label="Favourite" onClick={() => change({ favorite: !draft.favorite })} />
      </div>
      <Field label="Name" value={draft.name} onChange={(name) => change({ name })} autoCapitalize="sentences" required pattern=".*\S.*" autoFocus />
      {type === "login" && (
        <>
          <Field label="Username" value={draft.username} onChange={(username) => change({ username })} />
          <PasswordField
            label="Password"
            value={draft.password}
            onChange={(password) => change({ password })}
            autoComplete="new-password"
          >
            <button type="button" aria-expanded={generating} onClick={() => setGenerating(!generating)}>
              Generate
            </button>
          </PasswordField>
          {generating && (
            <Generator onPassword={setMade}>
              <button
                type="button"
                onClick={() => {
                  change({ password: made });
                  setGenerating(false);
                }}
              >
                Use this password
              </button>
            </Generator>
          )}
          {draft.urls.map((url, i) => (
            <Field
              key={i}
              label={draft.urls.length === 1 ? "Website" : `Website ${i + 1}`}
              value={url}
              onChange={(u) => setUrl(i, u)}
              inputMode="url"
            >
              {draft.urls.length > 1 && (
                <button
                  type="button"
                  aria-label={`Remove website ${i + 1}`}
                  onClick={() => change({ urls: draft.urls.filter((_, at) => at !== i) })}
                >
                  Remove
                </button>
              )}
            </Field>
          ))}
          <button type="button" className="quiet" onClick={() => change({ urls: [...draft.urls, ""] })}>
            Add another website
          </button>
          <TotpField value={draft.totp} onChange={(totp) => change({ totp })} />
        </>
      )}
      <div className="pairs">
        {typeInfo(type).fields.map((def) => (
          <TypedField
            key={def.key}
            def={def}
            value={draft.fields[def.key] ?? ""}
            hint={fieldHint(def, type, draft.fields[def.key] ?? "")}
            onChange={(value) => setDraft((d) => ({ ...d, fields: { ...d.fields, [def.key]: value } }))}
          />
        ))}
      </div>
      <AreaField
        label={type === "note" ? "Note" : "Notes"}
        rows={type === "note" ? 14 : 4}
        value={draft.notes}
        onChange={(notes) => change({ notes })}
      />
      {error && <Banner kind="error">{error}</Banner>}
      <div className="actions">
        <button className="primary" disabled={busy}>
          Save
        </button>
        <button type="button" onClick={onCancel} disabled={busy}>
          Cancel
        </button>
      </div>
    </form>
  );
}

function fieldHint(def: FieldDef, type: ItemType, value: string): string | undefined {
  if (type === "card" && def.key === "number") return cardHint(value);
  const currency = type === "bank" && def.key === "country" ? currencyOf(value) : "";
  return currency ? `Currency: ${currencyLabel(currency)}` : def.hint;
}

function cardHint(number: string): string | undefined {
  if (number.replace(/\D/g, "").length < 12) return undefined;
  return isCardNumber(number) ? cardBrand(number) : "Check this number. It has a typing mistake.";
}

function TypedField(props: { def: FieldDef; value: string; hint: string | undefined; onChange: (value: string) => void }) {
  const { def, ...rest } = props;
  if (def.choices) return <SelectField label={def.label} choices={def.choices} choiceName={def.choiceName} {...rest} />;
  if (def.block) return <AreaField label={def.label} rows={def.secret ? 6 : 3} mono secret={def.secret} {...rest} />;
  const input = { label: def.label, inputMode: def.numeric ? ("numeric" as const) : undefined, ...rest };
  // "off" alone does not stop browsers from offering to save these.
  return def.secret ? <PasswordField autoComplete="new-password" {...input} /> : <Field {...input} />;
}

function TotpField({ value, onChange }: { value: string; onChange: (value: string) => void }) {
  const { error } = useOneTimeCode(value);
  const [imageError, setImageError] = useState("");
  const [reading, setReading] = useState(false);
  const picker = useRef<HTMLInputElement>(null);
  const filled = value.trim() !== "";

  async function read(image: Blob | undefined) {
    if (!image) return;
    setImageError("");
    setReading(true);
    try {
      // Loaded only when it is needed, because few visits need it.
      const { readSetupImage } = await import("./qrImage.ts");
      onChange(await readSetupImage(image));
    } catch (e) {
      setImageError(errorText(e));
    } finally {
      setReading(false);
    }
  }

  function onPaste(e: ClipboardEvent) {
    const image = [...e.clipboardData.files].find((f) => f.type.startsWith("image/"));
    if (!image) return;
    e.preventDefault();
    void read(image);
  }

  return (
    <div className="setup-key" onPaste={onPaste}>
      <PasswordField
        label="One-time code setup key"
        value={value}
        onChange={(text) => {
          setImageError("");
          onChange(text);
        }}
        autoComplete="new-password"
        error={imageError ? `${imageError}.` : filled && error ? `${error}.` : null}
        hint="Type or paste the setup key that the site shows, or use a picture of its QR code. You can also paste a screenshot here."
      />
      <button type="button" disabled={reading} onClick={() => picker.current!.click()}>
        {reading ? "Reading the image" : "Upload QR code image"}
      </button>
      <input
        ref={picker}
        type="file"
        accept="image/*"
        hidden
        aria-label="QR code image"
        onChange={(e) => {
          void read(e.target.files?.[0]);
          e.target.value = ""; // so that the same file can be picked again
        }}
      />
      {filled && !error && (
        <div className="otp-check">
          <OneTimeCode value={value} />
          <p className="hint">Type this code on the site to finish turning it on.</p>
        </div>
      )}
    </div>
  );
}
