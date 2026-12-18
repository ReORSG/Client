import {base64} from "./plist.js";
import {rustCore} from "../../shared/rust-core.js";

export async function embeddedImage(value) {
  const raw=typeof value==="string"?base64(value):value instanceof Uint8Array?value:Uint8Array.from(value??[]);
  let bytes;
  try { bytes=rustCore().inflate_embedded_texture(raw)??raw; }
  catch (error) { throw new Error(String(error)); }
  return createImageBitmap(new Blob([bytes]),{premultiplyAlpha:"none",imageOrientation:"none"});
}

export async function restoreSprite(image,g) {
  const result=JSON.parse(rustCore().animation("restoreAtlasFrame",JSON.stringify([g,image.width,image.height])));
  if(!result.ok)throw new Error(result.error);
  const {size:[width,height],source:[x,y,sw,sh],transform}=result.value;
  const canvas=new OffscreenCanvas(width,height),context=canvas.getContext("2d");
  if(!context)throw new Error("Atlas canvas unavailable");
  context.setTransform(...transform);
  context.drawImage(image,x,y,sw,sh,0,0,sw,sh);
  return createImageBitmap(canvas,{premultiplyAlpha:"none"});
}
