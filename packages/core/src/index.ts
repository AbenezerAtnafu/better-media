// Core types and utilities
export type MediaStatus = "PENDING_VERIFICATION" | "VALID" | "INVALID" | "PROCESSING" | "COMPLETED";

export function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export { HOOK_NAMES, HOOK_MODE_CONSTRAINTS, resolveHookMode } from "./plugin/index";
export type {
  PipelinePlugin,
  PipelineContext,
  FileInfo,
  FileContent,
  StorageLocation,
  ProcessingResults,
  ThumbnailResult,
  VariantResult,
  MediaDimensions,
  PluginExecutionMode,
  PluginHooks,
  HookName,
  HookHandler,
  HookHandlerOptions,
  HookModeConstraint,
  MediaPlugin,
  HookContext,
  MediaRuntime,
  MediaRecordReader,
  MediaRuntimeHook,
  ValidationResult,
  TrustedMetadata,
  PluginManifest,
  PluginApi,
} from "./plugin/index";
export {
  ValidationResultSchema,
  VirusScanResultSchema,
  TrustedMetadataSchema,
  markFileContentVerified,
} from "./plugin/index";
export type { VerifiedSourceId, PipelineContextWithVerified } from "./plugin/index";
export type {
  StorageAdapter,
  StoragePutOptions,
  GetUrlOptions,
  PresignedUploadMethod,
  PresignedUploadOptions,
  PresignedUploadResult,
  StorageObject,
  ListResult,
  ListOptions,
} from "./storage/index";
export type {
  DatabaseAdapter,
  DatabaseTransactionAdapter,
  WhereClause,
  CreateOptions,
  CreateManyOptions,
  FindOptions,
  UpdateOptions,
  DeleteOptions,
  CountOptions,
} from "./database/index";
export type { JobAdapter } from "./job/index";
export * from "./database/index";
export type { DatabaseHookContext } from "./database/index";
export { getAdapter, type GetAdapterOptions } from "./adapter/get-adapter";
export { EXTENSION_TO_MIME_MAP } from "./constants/mime-types";
