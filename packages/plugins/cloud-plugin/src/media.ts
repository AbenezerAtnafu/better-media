import type { PipelineContext } from "@better-media/core";

/** A derived file the plugins stored next to the original. */
export interface DerivedFile {
  key: string;
  format?: string;
  label?: string;
  width?: number;
  height?: number;
  bitrate?: number;
  sizeBytes?: number;
}

/**
 * What processing learned about a file, as the dashboard shows it. Must stay
 * within what the API accepts (better-media-api src/lib/media.ts): one bad
 * field would get the whole batch refused, so everything is checked here.
 */
export interface MediaFacts {
  width?: number;
  height?: number;
  durationSec?: number;
  videoCodec?: string;
  audioCodec?: string;
  bitrate?: number;
  frameRate?: number;
  sampleRate?: number;
  channels?: number;
  pages?: number;
  hasAlpha?: boolean;
  animated?: boolean;
  thumbnails?: DerivedFile[];
  variants?: DerivedFile[];
}

const MAX_THUMBNAILS = 20;
const MAX_VARIANTS = 50;

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => !!v && typeof v === "object" && !Array.isArray(v);

const int = (v: unknown, max = 1_000_000): number | undefined =>
  typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= max ? Math.round(v) : undefined;
const num = (v: unknown, max: number): number | undefined =>
  typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= max
    ? Math.round(v * 1000) / 1000
    : undefined;
const str = (v: unknown, max = 64): string | undefined =>
  typeof v === "string" && v.length > 0 ? v.slice(0, max) : undefined;
/** "192k" → 192000; numbers pass through. */
const bits = (v: unknown): number | undefined => {
  if (typeof v === "string") {
    const m = /^(\d+(?:\.\d+)?)\s*([kKmM]?)/.exec(v);
    if (!m) return undefined;
    const mult = m[2]?.toLowerCase() === "m" ? 1e6 : m[2]?.toLowerCase() === "k" ? 1e3 : 1;
    return int(Number(m[1]) * mult, Number.MAX_SAFE_INTEGER);
  }
  return int(v, Number.MAX_SAFE_INTEGER);
};

function derived(v: unknown): DerivedFile | null {
  if (!isObj(v)) return null;
  const key =
    typeof v.key === "string" && v.key.length > 0 && v.key.length <= 1024 ? v.key : undefined;
  if (!key) return null;
  const out: DerivedFile = { key };
  const format = str(v.format);
  const label = str(v.label ?? v.name ?? v.preset);
  const width = int(v.width);
  const height = int(v.height);
  const bitrate = bits(v.bitrate);
  const sizeBytes = int(v.size ?? v.sizeBytes, Number.MAX_SAFE_INTEGER);
  if (format) out.format = format;
  if (label) out.label = label;
  if (width !== undefined) out.width = width;
  if (height !== undefined) out.height = height;
  if (bitrate !== undefined) out.bitrate = bitrate;
  if (sizeBytes !== undefined) out.sizeBytes = sizeBytes;
  return out;
}

/** Arrays, or records of arrays keyed by source ({ default: [...], streaming: [...] }). */
function derivedList(v: unknown): DerivedFile[] {
  const items = Array.isArray(v)
    ? v
    : isObj(v)
      ? Object.values(v).flatMap((x) => (Array.isArray(x) ? x : []))
      : [];
  return items.map(derived).filter((d): d is DerivedFile => d !== null);
}

function addUnique(list: DerivedFile[], items: DerivedFile[], max: number) {
  for (const d of items) {
    if (list.length >= max) return;
    if (!list.some((x) => x.key === d.key)) list.push(d);
  }
}

/**
 * Collects facts from where the plugins put them: trusted metadata
 * (validation), each plugin's metadata namespace (video-processing's probe)
 * and processing results (thumbnails, transcodes, streaming variants).
 * Returns undefined when there's nothing to report.
 */
export function mediaFacts(ctx: PipelineContext): MediaFacts | undefined {
  const facts: MediaFacts = {};
  const thumbnails: DerivedFile[] = [];
  const variants: DerivedFile[] = [];

  const scalars = (src: Obj) => {
    const dims = isObj(src.dimensions) ? src.dimensions : src;
    facts.width ??= int(dims.width);
    facts.height ??= int(dims.height);
    facts.durationSec ??= num(dims.duration ?? src.duration ?? src.durationSec, 1e7);
    facts.videoCodec ??= str(src.videoCodec);
    facts.audioCodec ??= str(src.audioCodec);
    facts.bitrate ??= bits(src.bitrate);
    facts.frameRate ??= num(src.framerate ?? src.frameRate ?? src.fps, 1000);
    facts.sampleRate ??= int(src.sampleRate, 10_000_000);
    facts.channels ??= int(src.channels, 64);
    facts.pages ??= int(src.pages ?? src.pageCount);
    if (typeof src.hasAlpha === "boolean") facts.hasAlpha ??= src.hasAlpha;
    if (typeof src.animated === "boolean") facts.animated ??= src.animated;
  };

  const trusted = ctx.trusted?.media;
  if (trusted) scalars(trusted as Obj);

  for (const ns of Object.values(ctx.metadata ?? {})) {
    if (isObj(ns)) scalars(ns);
  }

  const processing = (ctx.processing ?? {}) as Obj;
  // Core's own top-level fields, then each plugin's namespace.
  for (const src of [processing, ...Object.values(processing)]) {
    if (!isObj(src)) continue;
    if (isObj(src.dimensions)) scalars({ dimensions: src.dimensions });
    addUnique(thumbnails, derivedList(src.thumbnails), MAX_THUMBNAILS);
    addUnique(variants, derivedList(src.variants), MAX_VARIANTS);
    addUnique(variants, derivedList(src.transcode), MAX_VARIANTS);
    // { "video-streaming": { duration } } nested under the plugin's namespace.
    for (const inner of Object.values(src)) {
      if (isObj(inner) && !Array.isArray(inner) && typeof inner.duration === "number") {
        facts.durationSec ??= num(inner.duration, 1e7);
      }
    }
  }

  if (thumbnails.length) facts.thumbnails = thumbnails;
  if (variants.length) facts.variants = variants;

  const out = Object.fromEntries(
    Object.entries(facts).filter(([, v]) => v !== undefined)
  ) as MediaFacts;
  return Object.keys(out).length ? out : undefined;
}
