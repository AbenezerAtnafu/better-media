/**
 * Runtime smoke test for generated routes, copied into each runtime case by check-templates.mjs
 * and run with tsx. FRAMEWORK is replaced per case. Uses the in-memory database and storage.
 */
import assert from "node:assert/strict";
import type { Server } from "node:http";

const FRAMEWORK = "__FRAMEWORK__" as "express" | "hono" | "nextjs";
const LIB = "./src/lib/better-media";

// A valid 1×1 PNG.
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64"
);

type Call = (method: string, path: string, body?: FormData) => Promise<Response>;

async function client(): Promise<{ call: Call; close: () => void }> {
  const base = "http://localhost";
  if (FRAMEWORK === "express") {
    const { default: express } = await import("express");
    const { mediaRouter } = await import("./src/routes/media");
    const app = express();
    app.use("/api/media", mediaRouter);
    const server: Server = await new Promise((resolve) => {
      const s = app.listen(0, () => resolve(s));
    });
    const port = (server.address() as { port: number }).port;
    return {
      call: (method, path, body) => fetch(`http://127.0.0.1:${port}${path}`, { method, body }),
      close: () => server.close(),
    };
  }
  if (FRAMEWORK === "hono") {
    const { Hono } = await import("hono");
    const { mediaRoutes } = await import("./src/routes/media");
    const app = new Hono().route("/api/media", mediaRoutes);
    return {
      call: async (method, path, body) => app.request(path, { method, body }),
      close: () => {},
    };
  }
  const upload = await import("./src/app/api/media/route");
  const item = await import("./src/app/api/media/[id]/route");
  const file = await import("./src/app/api/media/[id]/file/route");
  return {
    call: async (method, path, body) => {
      const req = new Request(base + path, { method, body });
      const [, , , id, sub] = path.split("/");
      const ctx = { params: Promise.resolve({ id: id! }) };
      if (!id) return upload.POST(req);
      if (sub === "file") return file.GET(req, ctx);
      return method === "DELETE" ? item.DELETE(req, ctx) : item.GET(req, ctx);
    },
    close: () => {},
  };
}

function form(bytes: Buffer, name: string, type: string): FormData {
  const f = new FormData();
  f.append("file", new Blob([new Uint8Array(bytes)], { type }), name);
  return f;
}

async function main() {
  const { database } = await import(`${LIB}/database`);
  const { call, close } = await client();
  const count = () => database.count({ model: "media" });
  try {
    let res = await call("POST", "/api/media", form(PNG, "my photo.png", "image/png"));
    assert.equal(res.status, 201, await res.clone().text());
    const a = (await res.json()) as { id: string; key: string };
    assert.match(a.key, /^originals\/[0-9a-f-]{36}\/my_photo\.png$/);

    res = await call("POST", "/api/media", form(PNG, "my photo.png", "image/png"));
    const b = (await res.json()) as { key: string };
    assert.notEqual(a.key, b.key, "same file name must not overwrite");

    res = await call("GET", `/api/media/${a.id}`);
    assert.equal(res.status, 200);
    assert.equal(((await res.json()) as { id: string }).id, a.id);

    res = await call("GET", `/api/media/${a.id}/file`);
    assert.equal(res.status, 200);
    assert.deepEqual(Buffer.from(await res.arrayBuffer()), PNG);

    const before = await count();
    res = await call(
      "POST",
      "/api/media",
      form(Buffer.from("not an image"), "fake.png", "image/png")
    );
    assert.equal(res.status, 422, await res.clone().text());
    assert.equal(await count(), before, "a rejected upload must not leave a record");

    res = await call("POST", "/api/media", new FormData());
    assert.equal(res.status, 400);

    res = await call("DELETE", `/api/media/${a.id}`);
    assert.equal(res.status, 204);
    assert.equal((await call("GET", `/api/media/${a.id}`)).status, 404);
    assert.equal((await call("GET", `/api/media/${a.id}/file`)).status, 404);
  } finally {
    close();
  }
  console.log("ok");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
