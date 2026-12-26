import { itemRows } from "@keepwire/shared";
import { PasswordText, Tag } from "@keepwire/shared/ui";
import { Fragment, type RefObject, useMemo, useState } from "react";
import { type CsvRow, parseCsv } from "./csv.ts";
import { errorText, plural } from "./format.ts";
import { type PlannedItem, TARGETS, type Target, guessTarget, planImport } from "./importMap.ts";
import { Banner, Checkbox } from "./ui.tsx";
import type { Vault, VaultState } from "./vault.ts";

const PREVIEW = 5;
const MAX_LISTED = 100;

type Upload = { entries: { id: string; item: PlannedItem["item"] }[]; done: number; status: "running" | "failed" | "finished" };

interface Props {
  vault: Vault;
  state: VaultState;
  dirty: RefObject<boolean>;
  onDone: () => void;
}

export function Import({ vault, state, dirty, onDone }: Props) {
  const [rows, setRows] = useState<CsvRow[] | null>(null);
  const [garbled, setGarbled] = useState(false);
  const [hasHeader, setHasHeader] = useState(true);
  const [targets, setTargets] = useState<Target[]>([]);
  const [showPasswords, setShowPasswords] = useState(false);
  const [upload, setUpload] = useState<Upload | null>(null);
  const [error, setError] = useState("");

  const headers = useMemo(() => {
    const first = rows?.[0]?.fields ?? [];
    return hasHeader ? first.map((h) => h.trim()) : first.map((_, i) => `Column ${i + 1}`);
  }, [rows, hasHeader]);

  const plan = useMemo(
    () =>
      rows && !upload
        ? planImport(hasHeader ? rows.slice(1) : rows, headers, targets, state.items.map((i) => i.item))
        : null,
    [rows, hasHeader, headers, targets, state.items, upload],
  );

  async function choose(file: File | undefined) {
    if (!file) return;
    setError("");
    setRows(null);
    try {
      const text = await file.text();
      const parsed = parseCsv(text);
      if (parsed.length === 0) throw new Error("The file is empty.");
      setGarbled(text.includes("\uFFFD"));
      setHasHeader(true);
      setTargets(parsed[0]!.fields.map(guessTarget));
      setRows(parsed);
    } catch (e) {
      setError(errorText(e));
    }
  }

  async function send(entries: Upload["entries"]) {
    setError("");
    dirty.current = true;
    setUpload({ entries, done: 0, status: "running" });
    try {
      await vault.importItems(entries, (done) => setUpload({ entries, done, status: "running" }));
      setUpload({ entries, done: entries.length, status: "finished" });
      setRows(null);
      dirty.current = false;
    } catch (e) {
      setError(errorText(e));
      setUpload((u) => u && { ...u, status: "failed" });
    }
  }

  if (upload) {
    const { entries, done, status } = upload;
    return (
      <main className="page">
        <h1>{status === "finished" ? "Import finished" : "Importing"}</h1>
        <progress max={entries.length} value={done} aria-label="Import progress" />
        <p role="status">
          {done.toLocaleString()} of {plural(entries.length, "item")} saved.
        </p>
        {status === "failed" && (
          <>
            <Banner kind="error">{error} Trying again does not make copies.</Banner>
            <button className="primary" onClick={() => send(entries)}>
              Try again
            </button>
          </>
        )}
        {status === "finished" && (
          <>
            <Banner>
              Delete the CSV file now, and empty the recycle bin. It holds every password in plain text. Check for copies in
              your downloads folder, email and cloud storage.
            </Banner>
            <button className="primary" onClick={onDone}>
              Go to the vault
            </button>
          </>
        )}
      </main>
    );
  }

  const flagged = plan?.items.filter((i) => i.problems.length > 0) ?? [];
  return (
    <main className="page">
      <h1>Import from a CSV file</h1>
      <p>
        Works with exports from Zoho Vault, Bitwarden, Chrome and KeepWire. The file is read and encrypted in this browser. Its
        contents are never sent to the server as plain text.
      </p>
      <div className="field">
        <label htmlFor="csv">CSV file</label>
        <input id="csv" type="file" accept=".csv,text/csv" onChange={(e) => choose(e.target.files?.[0])} />
      </div>
      {error && <Banner kind="error">{error}</Banner>}
      {garbled && (
        <Banner kind="error">
          Some characters in this file cannot be read, so some passwords may be wrong. Save the file as UTF-8 and choose it
          again.
        </Banner>
      )}

      {plan && (
        <>
          <h2>Columns</h2>
          <Checkbox label="The first row holds column names" checked={hasHeader} onChange={setHasHeader} />
          <ul className="mapping">
            {headers.map((header, i) => (
              <li key={i}>
                <label htmlFor={`column-${i}`}>{header || `Column ${i + 1}`}</label>
                <select
                  id={`column-${i}`}
                  value={targets[i]}
                  onChange={(e) => setTargets(targets.map((t, at) => (at === i ? (e.target.value as Target) : t)))}
                >
                  {Object.entries(TARGETS).map(([value, text]) => (
                    <option key={value} value={value}>
                      {text}
                    </option>
                  ))}
                </select>
              </li>
            ))}
          </ul>

          <h2>Preview</h2>
          <Checkbox label="Show passwords" checked={showPasswords} onChange={setShowPasswords} />
          <PreviewTable items={plan.items.slice(0, PREVIEW)} showPasswords={showPasswords} />

          {flagged.length > 0 && (
            <details className="problems">
              <summary>{plural(flagged.length, "row")} to check, imported as shown</summary>
              <ul>
                {flagged.slice(0, MAX_LISTED).map((i) => (
                  <li key={i.line}>
                    Line {i.line}, {i.item.name}: {i.problems.join(" ")}
                  </li>
                ))}
              </ul>
              {flagged.length > MAX_LISTED && <p>And {flagged.length - MAX_LISTED} more.</p>}
            </details>
          )}
          {plan.rejected.length > 0 && (
            <details className="problems">
              <summary>{plural(plan.rejected.length, "row")} left out</summary>
              <ul>
                {plan.rejected.slice(0, MAX_LISTED).map((r) => (
                  <li key={r.line}>
                    Line {r.line}: {r.reason}
                  </li>
                ))}
              </ul>
            </details>
          )}
          {plan.duplicates > 0 && <p>{plural(plan.duplicates, "exact copy", "exact copies")} will be skipped.</p>}

          <button
            className="primary"
            disabled={plan.items.length === 0}
            onClick={() => send(plan.items.map(({ item }) => ({ id: crypto.randomUUID(), item })))}
          >
            Import {plural(plan.items.length, "item")}
          </button>
        </>
      )}
    </main>
  );
}

function PreviewTable({ items, showPasswords }: { items: PlannedItem[]; showPasswords: boolean }) {
  if (items.length === 0) return <p>There is nothing new to import.</p>;
  return (
    <ul className="preview">
      {items.map(({ line, item }) => (
        <li key={line}>
          <Tag type={item.type} name={item.name} />
          <strong>{item.name}</strong>
          <dl>
            {itemRows(item).map((r) => (
              <Fragment key={r.key}>
                <dt>{r.label}</dt>
                <dd>{!r.secret ? r.shown : showPasswords ? <PasswordText value={r.shown} /> : "••••••••••"}</dd>
              </Fragment>
            ))}
            {item.urls.length > 0 && (
              <>
                <dt>Website</dt>
                <dd>{item.urls.join(", ")}</dd>
              </>
            )}
            {item.notes && (
              <>
                <dt>Notes</dt>
                <dd className="notes">{item.notes}</dd>
              </>
            )}
          </dl>
        </li>
      ))}
    </ul>
  );
}
