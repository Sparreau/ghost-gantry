import { traceEdges, type EdgeJob } from './edge-math';

onmessage = ({ data }: MessageEvent<{ job: EdgeJob }>) => {
  const done = traceEdges(data.job), buffers = new Set(Object.values(done).map((a) => (a as Float32Array).buffer as ArrayBuffer));
  (postMessage as (m: unknown, t: Transferable[]) => void)({ done }, [...buffers]);
};
