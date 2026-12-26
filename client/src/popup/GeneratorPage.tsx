import { Generator } from "@keepwire/shared/ui";
import { useState } from "react";
import { send } from "../messages.ts";
import { useAction } from "../ui.tsx";

interface Props {
  onAdd: ((password: string) => void) | null;
  onNotice: (text: string) => void;
}

/** For sign-up forms. Saving goes through the full vault, because the clipboard is soon cleared. */
export function GeneratorPage({ onAdd, onNotice }: Props) {
  const [password, setPassword] = useState("");
  const { error, run } = useAction();
  const copy = () =>
    run(async () => {
      await send("clearLater", password);
      await navigator.clipboard.writeText(password);
      onNotice("Password copied. The clipboard is cleared in 30 seconds");
    });
  return (
    <div className="scroll pad stack">
      {error && <p className="error" role="alert">{error}</p>}
      <Generator onPassword={setPassword}>
        <button className="primary" onClick={() => void copy()}>Copy password</button>
        <button disabled={!onAdd} onClick={() => onAdd?.(password)}>Save as new login</button>
      </Generator>
    </div>
  );
}
