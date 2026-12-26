import type { ItemRecord, LocalVault, LoginResponse } from "@keepwire/shared";
import { autoLockMinutes, rememberSecretKey, rememberedSecretKey, setAutoLockMinutes } from "./storage.ts";

/** What opens the vault, together with the master password and Secret Key. */
export type Keys = Pick<LoginResponse, "vaultId" | "kdf" | "wrappedVaultKey">;

export interface VaultCopy {
  vault: LocalVault;
  /** How often the user accepted older data from the server. If it changed, this copy counts and an older one does not. */
  decisions: number;
}

/**
 * Where this app runs. The same code is the server's own page and the full vault inside the extension.
 * These are the values for the server's page. The extension sets its own before it shows the app.
 */
export const host = {
  /** Put in front of every API path. */
  api: "",
  /** The vault address printed on the emergency kit. */
  address: location.origin,
  /** Set when the extension already keeps the Secret Key, so that nobody has to type it. */
  secretKey: null as string | null,
  /** The encrypted copy that the extension keeps for its popup and this app, to compare the server with. A web page keeps none. */
  copy: {
    read: async (_vaultId: string): Promise<VaultCopy | null> => null,
    /** Adds records that this app has checked. */
    add: async (_vaultId: string, _decisions: number, _records: ItemRecord[]): Promise<void> => {},
    /** Puts older data in place of the copy, after the user accepted it. Returns the new number of decisions. */
    replace: async (_vaultId: string, _vault: LocalVault): Promise<number> => 0,
    /** The copy must open with the password that the server uses now. */
    newPassword: async (_keys: Keys): Promise<void> => {},
  },
  /** Called once the server has taken a new Secret Key, with the vault as it is under the new key. */
  async secretKeyReplaced(text: string, _keys: Keys, _vault: LocalVault): Promise<void> {
    if (rememberedSecretKey() !== null) rememberSecretKey(text);
  },
  /** In the extension the popup and this app lock together. On the server's page there is nobody to tell. */
  lock: {
    minutes: autoLockMinutes,
    setMinutes: setAutoLockMinutes as (minutes: number) => void,
    /** This app was locked. */
    locked: () => {},
    /** Someone is using this app. */
    active: () => {},
    /** Both return a function that stops listening. */
    onLock: (_listener: () => void) => () => {},
    onActivity: (_listener: () => void) => () => {},
  },
};
