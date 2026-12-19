import { ValidationErrorItem } from "./error-item.interface";

/** What `richMetadata` extracts. Every kind is on unless set to false. */
export interface RichMetadataOptions {
  /** EXIF from images (camera, lens, taken-at, orientation, GPS). Needs the `exifr` package. */
  exif?: boolean;
  /** Tags and format from audio (title, artist, album, duration, bitrate). Needs `music-metadata`. */
  audio?: boolean;
  /** Codec, resolution, framerate, duration from video. Needs the `ffprobe` binary (ffmpeg). */
  video?: boolean;
  /** Path to ffprobe. Default: `ffprobe` on PATH. */
  ffprobePath?: string;
  /** ffprobe timeout in ms. Default 30000. */
  timeoutMs?: number;
}

/**
 * Validation plugin configuration.
 * All rules are optional; omit to skip that validation.
 */
export interface ValidationPluginOptions {
  /**
   * Execution mode. Default: "background".
   * Sync: runs inline and can abort the pipeline on failure.
   * Background: enqueues work; pipeline continues; result stored in DB.
   */
  executionMode?: "sync" | "background";

  /**
   * When validation fails: "abort" (return ValidationResult, stop pipeline),
   * "continue" (record failure in DB, let pipeline continue), or "custom" (invoke onFailureCallback).
   * Applies to sync mode. Background mode always records to DB.
   */
  onFailure?: "abort" | "continue" | "custom";

  /** Called when onFailure is "custom". Receives errors; return to control pipeline (abort if ValidationResult). */
  onFailureCallback?: (
    fileKey: string,
    errors: ValidationErrorItem[]
  ) => void | Promise<{ valid: boolean; message?: string } | void>;

  /** Allowed file extensions (e.g. [".jpg", ".png"]). Omit to skip. */
  allowedExtensions?: string[];

  /** Allowed MIME types (e.g. ["image/jpeg", "image/png"]). Omit to skip. */
  allowedMimeTypes?: string[];

  /** Validate MIME via magic bytes (not extension). Requires file bytes. Default: true. */
  useMagicBytes?: boolean;

  /**
   * What to do when the file's content (magic bytes) and its extension disagree,
   * e.g. a PNG saved as `photo.jpeg`. Default: "correct".
   *
   * - "correct": accept it when both the real type and the extension's type are
   *   acceptable (in `allowedMimeTypes`, or, without one, plain images, audio or
   *   video; never SVG). The record gets the real MIME type and the validation
   *   result a warning. Anything else is still rejected as MIME spoofing, e.g.
   *   HTML named `.jpg`, or an image named `.html`.
   * - "reject": every mismatch is rejected as MIME spoofing.
   */
  mimeMismatch?: "correct" | "reject";

  /**
   * Extract critical metadata from file content and override context.file.
   * Trust library-extracted values over caller-provided metadata.
   * Default: true.
   */
  extractMetadata?: boolean;

  /**
   * Extract rich metadata from valid files and save it on the record under
   * `metadata.plugins.validation`: `exif` for images, `audio` for audio, `video` for video.
   * Audio/video duration and video dimensions also fill the record's `duration`, `width` and
   * `height` when empty. Off by default: each kind needs an optional dependency (see
   * `RichMetadataOptions`); a missing one is reported in `extractionErrors`, never thrown.
   */
  richMetadata?: boolean | RichMetadataOptions;

  /**
   * Checksum algorithms to compute when extractMetadata is true.
   * Default: ["sha256"].
   */
  extractChecksums?: ("sha256" | "md5")[];

  /** Min file size in bytes. Omit to skip. */
  minBytes?: number;

  /** Max file size in bytes. Omit to skip. */
  maxBytes?: number;

  /** Min width in pixels (images/video). Omit to skip. */
  minWidth?: number;

  /** Max width in pixels. Omit to skip. */
  maxWidth?: number;

  /** Min height in pixels. Omit to skip. */
  minHeight?: number;

  /** Max height in pixels. Omit to skip. */
  maxHeight?: number;

  /** Max duration in seconds (video/audio). Use customValidators for implementation. */
  maxDurationSeconds?: number;

  /**
   * Expected checksum for integrity. If provided, computed hash must match.
   * metadata should contain the expected value (e.g. metadata.sha256).
   */
  checksum?: {
    algorithm: "sha256" | "sha512" | "md5";
    /** Key in metadata where expected hash is stored, or a literal value. */
    metadataKey?: string;
  };

  /**
   * Behavior when file is not found in storage (e.g. presigned URL, upload not complete).
   * "fail": return validation error.
   * "retry": retry with backoff (uses retryOptions).
   * "skip": skip validation, return valid (risky).
   */
  fileNotFoundBehavior?: "fail" | "retry" | "skip";

  /** Used when fileNotFoundBehavior is "retry". */
  retryOptions?: {
    maxAttempts?: number;
    delayMs?: number;
    backoff?: "linear" | "exponential";
  };

  /**
   * Block upload if a file with the same checksum already exists in the database.
   * Default: false.
   */
  preventDuplicates?: boolean | { algorithm?: "sha256" | "md5"; metadataKey?: string };

  /**
   * Filename handling when sanitizing for storage (see `sanitizeFilename`).
   * @default "sanitize"
   */
  filenameSafety?: "sanitize" | "randomize";

  /** Max length for sanitized filenames (default 255). */
  maxFilenameLength?: number;

  /** Custom validators. Receives buffer and metadata; return errors to fail. */
  customValidators?: Array<
    (
      buffer: Buffer,
      metadata: Record<string, unknown>,
      fileKey: string
    ) => ValidationErrorItem[] | Promise<ValidationErrorItem[]>
  >;
}
