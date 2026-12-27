// export.js - one full turn of the bouquet as a seamless looping video.
//
// Nothing is recorded in real time. Like bouquet.py's recorder, the rotation is stepped
// frame by frame on an offscreen canvas, so a slow device only makes the export take longer:
// every frame is exactly 1/fps apart in the file. Frames go through WebCodecs (VideoEncoder)
// into an MP4 written by the vendored mp4-muxer. Without WebCodecs it falls back to
// MediaRecorder, which timestamps frames by the clock, so a slow device may stutter there.

import { Muxer, ArrayBufferTarget } from './vendor/mp4-muxer.js';
import { Renderer, Painter, fitGeometry, layoutFit, ASPECT } from './renderer.js';
import { placeStars, sweptMask, starLevel } from './stars.js';

const TAU = Math.PI * 2;
export const VIDEO = { width: 1080, height: 1920, fps: 30, cols: 84, bitrate: 10_000_000 };
// per-codec quality for constant-quality encoding (lower is better; H.264 0-51, VP9/AV1 0-63)
const QUANTIZER = { avc: 20, vp9: 24, av1: 24, hevc: 20 };

export const canEncode = () => typeof VideoEncoder !== 'undefined' && typeof VideoFrame !== 'undefined' && window.isSecureContext;
export const canRecord = () => typeof MediaRecorder !== 'undefined' && !!HTMLCanvasElement.prototype.captureStream;

// The character grid for a video frame, and the region the bouquet is fitted into: the same
// portrait framing as a phone (fit the width, trim the outermost tips, a little air above and below).
export function videoView(width = VIDEO.width, height = VIDEO.height) {
  const cw = Math.round(width / VIDEO.cols), ch = Math.round(cw * ASPECT);
  const cols = Math.floor(width / cw), rows = Math.floor(height / ch);
  return {
    W: width, H: height, cw, ch, cols, rows, offX: (width - cols * cw) >> 1, offY: (height - rows * ch) >> 1, aspect: ch / cw,
    region: { x0: 0, y0: rows * 0.08, w: cols, h: rows * 0.84, margin: 0.3, trim: true },
  };
}

// First H.264 profile this browser can encode at this size, else VP9 or AV1 (also valid in MP4).
async function pickCodec(width, height, fps) {
  const candidates = [
    ['avc', 'avc1.640028'], ['avc', 'avc1.4d0028'], ['avc', 'avc1.42e028'], ['avc', 'avc1.640033'],
    ['vp9', 'vp09.00.40.08'], ['av1', 'av01.0.08M.08'],
  ];
  for (const [mux, codec] of candidates) {
    const config = { codec, width, height, bitrate: VIDEO.bitrate, framerate: fps };
    if (mux === 'avc') config.avc = { format: 'avc' };
    try {
      const s = await VideoEncoder.isConfigSupported(config);
      if (!s.supported) continue;
      // Constant quality where the browser offers it: every frame, the first included, is
      // compressed alike, so faint detail (the stars) matches across the loop's seam.
      // Otherwise the target bitrate above.
      try {
        const q = await VideoEncoder.isConfigSupported({ ...config, bitrateMode: 'quantizer' });
        if (q.supported) return { mux, config: q.config, quantizer: QUANTIZER[mux] };
      } catch { /* bitrate mode it is */ }
      return { mux, config: s.config, quantizer: null };
    } catch { /* try the next one */ }
  }
  return null;
}

export async function supportedPath() {
  if (canEncode() && (await pickCodec(VIDEO.width, VIDEO.height, VIDEO.fps))) return 'webcodecs';
  if (canRecord()) return 'mediarecorder';
  return null;
}

const tick = () => new Promise((r) => setTimeout(r, 0));
const aborted = () => new DOMException('Export cancelled', 'AbortError');

function setup(job, canvas) {
  const v = job.view;
  const rend = new Renderer();
  rend.setCloud(job.cloud);
  rend.setGrid(v.cols, v.rows);
  const painter = new Painter(canvas);
  painter.configure({ W: v.W, H: v.H, cw: v.cw, ch: v.ch, cols: v.cols, rows: v.rows, offX: v.offX, offY: v.offY });
  const geo = fitGeometry(job.cloud.P, job.cloud.n, job.tilt, v.aspect, Math.max(1, Math.floor(job.cloud.n / 6000)));
  const fit = layoutFit(geo, v.region, job.zoom);
  // the same starfield as on screen (same seed), with every twinkle repeating a whole number
  // of times per turn so the loop stays seamless; laid out for 100% zoom, as on screen
  const loop = job.seconds;
  if (job.starPool) {
    const mask = sweptMask(job.cloud, v.cols, v.rows, v.aspect, layoutFit(geo, v.region), job.tilt);
    painter.setStars(placeStars(job.starPool, v.cols, v.rows, () => false, 1, (x, y) => mask[y * v.cols + x] === 1), (s) => starLevel(s, 0, true, loop));
  }
  const draw = (i, n) => {
    rend.frame({ angle: (TAU * i) / n, tilt: job.tilt, ...fit, aspect: v.aspect, palette: job.palette, fog: job.fog, ao: job.ao, spec: job.spec, fade: 1 });
    painter.paint(rend);
    if (job.starPool) painter.twinkle((s) => starLevel(s, (i / n) * loop, true, loop), rend);
  };
  return draw;
}

// job: { cloud, view, palette, tilt, zoom, fog, ao, spec, seconds, onProgress(0..1), signal }
// Frames 0..n-1 cover angles 0 .. 360 minus one step, so the loop has no jump.
export async function encodeLoop(job) {
  const { width, height, fps } = { ...VIDEO, width: job.view.W, height: job.view.H };
  const codec = await pickCodec(width, height, fps);
  if (!codec) throw new Error('no supported video codec');
  const canvas = typeof OffscreenCanvas !== 'undefined' ? new OffscreenCanvas(width, height) : document.createElement('canvas');
  const draw = setup(job, canvas);
  const n = Math.max(2, Math.round(job.seconds * fps));
  const muxer = new Muxer({ target: new ArrayBufferTarget(), video: { codec: codec.mux, width, height, frameRate: fps }, fastStart: 'in-memory' });
  let failure = null;
  const encoder = new VideoEncoder({ output: (chunk, meta) => muxer.addVideoChunk(chunk, meta), error: (e) => { failure = e; } });
  encoder.configure(codec.config);
  try {
    for (let i = 0; i < n; i++) {
      if (job.signal.aborted) throw aborted();
      if (failure) throw failure;
      draw(i, n);
      const frame = new VideoFrame(canvas, { timestamp: Math.round((i * 1e6) / fps), duration: Math.round(1e6 / fps) });
      const opts = { keyFrame: i % (fps * 2) === 0 };
      if (codec.quantizer !== null) opts[codec.mux] = { quantizer: codec.quantizer };
      encoder.encode(frame, opts);
      frame.close();
      while (encoder.encodeQueueSize > 3) await new Promise((r) => setTimeout(r, 5));   // don't run ahead of the encoder
      job.onProgress((i + 1) / n);
      await tick();                                                                    // keep the page responsive
    }
    await encoder.flush();
    if (failure) throw failure;
  } finally {
    if (encoder.state !== 'closed') encoder.close();
  }
  muxer.finalize();
  return { blob: new Blob([muxer.target.buffer], { type: 'video/mp4' }), ext: 'mp4', frames: n, codec: codec.config.codec };
}

// Fallback: draw the stepped frames at the frame rate and let MediaRecorder capture them.
// It stamps frames with the wall clock, so if a frame takes longer than 1/fps to draw it shows.
export async function recordLoop(job) {
  const { fps } = VIDEO;
  const canvas = document.createElement('canvas');
  canvas.style.cssText = 'position:fixed;left:0;top:0;width:2px;height:2px;opacity:0;pointer-events:none';
  document.body.appendChild(canvas);
  try {
    const draw = setup(job, canvas);
    const types = ['video/mp4;codecs=avc1', 'video/mp4', 'video/webm;codecs=vp9', 'video/webm'];
    const mimeType = types.find((t) => MediaRecorder.isTypeSupported(t)) || '';
    const rec = new MediaRecorder(canvas.captureStream(fps), { mimeType, videoBitsPerSecond: VIDEO.bitrate });
    const chunks = [];
    rec.ondataavailable = (e) => e.data.size && chunks.push(e.data);
    const stopped = new Promise((r) => { rec.onstop = r; });
    const n = Math.max(2, Math.round(job.seconds * fps));
    draw(0, n);
    rec.start();
    const t0 = performance.now();
    for (let i = 1; i <= n; i++) {
      if (job.signal.aborted) { rec.stop(); await stopped; throw aborted(); }
      const due = t0 + (i * 1000) / fps;
      await new Promise((r) => setTimeout(r, Math.max(0, due - performance.now())));
      if (i < n) draw(i, n);
      job.onProgress(i / n);
    }
    rec.stop();
    await stopped;
    const type = rec.mimeType || mimeType || 'video/webm';
    return { blob: new Blob(chunks, { type }), ext: type.includes('mp4') ? 'mp4' : 'webm', frames: n, codec: type };
  } finally {
    canvas.remove();
  }
}
