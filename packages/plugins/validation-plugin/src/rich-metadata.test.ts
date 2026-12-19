import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { memoryStorage } from "@better-media/adapter-storage-memory";
import { memoryDatabase } from "@better-media/adapter-db-memory";
import { createBetterMedia } from "@better-media/framework";
import { validationPlugin } from "./index";
import { exifDate, extractors, extractRichMetadata, parseProbe } from "./rich-metadata";

const fixture = (name: string) => fs.readFileSync(path.join(__dirname, "__fixtures__", name));

const hasFfprobe = (() => {
  try {
    execFileSync("ffprobe", ["-version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

const original = { ...extractors };
afterEach(() => Object.assign(extractors, original));

/** music-metadata is ESM-only, which this Jest setup can't load: stand in for parseBuffer. */
function fakeMusicMetadata(common: Record<string, unknown>, format: Record<string, unknown>) {
  extractors.importMusicMetadata = (async () => ({
    parseBuffer: async () => ({ common, format }),
  })) as unknown as typeof extractors.importMusicMetadata;
}

describe("rich metadata: images (EXIF)", () => {
  it("extracts camera, exposure, date and GPS from a JPEG", async () => {
    const result = await extractRichMetadata(fixture("photo.jpg"), "image/jpeg", undefined, {});
    expect(result).toEqual({
      exif: {
        make: "Canon",
        model: "EOS R5",
        lens: "RF50mm F1.8 STM",
        software: "fixture",
        takenAt: "2024-05-01T10:20:30",
        orientation: 1,
        exposureTime: 0.004,
        fNumber: 2.8,
        iso: 200,
        focalLength: 50,
        gps: { latitude: 9.03, longitude: 38.75, altitude: 2355 },
      },
    });
  });

  it("returns nothing for an image without EXIF", async () => {
    const png = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
      "base64"
    );
    expect(await extractRichMetadata(png, "image/png", undefined, {})).toEqual({});
  });

  it("reports a missing exifr instead of throwing", async () => {
    extractors.importExifr = async () => {
      throw Object.assign(new Error("Cannot find module 'exifr'"), { code: "MODULE_NOT_FOUND" });
    };
    expect(await extractRichMetadata(fixture("photo.jpg"), "image/jpeg", undefined, {})).toEqual({
      extractionErrors: { exif: "exifr is not installed (npm i exifr)" },
    });
  });

  it("keeps EXIF dates in camera time, with the offset when EXIF has one", () => {
    expect(exifDate("2024:05:01 10:20:30")).toBe("2024-05-01T10:20:30");
    expect(exifDate("2024:05:01 10:20:30", "+03:00")).toBe("2024-05-01T10:20:30+03:00");
    expect(exifDate("0000:00:00 00:00:00")).toBeUndefined();
    expect(exifDate("garbage")).toBeUndefined();
  });
});

describe("rich metadata: audio", () => {
  it("maps music-metadata 12+ tags and format", async () => {
    fakeMusicMetadata(
      {
        title: "Test Tone",
        artist: "Better Media",
        album: "Fixtures",
        albumArtist: "Various",
        genres: ["Electronic"],
        year: 2024,
        trackNumber: 3,
      },
      {
        duration: 1.0710204,
        bitrate: 32000,
        sampleRate: 22050,
        numberOfChannels: 1,
        codec: "MPEG 2 Layer 3",
        lossless: false,
      }
    );
    expect(await extractRichMetadata(fixture("tone.mp3"), "audio/mpeg", undefined, {})).toEqual({
      audio: {
        title: "Test Tone",
        artist: "Better Media",
        album: "Fixtures",
        albumArtist: "Various",
        genre: ["Electronic"],
        year: 2024,
        track: 3,
        duration: 1.071,
        bitrate: 32000,
        sampleRate: 22050,
        channels: 1,
        codec: "MPEG 2 Layer 3",
        lossless: false,
      },
    });
  });

  it("maps music-metadata 10-11 tag names", async () => {
    fakeMusicMetadata(
      { title: "Old", albumartist: "AA", genre: ["Jazz"], track: { no: 7, of: 10 } },
      { duration: 2 }
    );
    const { audio } = await extractRichMetadata(Buffer.from("x"), "audio/mpeg", undefined, {});
    expect(audio).toEqual({
      title: "Old",
      albumArtist: "AA",
      genre: ["Jazz"],
      track: 7,
      duration: 2,
    });
  });

  it("reports a missing music-metadata", async () => {
    extractors.importMusicMetadata = async () => {
      throw Object.assign(new Error("Cannot find package 'music-metadata'"), {
        code: "ERR_MODULE_NOT_FOUND",
      });
    };
    expect(await extractRichMetadata(Buffer.from("x"), "audio/mpeg", undefined, {})).toEqual({
      extractionErrors: { audio: "music-metadata is not installed (npm i music-metadata)" },
    });
  });
});

describe("rich metadata: video", () => {
  it("parses ffprobe output, including rotation", () => {
    const probe = JSON.stringify({
      streams: [
        {
          codec_type: "video",
          codec_name: "hevc",
          width: 1920,
          height: 1080,
          avg_frame_rate: "30000/1001",
          side_data_list: [{ rotation: -90 }],
        },
        { codec_type: "audio", codec_name: "aac" },
      ],
      format: { duration: "12.345678", bit_rate: "8000000", format_name: "mov,mp4" },
    });
    expect(parseProbe(probe)).toEqual({
      duration: 12.346,
      width: 1920,
      height: 1080,
      videoCodec: "hevc",
      audioCodec: "aac",
      framerate: 29.97,
      bitrate: 8000000,
      rotation: 90,
      container: "mov,mp4",
    });
  });

  it("reports a missing ffprobe", async () => {
    const result = await extractRichMetadata(fixture("clip.mp4"), "video/mp4", undefined, {
      ffprobePath: "/nonexistent/ffprobe",
    });
    expect(result.extractionErrors?.video).toMatch(/ffprobe was not found/);
  });

  (hasFfprobe ? it : it.skip)("probes a real MP4 with ffprobe", async () => {
    const { video } = await extractRichMetadata(fixture("clip.mp4"), "video/mp4", undefined, {});
    expect(video).toMatchObject({
      duration: 1,
      width: 64,
      height: 48,
      videoCodec: "h264",
      audioCodec: "aac",
      framerate: 25,
    });
  });

  it("skips kinds turned off", async () => {
    const result = await extractRichMetadata(fixture("photo.jpg"), "image/jpeg", undefined, {
      exif: false,
    });
    expect(result).toEqual({});
  });
});

describe("validationPlugin richMetadata", () => {
  it("saves EXIF on the record under metadata.plugins.validation", async () => {
    const media = createBetterMedia({
      storage: memoryStorage(),
      database: memoryDatabase(),
      plugins: [validationPlugin({ executionMode: "sync", richMetadata: true })],
    });
    const { id } = await media.upload.fromBuffer(fixture("photo.jpg"), {
      key: "photo.jpg",
      metadata: { filename: "photo.jpg", mimeType: "image/jpeg" },
    });
    const record = await media.files.get(id);
    const plugins = (record?.metadata as { plugins: Record<string, { exif: unknown }> }).plugins;
    expect(plugins.validation!.exif).toMatchObject({ make: "Canon", gps: { latitude: 9.03 } });
  });

  it("fills the record's duration from audio tags (whole seconds)", async () => {
    fakeMusicMetadata({ title: "T" }, { duration: 61.6 });
    const media = createBetterMedia({
      storage: memoryStorage(),
      database: memoryDatabase(),
      plugins: [
        // The Jest file-type stand-in only knows JPEG and PNG.
        validationPlugin({
          executionMode: "sync",
          useMagicBytes: false,
          richMetadata: { audio: true },
        }),
      ],
    });
    const { id } = await media.upload.fromBuffer(fixture("tone.mp3"), {
      key: "tone.mp3",
      metadata: { filename: "tone.mp3", mimeType: "audio/mpeg" },
    });
    const record = await media.files.get(id);
    expect(record?.duration).toBe(62);
    expect(record?.metadata).toMatchObject({
      plugins: { validation: { audio: { title: "T", duration: 61.6 } } },
    });
  });

  it("extracts nothing by default", async () => {
    const media = createBetterMedia({
      storage: memoryStorage(),
      database: memoryDatabase(),
      plugins: [validationPlugin({ executionMode: "sync" })],
    });
    const { id } = await media.upload.fromBuffer(fixture("photo.jpg"), {
      key: "photo.jpg",
      metadata: { filename: "photo.jpg", mimeType: "image/jpeg" },
    });
    expect((await media.files.get(id))?.metadata ?? {}).not.toHaveProperty("plugins");
  });
});
