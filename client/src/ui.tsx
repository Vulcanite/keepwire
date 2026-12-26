import { Icon, type IconName } from "@keepwire/shared/ui";
import { type ReactNode, useCallback, useState } from "react";

interface IconButtonProps {
  icon: IconName;
  label: string;
  autoFocus?: boolean;
  className?: string;
  /** For buttons that switch something on and off. */
  pressed?: boolean;
  onClick: () => void;
}

export const IconButton = ({ icon, label, autoFocus, className = "", pressed, onClick }: IconButtonProps) => (
  <button type="button" className={`icon-button ${className}`} aria-pressed={pressed} aria-label={label} title={label} autoFocus={autoFocus} onClick={onClick}>
    <Icon name={icon} filled={pressed ?? false} />
  </button>
);

export const Field = ({ label, children }: { label: string; children: ReactNode }) => (
  <label>
    <span>{label}</span>
    {children}
  </label>
);

/** Runs one action at a time and keeps its error for display. */
export function useAction() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const run = useCallback(async (job: () => Promise<unknown>) => {
    setBusy(true);
    setError("");
    try {
      await job();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Something went wrong");
    } finally {
      setBusy(false);
    }
  }, []);
  return { busy, error, run };
}

/** "14:05" today, "3 May, 14:05" before that. */
export function shortTime(iso: string): string {
  const then = new Date(iso);
  const today = then.toDateString() === new Date().toDateString();
  return then.toLocaleString([], {
    ...(today ? {} : { day: "numeric", month: "short" }),
    hour: "2-digit",
    minute: "2-digit",
  });
}
