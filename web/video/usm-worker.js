import {playbackPolicy} from "./playback-policy.js";
import {demuxUsm} from "./usm-demux.js";
import {createUsmPacketReader} from "./usm-packet-reader.js";
import {verifyUsmVideo} from "./usm-video-verification.js";
import * as wasm from "../pkg/reorsg_client.js";
import {setRustCore} from "../shared/rust-core.js";

const DECODE_QUEUE_TARGET = 4;
const MAX_PENDING_FRAMES = 8;

const initialized = wasm.default().then(() => setRustCore(wasm));
let decoder=null,config=null,readPacket=null,packetCount=0,packet=0,pendingFrames=0,pumping=false,ended=false,generation=0;
function shutdown(){generation++;if(decoder&&decoder.state!=="closed")decoder.close();decoder=null;readPacket=null;packetCount=0;}
function failure(error){shutdown();self.postMessage({type:"error",error:error.message??"USM decode failed"});}
async function open(blob,keyHex) {
  shutdown();if(!globalThis.VideoDecoder)throw new Error("WebCodecs VideoDecoder unavailable");
  const source = await demuxUsm(blob);
  const key = keyHex ?? null;
  const read = createUsmPacketReader(source, key);
  const m = source.video.metadata;
  config={codec:m.mpeg_codec===9?"vp09.00.10.08":"",codedWidth:m.width,codedHeight:m.height};
  const {frames:initial, avc}=await read(0);
  if(m.mpeg_codec===5){if(!avc.codec||!avc.pps||!avc.key)throw new Error("H264 SPS/PPS/IDR required");config.codec=avc.codec;}
  const supported=await VideoDecoder.isConfigSupported(config);if(!supported.supported)throw new Error("USM video codec unavailable on this browser");config=supported.config;
  const maskedPacket = source.firstMaskedPacket;
  await verifyUsmVideo(config, initial, maskedPacket ?? 0, read, DECODE_QUEUE_TARGET);
  let audio=null;
  if(source.audio?.metadata&&source.audio.packets.length){const a=source.audio;audio={codec:a.metadata.audio_codec,sampleRate:a.metadata.sampling_rate,channels:a.metadata.num_channels,blob:new Blob(a.packets.map(p=>source.blob.slice(p.start,p.end)))};}
  readPacket = read;
  packetCount = source.video.packets.length;
  packet=0;pendingFrames=0;ended=false;
  return {width:m.width,height:m.height,audio,ignored:source.ignored,decrypted:key!==null&&maskedPacket!==null};
}
async function pump() {
  if(pumping||!decoder||!readPacket||ended)return;pumping=true;const epoch=generation;
  try {
    while(epoch===generation&&packet<packetCount&&pendingFrames<DECODE_QUEUE_TARGET&&decoder.decodeQueueSize<DECODE_QUEUE_TARGET) {
      const {frames}=await readPacket(packet++);if(epoch!==generation)return;
      for(const frame of frames)decoder.decode(new EncodedVideoChunk(frame));
    }
    if(epoch===generation&&packet===packetCount){ended=true;await decoder.flush();if(epoch===generation)self.postMessage({type:"end"});}
  }catch(error){if(epoch===generation)failure(error);}finally{pumping=false;}
}
function startDecoder() {
  decoder = new VideoDecoder({
    output: frame => {
      if (pendingFrames >= MAX_PENDING_FRAMES) {
        frame.close();
        failure(new Error("USM frame queue overflow"));
        return;
      }
      pendingFrames++;
      self.postMessage({type: "frame", frame}, [frame]);
    },
    error: failure,
  });
  decoder.configure(config);
  decoder.ondequeue = () => pump();
  pump();
}

self.onmessage=async event=>{
  const {id,type}=event.data;
  try {
    await initialized;
    if(type==="open") {
      const candidates=playbackPolicy("keys",event.data.keyHex,event.data.trustedKeys);
      let value=null;
      for(const candidate of candidates){try{value=await open(event.data.blob,candidate);break;}catch{shutdown();}}
      if(!value)throw new Error("USM codec or key verification failed");
      self.postMessage({id,ok:true,value});
    }
    else if(type==="start")startDecoder();
    else if(type==="consumed"){pendingFrames=Math.max(0,pendingFrames-1);pump();}
    else if(type==="close")shutdown();
  }catch(error){if(id)self.postMessage({id,ok:false,error:error.message});else failure(error);}
};
