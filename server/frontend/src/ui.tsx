import { type FieldDef, inSentence } from "@keepwire/shared";
import { Icon, type IconName } from "@keepwire/shared/ui";
import { type InputHTMLAttributes, type ReactNode, createContext, useContext, useEffect, useId, useRef, useState } from "react";

/** Shows a short message at the bottom of the page and reads it out to screen readers. */
export const NotifyContext = createContext<(text: string) => void>(() => {});
export const useNotify = () => useContext(NotifyContext);

/** No autofill, no capital letters, and no spell checker that could send the text to a third party. */
export const privateInput = {
  autoComplete: "off",
  autoCapitalize: "none",
  autoCorrect: "off",
  spellCheck: false,
} as const;

type InputProps = Omit<InputHTMLAttributes<HTMLInputElement>, "onChange" | "value"> & {
  label: string;
  value: string;
  onChange: (value: string) => void;
  hint?: ReactNode;
  error?: string | null;
  /** Buttons placed after the input. */
  children?: ReactNode;
};

export function Field({ label, value, onChange, hint, error, children, ...input }: InputProps) {
  const id = useId();
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      <div className="row">
        <input
          {...privateInput}
          {...input}
          id={id}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          aria-invalid={error ? true : undefined}
          aria-describedby={hint || error ? `${id}-hint` : undefined}
        />
        {children}
      </div>
      {(hint || error) && (
        <p id={`${id}-hint`} className={error ? "hint error" : "hint"}>
          {error || hint}
        </p>
      )}
    </div>
  );
}

export function PasswordField({ children, ...props }: InputProps) {
  const [shown, setShown] = useState(false);
  return (
    <Field {...props} type={shown ? "text" : "password"} className="mono">
      <IconButton icon={shown ? "eyeOff" : "eye"} label={`${shown ? "Hide" : "Show"} ${inSentence(props.label)}`} onClick={() => setShown(!shown)} />
      {children}
    </Field>
  );
}

interface IconButtonProps {
  icon: IconName;
  label: string;
  onClick: () => void;
  className?: string;
  filled?: boolean;
  /** For buttons that switch something on and off. */
  pressed?: boolean;
}

export const IconButton = ({ icon, label, onClick, className = "", filled, pressed }: IconButtonProps) => (
  <button type="button" className={`icon-button ${className}`} aria-label={label} title={label} aria-pressed={pressed} onClick={onClick}>
    <Icon name={icon} filled={filled} />
  </button>
);

interface TextProps {
  label: string;
  value: string;
  onChange: (value: string) => void;
  hint?: string | undefined;
}

export function AreaField({ label, value, onChange, hint, rows, mono, secret }: TextProps & { rows: number; mono?: boolean; secret?: boolean | undefined }) {
  const id = useId();
  const [shown, setShown] = useState(!secret);
  return (
    <div className="field full">
      <label htmlFor={id}>{label}</label>
      <div className="row">
        <textarea
          {...privateInput}
          id={id}
          rows={rows}
          className={`${mono ? "mono" : ""} ${shown ? "" : "masked"}`}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          aria-describedby={hint ? `${id}-hint` : undefined}
        />
        {secret && <IconButton icon={shown ? "eyeOff" : "eye"} label={`${shown ? "Hide" : "Show"} ${inSentence(label)}`} onClick={() => setShown(!shown)} />}
      </div>
      {hint && (
        <p id={`${id}-hint`} className="hint">
          {hint}
        </p>
      )}
    </div>
  );
}

export function SelectField({ label, value, onChange, hint, choices, choiceName }: TextProps & Pick<FieldDef, "choiceName"> & { choices: string[] }) {
  const id = useId();
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      <select id={id} value={value} onChange={(e) => onChange(e.target.value)} aria-describedby={hint ? `${id}-hint` : undefined}>
        <option value="">Not set</option>
        {choices.map((c) => (
          <option key={c} value={c}>{choiceName ? choiceName(c) : c}</option>
        ))}
      </select>
      {hint && <p id={`${id}-hint`} className="hint">{hint}</p>}
    </div>
  );
}

export function Checkbox(props: { label: ReactNode; checked: boolean; onChange: (checked: boolean) => void }) {
  return (
    <label className="check">
      <input type="checkbox" checked={props.checked} onChange={(e) => props.onChange(e.target.checked)} />
      <span>{props.label}</span>
    </label>
  );
}

export function Banner({ children, kind = "warn" }: { children: ReactNode; kind?: "warn" | "error" }) {
  return (
    <div className={`banner ${kind}`} role={kind === "error" ? "alert" : "status"}>
      {children}
    </div>
  );
}

export function Working({ children }: { children: ReactNode }) {
  return (
    <div className="working" role="status">
      <progress aria-hidden="true" />
      <p>{children}</p>
    </div>
  );
}

export function Dialog(props: { title: string; children: ReactNode; onClose: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  useEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    return () => dialog.close();
  }, []);
  return (
    <dialog
      ref={ref}
      aria-labelledby={titleId}
      onCancel={(e) => {
        e.preventDefault();
        props.onClose();
      }}
    >
      <h2 id={titleId}>{props.title}</h2>
      {props.children}
    </dialog>
  );
}
