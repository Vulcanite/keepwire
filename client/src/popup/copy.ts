import type { ItemType } from "@keepwire/shared";
import type { IconName } from "@keepwire/shared/ui";
import type { Summary } from "../vault.ts";

export type Copy = (id: string, key: string) => Promise<void>;

/** The buttons next to an item in the list, by field. */
const QUICK: Partial<Record<ItemType, { key: string; what: string; icon: IconName }[]>> = {
  login: [
    { key: "username", what: "username", icon: "user" },
    { key: "password", what: "password", icon: "key" },
    { key: "totp", what: "one-time code", icon: "clock" },
  ],
  card: [{ key: "number", what: "card number", icon: "copy" }],
  bank: [{ key: "number", what: "account number", icon: "copy" }],
  sshKey: [{ key: "publicKey", what: "public key", icon: "copy" }],
  apiKey: [
    { key: "keyId", what: "key ID", icon: "user" },
    { key: "key", what: "API key", icon: "key" },
  ],
};

export const quickCopies = (item: Summary) => (QUICK[item.type] ?? []).filter((q) => item.has.includes(q.key));
