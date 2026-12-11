export function bufferedFrameIndices(
  frames: readonly { ptsSeconds: number; durationSeconds: number }[],
  buffered: Pick<TimeRanges, "length" | "start" | "end">,
  isReady: (index: number) => boolean = () => true,
): number[] {
  const ranges = Array.from({ length: buffered.length }, (_, index) => (
    [buffered.start(index), buffered.end(index)]
  ));
  const ready: number[] = [];
  frames.forEach((frame, index) => {
    // Match the point the decoder seeks to for the frame. The last frame can
    // have a longer hold, which must not skew the frame-based slider.
    const sample = frame.ptsSeconds + Math.min(0.005, frame.durationSeconds / 4);
    if (ranges.some(([start, end]) => start <= sample && sample < end) && isReady(index)) {
      ready.push(index);
    }
  });
  return ready;
}

export function timelineBufferBackground(indices: readonly number[], count: number): string {
  const ready = new Set(indices);
  const color = (loaded: boolean) => loaded ? "#aeb7bd" : "#3d474f";
  const stops: string[] = [];
  let loaded = count > 0 && ready.has(0);
  let start = 0;
  for (let index = 1; index < count; index += 1) {
    const next = ready.has(index);
    if (next === loaded) continue;
    const end = Number(((index - 0.5) * 100 / (count - 1)).toFixed(3));
    stops.push(`${color(loaded)} ${start}% ${end}%`);
    loaded = next;
    start = end;
  }
  if (!stops.length) return color(loaded);
  stops.push(`${color(loaded)} ${start}% 100%`);
  return `linear-gradient(to right, ${stops.join(", ")})`;
}
