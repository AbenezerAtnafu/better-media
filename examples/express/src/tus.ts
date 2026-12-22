import { S3Store } from "@tus/s3-store";
import { createTusMiddleware } from "@better-media/tus-server";
import { media, s3, storage } from "../media.config";

/**
 * Resumable uploads at /files. The S3Store writes chunks into the same bucket the S3 storage
 * adapter reads, so a finished upload is already in place when media.upload.complete() runs.
 */
export const tus = createTusMiddleware(media, {
  path: "/files",
  // Checks each finished upload is visible to the storage adapter before complete() runs.
  storage,
  datastore: new S3Store({
    // S3 multipart part size: 5 MiB minimum. Each PATCH body is buffered up to this size.
    partSize: 8 * 1024 * 1024,
    s3ClientConfig: {
      bucket: s3.bucket,
      region: s3.region,
      endpoint: s3.endpoint,
      forcePathStyle: s3.forcePathStyle,
      credentials: { accessKeyId: s3.accessKeyId, secretAccessKey: s3.secretAccessKey },
    },
  }),
  maxSize: 2 * 1024 * 1024 * 1024, // 2 GiB
  // In a real app, check the session here and set ownerId from it.
  // authorize: ({ nodeRequest }) => { if (!nodeRequest?.headers.authorization) throw tusError(401, "Sign in"); },
  // metadata: ({ nodeRequest }) => ({ ownerId: getUserId(nodeRequest) }),
  onComplete: (result) => console.log(`[tus] stored ${result.key} as media ${result.id}`),
});
