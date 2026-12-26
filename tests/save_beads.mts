// Saves every bead on a running simulator's plate, as the 32-byte records of web/src/live/protocol.ts:
//
//   node tests/save_beads.mts ws://127.0.0.1:28200/state print.beads
import { writeFileSync } from 'node:fs';
import { BEAD_BYTES, BEAD_HEADER_BYTES } from '../web/src/live/protocol.ts';

const [url, file] = process.argv.slice(2);
const socket = new WebSocket(url), parts: Uint8Array[] = [];
let count = -1, got = 0;
socket.binaryType = 'arraybuffer';
socket.onerror = () => { if (got < count || count < 0) { console.error(`can't read from ${url}`); process.exit(1); } }; // simd may cut the line as we leave
socket.onmessage = ({ data }) => {
  if (typeof data === 'string') {
    const m = JSON.parse(data);
    if (m.type === 'hello') { count = m.beads.count; socket.send(JSON.stringify({ beads_from: 0, plate: m.beads.plate })); }
  } else {
    const beads = new Uint8Array(data, BEAD_HEADER_BYTES);
    parts.push(beads);
    got += beads.length / BEAD_BYTES;
  }
  if (count >= 0 && got >= count) { writeFileSync(file, Buffer.concat(parts)); console.log(`${got} beads`); socket.close(); }
};
