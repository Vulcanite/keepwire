import type { Envelope, ItemRecord, ItemWrite, LoginResponse, SetupRequest, SystemStatus } from "@keepwire/shared";
import { vi } from "vitest";

const HOUR = 3600_000;

/** Enough of docs/SPEC.md, in memory, to run the UI against. Each test may break it on purpose. */
export class FakeServer {
  vault: SetupRequest | null = null;
  items = new Map<string, ItemRecord>();
  seq = 0;
  /** Changes when the server restarts. */
  run = "first";
  authKey = "";
  /** Return a Response, or throw to act as a dropped connection. Runs before the normal handling. */
  intercept: (method: string, path: string) => Response | undefined = () => undefined;
  /** Set to handle the request but lose the reply. */
  loseReplyTo = "";
  requests: string[] = [];
  bodies: string[] = [];

  install() {
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      const path = url.replace("/api/v1", "");
      const method = init.method!;
      this.requests.push(`${method} ${path}`);
      const special = this.intercept(method, path);
      if (special) return special;
      if (init.body) this.bodies.push(String(init.body));
      const res = this.handle(method, path, init.body ? JSON.parse(String(init.body)) : null);
      if (this.loseReplyTo && `${method} ${path}`.startsWith(this.loseReplyTo)) {
        this.loseReplyTo = "";
        throw new TypeError("connection lost");
      }
      return res;
    });
    return this;
  }

  /** A write from another device. */
  write(id: string, envelope: Envelope | null, deleted = envelope === null): ItemRecord {
    const revision = (this.items.get(id)?.revision ?? 0) + 1;
    const record = {
      id,
      revision,
      seq: ++this.seq,
      deleted,
      envelope,
      updatedAt: new Date().toISOString(),
    };
    this.items.set(id, record);
    return record;
  }

  system: SystemStatus = {
    version: "test",
    certExpiresAt: new Date(Date.now() + 90 * 24 * HOUR).toISOString(),
    backup: {
      configured: true,
      running: false,
      lastSuccessAt: new Date(Date.now() - HOUR).toISOString(),
      lastError: null,
      lastErrorAt: null,
      lastSizeBytes: 5000,
      nextRunAt: null,
    },
  };

  private session(): LoginResponse {
    const { vaultId, kdf, wrappedVaultKey } = this.vault!;
    return { token: "token", expiresAt: new Date(Date.now() + 12 * HOUR).toISOString(), vaultId, kdf, wrappedVaultKey };
  }

  private put({ id, baseRevision, envelope, deleted }: ItemWrite): Response | ItemRecord {
    const current = this.items.get(id) ?? null;
    if ((current?.revision ?? 0) !== baseRevision) return error(409, "conflict", { current });
    return this.write(id, envelope, deleted);
  }

  private handle(method: string, path: string, body: any): Response {
    const url = new URL(path, "http://x");
    const id = url.pathname.split("/")[2] ?? "";
    switch (`${method} ${url.pathname.replace(/[0-9a-f-]{36}/, ":id")}`) {
      case "GET /status":
        return json({ version: "test", initialized: this.vault !== null });
      case "GET /prelogin":
        return json({ vaultId: this.vault!.vaultId, kdf: this.vault!.kdf });
      case "POST /setup":
        if (this.vault) return error(409, "already_initialized");
        if (body.setupToken !== "good-token") return error(403, "bad_setup_token");
        this.vault = body;
        this.authKey = body.authKey;
        return json(this.session(), 201);
      case "POST /login":
        return body.authKey === this.authKey ? json(this.session()) : error(401, "bad_credentials");
      case "GET /items": {
        const since = Number(url.searchParams.get("since"));
        const items = [...this.items.values()].filter((i) => i.seq > since).sort((a, b) => a.seq - b.seq);
        return json({ seq: this.seq, run: this.run, items });
      }
      case "POST /items/batch": {
        const items = body.items.map((i: ItemWrite) => this.put(i));
        return json({ seq: this.seq, items });
      }
      case "PUT /items/:id":
        return reply(this.put({ id, ...body }));
      case "POST /password":
        if (body.currentAuthKey !== this.authKey) return error(401, "bad_credentials");
        this.vault = { ...this.vault!, ...body };
        this.authKey = body.authKey;
        return new Response(null, { status: 204 });
      case "POST /rekey": {
        if (body.currentAuthKey !== this.authKey) return error(401, "bad_credentials");
        if (body.seq !== this.seq) return error(409, "vault_changed");
        this.vault = { ...this.vault!, kdf: body.kdf, wrappedVaultKey: body.wrappedVaultKey };
        this.authKey = body.authKey;
        const items = body.items.map((i: ItemWrite) => this.put(i));
        return json({ seq: this.seq, items });
      }
      case "GET /system":
        return json(this.system);
      case "GET /sessions":
        return json({ sessions: [] });
      case "POST /logout":
        return new Response(null, { status: 204 });
    }
    return error(404, "not_found");
  }
}

const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status });
export const error = (status: number, code: string, extra = {}) =>
  json({ error: { code, message: `Server says ${code}` }, ...extra }, status);
const reply = (r: Response | ItemRecord) => (r instanceof Response ? r : json(r));
