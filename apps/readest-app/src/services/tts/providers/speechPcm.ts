interface PcmAudio {
  samples: Uint8Array;
  channels: number;
  sampleRate: number;
}

const fourCC = (view: DataView, offset: number) => view.getUint32(offset);
const RIFF = 0x52494646;
const WAVE = 0x57415645;
const FMT = 0x666d7420;
const DATA = 0x64617461;

const readPcmWav = (audio: ArrayBuffer): PcmAudio | null => {
  if (audio.byteLength < 12) return null;
  const view = new DataView(audio);
  if (fourCC(view, 0) !== RIFF || fourCC(view, 8) !== WAVE) return null;
  let format: Omit<PcmAudio, 'samples'> | undefined;
  let samples: Uint8Array | undefined;
  const length = view.getUint32(4, true) + 8;
  if (length > audio.byteLength) return null;
  for (let offset = 12; offset + 8 <= length; ) {
    const kind = fourCC(view, offset);
    const size = view.getUint32(offset + 4, true);
    const start = offset + 8;
    if (start + size > length) return null;
    if (kind === FMT && size >= 16) {
      if (view.getUint16(start, true) !== 1 || view.getUint16(start + 14, true) !== 16) {
        return null;
      }
      format = {
        channels: view.getUint16(start + 2, true),
        sampleRate: view.getUint32(start + 4, true),
      };
    }
    if (kind === DATA) samples = new Uint8Array(audio, start, size);
    offset = start + size + (size % 2);
  }
  if (
    !format?.sampleRate ||
    !format.channels ||
    !samples?.length ||
    samples.length % (format.channels * 2) !== 0
  )
    return null;
  return { ...format, samples };
};

const writePcmWav = (format: Omit<PcmAudio, 'samples'>, blocks: Uint8Array[]): ArrayBuffer => {
  const size = blocks.reduce((sum, block) => sum + block.length, 0);
  const buffer = new ArrayBuffer(44 + size);
  const view = new DataView(buffer);
  const frameSize = format.channels * 2;
  view.setUint32(0, RIFF);
  view.setUint32(4, 36 + size, true);
  view.setUint32(8, WAVE);
  view.setUint32(12, FMT);
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, format.channels, true);
  view.setUint32(24, format.sampleRate, true);
  view.setUint32(28, format.sampleRate * frameSize, true);
  view.setUint16(32, frameSize, true);
  view.setUint16(34, 16, true);
  view.setUint32(36, DATA);
  view.setUint32(40, size, true);
  const bytes = new Uint8Array(buffer);
  let offset = 44;
  for (const block of blocks) {
    bytes.set(block, offset);
    offset += block.length;
  }
  return buffer;
};

export const splitPcmWav = (
  audio: ArrayBuffer,
  cutsMs: number[],
  subtitleEndMs: number,
): { audio: ArrayBuffer; durationMs: number }[] | null => {
  const pcm = readPcmWav(audio);
  if (!pcm) return null;
  const frameSize = pcm.channels * 2;
  const end = pcm.samples.length / frameSize;
  // Allow for one frame of timestamp rounding at the end of the file.
  if (subtitleEndMs > ((end + 1) * 1000) / pcm.sampleRate) return null;
  const cuts = [0, ...cutsMs.map((ms) => Math.round((ms * pcm.sampleRate) / 1000)), end];
  const clips: { audio: ArrayBuffer; durationMs: number }[] = [];
  for (let index = 1; index < cuts.length; index++) {
    const from = cuts[index - 1]!;
    const to = cuts[index]!;
    if (!(to > from && to <= end)) return null;
    clips.push({
      audio: writePcmWav(pcm, [pcm.samples.subarray(from * frameSize, to * frameSize)]),
      durationMs: ((to - from) * 1000) / pcm.sampleRate,
    });
  }
  return clips;
};

export const joinSpeechAudio = async (
  chunks: ArrayBuffer[],
  signal: AbortSignal,
): Promise<ArrayBuffer> => {
  if (chunks.length === 1) return chunks[0]!;
  signal.throwIfAborted();
  const parsed = chunks.map(readPcmWav);
  const format = parsed[0];
  if (
    format &&
    parsed.every(
      (clip) => clip?.channels === format.channels && clip.sampleRate === format.sampleRate,
    )
  ) {
    return writePcmWav(
      format,
      parsed.map((clip) => clip!.samples),
    );
  }

  // A compressed provider can still honor a character limit. Decode each
  // response independently: byte-concatenating MP3/Ogg containers is unsafe.
  const context = new OfflineAudioContext(1, 1, 24000);
  const blocks: Uint8Array[] = [];
  for (const chunk of chunks) {
    const decoded = await context.decodeAudioData(chunk.slice(0));
    signal.throwIfAborted();
    const channels = Array.from({ length: decoded.numberOfChannels }, (_, i) =>
      decoded.getChannelData(i),
    );
    const pcm = new DataView(new ArrayBuffer(decoded.length * 2));
    for (let frame = 0; frame < decoded.length; frame++) {
      let sample = 0;
      for (const channel of channels) sample += channel[frame]! / channels.length;
      pcm.setInt16(frame * 2, Math.round(Math.min(1, Math.max(-1, sample)) * 32767), true);
    }
    blocks.push(new Uint8Array(pcm.buffer));
  }
  return writePcmWav({ channels: 1, sampleRate: context.sampleRate }, blocks);
};
