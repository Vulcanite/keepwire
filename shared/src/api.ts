import type {
  ChangePasswordRequest,
  ItemRecord,
  ItemWrite,
  LoginResponse,
  Prelogin,
  RekeyRequest,
  SessionInfo,
  SetupRequest,
  Status,
  SyncResponse,
  SystemStatus,
  Envelope,
} from "./types.ts";

export class ApiError extends Error {
  readonly status: number;
  /** Stable code from docs/SPEC.md, "network" when no full reply arrived, or "bad_reply". */
  readonly code: string;
  /** The server's copy, on a 409 conflict. */
  readonly current: ItemRecord | null;
  /** False if the server may have carried out the request all the same. */
  get refused(): boolean {
    return this.status >= 400 && this.status < 500;
  }
  constructor(status: number, code: string, message: string, current: ItemRecord | null = null) {
    super(message);
    this.status = status;
    this.code = code;
    this.current = current;
  }
}

/** Typed client for the HTTP API. baseUrl is "" for the web UI and the server origin for the extension. */
export class Api {
  token: string | null = null;
  readonly baseUrl: string;
  constructor(baseUrl: string) {
    this.baseUrl = baseUrl;
  }

  private async call<T>(method: string, path: string, body?: unknown, timeoutMs = 15000): Promise<T> {
    let res: Response;
    try {
      res = await fetch(`${this.baseUrl}/api/v1${path}`, {
        method,
        headers: {
          ...(body === undefined ? {} : { "Content-Type": "application/json" }),
          ...(this.token ? { Authorization: `Bearer ${this.token}` } : {}),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        cache: "no-store",
        credentials: "omit",
        redirect: "error",
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch {
      throw new ApiError(0, "network", "Cannot reach the vault. Check that WireGuard is connected");
    }
    if (res.status === 204) return undefined as T;
    const text = await res.text().catch(() => {
      throw new ApiError(0, "network", "The connection dropped during the reply");
    });
    let data = null;
    try {
      data = JSON.parse(text);
    } catch {
      // Not from KeepWire, or cut off.
    }
    // The server may have done what we asked, so this must not pass for a success with nothing in it.
    if (res.ok && data === null) throw new ApiError(res.status, "bad_reply", "The server's reply cannot be read");
    if (!res.ok) {
      throw new ApiError(
        res.status,
        data?.error?.code ?? "unknown",
        data?.error?.message ?? `The server returned ${res.status}`,
        data?.current ?? null,
      );
    }
    return data as T;
  }

  status = () => this.call<Status>("GET", "/status");
  prelogin = () => this.call<Prelogin>("GET", "/prelogin");
  setup = (r: SetupRequest) => this.call<LoginResponse>("POST", "/setup", r);
  login = (authKey: string, deviceName: string) =>
    this.call<LoginResponse>("POST", "/login", { authKey, deviceName });
  logout = () => this.call<void>("POST", "/logout");
  sync = (since: number) => this.call<SyncResponse>("GET", `/items?since=${since}`);
  putItem = (id: string, baseRevision: number, envelope: Envelope) =>
    this.call<ItemRecord>("PUT", `/items/${id}`, { baseRevision, envelope });
  /** proof comes from VaultCrypto.signDeletion for baseRevision + 1. */
  deleteItem = (id: string, baseRevision: number, proof: Envelope) =>
    this.call<ItemRecord>("PUT", `/items/${id}`, { baseRevision, deleted: true, envelope: proof });
  /** At most 500 items, applied all or nothing. */
  putItems = (items: ItemWrite[]) => this.call<SyncResponse>("POST", "/items/batch", { items });
  changePassword = (r: ChangePasswordRequest) => this.call<void>("POST", "/password", r);
  /** Sends the whole vault, so it gets more time. Returns the items it wrote. */
  rekey = (r: RekeyRequest) => this.call<SyncResponse>("POST", "/rekey", r, 5 * 60_000);
  sessions = () => this.call<{ sessions: SessionInfo[] }>("GET", "/sessions");
  revokeSession = (id: string) => this.call<void>("DELETE", `/sessions/${id}`);
  system = () => this.call<SystemStatus>("GET", "/system");
  /** Answers when the upload is done. If this times out the backup still runs, so check system(). */
  runBackup = () => this.call<SystemStatus>("POST", "/backup/run", undefined, 120000);
}
