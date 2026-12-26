type Notify = (text: string) => void;

const CLEAR_AFTER_MS = 30_000;
const BLOCKED = "The browser blocked copying. Show the text and copy it by hand.";
let cancelClear = () => {};

export async function copyText(text: string, label: string, notify: Notify): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    cancelClear();
    notify(`${label} copied.`);
    return true;
  } catch {
    notify(BLOCKED);
    return false;
  }
}

/**
 * Copies a password and clears it later. Browsers allow a page to write to the clipboard only right after
 * the user did something, so after 30 seconds this waits for the next click or key press.
 * It keeps waiting after the vault locks.
 */
export async function copySecret(text: string, label: string, notify: Notify): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    notify(BLOCKED);
    return false;
  }
  cancelClear();
  notify(`${label} copied. It is cleared on your first click or key press here after 30 seconds.`);

  const clear = () => {
    if (navigator.userActivation?.isActive === false) return;
    cancelClear();
    navigator.clipboard.writeText("").then(
      () => notify("Clipboard cleared."),
      () => notify("The browser did not allow clearing the clipboard. Copy something else to replace the password."),
    );
  };
  const timer = setTimeout(() => {
    window.addEventListener("click", clear, true);
    window.addEventListener("keydown", clear, true);
    if (navigator.userActivation?.isActive) clear();
  }, CLEAR_AFTER_MS);
  cancelClear = () => {
    clearTimeout(timer);
    window.removeEventListener("click", clear, true);
    window.removeEventListener("keydown", clear, true);
  };
  return true;
}
