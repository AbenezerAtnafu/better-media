# @better-media/tus-server

Resumable uploads for [Better Media](https://better-media.dev) over the [tus](https://tus.io) protocol. Clients upload in chunks and continue after a dropped connection. When the last chunk arrives, the upload runs through `media.upload.complete()`: plugins, limits, events and the database record.

```bash
pnpm add @better-media/tus-server @tus/server @tus/s3-store
```

```ts
import { S3Store } from "@tus/s3-store";
import { createTusMiddleware } from "@better-media/tus-server";

const tus = createTusMiddleware(media, {
  path: "/files",
  storage, // your S3StorageAdapter: checks each finished upload is in place
  // Same bucket as your S3StorageAdapter, so finished uploads are already in place.
  datastore: new S3Store({ s3ClientConfig: { bucket: "my-media", region: "us-east-1" } }),
  maxSize: 5 * 1024 ** 3,
});

app.all("/files", tus);
app.all("/files/*", tus);
```

Use `@tus/gcs-store` with the GCS adapter, or `@tus/file-store` with the filesystem adapter. Requires Node.js 20.19 or later.

Docs: [Resumable Uploads](https://better-media.dev/docs/guides/resumable-uploads).
