// Decodes one geometry block produced by tools/build_zanat.py (module worker).
// in : {url, vc, vbytes, ic: [per LOD level; 0: not stored, the finer level is drawn], ibytes: [per LOD level], cc, cbytes}
// out: {type:'progress', loaded} ... {type:'done', vbuf, ibufs, cbuf, isz, ms}
//   vbuf : 12 B per vertex [u16 qx, qy, qz, partId, i16 octX, octY]
//   cbuf : hole caps (cross-sections only; LOD0 rim vertices), null when the block has none
//   ibufs: index buffer per LOD level (null where not stored) (block-local): Uint16 when the block has <= 65536 vertices, else Uint32 (isz)
import { MeshoptDecoder } from '../vendor/meshoptimizer/meshopt_decoder.js';

self.onmessage = async (ev) => {
  const { url, vc, ic, vbytes, ibytes, cc = 0, cbytes = 0 } = ev.data;
  try {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
    let loaded = 0, lastPost = 0;
    const counter = new TransformStream({
      transform(chunk, ctl) {
        loaded += chunk.byteLength;
        const now = performance.now();
        if (now - lastPost > 50) { lastPost = now; self.postMessage({ type: 'progress', loaded }); }
        ctl.enqueue(chunk);
      },
    });
    const stream = res.body.pipeThrough(counter).pipeThrough(new DecompressionStream('gzip'));
    const [raw] = await Promise.all([new Response(stream).arrayBuffer(), MeshoptDecoder.ready]);
    self.postMessage({ type: 'progress', loaded });
    const t0 = performance.now();
    const total = vbytes + ibytes.reduce((a, b) => a + b, 0) + cbytes;
    if (raw.byteLength !== total) throw new Error(`${url}: size ${raw.byteLength} != ${total}`);
    const src = new Uint8Array(raw);
    const v8 = new Uint8Array(vc * 12);
    MeshoptDecoder.decodeVertexBuffer(v8, vc, 12, src.subarray(0, vbytes));
    const ibufs = [], isz = vc <= 65536 ? 2 : 4;   // 16-bit indices where they fit: half the index memory / bandwidth
    let off = vbytes;
    for (let L = 0; L < ic.length; L++) {
      if (!ic[L]) { ibufs.push(null); continue; }
      const ib = new Uint8Array(ic[L] * isz);
      MeshoptDecoder.decodeIndexBuffer(ib, ic[L], isz, src.subarray(off, off + ibytes[L]));
      off += ibytes[L];
      ibufs.push(ib.buffer);
    }
    let cbuf = null;
    if (cc) {
      const cb = new Uint8Array(cc * isz);
      MeshoptDecoder.decodeIndexBuffer(cb, cc, isz, src.subarray(off, off + cbytes));
      cbuf = cb.buffer;
    }
    const bufs = [v8.buffer, ...ibufs, cbuf].filter(Boolean);
    self.postMessage({ type: 'done', vbuf: v8.buffer, ibufs, cbuf, isz, ms: performance.now() - t0 }, bufs);
  } catch (e) {
    self.postMessage({ type: 'error', error: String(e && e.message ? e.message + '\n' + e.stack : e) });
  }
};
