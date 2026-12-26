export interface Kdf {
  alg: "argon2id";
  memoryKiB: number;
  iterations: number;
  parallelism: number;
  salt: string; // base64, 16 bytes
}

/** AES-256-GCM output. ct includes the 16-byte tag. Both fields are standard base64. */
export interface Envelope {
  v: 1;
  nonce: string;
  ct: string;
}

export type ItemType = "login" | "card" | "bank" | "sshKey" | "apiKey" | "note";

/** What a person types into an item. */
export interface ItemDraft {
  type: ItemType;
  name: string;
  username: string; // logins only, like the next three
  password: string;
  urls: string[];
  totp: string; // a base32 key or an otpauth:// link, "" for none
  fields: Record<string, string>; // what the other types hold, see ITEM_TYPES
  notes: string;
  favorite: boolean;
}

/** The plaintext of an item. Only ever exists on a client. */
export interface VaultItem extends ItemDraft {
  createdAt: string; // RFC 3339
  updatedAt: string;
  passwordHistory: { password: string; changedAt: string }[]; // newest first, at most 5
}

/** An item as the server stores and returns it. */
export interface ItemRecord {
  id: string; // UUID chosen by the client
  revision: number; // 1 for the first write, then +1
  seq: number; // vault-wide change counter
  deleted: boolean;
  envelope: Envelope | null; // for a deletion its proof, or null if it was made before those existed
  updatedAt: string;
}

export interface Status {
  version: string;
  initialized: boolean;
}

export interface Prelogin {
  vaultId: string;
  kdf: Kdf;
}

export interface SetupRequest {
  setupToken: string;
  vaultId: string;
  kdf: Kdf;
  authKey: string;
  wrappedVaultKey: Envelope;
  deviceName: string;
}

export interface LoginResponse {
  token: string;
  expiresAt: string;
  vaultId: string;
  kdf: Kdf;
  wrappedVaultKey: Envelope;
}

export interface SyncResponse {
  seq: number;
  /** Only from GET /items: a random name for this start of the server. */
  run?: string;
  items: ItemRecord[];
}

export interface ItemWrite {
  id: string;
  baseRevision: number; // 0 creates
  deleted?: boolean;
  envelope: Envelope;
}

export interface ChangePasswordRequest {
  currentAuthKey: string;
  kdf: Kdf;
  authKey: string;
  wrappedVaultKey: Envelope;
}

/** Everything under a new vault key, applied all or nothing. */
export interface RekeyRequest extends ChangePasswordRequest {
  /** The vault as this client saw it. The server refuses if anything has changed since. */
  seq: number;
  items: ItemWrite[];
}

export interface SessionInfo {
  id: string;
  deviceName: string;
  createdAt: string;
  lastSeenAt: string;
  expiresAt: string;
  current: boolean;
}

export interface SystemStatus {
  version: string;
  certExpiresAt: string | null;
  backup: {
    configured: boolean;
    running: boolean;
    lastSuccessAt: string | null;
    lastError: string | null;
    lastErrorAt: string | null;
    lastSizeBytes: number | null;
    nextRunAt: string | null;
  };
}
