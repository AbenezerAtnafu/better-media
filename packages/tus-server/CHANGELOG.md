# @better-media/tus-server

## 0.1.0

### Minor Changes

- aeb0375: New package: resumable uploads over the tus protocol. `createTusMiddleware(media, { datastore, storage, path, maxSize, key, authorize, metadata, onComplete })` returns a Node/Express handler (plus `handleWeb` for web `Request` runtimes) built on `@tus/server`. A `@tus/*` datastore writes chunks straight to the storage adapter's bucket or directory, and the finished upload runs through `media.upload.complete()`. The final response carries the record ID in the `Better-Media-Id` header.
