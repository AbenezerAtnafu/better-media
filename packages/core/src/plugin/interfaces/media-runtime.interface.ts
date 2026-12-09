import { z } from "zod";
import type { PipelineContext, PluginApi } from "./context.interface";
import type { HookName } from "./hook-name.interface";

/**
 * Result from validation-phase handlers; can abort pipeline.
 * Persisted to 'validation_results' table.
 */
export const ValidationResultSchema = z
  .object({
    valid: z.boolean(),
    pluginId: z.string().optional(),
    message: z.string().optional(),
    errors: z.array(z.string()).optional(),
  })
  .strict();

export type ValidationResult = z.infer<typeof ValidationResultSchema>;

/**
 * Result from virus-scan handlers.
 * Persisted to 'virus_scan_results' table.
 */
export const VirusScanResultSchema = z
  .object({
    status: z.enum(["clean", "infected", "error"]),
    threats: z.array(z.string()).optional(),
    scanner: z.string().optional(),
    scannedAt: z.string().datetime().optional(),
  })
  .strict();

export type VirusScanResult = z.infer<typeof VirusScanResultSchema>;

/** Hook interface for plugin registration (Tapable-style) */
export interface MediaRuntimeHook {
  tap(
    name: string,
    fn: (ctx: PipelineContext, api: PluginApi) => Promise<void | ValidationResult>,
    options?: { mode?: "sync" | "background" }
  ): void;
}

/**
 * Read-only access to the app's media records, for plugins that send them
 * elsewhere (the cloud reporter's "Sync existing files"). Pages by id, oldest
 * id first; soft-deleted records are left out.
 */
export interface MediaRecordReader {
  /** Up to `limit` records with an id greater than `after`. */
  page(options: { after?: string; limit: number }): Promise<Record<string, unknown>[]>;
  /** How many records there are. */
  count(): Promise<number>;
}

/** Runtime host passed to plugins via apply(); exposes lifecycle hooks */
export interface MediaRuntime {
  readonly hooks: {
    [K in HookName]: MediaRuntimeHook;
  };
  /** The app's media records, read-only (better-media 0.11+, when a database is configured). */
  readonly records?: MediaRecordReader;
}
