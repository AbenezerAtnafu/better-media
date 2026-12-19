export interface BetterMediaSettings {
  /** Log level for the framework */
  logLevel?: "debug" | "info" | "warn" | "error";
  /**
   * Keep files a sync plugin rejects (validation, virus scan). By default a rejected upload's
   * stored object, media record and result rows are deleted before `ValidationError` is thrown,
   * so rejected (possibly infected) files don't stay in storage. Set true to keep them, e.g. to
   * review rejections or open them from the Better Media dashboard. Default false.
   */
  keepRejectedUploads?: boolean;
}
