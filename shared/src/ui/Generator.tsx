import { type ReactNode, useEffect, useState } from "react";
import { defaultGenerator, generatePassword, type GeneratorOptions } from "../generator.ts";
import { Icon } from "./Icon.tsx";
import { PasswordText } from "./PasswordText.tsx";

const KINDS = [
  ["lower", "a-z", "Small letters"],
  ["upper", "A-Z", "Capital letters"],
  ["digits", "0-9", "Digits"],
  ["symbols", "!@#", "Symbols"],
] as const;

/** Writes a new password on a tag when it opens and after every change. `children` are the buttons that use it. */
export function Generator({ onPassword, children }: { onPassword: (password: string) => void; children?: ReactNode }) {
  const [options, setOptions] = useState<GeneratorOptions>(defaultGenerator);
  const [password, setPassword] = useState("");

  const change = (part: Partial<GeneratorOptions>) => {
    const next = { ...options, ...part };
    const made = generatePassword(next);
    setOptions(next);
    setPassword(made);
    onPassword(made);
  };
  useEffect(() => change({}), []);

  const chosen = KINDS.filter(([key]) => options[key]).length;
  return (
    <div className="gen" role="group" aria-label="Password generator">
      <div className="gen-tag">
        <output><PasswordText value={password} /></output>
        <button type="button" className="icon-button" aria-label="Make another" title="Make another" onClick={() => change({})}>
          <Icon name="sync" />
        </button>
      </div>
      {children && <div className="gen-actions">{children}</div>}
      <label className="gen-row">
        <span>Length</span>
        <input type="range" min={8} max={64} value={options.length} onChange={(e) => change({ length: e.target.valueAsNumber })} />
        <strong>{options.length}</strong>
      </label>
      <div className="gen-row" role="group" aria-label="Characters">
        <span>Characters</span>
        {KINDS.map(([key, text, name]) => (
          <label className="gen-kind mono" key={key} title={name}>
            {/* One kind has to stay on. */}
            <input
              type="checkbox"
              aria-label={name}
              checked={options[key]}
              disabled={options[key] && chosen === 1}
              onChange={(e) => change({ [key]: e.target.checked })}
            />
            {text}
          </label>
        ))}
      </div>
      <label className="gen-row">
        <span>Avoid look-alikes, such as l and 1</span>
        <input
          type="checkbox"
          role="switch"
          checked={options.avoidLookalikes}
          onChange={(e) => change({ avoidLookalikes: e.target.checked })}
        />
      </label>
    </div>
  );
}
