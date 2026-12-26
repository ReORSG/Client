import {opfsDirectory} from "../../shared/io.js";
import {rustCore} from "../../shared/rust-core.js";

export async function readSceneFile(parts, localAssetSource) {
  if (localAssetSource) {
    const assetParts = parts.slice(1);
    if (parts[0] !== "assets" || !rustCore().local_asset_path(assetParts.join("/")))
      throw new Error("Invalid local asset path");
    const path = "./__local_assets/" + assetParts.map(encodeURIComponent).join("/");
    const response = await fetch(path, {cache:"no-store"});
    if (!response.ok) {
      const error = new Error("サブモジュール素材を取得できません: " + parts.join("/") + " (HTTP " + response.status + ")");
      error.name = response.status === 404 ? "NotFoundError" : "AssetFetchError";
      throw error;
    }
    return response.blob();
  }
  const directory = await opfsDirectory(parts.slice(0, -1));
  return (await directory.getFileHandle(parts.at(-1))).getFile();
}

export async function readPhysicalSceneAsset(source, file, path) {
  let blob;
  try {
    blob = await source.readFile(["assets", ...path.split("/")]);
  } catch (error) {
    if (source.localAssetSource) throw error;
    if (error.name === "NotFoundError") {
      const assetPath = "./assets/" + path;
      throw Object.assign(new Error("端末に保存された素材が見つかりません: " + assetPath, {cause:error}),
        {supportCode:"ASSET_LOCAL_MISSING", assetPath});
    }
    throw new Error("素材を読み込めません: " + file + "（" + error.name + ": " + error.message + "）");
  }
  if (!blob.size) throw Object.assign(new Error("Empty asset: " + file), {reason:"empty_asset"});
  return blob;
}
