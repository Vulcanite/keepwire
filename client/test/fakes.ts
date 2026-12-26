import {
  deriveUnlockKeys,
  type Envelope,
  generateSecretKey,
  type ItemRecord,
  type ItemWrite,
  type Kdf,
  newKdf,
  newVaultKey,
  toBase64,
  VaultCrypto,
  wrapVaultKey,
} from "@keepwire/shared";

function area() {
  let data: Record<string, unknown> = {};
  return {
    get: async () => structuredClone(data),
    set: async (values: Record<string, unknown>) => void Object.assign(data, structuredClone(values)),
    remove: async (keys: string[]) => keys.forEach((k) => delete data[k]),
    clear: async () => void (data = {}),
  };
}

export const fakeChrome = {
  runtime: {
    id: "keepwire",
    getURL: (path: string) => `chrome-extension://keepwire/${path}`,
    getPlatformInfo: async () => ({ os: "linux" }),
  },
  storage: { local: area(), session: area() },
  alarms: { create: async () => {}, clear: async () => true },
  permissions: { contains: async () => true },
};
Object.assign(globalThis, { chrome: fakeChrome });

const reply = (status: number, body?: unknown) =>
  new Response(body === undefined ? null : JSON.stringify(body), { status });
const fail = (status: number, code: string, current?: ItemRecord | null) =>
  reply(status, { error: { code, message: code }, current });

/** The parts of docs/SPEC.md the extension uses, held in memory. */
export class FakeServer {
  readonly vaultId = crypto.randomUUID();
  secretKey = generateSecretKey();
  vaultKey = newVaultKey();
  password = "";
  online = true;
  seq = 0;
  /** Changes when the server restarts. */
  run = crypto.randomUUID();
  records = new Map<string, ItemRecord>();
  tokens = new Set<string>();
  requests: string[] = [];
  private kdf!: Kdf;
  private authKey = "";
  private wrapped!: Envelope;

  async setPassword(password: string) {
    this.password = password;
    this.kdf = newKdf();
    const keys = await deriveUnlockKeys(password, this.secretKey, this.kdf);
    this.authKey = toBase64(keys.authKey);
    this.wrapped = await wrapVaultKey(this.vaultKey, keys.wrapKey, this.vaultId, this.kdf);
    this.tokens.clear();
  }

  /** What the full vault does with POST /rekey. */
  async replaceSecretKey() {
    const old = await this.crypto();
    this.secretKey = generateSecretKey();
    this.vaultKey = newVaultKey();
    await this.setPassword(this.password);
    const now = await this.crypto();
    for (const { id, revision, envelope, deleted } of [...this.records.values()]) {
      const next = deleted
        ? await now.signDeletion(id, revision + 1)
        : await now.encrypt(id, revision + 1, await old.decrypt(id, revision, envelope!));
      this.write({ id, baseRevision: revision, deleted, envelope: next });
    }
  }

  crypto = () => VaultCrypto.create(this.vaultKey, this.vaultId);

  snapshot() {
    const { seq } = this;
    const records = new Map(this.records);
    return () => {
      this.run = crypto.randomUUID();
      this.seq = seq;
      this.records = new Map(records);
    };
  }

  write({ id, baseRevision, envelope, deleted = envelope === null }: Omit<ItemWrite, "envelope"> & { envelope: Envelope | null }): ItemRecord | null {
    if ((this.records.get(id)?.revision ?? 0) !== baseRevision) return null;
    const record: ItemRecord = {
      id,
      revision: baseRevision + 1,
      seq: ++this.seq,
      deleted,
      envelope,
      updatedAt: new Date().toISOString(),
    };
    this.records.set(id, record);
    return record;
  }

  fetch = async (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
    if (!this.online) throw new TypeError("Failed to fetch");
    const url = new URL(String(input));
    const path = url.pathname.replace("/api/v1", "");
    const route = `${init.method} ${path}`;
    this.requests.push(route);
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    if (route === "GET /status") return reply(200, { version: "test", initialized: true });
    if (route === "GET /prelogin") return reply(200, { vaultId: this.vaultId, kdf: this.kdf });
    if (route === "POST /login") {
      if (body.authKey !== this.authKey) return fail(401, "bad_credentials");
      const token = crypto.randomUUID();
      this.tokens.add(token);
      const { vaultId, kdf, wrapped: wrappedVaultKey } = this;
      return reply(200, { token, expiresAt: "", vaultId, kdf, wrappedVaultKey });
    }
    const token = new Headers(init.headers).get("Authorization")?.replace("Bearer ", "") ?? "";
    if (!this.tokens.has(token)) return fail(401, "unauthorized");
    if (route === "POST /logout") return this.tokens.delete(token), reply(204);
    if (route === "GET /items") {
      const since = Number(url.searchParams.get("since"));
      return reply(200, { seq: this.seq, run: this.run, items: [...this.records.values()].filter((r) => r.seq > since) });
    }
    if (route === "POST /items/batch") {
      const items = (body.items as ItemWrite[]).map((w) => this.write(w));
      return items.includes(null) ? fail(409, "conflict", null) : reply(200, { seq: this.seq, items });
    }
    if (route === "POST /password" || route === "POST /rekey") {
      if (body.currentAuthKey !== this.authKey) return fail(401, "bad_credentials");
      if (route === "POST /rekey" && body.seq !== this.seq) return fail(409, "vault_changed");
      this.kdf = body.kdf;
      this.authKey = body.authKey;
      this.wrapped = body.wrappedVaultKey;
      this.tokens = new Set([token]);
      if (route === "POST /password") return reply(204);
      const items = (body.items as ItemWrite[]).map((w) => this.write(w));
      return reply(200, { seq: this.seq, items });
    }
    const id = path.replace("/items/", "");
    const written = this.write({ id, ...body });
    return written ? reply(200, written) : fail(409, "conflict", this.records.get(id) ?? null);
  };
}
