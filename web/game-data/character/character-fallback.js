import {boundary, digest, fail, ok, opfsDirectory, writeFile} from "../../shared/io.js";
import {corruptData, missingData} from "../../distribution/manifest/distribution-errors.js";
import {verifiedBytes} from "../../distribution/cache/distribution-files.js";
import {guardedWrite, generation} from "../../storage/offline-store.js";
import {DECODER, checkedBytes, decodeFile, decodeImageBitmap, readFile} from "../catalog/game-assets-files.js";
import {CHARACTER_FALLBACK, clientDataUrl, download, sameAssetSource} from "../catalog/asset-source.js";
import {openBuildFile} from "../../distribution/build/runtime/client-build-storage.js";

const imageName = "character.png";
const recordName = "character-fallback.json";

async function readSavedBytes(directory, name, redownload) {
  if (redownload) return null;
  try {
    return await readFile(directory, name);
  } catch (error) {
    if (error?.name === "NotFoundError") return null;
    throw error;
  }
}

export class CharacterFallback {
  #wasm;
  #source;
  #distributionManifest;
  #entry = null;
  #clientBuildId;

  constructor(wasm, source, distributionManifest, clientBuildId) {
    this.#wasm = wasm;
    this.#source = source;
    this.#distributionManifest = distributionManifest;
    this.#clientBuildId = clientBuildId;
  }

  async prepare(staticEntry, {redownload = false, signal, onInitial = () => {}} = {}) {
    if (this.#clientBuildId) return this.#prepareBuildFallback(staticEntry, signal);
    if (!this.#source) return {...fail("The fallback image release source is not configured"),
      code: "ASSET_DISTRIBUTION_UNCONFIGURED", path: CHARACTER_FALLBACK};
    const result = await boundary(async () => guardedWrite(await generation(), async () => {
      const requireCurrent = () => signal?.throwIfAborted();
      requireCurrent();
      const directory = await opfsDirectory(["assets", "fallback_assets"], true);
      const control = await opfsDirectory(["cache", "game_assets", String(this.#source.commit_sha)], true);
      const storedRecord = await readSavedBytes(control, recordName, redownload);
      let record = storedRecord === null ? null : JSON.parse(DECODER.decode(storedRecord));
      const acquiredManifest = !record;
      if (acquiredManifest) {
        if (!redownload) onInitial();
        const manifest = await this.#distributionManifest(signal);
        if (!manifest.ok) return {...manifest, path: CHARACTER_FALLBACK};
        record = {source: this.#source, manifest: new TextDecoder("utf-8", {fatal: true, ignoreBOM: true}).decode(manifest.value), sha256: await digest(manifest.value)};
      }
      if (typeof record.manifest !== "string")
        return corruptData("game_assets", CHARACTER_FALLBACK, "invalid_saved_manifest");
      const bytes = new TextEncoder().encode(record.manifest);
      if (!sameAssetSource(record.source, this.#source) || await digest(bytes) !== record.sha256)
        return corruptData("game_assets", CHARACTER_FALLBACK, "invalid_saved_manifest");
      const parsed = JSON.parse(this.#wasm.validate_game_assets_manifest(DECODER.decode(bytes)));
      if (!parsed.ok) return corruptData("game_assets", CHARACTER_FALLBACK, parsed.error);
      const entry = parsed.value.files.find(file => file.kind === "fallback_asset" && file.path === CHARACTER_FALLBACK);
      if (!entry) return corruptData("game_assets", CHARACTER_FALLBACK, "missing_manifest_entry");
      if (staticEntry && (staticEntry.size_bytes !== entry.size_bytes || staticEntry.sha256 !== entry.sha256))
        return corruptData("game_assets", CHARACTER_FALLBACK, "static_manifest_mismatch");
      const image = await readSavedBytes(directory, imageName, redownload);
      const received = image ? ok(image) : await download(clientDataUrl(CHARACTER_FALLBACK), entry.size_bytes, {signal});
      if (!received.ok) return {...received, path: CHARACTER_FALLBACK};
      const checked = await checkedBytes(entry, received.value);
      if (!checked.ok) return checked;
      const decoded = await decodeFile(this.#wasm, entry, checked.value, {});
      if (!decoded.ok) return decoded;
      requireCurrent();
      if (!image) {
        await writeFile(directory, imageName, checked.value, requireCurrent);
        const saved = await checkedBytes(entry, await readFile(directory, imageName));
        requireCurrent();
        if (!saved.ok) return saved;
      }
      if (acquiredManifest) await writeFile(control, recordName, JSON.stringify(record), requireCurrent);
      requireCurrent();
      this.#entry = entry;
      return ok(null);
    }));
    return result.ok ? result.value : {...result, exception:result.exception, path: CHARACTER_FALLBACK};
  }

  async #prepareBuildFallback(staticEntry, signal) {
    signal?.throwIfAborted();
    const manifest = await this.#distributionManifest(signal);
    signal?.throwIfAborted();
    if (!manifest.ok) return manifest;
    const parsed = JSON.parse(this.#wasm.validate_game_assets_manifest(DECODER.decode(manifest.value)));
    if (!parsed.ok) return corruptData("game_assets", CHARACTER_FALLBACK, parsed.error);
    const entry = parsed.value.files.find(file => file.kind === "fallback_asset" && file.path === CHARACTER_FALLBACK);
    if (!entry || (staticEntry && (staticEntry.size_bytes !== entry.size_bytes || staticEntry.sha256 !== entry.sha256)))
      return corruptData("game_assets", CHARACTER_FALLBACK, "static_manifest_mismatch");
    const image = await this.#readBuildImage(entry);
    signal?.throwIfAborted();
    if (!image.ok) return image;
    const decoded = await decodeFile(this.#wasm, entry, image.value, {});
    signal?.throwIfAborted();
    if (decoded.ok) this.#entry = entry;
    return decoded;
  }

  async #readBuildImage(entry) {
    const image = await boundary(() => openBuildFile(this.#clientBuildId, CHARACTER_FALLBACK.slice(2)));
    if (!image.ok) {
      if (image.exception?.name !== "NotFoundError")
        return Object.assign(image, {path:CHARACTER_FALLBACK, diagnostic:"fallback_read_failed"});
      return missingData("game_assets", CHARACTER_FALLBACK, "fallback_file_missing");
    }
    return verifiedBytes(image.value, entry, "game_assets");
  }

  async #readVerifiedImage(entry) {
    return this.#clientBuildId ? this.#readBuildImage(entry)
      : checkedBytes(entry, await readFile(await opfsDirectory(["assets", "fallback_assets"]), imageName));
  }

  async readImage({signal, registerAssetCheck} = {}) {
    const entry = this.#entry;
    if (!entry) return corruptData("game_assets", CHARACTER_FALLBACK, "fallback_not_ready");
    const result = await boundary(async () => {
      signal?.throwIfAborted();
      const checked = await this.#readVerifiedImage(entry);
      if (!checked.ok) return checked;
      signal?.throwIfAborted();
      const bitmap = await decodeImageBitmap(this.#wasm, "png", checked.value);
      if (!signal?.aborted && this.#entry === entry) {
        try {
          registerAssetCheck?.(async () => {
            signal?.throwIfAborted();
            if (this.#entry !== entry) return corruptData("game_assets", CHARACTER_FALLBACK, "fallback_changed");
            const verified = await this.#readVerifiedImage(entry);
            signal?.throwIfAborted();
            if (!verified.ok) return verified;
            return this.#entry === entry ? ok(null) : corruptData("game_assets", CHARACTER_FALLBACK, "fallback_changed");
          });
        } catch (error) {
          bitmap.close();
          throw error;
        }
        return ok(bitmap);
      }
      bitmap.close();
      signal?.throwIfAborted();
      return corruptData("game_assets", CHARACTER_FALLBACK, "fallback_changed");
    });
    return result.ok ? result.value : {...corruptData("game_assets", CHARACTER_FALLBACK, result.error),
      exception:result.exception};
  }
}
