import { useEffect, useState } from "react";
import { cardBrand, groupCard } from "../items.ts";
import { type SshFingerprint, sshFingerprint } from "../sshKey.ts";
import type { ItemDraft } from "../types.ts";
import { tagColour } from "./Tag.tsx";

/** The card as it looks in a wallet. The fields below it hold the same text, so screen readers skip this. */
export function CardFace({ item }: { item: ItemDraft }) {
  const { number = "", holder = "", expiry = "", bank = "", kind = "" } = item.fields;
  const plain = number.replace(/\D/g, "");
  const hidden = plain.length > 4 ? groupCard(plain).replace(/\d(?=(.*\d){4})/g, "•") : "•••• •••• •••• ••••";
  return (
    <div className={`card-face ${tagColour(item.name)}`} aria-hidden="true">
      <span>{bank || item.name}</span>
      <span>{kind}</span>
      <span className="mono card-number">{hidden}</span>
      <span>{holder}</span>
      <span>{expiry}</span>
      <span className="card-brand">{cardBrand(number)}</span>
    </div>
  );
}

/** The fingerprint of an SSH key, and the picture OpenSSH draws for it. */
export function KeyFace({ publicKey }: { publicKey: string }) {
  const [print, setPrint] = useState<SshFingerprint | null>(null);
  useEffect(() => {
    let current = true;
    void sshFingerprint(publicKey).then((p) => current && setPrint(p));
    return () => void (current = false);
  }, [publicKey]);
  if (!print) return null;
  return (
    <div className="key-face">
      <pre aria-hidden="true">{print.art.join("\n")}</pre>
      <div>
        <strong>{print.algorithm}</strong>
        <p className="mono">{print.text}</p>
        <p>Compare this with what <code>ssh-keygen -lv</code> prints.</p>
      </div>
    </div>
  );
}
