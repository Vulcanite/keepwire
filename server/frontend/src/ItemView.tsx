import { type DecryptedItem, inSentence, itemRows, type Row, subtitle, typeInfo } from "@keepwire/shared";
import { CardFace, Icon, KeyFace, OneTimeCode, PasswordText, Tag, useOneTimeCode } from "@keepwire/shared/ui";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { copySecret, copyText } from "./clipboard.ts";
import { dateTime, errorText } from "./format.ts";
import { webUrl } from "./items.ts";
import { Banner, Dialog, IconButton, useNotify } from "./ui.tsx";
import { ConflictError, type Vault } from "./vault.ts";

function CopyButton({ value, label, secret }: { value: string; label: string; secret: boolean }) {
  const notify = useNotify();
  const [done, setDone] = useState(false);
  useEffect(() => {
    if (!done) return;
    const timer = setTimeout(() => setDone(false), 2000);
    return () => clearTimeout(timer);
  }, [done]);
  return (
    <IconButton
      icon={done ? "check" : "copy"}
      className={done ? "done" : ""}
      label={`Copy ${inSentence(label)}`}
      onClick={async () => setDone(await (secret ? copySecret : copyText)(value, label, notify))}
    />
  );
}

function Value({ row: { label, value, shown, secret, block }, children }: { row: Row; children?: ReactNode }) {
  const [open, setOpen] = useState(!secret);
  const text = block ? <pre className="block">{shown}</pre> : secret ? <PasswordText value={shown} /> : shown;
  return (
    <>
      <div className="value">
        {open ? text : <span aria-label="Hidden">••••••••••</span>}
        {children}
      </div>
      {secret && (
        <IconButton icon={open ? "eyeOff" : "eye"} label={`${open ? "Hide" : "Show"} ${inSentence(label)}`} onClick={() => setOpen(!open)} />
      )}
      <CopyButton value={value} label={label} secret={secret} />
    </>
  );
}

function Code({ value }: { value: string }) {
  const { code } = useOneTimeCode(value);
  return (
    <>
      <div className="value">
        <OneTimeCode value={value} />
      </div>
      {code && <CopyButton value={code} label="One-time code" secret={false} />}
    </>
  );
}

interface Props {
  vault: Vault;
  entry: DecryptedItem;
  onEdit: () => void;
  onBack: () => void;
}

export function ItemView({ vault, entry: { id, revision, item }, onEdit, onBack }: Props) {
  const notify = useNotify();
  const heading = useRef<HTMLHeadingElement>(null);
  /** The version that the open box asks about. A sync may bring a newer one meanwhile. */
  const [deleting, setDeleting] = useState<number | null>(null);
  const [changed, setChanged] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    // Only on phones, where the list has just been hidden. On wide screens the list keeps the focus.
    if (window.matchMedia("(max-width: 760px)").matches) {
      window.scrollTo(0, 0);
      heading.current?.focus();
    }
  }, []);

  async function toggleFavorite() {
    try {
      await vault.save(id, revision, { ...item, favorite: !item.favorite, updatedAt: new Date().toISOString() });
    } catch (e) {
      notify(e instanceof ConflictError ? "Another device changed this item. It is up to date now, so try again." : errorText(e));
    }
  }

  function askToDelete() {
    setChanged(false);
    setError("");
    setDeleting(revision);
  }

  async function remove(asked: number) {
    setBusy(true);
    setError("");
    try {
      await vault.remove(id, asked);
      notify(`Deleted ${item.name}.`);
      onBack();
    } catch (e) {
      if (e instanceof ConflictError) {
        setChanged(true);
        setDeleting(e.revision);
      } else setError(errorText(e));
      setBusy(false);
    }
  }

  return (
    <article>
      <button className="quiet back" onClick={onBack}>
        <Icon name="back" />
        Back to list
      </button>
      <header className="title">
        {item.type !== "card" && <Tag type={item.type} name={item.name} large />}
        <div className="title-text">
          <h1 ref={heading} tabIndex={-1}>
            {item.name}
          </h1>
          <p className="muted">{item.type === "login" || item.type === "note" ? typeInfo(item.type).one : subtitle(item)}</p>
        </div>
        <div className="actions">
          <IconButton icon="star" filled={item.favorite} pressed={item.favorite} label="Favourite" onClick={toggleFavorite} />
          <IconButton icon="trash" label="Delete" onClick={askToDelete} />
          <button onClick={onEdit}>
            <Icon name="edit" />
            Edit
          </button>
        </div>
      </header>

      {item.type === "card" && <CardFace item={item} />}
      {item.type === "sshKey" && item.fields["publicKey"] && <KeyFace publicKey={item.fields["publicKey"]} />}

      <dl className="fields">
        {itemRows(item).map((row) => (
          <div key={row.key}>
            <dt>{row.label}</dt>
            <dd>{row.key === "totp" ? <Code value={row.value} /> : <Value row={row} />}</dd>
          </div>
        ))}
        {item.urls.length > 0 && (
          <div>
            <dt>{item.urls.length === 1 ? "Website" : "Websites"}</dt>
            {item.urls.map((url) => {
              const href = webUrl(url);
              return (
                <dd key={url}>
                  <div className="value">{url}</div>
                  {href && (
                    <a className="button icon-button" href={href} target="_blank" rel="noopener noreferrer" aria-label={`Open ${url}`} title="Open">
                      <Icon name="open" />
                    </a>
                  )}
                </dd>
              );
            })}
          </div>
        )}
        {item.notes && (
          <div>
            <dt>{item.type === "note" ? "Note" : "Notes"}</dt>
            <dd>
              <div className="value notes">{item.notes}</div>
            </dd>
          </div>
        )}
      </dl>

      {item.passwordHistory.length > 0 && (
        <details className="history">
          <summary>Earlier passwords ({item.passwordHistory.length})</summary>
          <ul>
            {item.passwordHistory.map((h, i) => (
              <li key={i}>
                <Value row={{ key: "old", label: "Old password", value: h.password, shown: h.password, secret: true, block: false }}>
                  <span className="hint">Replaced {dateTime(h.changedAt)}</span>
                </Value>
              </li>
            ))}
          </ul>
        </details>
      )}
      <p className="hint">
        Changed {dateTime(item.updatedAt)}. Created {dateTime(item.createdAt)}.
      </p>

      {deleting !== null && (
        <Dialog title={`Delete ${item.name}?`} onClose={() => setDeleting(null)}>
          {changed ? (
            <Banner>Another device changed this item a moment ago. The latest version is now on screen behind this box.</Banner>
          ) : (
            <p>It is removed from every device. Only a backup can bring it back.</p>
          )}
          {error && <Banner kind="error">{error}</Banner>}
          <div className="actions">
            <button className="danger" onClick={() => remove(deleting)} disabled={busy}>
              {changed ? "Delete it anyway" : "Delete"}
            </button>
            <button onClick={() => setDeleting(null)} disabled={busy} autoFocus>
              Keep it
            </button>
          </div>
        </Dialog>
      )}
    </article>
  );
}
