export async function verifyUsmVideo(probeConfig, initial, lastProbe, read, decodeQueueTarget) {
  let proof = 0;
  let failed = null;
  const probe = new VideoDecoder({
    output: frame => { proof++; frame.close(); },
    error: error => { failed = error; },
  });
  try {
    probe.configure(probeConfig);
    for (let index = 0; index <= lastProbe; index++) {
      const frames = index === 0 ? initial : (await read(index)).frames;
      for (const frame of frames) {
        while (probe.decodeQueueSize >= decodeQueueTarget && !failed)
          await new Promise(resolve => probe.addEventListener("dequeue", resolve, {once: true}));
        if (failed) throw new Error("USM video packet/key verification failed");
        probe.decode(new EncodedVideoChunk(frame));
      }
    }
    await probe.flush();
    if (failed || !proof) throw new Error("USM video packet/key verification failed");
  } finally {
    if (probe.state !== "closed") probe.close();
  }
}
