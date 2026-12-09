import crypto from "node:crypto";
import type { DatabaseAdapter } from "@better-media/core";
import type { ValidationPluginOptions } from "../interfaces/options.interface";
import type { ValidationErrorItem } from "../interfaces/error-item.interface";

/**
 * Fails when another media record has the same content. The upload's own record
 * (`recordId`) doesn't count, as it may already hold the checksum, and neither do
 * deleted files, so a file can be uploaded again after deleting it.
 */
export async function validateChecksumUniqueness(
  buffer: Buffer,
  recordId: string | undefined,
  database: DatabaseAdapter,
  opts: ValidationPluginOptions
): Promise<ValidationErrorItem[]> {
  const errors: ValidationErrorItem[] = [];
  const cfg = opts.preventDuplicates;
  if (!cfg) return errors;

  // Authoritative uniqueness check must use the same algorithm as the media table (sha256)
  const algo = "sha256";
  const hash = crypto.createHash(algo).update(buffer).digest("hex");

  // Filtered here rather than in the query: not every database adapter supports "!="
  // or null checks. A few rows are enough to find one live duplicate.
  const matches = await database.findMany({
    model: "media",
    where: [{ field: "checksumSha256", value: hash }],
    limit: 10,
  });
  const existing = matches.find((m) => m.id !== recordId && m.deletedAt == null);

  if (existing) {
    errors.push({
      rule: "duplicate-content",
      message: `File with same ${algo} checksum already exists: ${existing.id}`,
      details: { duplicateId: existing.id, checksum: hash, algorithm: algo },
    });
  }

  return errors;
}
