import {parsePlist} from "../../graphics/atlas/plist.js";
import {rustCore} from "../../shared/rust-core.js";
import {demuxUsm} from "../../video/usm-demux.js";

export async function validateImportFormat(file, extension, paths = [file.name]) {
  if (!file.size)
    throw Object.assign(new Error("空の素材は保存できません。"), {supportCode: "ASSET_IMPORT_EMPTY_FILE"});
  try {
    await checkFormat(file, extension.toLowerCase(), paths);
  } catch (error) {
    throw Object.assign(new Error(String(error?.message ?? error), {cause: error}),
      {supportCode: error?.supportCode ?? "ASSET_IMPORT_FORMAT_CHECK_FAILED"});
  }
}

async function checkFormat(file, extension, paths) {
  if (extension === "usm") {
    await demuxUsm(file);
    return;
  }
  if (extension === "png" || extension === "jpg") {
    const signature = new Uint8Array(await file.slice(0, 16).arrayBuffer());
    const mime = rustCore().image_mime(extension, signature);
    const image = await createImageBitmap(file.slice(0, file.size, mime));
    image.close();
    return;
  }

  const bytes = new Uint8Array(await file.arrayBuffer());
  switch (extension) {
    case "json": {
      const text = new TextDecoder("utf-8", {fatal:true}).decode(bytes);
      for (const path of paths) {
        const result = JSON.parse(rustCore().asset_policy("validateImportedCollection",
          JSON.stringify([path.split("/").at(-1), text])));
        if (!result.ok) throw new Error(result.error);
      }
      return;
    }
    case "hca":
      rustCore().validate_hca_import(bytes);
      return;
    case "plist":
      parsePlist(bytes);
      return;
    case "exportjson": {
      const result = JSON.parse(rustCore().parse_export_json(bytes));
      if (!result.ok) throw new Error(result.error);
      return;
    }
    default:
      throw Object.assign(new Error("未対応の素材形式です: " + extension),
        {supportCode: "ASSET_IMPORT_FORMAT_UNSUPPORTED"});
  }
}
