import { createServer, get } from "node:http";
import { generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { createPreviewHandler, TEXT_PREVIEW_BYTES } from "./preview";

const { privateKey, publicKey } = generateKeyPairSync("ed25519");
const other = generateKeyPairSync("ed25519");
const KID = "k1";

/** Signs like better-media-api's src/lib/preview-token.ts. */
function token(claims: Record<string, unknown>, key: KeyObject = privateKey, kid = KID) {
  const iat = Math.floor(Date.now() / 1000);
  const enc = (v: object) => Buffer.from(JSON.stringify(v)).toString("base64url");
  const input = `${enc({ alg: "EdDSA", typ: "JWT", kid })}.${enc({ iat, exp: iat + 300, ...claims })}`;
  return `${input}.${sign(null, Buffer.from(input), key).toString("base64url")}`;
}

const files = new Map<string, Buffer>([
  ["uploads/a.png", Buffer.from("PNGDATA")],
  ["data/big.csv", Buffer.alloc(TEXT_PREVIEW_BYTES * 2, "a")],
]);
const stream = (b: Buffer) =>
  new ReadableStream<Uint8Array>({
    start(c) {
      for (let i = 0; i < b.length; i += 8192) c.enqueue(new Uint8Array(b.subarray(i, i + 8192)));
      c.close();
    },
  });

const fsStorage = {
  getStream: async (k: string) => (files.has(k) ? stream(files.get(k)!) : null),
  getSize: async (k: string) => files.get(k)?.length ?? null,
};
const s3Storage = {
  ...fsStorage,
  getUrl: async (k: string, o?: { expiresIn?: number }) =>
    `https://bucket.s3.example.com/${k}?X-Expires=${o?.expiresIn}`,
};

let configCalls = 0;
beforeEach(() => {
  configCalls = 0;
  global.fetch = jest.fn(async (url: string | URL | Request, init?: RequestInit) => {
    expect(String(url)).toBe("https://api.test/v1/preview/config");
    expect((init?.headers as Record<string, string>).Authorization).toBe("Bearer bm_key");
    configCalls++;
    const jwk = publicKey.export({ format: "jwk" });
    return new Response(
      JSON.stringify({ projectId: "proj-1", keys: [{ ...jwk, kid: KID, alg: "EdDSA" }] })
    );
  }) as typeof fetch;
});

const req = (t?: string, method = "GET") =>
  new Request(`https://app.test/bm/preview${t ? `?token=${encodeURIComponent(t)}` : ""}`, {
    method,
  });

describe("createPreviewHandler", () => {
  const h = () =>
    createPreviewHandler({ apiKey: "bm_key", storage: s3Storage, apiUrl: "https://api.test/" });

  it("answers the connection test with CORS", async () => {
    const res = await h().fetch(req(token({ pid: "proj-1", test: true })));
    expect(res.status).toBe(200);
    expect(res.headers.get("access-control-allow-origin")).toBe("*");
    expect(await res.json()).toEqual({ ok: true, projectId: "proj-1" });
  });

  it("redirects to a short-lived signed URL", async () => {
    const handler = h();
    const res = await handler.fetch(
      req(token({ pid: "proj-1", key: "uploads/a.png", mt: "image/png" }))
    );
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe(
      "https://bucket.s3.example.com/uploads/a.png?X-Expires=300"
    );
    expect(res.headers.get("cache-control")).toBe("no-store");
    // Config is cached.
    await handler.fetch(req(token({ pid: "proj-1", key: "uploads/a.png" })));
    expect(configCalls).toBe(1);
  });

  it("refuses other projects, bad signatures, expired and missing tokens", async () => {
    const handler = h();
    expect((await handler.fetch(req())).status).toBe(400);
    expect((await handler.fetch(req(token({ pid: "proj-2", key: "uploads/a.png" })))).status).toBe(
      403
    );
    expect(
      (await handler.fetch(req(token({ pid: "proj-1", key: "uploads/a.png" }, other.privateKey))))
        .status
    ).toBe(403);
    const expired = token({
      pid: "proj-1",
      key: "uploads/a.png",
      exp: Math.floor(Date.now() / 1000) - 120,
    });
    expect((await handler.fetch(req(expired))).status).toBe(403);
    const t = token({ pid: "proj-1", key: "uploads/a.png" }).split(".");
    const forged = Buffer.from(
      JSON.stringify({ pid: "proj-1", key: "secrets/.env", exp: 9e9 })
    ).toString("base64url");
    const res = await handler.fetch(req(`${t[0]}.${forged}.${t[2]}`));
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "Bad signature" });
  });

  it("streams sandboxed when the adapter has no signed URLs", async () => {
    const handler = createPreviewHandler({
      apiKey: "bm_key",
      storage: fsStorage,
      apiUrl: "https://api.test",
    });
    const res = await handler.fetch(
      req(token({ pid: "proj-1", key: "uploads/a.png", mt: "image/png" }))
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/png");
    expect(res.headers.get("content-security-policy")).toMatch(/^sandbox/);
    expect(await res.text()).toBe("PNGDATA");
    expect((await handler.fetch(req(token({ pid: "proj-1", key: "nope" })))).status).toBe(404);
  });

  it("returns the first 64 KB as plain text for CSV and JSON", async () => {
    const res = await h().fetch(
      req(token({ pid: "proj-1", key: "data/big.csv", mode: "text", mt: "text/csv" }))
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(res.headers.get("x-preview-truncated")).toBe("1");
    expect((await res.arrayBuffer()).byteLength).toBe(TEXT_PREVIEW_BYTES);
  });

  it("works as Express/Connect middleware", async () => {
    const handler = createPreviewHandler({
      apiKey: "bm_key",
      storage: fsStorage,
      apiUrl: "https://api.test",
    });
    const server = createServer((rq, rs) => void handler(rq, rs));
    await new Promise<void>((r) => server.listen(0, r));
    const port = (server.address() as { port: number }).port;
    try {
      // A real HTTP request (global fetch is mocked for the config call).
      const path = `/bm/preview?token=${token({ pid: "proj-1", key: "uploads/a.png", mt: "image/png" })}`;
      const { status, body } = await new Promise<{ status?: number; body: string }>(
        (resolve, reject) => {
          get({ port, path }, (res) => {
            let body = "";
            res.on("data", (c) => (body += c));
            res.on("end", () => resolve({ status: res.statusCode, body }));
          }).on("error", reject);
        }
      );
      expect(status).toBe(200);
      expect(body).toBe("PNGDATA");
    } finally {
      server.close();
    }
  });
});
