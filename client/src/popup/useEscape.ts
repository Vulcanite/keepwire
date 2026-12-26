import { useEffect } from "react";

/** Escape goes back one screen instead of closing the popup. */
export function useEscape(back: () => unknown): void {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      back();
    };
    addEventListener("keydown", onKey);
    return () => removeEventListener("keydown", onKey);
  }, [back]);
}
