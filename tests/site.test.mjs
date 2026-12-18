import assert from "node:assert/strict";
import { access, readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";

import { decodedVideoDimensionsError, selectHlsEngine, shouldWaitForSequentialSurface } from "../app/video-playback-guard.ts";
import { appendLiveEdgeFrame } from "../app/live-edge-timeline.ts";
import { pacificClock, dailyTrackPoints, pacificTrackClock } from "../app/pacific-time.ts";
import { displayViewport, containsViewport, playbackProductForView, viewportPlacement } from "../app/display-viewport.ts";
import { webcamPreviewPlacement } from "../app/webcam-data.ts";
import { bufferedFrameIndices, timelineBufferBackground } from "../app/timeline-buffer.ts";

test("timeline buffer distinguishes gaps, long final holds, and pending overlays", () => {
  const frames = [2, 2.2, 2.4, 2.6].map((ptsSeconds, index) => ({
    ptsSeconds, durationSeconds: index === 3 ? 0.8 : 0.2,
  }));
  const ranges = [[2.001, 2.4], [2.6, 2.82]];
  const buffered = { length: ranges.length, start: (i) => ranges[i][0], end: (i) => ranges[i][1] };
  assert.deepEqual(bufferedFrameIndices(frames, buffered), [0, 1, 3]);
  assert.deepEqual(bufferedFrameIndices(frames, buffered, (i) => i !== 1), [0, 3]);
  assert.equal(timelineBufferBackground([0, 1, 3], frames.length),
    "linear-gradient(to right, #aeb7bd 0% 50%, #3d474f 50% 83.333%, #aeb7bd 83.333% 100%)");
  assert.equal(timelineBufferBackground([], frames.length), "#3d474f");
  assert.equal(timelineBufferBackground([0, 1, 2, 3], frames.length), "#aeb7bd");
});

test("webcam previews keep clear of the pointer near map corners and in narrow views", () => {
  for (const [width, height, x, y, side] of [
    [1000, 640, 970, 620, "left"],
    [1000, 640, 30, 20, "right"],
    [1000, 640, 970, 20, "left"],
    [1000, 640, 30, 620, "right"],
    [350, 360, 180, 30, "below"],
    [350, 360, 180, 330, "above"],
  ]) {
    const panel = webcamPreviewPlacement(width, height, x, y);
    const top = panel.top ?? height - panel.bottom - panel.maxHeight;
    assert.ok(panel.left >= 6 && panel.left + panel.width <= width - 6);
    assert.ok(top >= 6 && top + panel.maxHeight <= height - 6);
    if (side === "left") assert.ok(x - (panel.left + panel.width) >= 50);
    if (side === "right") assert.ok(panel.left - x >= 50);
    if (side === "below") assert.ok(top - y >= 50);
    if (side === "above") assert.ok(y - top - panel.maxHeight >= 50);
  }
});

test("presentation crops retain registered source and prebuilt coordinates", () => {
  const source = { left: 0, top: 0, width: 1, height: 1 };
  const encoded = { left: 0, top: 0.1763, width: 0.86, height: 0.78 };
  const target = displayViewport("north-america-overlay", encoded, encoded);
  assert.ok(containsViewport(encoded, target));
  assert.ok(target.top > encoded.top && target.height < encoded.height);
  assert.equal(target.left, .025);
  assert.ok(Math.abs((target.top + target.height) - .866134) < 1e-8);
  assert.ok(Math.abs((target.left + target.width) - .824515) < 1e-8);
  const direct = viewportPlacement(source, target);
  const video = viewportPlacement(encoded, target);
  const fraction = (value) => parseFloat(value) / 100;
  for (const [x, y] of [[0.4, 0.5], [0.8, 0.85]]) {
    const expectedX = fraction(direct.left) + x * fraction(direct.width);
    const expectedY = fraction(direct.top) + y * fraction(direct.height);
    const actualX = fraction(video.left) + ((x - encoded.left) / encoded.width) * fraction(video.width);
    const actualY = fraction(video.top) + ((y - encoded.top) / encoded.height) * fraction(video.height);
    assert.ok(Math.abs(expectedX - actualX) < 1e-10);
    assert.ok(Math.abs(expectedY - actualY) < 1e-10);
  }
  assert.equal(displayViewport("north-america-overlay", encoded, { left: 0, top: 0.5, width: 0.86, height: 0.3 }), encoded);
  assert.equal(displayViewport("bc-northeast-overlay", encoded), encoded);
});

test("Pacific gains a small southern strip and matches East Pacific / North America", () => {
  const previousMedia = { left: 0, top: .075936, width: .77, height: .9 };
  const currentMedia = { ...previousMedia, height: .91 };
  const previousCrop = { left: 0, top: .254394, width: .77, height: .721542 };
  const naMedia = { left: 0, top: .1763, width: .86, height: .78 };
  const ea = displayViewport("north-america-overlay", naMedia, naMedia);
  const pacific = displayViewport("north-pacific-overlay", currentMedia, currentMedia);
  assert.deepEqual(displayViewport("north-pacific-overlay", currentMedia, previousMedia), previousCrop);
  assert.deepEqual(displayViewport("north-pacific-overlay", previousMedia), previousCrop);
  assert.deepEqual(displayViewport("north-pacific-overlay", currentMedia), pacific);
  assert.equal(pacific.top, previousCrop.top);
  assert.equal(pacific.left, previousCrop.left);
  assert.equal(pacific.width, previousCrop.width);
  assert.ok(Math.abs(pacific.height - previousCrop.height - .01) < 1e-8);
  const aspect = (vw, width, height) => width * vw.width / (height * vw.height);
  assert.ok(Math.abs(aspect(pacific, 1600, 900) - aspect(ea, 1280, 960)) < 1e-8);
});

test("shifted BC view keeps media validation tied to BC XL and preserves the selected BC identity", () => {
  const oldBC = { id: "bc-small-overlay", title: "BC", shortTitle: "BC", domain: "bc", defaultHours: 3,
    maxHours: 168, notes: [], viewport: { left: .16404, top: .22489, width: .670919, height: .581179 },
    layers: [{ id: "old-regional" }] };
  const xl = { ...oldBC, id: "bc-large-overlay", title: "BC XL", shortTitle: "BC XL",
    viewport: { left: 0, top: .05, width: 1, height: .9 }, layers: [{ id: "full-domain" }] };
  const source = playbackProductForView(oldBC, [oldBC, xl]);
  assert.equal(source.id, xl.id, "real manifest/product ids must still agree");
  assert.equal(source.shortTitle, "BC");
  assert.equal(source.layers, xl.layers, "do not mix old regional proxies with the wider source");
  const crop = displayViewport(oldBC.id, source.viewport, xl.viewport);
  assert.equal(crop.width, oldBC.viewport.width);
  assert.equal(crop.height, oldBC.viewport.height);
  assert.ok(crop.top > oldBC.viewport.top);
  assert.ok(crop.top + crop.height > oldBC.viewport.top + oldBC.viewport.height);
  assert.ok(containsViewport(xl.viewport, crop));
  const northing = 2_200_000 - crop.top * 2_300_000;
  assert.ok(Math.abs(northing - 1_449_268.398692914 - 20_000) < .01);
  assert.equal(playbackProductForView(xl, [oldBC, xl]), xl, "BC XL itself is unchanged");
  assert.equal(playbackProductForView(oldBC, [oldBC]), oldBC, "missing wide media fails safely");
  const native = { ...oldBC, viewport: crop };
  assert.equal(playbackProductForView(native, [native, xl]), native, "prefer native shifted media when available");
});

test("BC Pacific clocks stay at UTC-7 across the former fall-back and through winter", () => {
  for (const date of ["2026-10-30", "2026-11-01", "2027-01-15"]) {
    assert.match(pacificClock(`${date}T12:00:00Z`, true), /05:00.*PCT/);
  }
  assert.match(pacificClock("2026-01-15T16:00:00Z", true), /08:00.*PST/);
});

test("storm labels use weekdays and hours, with daily native positions and the endpoint", () => {
  const start = Date.parse("2026-10-30T12:00:00Z");
  const points = Array.from({ length: 29 }, (_, i) => ({ time: new Date(start + i * 3 * 3600_000).toISOString() }));
  assert.deepEqual(dailyTrackPoints(points), [points[0], points[8], points[16], points[24], points[28]]);
  assert.deepEqual(dailyTrackPoints(points.slice(0, 8)), [points[0], points[7]]);
  assert.equal(pacificTrackClock("2026-10-30T18:00:00Z"), "Fri 11 PCT");
  assert.equal(pacificTrackClock("2026-11-01T06:00:00Z"), "Sat 23 PCT");
});

test("regional storm paths fade in on committed frame time and hide on loop wrap", async () => {
  const source = await readFile(new URL("../app/storm-track-overlay.tsx", import.meta.url), "utf8");
  const point = (x, hour) => ({ x, y: .5, time: `2030-01-01T${hour}:00:00Z`, pressure: 990 });
  const tracks = [
    { id: "future-entrant", number: 1, points: [point(.35, "00"), point(.5, "03")] },
    { id: "crossing", number: 2, points: [point(.3, "00"), point(.7, "03")] },
  ];
  const catalog = { schemaVersion: 1, model: "RDPS", referenceTime: "2030-01-01T00:00:00Z",
    generatedAt: "2030-01-01T00:00:00Z", domains: { bc: tracks }, selection: { bufferKm: 600 } };
  const exports = {};
  let stateIndex = 0;
  const groups = [];
  const layout = [];
  const handle = { current: null };
  const jsx = (type, props, key) => {
    if (type === "g") groups.push({ key, dataset: { formedAt: props["data-formed-at"] }, style: {} });
    if (type === "svg") props.ref.current = { querySelectorAll: () => groups };
    return { type, props, key };
  };
  const compiled = ts.transpileModule(source, { compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ESNext, jsx: ts.JsxEmit.ReactJSX,
  } }).outputText;
  vm.runInNewContext(compiled, { exports, require(name) {
    if (name === "react") return { memo: (fn) => fn, useEffect() {}, useId: () => "test",
      useCallback: (fn) => fn, useRef: (current) => ({ current }),
      useLayoutEffect: (fn) => layout.push(fn), useImperativeHandle: (ref, make) => { ref.current = make(); },
      useState: () => [stateIndex++ === 0 ? catalog : "", () => {}] };
    if (name === "react/jsx-runtime") return { jsx, jsxs: jsx };
    if (name === "./pacific-time") return { dailyTrackPoints: (p) => p, pacificClock: (p) => p, pacificTrackClock: (p) => p };
    throw new Error(`Unexpected overlay dependency: ${name}`);
  } });
  const tree = exports.StormTrackOverlay({ domain: "bc", visible: true, ref: handle,
    videoKey: "new", presentedTime: { current: { key: "old", validTime: "2030-01-01T02:00:00Z" } },
    viewport: { left: .4, top: 0, width: .2, height: 1 } });
  const nodes = [];
  const visit = (node) => {
    if (Array.isArray(node)) return node.forEach(visit);
    if (!node || typeof node !== "object") return;
    nodes.push(node); visit(node.props?.children);
  };
  visit(tree);
  assert.ok(nodes.some((n) => n.type === "g" && n.key === "future-entrant"));
  const crossing = nodes.find((n) => n.type === "g" && n.key === "crossing");
  assert.ok(crossing, "do not drop tracks just because all sampled centres are outside");
  nodes.length = 0; visit(crossing);
  assert.ok(nodes.some((n) => n.type === "line"), "the crossing segment must remain drawable");
  layout.forEach((fn) => fn());
  const group = groups.find((g) => g.key === "future-entrant");
  assert.equal(group.style.visibility, "hidden", "ignore the previous video's time");
  const opacities = ["00:00", "00:10", "00:20", "00:30"].map((time) => {
    handle.current.updateTime(`2030-01-01T${time}:00Z`);
    return Number(group.style.opacity);
  });
  assert.equal(opacities[0], .2);
  assert.ok(opacities[0] < opacities[1] && opacities[1] < opacities[2] && opacities[2] < 1);
  assert.equal(opacities[3], 1);
  assert.equal(group.style.visibility, "visible");
  handle.current.updateTime("2029-12-31T23:50:00Z");
  assert.equal(group.style.visibility, "hidden");
  assert.equal(group.style.opacity, "0");
});

async function pausedSeekHarness({ cached = true, playing = false, readyState = 2 } = {}) {
  // Exercise the production seek routine with a decoder that emits seeked,
  // but no video-frame callback while paused (the reported browser behaviour).
  const source = await readFile(new URL("../app/video-composite-stage.tsx", import.meta.url), "utf8");
  const tree = ts.createSourceFile("stage.tsx", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  let seek;
  const visit = (node) => {
    if (ts.isBinaryExpression(node)
      && node.left.getText(tree) === "seekToIndexRef.current"
      && ts.isArrowFunction(node.right)) seek = node.right;
    ts.forEachChild(node, visit);
  };
  visit(tree);
  assert.ok(seek, "production seek routine exists");
  const listeners = new Map();
  const committed = [];
  const pending = [];
  let playCalls = 0;
  const video = {
    readyState,
    currentTime: 0,
    paused: true,
    pause() { this.paused = true; },
    addEventListener(name, callback) { listeners.set(name, callback); },
    removeEventListener(name) { listeners.delete(name); },
  };
  const epoch = { current: 0 };
  const seeking = { current: false };
  const context = {
    videoRef: { current: video },
    plans: [0, 1, 2].map((index) => ({ cacheKey: `overlay-${index}`, frame: { ptsSeconds: index, durationSeconds: 1 } })),
    failedRef: { current: false },
    operationEpochRef: epoch,
    loopTimerRef: { current: undefined },
    requestedIndexRef: { current: 0 },
    seekingRef: seeking,
    seekedListenerRef: { current: undefined },
    playingRef: { current: playing },
    overlayStallsRef: { current: 0 },
    fullyComposited: false,
    surfaceCache: {
      peek: () => cached ? {} : undefined,
      prepare: () => new Promise((resolve) => pending.push(resolve)),
    },
    invalidateOperation: () => { listeners.clear(); return ++epoch.current; },
    requestFrameRef: { current: () => {} },
    handleVideoFrame: (time) => committed.push(time),
    playVideo: () => { playCalls += 1; video.paused = false; },
    fail: (reason) => { throw reason; },
    HTMLMediaElement: { HAVE_METADATA: 1, HAVE_CURRENT_DATA: 2 },
    window: { clearTimeout },
  };
  const compiled = ts.transpileModule(`const seek = ${seek.getText(tree)}; seek;`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText;
  return {
    seek: vm.runInNewContext(compiled, context), video, committed, pending,
    finish: () => listeners.get("seeked")?.(),
    playCalls: () => playCalls,
  };
}

test("paused forward and backward seeks commit overlays without another decoded-frame callback", async () => {
  const harness = await pausedSeekHarness();
  for (const index of [1, 2, 1, 0]) {
    harness.seek(index);
    harness.finish();
    assert.equal(harness.committed.at(-1), index + 0.005);
    assert.equal(harness.video.paused, true);
  }
  assert.equal(harness.committed.length, 4);
  assert.equal(harness.playCalls(), 0);
});

test("paused seeks wait for target overlays and discard superseded preparations", async () => {
  const harness = await pausedSeekHarness({ cached: false });
  harness.seek(1);
  harness.seek(2);
  assert.equal(harness.video.currentTime, 0);
  harness.pending[0]({});
  await Promise.resolve();
  assert.equal(harness.video.currentTime, 0);
  assert.equal(harness.committed.length, 0);
  harness.pending[1]({});
  await Promise.resolve();
  harness.finish();
  assert.deepEqual(harness.committed, [2.005]);
});

test("playback and unbuffered seeks still wait for decoded-frame callbacks", async () => {
  for (const options of [{ playing: true }, { readyState: 1 }]) {
    const harness = await pausedSeekHarness(options);
    harness.seek(1);
    harness.finish();
    assert.equal(harness.committed.length, 0);
    assert.equal(harness.playCalls(), 1);
  }
});

test("adds one combined live-edge frame after a regular timeline", () => {
  const regular = [
    { validTime: "2026-09-04T00:20:00Z", path: "20.png" },
    { validTime: "2026-09-04T00:30:00Z", path: "30.png" },
  ];
  const result = appendLiveEdgeFrame(regular, [
    "2026-09-04T00:36:00Z",
    "2026-09-04T00:40:00Z",
    "not-a-date",
  ], 15);
  assert.deepEqual(result.map((frame) => frame.validTime), [
    "2026-09-04T00:30:00Z",
    "2026-09-04T00:40:00.000Z",
  ]);
  assert.equal(result[1].path, "30.png");
  assert.equal(appendLiveEdgeFrame(regular, ["2026-09-04T00:30:00Z"]).length, 2);
});

test("holds the committed weather frame until its sequential overlay is ready", () => {
  const state = {
    playing: true,
    fullyComposited: false,
    nativeLoop: false,
    currentIndex: 4,
    frameCount: 10,
    nextSurfaceReady: false,
  };
  assert.equal(shouldWaitForSequentialSurface(state), true);
  assert.equal(shouldWaitForSequentialSurface({ ...state, nextSurfaceReady: true }), false);
  assert.equal(shouldWaitForSequentialSurface({ ...state, fullyComposited: true }), false);
  assert.equal(shouldWaitForSequentialSurface({ ...state, playing: false }), false);
  assert.equal(
    shouldWaitForSequentialSurface({ ...state, currentIndex: 9, nativeLoop: false }),
    false,
  );
  assert.equal(
    shouldWaitForSequentialSurface({ ...state, currentIndex: 9, nativeLoop: true }),
    true,
  );
});

test("exports the operational viewer", async () => {
  const html = await readFile(new URL("../out/index.html", import.meta.url), "utf8");
  assert.match(html, /Real-Time Wx Display/);
  assert.match(html, /href="\/radar-sat\/_next\//);
  assert.match(html, /href="\/radar-sat\/favicon\.svg"/);
  assert.match(html, /https:\/\/gwest1000\.github\.io\/radar-sat\/og-radar-sat\.png/);
  assert.doesNotMatch(html, /radar-sat\/radar-sat\/og-radar-sat\.png/);
  assert.doesNotMatch(html, /codex-preview|Your site is taking shape/);
});

test("refreshes the runtime catalog for long-open displays", async () => {
  const viewer = await readFile(new URL("../app/radar-viewer.tsx", import.meta.url), "utf8");
  assert.match(viewer, /setInterval\(load, 60_000\)/);
  assert.match(viewer, /clearInterval\(interval\)/);
  assert.match(viewer, /searchParams\.set\("v", frame\.fetchedAt\)/);
  assert.match(viewer, /filter\(\(item\) => productHasFrames\(catalog, item\)\)/);
  assert.match(viewer, /actualSourceTime\(item\.id, item\.frame\)/);
  assert.match(viewer, /RANGE_OPTIONS = \[3, 6, 12, 24, 168\]/);
  assert.match(viewer, /REGION_MENU_BOTTOM_TO_TOP = \[\s*"bc-south-coast-overlay",\s*"bc-southwest-overlay",\s*"bc-southeast-overlay",\s*"bc-northeast-overlay",\s*"bc-small-overlay",\s*"bc-large-overlay",\s*"north-america-overlay",\s*"north-pacific-overlay",\s*\]/);
  assert.match(viewer, /REGION_MENU_TOP_TO_BOTTOM = \[\.\.\.REGION_MENU_BOTTOM_TO_TOP\]\.reverse\(\)/);
  assert.match(viewer, /regionMenuProducts\.map\(\(item\) =>/);
  assert.match(viewer, /rangeMenuOptions\.map\(\(hours\) =>/);
  assert.match(viewer, /function playbackFrames/);
  assert.match(viewer, /SAME_SLOT_TOLERANCE_MS/);
  assert.match(viewer, /const frame = selectedFrame \?\?/);
  assert.match(viewer, /product\.frameIntervalMinutes/);
  assert.match(viewer, /product\.dayFrameIntervalMinutes/);
  assert.match(viewer, /product\.archiveFrameIntervalMinutes/);
  assert.match(viewer, /const regularFrames = playbackFrames\([\s\S]*?product\.frameIntervalMinutes,[\s\S]*?product\.dayFrameIntervalMinutes,[\s\S]*?product\.archiveFrameIntervalMinutes/);
  assert.match(viewer, /return appendLiveEdgeFrame\(regularFrames, candidateTimes, 3 \* 60\)/);
  assert.match(viewer, /validTime: lastPlan\.frame\.validTime/);
  assert.match(viewer, /composeLayers\([\s\S]*?selectionAnchor/);
  assert.doesNotMatch(viewer, /Promise\.all\(loads\)/);
  assert.doesNotMatch(viewer, /lightningFlashLayerId|flashDisplayAge/);
  assert.match(viewer, /atOrBeforeSourceTime/);
  assert.match(viewer, /sourceCount > selectedSourceCount/);
  assert.match(viewer, /PLAYBACK_SPEEDS = \[0\.25, 0\.5, 0\.75, 1, 1\.5, 2, 3, 4\]/);
  assert.match(viewer, /useState\(3\)/);
  assert.match(viewer, /\? stored\.speedIndex\s*: 3/);
  assert.match(viewer, /const delay = \(220 \+ \(finalFrame \? 215 : 0\)\) \/ speed/);
  assert.doesNotMatch(viewer, /playbackStepFactor/);
  assert.match(viewer, /\+ \(finalFrame \? 215 : 0\)/);
  assert.match(viewer, /pageVisible && anchorFrames\.length > 1/);
  assert.match(viewer, /setPageVisible\(document\.visibilityState === "visible"\)/);
  assert.doesNotMatch(viewer, /document\.hasFocus\(\)/);
  assert.doesNotMatch(viewer, /window\.addEventListener\("blur"/);
  assert.match(viewer, /IMAGE_FRAME_CACHE_LIMIT = 16/);
  assert.match(viewer, /image: HTMLImageElement/);
  assert.match(viewer, /releasePreloadedImage\(loadedSrc\)/);
  assert.match(viewer, /function StableMapImage/);
  assert.match(viewer, /imageFrameCache\.delete\(url\)/);
  assert.match(viewer, /advanceWhenReady/);
  assert.match(viewer, /criticalUrls/);
  assert.match(viewer, /PLAYBACK_IMAGE_RETRIES/);
  assert.match(viewer, /setActiveSlot\(slotIndex\)/);
  assert.match(viewer, /data-buffer-state=/);
  assert.match(viewer, /requestedSrcRef\.current !== loadedSrc/);
  assert.match(viewer, /atOrBefore\(nativeLayer\?\.frames \?\? \[\], anchor\.validTime/);
  assert.match(viewer, /setPlaying\(true\)/);
  assert.match(viewer, /activeAnchorLayer/);
  assert.match(viewer, /enabledChoices\.length === 1/);
  assert.match(viewer, /enabledChoices\.length > 1/);
  assert.match(viewer, /Prefer an explicit true/);
  assert.match(viewer, /> Radar coverage</);
  assert.doesNotMatch(viewer, /> No radar coverage</);
  assert.match(viewer, /method: "HEAD"/);
  assert.match(viewer, /previousGeneration === nextCatalog\.generatedAt/);
  assert.doesNotMatch(viewer, /window\.location\.reload\(\)/);
  assert.match(viewer, /VIEWER_PREFERENCES_KEY/);
  assert.match(viewer, /function mscPrimaryFrames/);
  assert.match(viewer, /now - slot \* intervalMs >= 35 \* 60_000/);
});

test("uses an atomic H.264 compositor for complete live and archive profiles", async () => {
  const viewer = await readFile(new URL("../app/radar-viewer.tsx", import.meta.url), "utf8");
  const videoLoop = await readFile(new URL("../app/video-loop.ts", import.meta.url), "utf8");
  const compositor = await readFile(new URL("../app/video-composite-stage.tsx", import.meta.url), "utf8");
  const styles = await readFile(new URL("../app/globals.css", import.meta.url), "utf8");
  assert.doesNotMatch(viewer, /VIDEO_PILOT_LAYERS/);
  assert.match(viewer, /sourceRangeHours === 24[\s\S]*?\? "day"[\s\S]*?: sourceRangeHours > 24[\s\S]*?\? "archive"[\s\S]*?: "live"/);
  assert.match(viewer, /videoProfiles\?\.\[product\.id\]\?\.\[videoLayerId\]\?\.\[videoTrack\]/);
  assert.match(viewer, /videoPlans\.length === videoAnchorFrames\.length/);
  assert.match(viewer, /proxy\.width !== playbackVideoManifest\.width/);
  assert.match(viewer, /if \(videoModeReady \|\| !isAnimating/);
  assert.match(viewer, /data-renderer=\{videoModeReady \? "video" : "images"\}/);
  assert.match(viewer, /<VideoCompositeStage/);
  assert.match(viewer, /VIDEO_HUD_UPDATE_INTERVAL_MS = 180/);
  assert.match(viewer, /presentedVideoIndexRef/);
  assert.match(viewer, /timelineRangeRef\.current\.value = String\(index\)/);
  assert.match(viewer, /timelineRangeRef\.current\.value = String\(index\)[\s\S]*?now - lastVideoHudUpdateAtRef\.current < VIDEO_HUD_UPDATE_INTERVAL_MS/);
  assert.match(viewer, /timelineRangeRef\.current\.value = String\(currentFrameIndex\)/);
  assert.match(viewer, /defaultValue=\{currentFrameIndex\}/);
  assert.doesNotMatch(viewer, /value=\{currentFrameIndex\}/);
  assert.match(viewer, /PlaybackStatusLines/);
  assert.match(viewer, /playbackStatusLinesRef\.current\?\.update\(displayedFrame\.validTime, times, missing\)/);
  assert.match(viewer, /useEffect\(\(\) => \{\s*update\(initialValidTime, initialSourceTimes\)/);
  assert.doesNotMatch(viewer, /validLineRef/);
  assert.doesNotMatch(viewer, /setFrameIndex\(\(current\) => current === index \? current : index\)/);
  assert.match(videoLoop, /transport: "progressive-mp4"/);
  assert.match(videoLoop, /track: "live" \| "day" \| "archive"/);
  assert.match(videoLoop, /mediaViewport/);
  assert.match(videoLoop, /proxies: Record<string, VideoProxy>/);
  assert.match(videoLoop, /proxyLayers: VideoProxyLayerSelection\[\]/);
  assert.match(videoLoop, /MAX_MANIFEST_CACHE_ENTRIES = 8/);
  assert.match(videoLoop, /manifestCache\.size > MAX_MANIFEST_CACHE_ENTRIES/);
  assert.match(videoLoop, /requestVideoFrameCallback/);
  assert.match(viewer, /selectedProxyLayers\(frame\.proxyLayers, enabledIds\)/);
  assert.match(viewer, /playbackVideoManifest\.proxies\[selection\.sourceKey\]/);
  assert.match(viewer, /activeVideoProxyLayers/);
  assert.match(viewer, /const pointSourceTimes = \(videoModeReady \? \[\] : \[/);
  assert.match(viewer, /if \(!videoModeReady && lightningController/);
  assert.match(viewer, /if \(!videoModeReady && fireController/);
  assert.match(compositor, /class SurfaceCache/);
  assert.match(compositor, /displayViewport\.left - mediaViewport\.left/);
  assert.match(compositor, /manifest\.media\.contentHeight \?\? manifest\.media\.height/);
  assert.match(compositor, /host\.append\(next\)/);
  assert.match(compositor, /visibleSurfacesRef/);
  assert.doesNotMatch(compositor, /underlayHost\.replaceChildren/);
  assert.doesNotMatch(compositor, /overlayHost\.replaceChildren/);
  assert.match(compositor, /resizeWidth: this\.width/);
  assert.doesNotMatch(compositor, /context\.drawImage\(\s*video/);
  assert.match(compositor, /MAX_CONCURRENT_OVERLAY_DECODES = 3/);
  assert.match(compositor, /Overlay decoding was cancelled/);
  assert.match(compositor, /bitmapCache\.activate\(\)/);
  assert.match(compositor, /index === committedIndexRef\.current/);
  assert.match(compositor, /HIGH_MEMORY_SURFACE_CACHE_BYTES = 384/);
  assert.match(compositor, /surfaceCacheEntryLimit/);
  assert.match(compositor, /surfaceCache\.setLimit\(surfaceEntryLimit\)/);
  assert.match(compositor, /surfaceCache\.retain\(planCacheKeys\)/);
  assert.match(compositor, /const readyToResume = committedIndexRef\.current < 0/);
  assert.match(compositor, /const delay = plans\[index\]\.frame\.durationSeconds \* 1_000 \/ speedRef\.current/);
  assert.match(compositor, /data-surface-cache-limit/);
  assert.match(compositor, /data-surface-builds/);
  assert.match(compositor, /if \(playingRef\.current\) return/);
  assert.match(compositor, /plan\.frame\.ptsSeconds[\s\S]*Math\.min\(0\.005, plan\.frame\.durationSeconds \/ 4\)/);
  assert.match(compositor, /video\.readyState < HTMLMediaElement\.HAVE_CURRENT_DATA/);
  assert.match(compositor, /if \(!playingRef\.current\) video\.pause\(\)/);
  assert.match(compositor, /if \(speed >= 4\) return 12/);
  assert.match(compositor, /PLAYBACK_SURFACE_PIXELS = 1_300_000/);
  assert.match(compositor, /PREWARM_BITMAP_CACHE_BYTES = 32/);
  assert.match(compositor, /ACTIVE_BITMAP_CACHE_BYTES = BITMAP_CACHE_BYTES - PREWARM_BITMAP_CACHE_BYTES/);
  assert.match(compositor, /shouldWaitForSequentialSurface/);
  assert.match(compositor, /video\.pause\(\);[\s\S]*surfaceCache\.prepare\(plan\)\.then\(beginSeek\)/);
  assert.match(compositor, /playbackSurfaceSize\(manifest\.width, manifest\.height\)/);
  assert.match(compositor, /crossOrigin="anonymous"/);
  assert.match(compositor, /requestVideoFrameCallback/);
  assert.match(compositor, /data-overlay-stalls="0"/);
  assert.match(videoLoop, /defaultComposite\?: VideoDefaultComposite/);
  assert.match(videoLoop, /composites\?: VideoCompositePreset\[\]/);
  assert.match(videoLoop, /export function exactCompositeManifest/);
  assert.match(videoLoop, /candidate\.hours === rangeHours/);
  assert.match(videoLoop, /const durationSeconds = range\.durationsSeconds\[index\]/);
  assert.match(videoLoop, /validDefaultComposite/);
  assert.match(videoLoop, /const defaultComposite = parsed\.defaultComposite/);
  assert.match(videoLoop, /const composites = Array\.isArray\(parsed\.composites\)/);
  assert.match(viewer, /sameLayerSet\(enabledVideoLayerIds, candidateDefaultComposite\.layerIds\)/);
  assert.match(viewer, /mediaViewport: activeExactComposite\.manifest\.mediaViewport \?\? FULL_VIEWPORT/);
  assert.match(viewer, /satelliteFilter=\{activeComposite \|\| playbackVideoManifest\.satelliteStyle \? undefined : satelliteFilter\}/);
  assert.match(viewer, /nativeLoop=\{activeComposite\?\.nativeLoop\}/);
  assert.match(viewer, /playbackQuality/);
  assert.match(viewer, /label: "Prebuilt loop"/);
  assert.match(viewer, /Published prebuilt combinations/);
  assert.match(viewer, /selectPrebuiltCombo\(pointer\)/);
  assert.match(viewer, /publishedPrebuiltCombos\(catalog, item, catalog\.domains\[item\.domain\], \[\], \[\]\)\[0\]/);
  assert.match(viewer, /setRangeHours\(firstPrebuilt\?\.pointer\.rangeHours \?\? item\.defaultHours\)/);
  assert.match(viewer, /"Prebuilt delayed"/);
  assert.doesNotMatch(viewer, /decoderMenuOpen|Playback decoder|Decoder:/);
  assert.match(viewer, /"Loading prebuilt"/);
  assert.match(viewer, /label: "Dynamic layers"/);
  assert.match(viewer, /data-playback-build={playbackBuildStatus\.mode}/);
  assert.match(viewer, /type PlaybackQuality = "high"/);
  assert.doesNotMatch(viewer, /name="playback-quality"/);
  assert.match(styles, /\.layer-toolbar\s*\{/);
  assert.match(styles, /\.playback-build-indicator\.is-prebuilt/);
  assert.match(styles, /\.playback-build-indicator\.is-hybrid/);
  assert.match(styles, /\.playback-build-indicator\.is-dynamic/);
  assert.doesNotMatch(viewer, /navigator\.mediaCapabilities/);
  assert.match(viewer, /rememberCompositeMediaFailure/);
  assert.match(viewer, /data-composite-preset=/);
  assert.match(compositor, /const fullyComposited = Boolean\(compositePresetId\)/);
  assert.match(compositor, /fullyComposited[\s\S]*?Promise\.resolve\(\[EMPTY_PREPARED_SURFACES\]\)/);
  assert.match(compositor, /commitSurfaces\(prepared\)/);
  assert.match(compositor, /getVideoPlaybackQuality/);
  assert.match(compositor, /loop=\{nativeLoop\}/);
  assert.match(compositor, /data-cadence-p95-error-ms/);
  assert.match(compositor, /data-boundary-gap-ms/);
  assert.match(compositor, /weatherFramesSkipped/);
  assert.match(compositor, /weatherFramesOutOfOrder/);
  assert.match(compositor, /data-frame-processing-ms/);
  assert.match(compositor, /VIDEO_PROGRESS_TIMEOUT_MS = 30_000/);
  assert.match(compositor, /maxBufferSize: HLS_BUFFER_BYTES/);
  assert.match(compositor, /HLS_LIVE_BUFFER_SECONDS = 40/);
  assert.match(compositor, /HLS_ARCHIVE_BUFFER_SECONDS = 45/);
  assert.match(compositor, /HLS_ARCHIVE_MAX_BUFFER_SECONDS = 60/);
  assert.match(compositor, /frontBufferFlushThreshold: liveTrack/);
  assert.doesNotMatch(compositor, /maxMaxBufferLength: 300/);
  assert.match(compositor, /stopped making progress; using image frames/);
  assert.match(compositor, /video\.addEventListener\("ended", onEnded\)/);
  assert.match(compositor, /operationEpochRef/);
  assert.match(compositor, /invalidateOperation/);
  assert.match(compositor, /previousPlanRevisionRef/);
  assert.match(compositor, /removeEventListener\("seeked"/);
  assert.match(compositor, /disposedRef\.current \|\| failedRef\.current/);
  assert.match(compositor, /disposedRef\.current = true;[\s\S]*?invalidateOperation\(video\)/);
  assert.match(styles, /\.video-composite-canvas/);
  assert.match(styles, /\.video-loop-decoder/);
  assert.doesNotMatch(styles, /data-presentation-ready="false"/);
});

test("prefers exact-range composite sidecars and fails open to legacy playback", async () => {
  const viewer = await readFile(new URL("../app/radar-viewer.tsx", import.meta.url), "utf8");
  const videoLoop = await readFile(new URL("../app/video-loop.ts", import.meta.url), "utf8");
  const compositor = await readFile(new URL("../app/video-composite-stage.tsx", import.meta.url), "utf8");

  assert.match(videoLoop, /export type CompositeProfilePointer/);
  assert.match(videoLoop, /export type CompositeLoopManifest/);
  assert.match(videoLoop, /export function parseCompositeLoopManifest/);
  assert.match(videoLoop, /export function matchingCompositeProfile/);
  assert.match(videoLoop, /export function matchingHybridCompositeProfile/);
  assert.match(videoLoop, /compositeKind\?: "exact" \| "hybrid-prefix"/);
  assert.match(videoLoop, /bakedLayerIds\?: string\[\]/);
  assert.match(videoLoop, /eligibleOverlayLayerIds\?: string\[\]/);
  assert.match(videoLoop, /proxyLayers\?: VideoProxyLayerSelection\[\]/);
  assert.match(videoLoop, /pointer\.rangeHours === rangeHours/);
  assert.match(videoLoop, /pointer\.layerIds\.every\(\(id\) => selected\.has\(id\)\)/);
  assert.match(videoLoop, /manifest\.endValidTime[\s\S]*finalFrame\.validTime/);
  assert.match(videoLoop, /manifest\.endSourceTime[\s\S]*finalFrame\.sourceValidTime/);
  assert.match(videoLoop, /export function compositeLoopVideoManifest/);
  assert.match(videoLoop, /proxies: manifest\.proxies \?\? \{\}/);

  assert.match(viewer, /compositeProfiles\?: Record/);
  assert.match(viewer, /matchingCompositeProfile\([\s\S]*enabledVideoLayerIds,[\s\S]*effectiveRangeHours/);
  assert.match(viewer, /COMPOSITE_FRESHNESS_MINUTES[\s\S]*3: 20[\s\S]*6: 25[\s\S]*12: 40[\s\S]*24: 40[\s\S]*168: 70/);
  assert.match(viewer, /const exactComposite = candidateCompositeManifest\?\.compositeKind === "hybrid-prefix"[\s\S]*usableLegacyExactComposite \?\? usableSidecarComposite/);
  assert.match(viewer, /const needsFullCatalog = compositeUnavailable && legacyUnavailable/);
  assert.match(viewer, /pendingCompositeManifestRef\.current[\s\S]*handleVideoLoopBoundary/);
  assert.match(viewer, /acceptedCompositeGeneration === loadedCompositeManifest\.generation/);
  assert.match(viewer, /retiredStaleComposite[\s\S]*setLoadedCompositeManifest\(null\)/);
  assert.match(viewer, /pendingMediaReadyKeyRef\.current !== readyKey/);
  assert.match(viewer, /pendingOverlayReadyKeyRef\.current !== readyKey/);
  assert.match(viewer, /label: "Prebuilt core \+ layers"/);
  assert.match(viewer, /selectedProxyLayers/);
  assert.match(viewer, /selection\.ids \?\? \[selection\.id\]/);
  assert.match(viewer, /sort\(\(left, right\) => left\.configured\.index - right\.configured\.index\)/);
  assert.match(viewer, /prewarmVideoCompositeSurfaces/);
  assert.match(compositor, /takePrewarmedSurface/);
  assert.match(compositor, /PREWARM_SURFACE_CACHE_BYTES = 8/);
  assert.match(
    viewer,
    /const pendingSelectionKey = pendingSelectionCandidate[\s\S]*exactCompositeSelectionKey\("legacy", pendingSelectionCandidate\)/,
  );
  assert.match(viewer, /onCanPlay=\{\(event\) => \{[\s\S]*HTMLMediaElement\.HAVE_FUTURE_DATA/);
  assert.match(viewer, /key=\{pendingExactCompositeKey\}/);
  assert.match(compositor, /index < plans\.length - 1 \|\| nativeLoop/);
});

test("falls through stale or failed exact profiles without resurrecting failed media", async () => {
  const {
    canRetainLoadedComposite,
    pendingMediaFailureTransition,
    preferredCompositeProfile,
    rememberCompositeMediaFailure,
    rememberFailedKey,
    requiresPendingMediaPreload,
    shouldQueueCompositeHandoff,
  } = await import("../app/video-selection-policy.ts");
  const pointer = (presetId, compositeKind) => ({
    compositeKind,
    presetId,
    layerIds: ["base-dark", "satellite"],
    rangeHours: 3,
    generation: "generation-a",
    manifestPath: `video/${presetId}.json`,
    generatedAt: "2026-08-21T12:10:00Z",
    endValidTime: "2026-08-21T12:10:00Z",
    endSourceTime: "2026-08-21T12:10:00Z",
  });
  const exact = {
    pointer: pointer("exact-v1", "exact"),
    failureKey: "exact-key",
    fresh: true,
  };
  const hybrid = {
    pointer: pointer("weather-smoke-core-v1", "hybrid-prefix"),
    failureKey: "hybrid-key",
    fresh: true,
  };

  assert.equal(preferredCompositeProfile(exact, hybrid, [])?.pointer.presetId, "exact-v1");
  assert.equal(
    preferredCompositeProfile({ ...exact, fresh: false }, hybrid, [])?.pointer.presetId,
    "weather-smoke-core-v1",
  );
  assert.equal(
    preferredCompositeProfile(exact, hybrid, ["exact-key"])?.pointer.presetId,
    "weather-smoke-core-v1",
  );
  assert.equal(preferredCompositeProfile(exact, hybrid, ["exact-key", "hybrid-key"]), null);

  let failedMedia = rememberCompositeMediaFailure({}, "sidecar-key", "sidecar failed");
  failedMedia = rememberCompositeMediaFailure(failedMedia, "legacy-key", "legacy failed");
  assert.deepEqual(failedMedia, {
    "sidecar-key": "sidecar failed",
    "legacy-key": "legacy failed",
  });
  assert.deepEqual(
    rememberFailedKey(rememberFailedKey([], "exact-key"), "hybrid-key"),
    ["exact-key", "hybrid-key"],
  );
  assert.equal(requiresPendingMediaPreload({ manifest: { transport: "hls-ts" } }), false);
  assert.equal(requiresPendingMediaPreload({ manifest: { transport: "progressive-mp4" } }), true);

  const activeHybrid = {
    generation: "hybrid-generation-a",
    productId: "test-product",
    layerId: "satellite",
    track: "live",
    presetId: "weather-smoke-core-v1",
    rangeHours: 3,
  };
  const incomingExact = {
    ...activeHybrid,
    generation: "exact-generation-b",
    presetId: "exact-v1",
  };
  assert.equal(
    canRetainLoadedComposite(activeHybrid, incomingExact, activeHybrid.generation),
    true,
    "an accepted hybrid remains visible while an exact target is loading",
  );
  assert.equal(
    canRetainLoadedComposite(activeHybrid, null, activeHybrid.generation),
    true,
    "an accepted stale profile remains visible until its loop boundary",
  );
  assert.equal(canRetainLoadedComposite(activeHybrid, incomingExact, ""), false);
  assert.equal(
    shouldQueueCompositeHandoff(
      activeHybrid,
      incomingExact,
      activeHybrid.generation,
      true,
    ),
    true,
    "a cross-preset replacement queues behind a proven active circuit",
  );
  assert.equal(
    shouldQueueCompositeHandoff(
      activeHybrid,
      incomingExact,
      activeHybrid.generation,
      false,
    ),
    false,
    "an incompatible old circuit cannot strand a replacement in pending state",
  );

  assert.deepEqual(
    pendingMediaFailureTransition("sidecar", "sidecar-key", "sidecar-profile"),
    {
      discardPendingComposite: true,
      discardPendingVideo: false,
      failedMediaKey: "sidecar-key",
      failedProfileKey: "sidecar-profile",
    },
    "a rejected sidecar is removed so it cannot block the legacy pending source",
  );
  assert.deepEqual(
    pendingMediaFailureTransition("legacy", "legacy-key", "legacy-profile"),
    {
      discardPendingComposite: false,
      discardPendingVideo: false,
      failedMediaKey: "legacy-key",
      failedProfileKey: "",
    },
    "a rejected legacy rendition preserves its base pending video manifest",
  );
});

test("sanitizes legacy and range composites independently", async () => {
  const {
    exactCompositeManifest,
    parseVideoLoopManifest,
  } = await import("../app/video-loop.ts");
  const media = {
    path: "videos/exact.mp4",
    mimeType: "video/mp4",
    codec: "avc1",
    width: 10,
    height: 10,
    byteLength: 1,
    sha256: "abc123",
  };
  const frame = (index, validTime) => ({
    index,
    validTime,
    sourceValidTime: validTime,
    encodedSourceLayer: "satellite",
    sourcePath: `satellite-${index}.webp`,
    sourceFetchedAt: validTime,
    ptsSeconds: index,
    durationSeconds: 1,
    proxyLayers: [],
  });
  const parsed = parseVideoLoopManifest({
    schemaVersion: 2,
    generation: "generation-a",
    generatedAt: "2026-08-21T12:10:00Z",
    productId: "test-product",
    layerId: "satellite",
    track: "live",
    transport: "progressive-mp4",
    cadenceMinutes: 10,
    width: 10,
    height: 10,
    media,
    frames: [
      frame(0, "2026-08-21T12:00:00Z"),
      frame(1, "2026-08-21T12:10:00Z"),
    ],
    proxies: {},
    defaultComposite: {},
    composites: [
      {
        id: "malformed-matching-preset",
        layerIds: ["base-dark", "satellite"],
        mediaViewport: { left: 0, top: 0, width: 1, height: 1 },
      },
      {
        id: "healthy-matching-preset",
        layerIds: ["base-dark", "satellite"],
        mediaViewport: { left: 0, top: 0, width: 1, height: 1 },
        ranges: [{
          hours: 3,
          firstFrame: 0,
          frameCount: 2,
          durationsSeconds: [1, 4],
          boundaryIntervalMultiplier: 4,
          renditions: [{ id: "high", media }],
        }],
      },
    ],
  });

  assert.equal(parsed.defaultComposite, undefined);
  assert.deepEqual(parsed.composites?.map((preset) => preset.id), ["healthy-matching-preset"]);
  assert.doesNotThrow(() => exactCompositeManifest(
    parsed,
    ["base-dark", "satellite"],
    3,
    "high",
  ));
  assert.equal(
    exactCompositeManifest(parsed, ["base-dark", "satellite"], 3, "high")?.presetId,
    "healthy-matching-preset",
  );
});

test("preserves immutable baked source times for hybrid freshness", async () => {
  const {
    compositeLoopVideoManifest,
    parseCompositeLoopManifest,
    videoFrameSourceTimeMap,
  } = await import("../app/video-loop.ts");
  const proxy = {
    path: "video-proxies/model-contours.webp",
    width: 10,
    height: 10,
    byteLength: 1,
    sha256: "def456",
  };
  const media = {
    path: "videos/hybrid.mp4",
    mimeType: "video/mp4",
    codec: "avc1",
    width: 10,
    height: 11,
    contentHeight: 10,
    byteLength: 1,
    sha256: "abc123",
  };
  const hybridFrame = (validTime, radarTime, modelTime) => ({
    validTime,
    sourceValidTime: validTime,
    layerSourceTimes: {
      "base-dark": null,
      satellite: validTime,
      smoke: validTime,
      "radar-rain": radarTime,
    },
    proxyLayers: [{
      id: "model-contours",
      ids: ["model-mslp", "model-hgt500"],
      renderId: "model-contours",
      sourceKey: proxy.path,
      sourceValidTime: modelTime,
      sourceValidTimes: {
        "model-mslp": modelTime,
        "model-hgt500": modelTime,
      },
    }],
    durationSeconds: 1,
  });
  const parsed = parseCompositeLoopManifest({
    schemaVersion: 2,
    compositeKind: "hybrid-prefix",
    generation: "generation-b",
    generatedAt: "2026-08-21T12:10:00Z",
    productId: "test-product",
    domainId: "test-domain",
    layerId: "satellite",
    track: "live",
    presetId: "weather-smoke-core-v1",
    layerIds: ["base-dark", "satellite", "smoke", "radar-rain"],
    bakedLayerIds: ["base-dark", "satellite", "smoke", "radar-rain"],
    eligibleOverlayLayerIds: ["model-mslp", "model-hgt500"],
    rangeHours: 3,
    cadenceMinutes: 10,
    viewport: { left: 0, top: 0, width: 1, height: 1 },
    mediaViewport: { left: 0, top: 0, width: 1, height: 1 },
    endValidTime: "2026-08-21T12:10:00Z",
    endSourceTime: "2026-08-21T12:10:00Z",
    boundaryIntervalMultiplier: 4,
    frames: [
      hybridFrame(
        "2026-08-21T12:00:00Z",
        "2026-08-21T12:00:00Z",
        "2026-08-21T11:00:00Z",
      ),
      hybridFrame(
        "2026-08-21T12:10:00Z",
        "2026-08-21T12:06:00Z",
        "2026-08-21T12:00:00Z",
      ),
    ],
    renditions: [{ id: "high", media }],
    proxies: { [proxy.path]: proxy },
  });
  parsed.satelliteStyle = "layered-daylight-soft-50-v1-test";
  const converted = compositeLoopVideoManifest(parsed, "high");
  assert.equal(converted?.manifest.satelliteStyle, parsed.satelliteStyle);
  assert.ok(converted);
  const finalFrame = converted.manifest.frames[1];
  assert.equal(finalFrame.layerSourceTimes?.["radar-rain"], "2026-08-21T12:06:00Z");

  const sourceTimes = videoFrameSourceTimeMap(finalFrame);
  assert.equal(sourceTimes.get("radar-rain"), Date.parse("2026-08-21T12:06:00Z"));
  assert.equal(sourceTimes.get("model-mslp"), Date.parse("2026-08-21T12:00:00Z"));
  assert.equal(sourceTimes.get("model-hgt500"), Date.parse("2026-08-21T12:00:00Z"));
  assert.equal(
    Date.parse("2026-08-21T12:00:00Z") > (sourceTimes.get("radar-rain") ?? -Infinity) + 1_000,
    false,
  );
});

test("exposes stable layer-control targets for deterministic toggles", async () => {
  const viewer = await readFile(new URL("../app/radar-viewer.tsx", import.meta.url), "utf8");
  assert.match(viewer, /htmlFor=\{`layer-\$\{product\.id\}-\$\{layer\.id\}`\}/);
  assert.match(viewer, /aria-label=\{layerControlLabel\(layer\.id\)\}/);
  assert.match(viewer, /data-layer-id=\{layer\.id\}/);
  assert.match(viewer, /id=\{`layer-\$\{product\.id\}-\$\{layer\.id\}`\}/);
  assert.match(viewer, /data-layer-id="radar-rain"|data-layer-id=\{layer\.id\}/);
  assert.match(viewer, /window\.localStorage\.setItem\(VIEWER_PREFERENCES_KEY/);
  assert.match(viewer, /effectiveRangeHours\}h-/);
  assert.match(viewer, /live-edge\.json/);
  assert.match(viewer, /live-edge-layer/);
  assert.match(viewer, /liveEdgeHostRef\.current\.hidden = !isHotEdge/);
  assert.match(viewer, /className="live-edge-host" hidden=\{!showLiveEdge\}/);
  assert.doesNotMatch(viewer, /visibility: showLiveEdge \? "visible" : "hidden"/);
  assert.match(viewer, /const resetToNewestFrame = useCallback/);
  assert.match(viewer, /presentedVideoIndexRef\.current = NEWEST_FRAME/);
  assert.match(viewer, /const selectFrame = useCallback[\s\S]*?presentedVideoIndexRef\.current = index;[\s\S]*?setFrameIndex\(index\)/);
  assert.match(viewer, /onChange=\{\(event\) => selectFrame\(Number\(event\.target\.value\)\)\}/);
  assert.match(viewer, /setRangeHours\(hours\); resetToNewestFrame\(\)/);
  assert.match(viewer, /key=\{`status-\$\{product\.id\}-\$\{effectiveRangeHours\}h-\$\{videoModeReady \? "video" : "images"\}`\}/);
});

test("renders weather-app lightning bolts and wildfire flames from point frames", async () => {
  const viewer = await readFile(new URL("../app/radar-viewer.tsx", import.meta.url), "utf8");
  const pointData = await readFile(new URL("../app/point-data.ts", import.meta.url), "utf8");
  const styles = await readFile(new URL("../app/globals.css", import.meta.url), "utf8");
  assert.match(viewer, /"lightning-trail"\) return "lightning-points"/);
  assert.match(viewer, /"glm-lightning-trail"\) return "glm-lightning-points"/);
  assert.match(viewer, /"hotspots"\) return "hotspot-points"/);
  assert.match(viewer, /"active-fire-points"/);
  assert.match(viewer, /pointFrameReferences\([\s\S]*6 \* 60/);
  assert.match(viewer, /<ZapIcon \/>/);
  assert.match(viewer, /<FlameIcon highlighted \/>/);
  assert.match(viewer, /candidate\.pointReferences\.forEach\(\(reference\) => preloadPointFrame/);
  assert.match(viewer, /<LightningCanvas/);
  assert.match(viewer, /RASTER_LIGHTNING_OVERLAYS = true/);
  assert.match(viewer, /RASTER_FIRE_OVERLAYS = true/);
  assert.match(viewer, /derived lightning trails are compact transparent PNGs/);
  assert.match(viewer, /<FireCanvas/);
  assert.match(viewer, /data-marker-count=\{markers\.length\}/);
  assert.match(viewer, /lookaheadCount = 3/);
  assert.match(viewer, /preloadImageFrame/);
  assert.match(viewer, /lightningUrls/);
  assert.doesNotMatch(viewer, /&& !LIGHTNING_CONTROLLERS\.has\(layer\.id\)/);
  assert.match(viewer, /targetDomain === "north-pacific"/);
  assert.match(viewer, /viewportPlacement\(BC_ON_NORTH_AMERICA, viewport\)/);
  assert.match(viewer, /active-fire-marker/);
  assert.match(viewer, /clusterNotableFires/);
  assert.match(viewer, /status: Math\.max\(\.\.\.group\.map\(\(marker\) => marker\.status\)\)/);
  assert.match(viewer, /const activeColours = \["#ff8a4f", "#53be69", "#f4c73f", "#ef5239"\]/);
  assert.match(viewer, /U\.S\. \/ unavailable/);
  assert.match(viewer, /context\.fillText\(String\(marker\.count\)/);
  assert.match(viewer, /BCWS Wildfire of Note/);
  assert.match(viewer, /U\.S\. current ICS-209 large incident/);
  assert.match(viewer, /highlight === 0/);
  assert.doesNotMatch(viewer, /sizeHectares < 5_000|sizeHectares >= 5_000/);
  assert.match(viewer, /hotspot-fire-marker/);
  assert.match(viewer, /className="point-symbol-layer fire-canvas"/);
  assert.match(viewer, /Medium\/low-confidence smoke tint/);
  assert.match(viewer, /ecccFallbackPointReferences/);
  assert.match(viewer, /layerId === "westwx-visir"\) return "WestWX VIS\/IR"/);
  assert.doesNotMatch(viewer, /layerId === "daynight"/);
  assert.match(viewer, /pointDomain = domain\?\.layers\["active-fire-points"\]/);
  assert.match(viewer, /targetDomain === "north-america" \|\| targetDomain === "north-pacific"/);
  assert.doesNotMatch(viewer, /latestRollingPointFrameReferences/);
  assert.match(viewer, /resilientActiveFireFrameReferences/);
  assert.match(viewer, /usesRasterLightning\(product\)/);
  assert.match(viewer, /usesRasterFire\(product\)/);
  assert.match(viewer, /`\$\{baseId\}-region-\$\{regionKey\}`/);
  assert.match(viewer, /stageAligned: renderedLayerId\.includes\("-region-"\)/);
  assert.doesNotMatch(viewer, /lightning-arrival-layer/);
  assert.match(viewer, /usesRasterFire\(product\) && recipe\.id === "hotspots"/);
  assert.match(viewer, /createRadialGradient/);
  assert.match(viewer, /layerId\.startsWith\("westwx-"\)/);
  assert.match(pointData, /coordinateSpace\.origin === "top-left"/);
  assert.match(styles, /\.lightning-marker\.age-0/);
  assert.match(styles, /\.fire-marker\.age-2/);
  assert.match(styles, /\.active-fire-marker\.fire-notable/);
  assert.match(styles, /\.fire-count/);
  assert.match(styles, /\.hotspot-fire-marker svg/);
  assert.match(styles, /\.eccc-north-fallback/);
  assert.doesNotMatch(styles, /\.lightning-arrival-layer/);
  assert.doesNotMatch(styles, /lightning-raster-arrival/);
  assert.match(styles, /\.transmission-symbol[\s\S]*?border-top: 2px solid #fff/);
  assert.match(styles, /\.lightning-marker\.age-3 \{ color: #f6d451/);
});

test("keeps a compact desktop control rail and gives the map the remaining width", async () => {
  const viewer = await readFile(new URL("../app/radar-viewer.tsx", import.meta.url), "utf8");
  const styles = await readFile(new URL("../app/globals.css", import.meta.url), "utf8");
  assert.match(styles, /\.app-shell\s*\{[\s\S]*?width: 100%/);
  assert.match(styles, /\.app-shell\s*\{[\s\S]*?grid-template-columns: clamp\(195px, 14.25vw, 225px\) minmax\(0, 1fr\)/);
  assert.match(styles, /\.viewer-grid\s*\{[\s\S]*?display: contents/);
  assert.match(styles, /\.map-column\s*\{[\s\S]*?display: contents/);
  assert.match(styles, /\.map-stage\s*\{[\s\S]*?grid-column: 2/);
  assert.match(styles, /\.map-stage\s*\{[\s\S]*?place-self: center/);
  assert.match(styles, /\.legend-rail\s*\{[\s\S]*?grid-column: 1/);
  assert.match(styles, /\.legend-rail\s*\{[\s\S]*?overflow: hidden/);
  assert.match(styles, /\.timeline-scrubber\s*\{[\s\S]*?grid-column: 1 \/ -1/);
  assert.match(styles, /width: min\(100%, var\(--map-max-width/);
  assert.match(viewer, /"--map-max-width": `calc\(\$\{mapAspect \* 100\}dvh/);
  assert.match(styles, /\.sidebar-layer-controls/);
  assert.match(styles, /\.layers-popover\s*\{[\s\S]*?position: absolute;[\s\S]*?inset: 0/);
  assert.match(styles, /\.layer-selector:hover \.layers-popover/);
  assert.match(viewer, /event\.currentTarget\.contains\(focused\)/);
  assert.match(viewer, /focused\.blur\(\)/);
  assert.match(styles, /\.product-switcher \.selector-options,[\s\S]*?\.range-selector \.selector-options\s*\{[\s\S]*?bottom: calc\(100% - 1px\)/);
  assert.match(styles, /\.video-surface-layer canvas\[hidden\]\s*\{[\s\S]*?display: none/);
  assert.match(styles, /\.product-switcher \.product-button,[\s\S]*?\.range-selector \.range-button\s*\{[\s\S]*?width: 100%/);
  assert.match(styles, /\.legend-content\s*\{[\s\S]*?border: 1px solid var\(--border-strong\)/);
  assert.doesNotMatch(styles, /\.active-layer-list\s*\{/);
  assert.match(styles, /\.product-switcher \.selector-current,[\s\S]*?\.range-selector \.selector-current\s*\{[\s\S]*?width: 100%/);
  assert.doesNotMatch(viewer, /activeLayerLabels\.map\(\(label\) =>/);
  assert.doesNotMatch(viewer, /className="active-layer-item"/);
  assert.match(viewer, /aria-label=\{`Region: \$\{product\.shortTitle\}`\}/);
  assert.match(viewer, /aria-label=\{`Time span:/);
  assert.doesNotMatch(viewer, /Mixed freshness|live-summary|freshnessClock/);
  assert.match(viewer, /product-switcher/);
  assert.match(viewer, /className="sources-drawer"/);
});

test("ships a runtime data configuration", async () => {
  const viewer = await readFile(new URL("../app/radar-viewer.tsx", import.meta.url), "utf8");
  const styles = await readFile(new URL("../app/globals.css", import.meta.url), "utf8");
  const config = JSON.parse(await readFile(new URL("../public/config.json", import.meta.url), "utf8"));
  assert.equal(typeof config.catalogIndexUrl, "string");
  assert.equal(typeof config.catalogUrl, "string");
  assert.match(viewer, /config\.catalogIndexUrl, config\.fallbackCatalogUrl, config\.catalogUrl/);
  assert.match(viewer, /catalog\?\.catalogMode !== "index"/);
  assert.match(viewer, /Retrying automatically/);
  assert.match(viewer, /window\.setTimeout\(\(\) =>/);
  assert.match(viewer, /Catalog endpoints failed/);
  assert.match(styles, /@media \(max-width: 840px\)[\s\S]*\.product-switcher \.selector-options,[\s\S]*top: calc\(100% - 1px\)/);
  await access(new URL("../out/config.json", import.meta.url));
  await access(new URL("../out/demo/catalog.json", import.meta.url));
  const demo = JSON.parse(await readFile(new URL("../public/demo/catalog.json", import.meta.url), "utf8"));
  assert.match(demo.assetBaseUrl, /^https:\/\//);
  const southCoast = demo.products.find((product) => product.id === "bc-south-coast-overlay");
  assert.equal(southCoast.title, "South Coast");
  assert.equal(southCoast.shortTitle, "South Coast");
  assert.deepEqual(southCoast.viewport, { left: 0.4923, top: 0.6929, width: 0.1612, height: 0.1362 });
  assert.equal(demo.domains.bc.layers.hotspots.maxAgeMinutes, 360);
  assert.equal(demo.domains.bc.layers["hotspots-region-south-coast"].maxAgeMinutes, 360);
  assert.ok(demo.domains.bc.layers["raw-visir"].frames.length > 0);
  const overlay = demo.products.find((product) => product.id === "bc-large-overlay");
  const small = demo.products.find((product) => product.id === "bc-small-overlay");
  assert.equal(overlay.shortTitle, "BC XL");
  assert.equal(small.shortTitle, "BC");
  assert.equal(small.anchorLayer, "eccc-geocolor");
  assert.equal(small.frameIntervalMinutes, 10);
  assert.equal(small.dayFrameIntervalMinutes, 30);
  assert.equal(small.archiveFrameIntervalMinutes, 60);
  assert.equal(small.maxHours, 168);
  assert.deepEqual(overlay.viewport, { left: 0, top: 0.05, width: 1, height: 0.9 });
  assert.deepEqual(small.viewport, { left: 0.16404, top: 0.22489, width: 0.670919, height: 0.581179 });
  assert.equal(overlay.anchorLayer, "eccc-geocolor");
  assert.equal(overlay.layers.find((layer) => layer.id === "eccc-geocolor").defaultEnabled, true);
  assert.equal(overlay.layers.some((layer) => layer.id === "daynight"), false);
  assert.equal(overlay.layers.some((layer) => layer.id === "ir"), false);
  assert.equal(overlay.layers.find((layer) => layer.id === "convective").optional, true);
  assert.equal(overlay.layers.find((layer) => layer.id === "hotspots").optional, true);
  assert.equal(overlay.layers.find((layer) => layer.id === "hotspots").defaultEnabled, true);
  assert.equal(overlay.layers.find((layer) => layer.id === "raw-ir").choiceGroup, "satellite");
  assert.equal(overlay.layers.find((layer) => layer.id === "raw-visir").controlId, "noaa-visir");
  assert.equal(overlay.layers.find((layer) => layer.id === "raw-ir").controlId, "noaa-ir");
  assert.equal(overlay.layers.find((layer) => layer.id === "convective").controlSection, "regional-satellite");
  assert.equal(overlay.layers.find((layer) => layer.id === "lightning-trail").controlId, "lightning");
  assert.deepEqual(
    overlay.layers.filter((layer) => layer.choiceGroup === "satellite").map((layer) => layer.id),
    ["eccc-geocolor", "raw-visir", "raw-ir", "convective", "snowfog"],
  );
  assert.equal(overlay.layers.find((layer) => layer.id === "raw-visir").defaultEnabled, false);
  assert.match(viewer, /layerId === "eccc-geocolor"\) return "Enhanced MSC GeoColour"/);
  assert.equal(overlay.layers.find((layer) => layer.id === "snowfog").defaultEnabled, false);
  assert.equal(overlay.layers.find((layer) => layer.id === "model-hgt500").defaultEnabled, true);
  assert.equal(overlay.layers.find((layer) => layer.id === "model-mslp").optional, true);
  assert.equal(overlay.legends.includes("model-hgt500"), false);
  assert.equal(overlay.legends.includes("model-mslp"), false);
  assert.match(viewer, /MSLP \+ 500 hPa/);
  assert.match(viewer, /ECMWF IFS Control/);
  assert.equal(demo.products.some((product) => product.group === "Snow / fog"), false);
  assert.equal(overlay.layers.find((layer) => layer.id === "ptype").choiceGroup, "precipitation");
  assert.equal(demo.domains.bc.staticLayers.watersheds.path, "static/bc/bch-watersheds.png");
  assert.match(viewer, /\["watersheds", "transmission-lines", "boundaries"\]\.includes\(recipe\.id\)/);
  assert.match(viewer, /`\$\{recipe\.id\}-region-\$\{regionKey\}`/);
  assert.match(viewer, /stageAligned: regionalStaticId\.includes\("-region-"\)/);
  assert.equal(demo.domains.bc.staticLayers["transmission-lines"].path, "static/bc/transmission-lines.png");
  assert.equal(overlay.legends.includes("transmission-lines"), true);
  assert.match(overlay.notes.join(" "), /54-polygon BC Hydro boundary source/);
  assert.equal(demo.products.some((product) => product.id === "bc-lightning"), false);
  assert.equal(demo.products.some((product) => product.id === "north-america-overlay"), true);
  assert.equal(demo.products.some((product) => product.id === "north-pacific-overlay"), true);
  const pacificWna = demo.products.find((product) => product.id === "pacific-wna-overlay");
  assert.equal(pacificWna, undefined);
  const northAmerica = demo.products.find((product) => product.id === "north-america-overlay");
  const northPacific = demo.products.find((product) => product.id === "north-pacific-overlay");
  assert.equal(northPacific.shortTitle, "Pacific");
  assert.equal(demo.domains["north-pacific"].title, "Pacific");
  assert.equal(northAmerica.shortTitle, "E Pac/NA");
  assert.equal(northAmerica.anchorLayer, "raw-visir");
  assert.equal(northAmerica.frameIntervalMinutes, 20);
  assert.equal(northAmerica.dayFrameIntervalMinutes, 30);
  assert.equal(northAmerica.archiveFrameIntervalMinutes, 60);
  assert.deepEqual(northAmerica.viewport, { left: 0, top: 0.1763, width: 0.86, height: 0.78 });
  assert.deepEqual(
    northAmerica.layers.filter((layer) => layer.choiceGroup === "satellite").map((layer) => layer.id),
    ["raw-visir", "westwx-ir"],
  );
  assert.equal(northAmerica.layers.find((layer) => layer.id === "raw-visir").controlId, "noaa-visir");
  assert.equal(northAmerica.layers.find((layer) => layer.id === "westwx-ir").controlId, "noaa-ir");
  assert.equal(northAmerica.layers.find((layer) => layer.id === "glm-lightning-trail").controlId, "lightning");
  assert.match(viewer, /normalizeLayerChoices/);
  assert.match(viewer, /if \(controlId !== "model-contours"\) continue/);
  assert.doesNotMatch(viewer, /if \(!controlId\) continue;[\s\S]{0,500}sharedControls\.set/);
  assert.match(viewer, /Additional BC satellite/);
  assert.doesNotMatch(viewer, /Additional MSC\/ECCC satellite views are available/);
  assert.equal(northAmerica.layers.find((layer) => layer.id === "hotspots").defaultEnabled, true);
  assert.equal(northAmerica.layers.find((layer) => layer.id === "model-hgt500").optional, true);
  assert.equal(northAmerica.legends.includes("hotspots"), true);
  assert.equal(northPacific.anchorLayer, "raw-visir");
  assert.equal(northPacific.frameIntervalMinutes, 20);
  assert.match(viewer, /"lightning-hour"/);
  assert.match(viewer, /"glm-lightning-hour"/);
  assert.deepEqual(northPacific.viewport, { left: 0, top: 0.075936, width: 0.77, height: 0.91 });
  assert.equal(northPacific.layers.find((layer) => layer.id === "ptype").choiceGroup, "precipitation");
  assert.equal(northPacific.layers.find((layer) => layer.id === "hotspots").defaultEnabled, false);
  assert.ok(
    overlay.layers.findIndex((layer) => layer.id === "lightning-trail")
      > overlay.layers.findIndex((layer) => layer.id === "transmission-lines"),
  );
  assert.ok(
    overlay.layers.findIndex((layer) => layer.id === "hotspots")
      > overlay.layers.findIndex((layer) => layer.id === "watersheds"),
  );
  assert.ok(
    overlay.layers.findIndex((layer) => layer.id === "model-mslp")
      > overlay.layers.findIndex((layer) => layer.id === "hotspots"),
  );
  assert.ok(
    northPacific.layers.findIndex((layer) => layer.id === "glm-lightning-trail")
      > northPacific.layers.findIndex((layer) => layer.id === "transmission-lines"),
  );
  assert.equal(
    northPacific.layers.find((layer) => layer.id === "lightning-trail").enabledWith,
    "glm-lightning-trail",
  );
  assert.ok(
    northPacific.layers.findIndex((layer) => layer.id === "model-mslp")
      < northPacific.layers.findIndex((layer) => layer.id === "model-hgt500"),
  );
  assert.ok(
    northPacific.layers.findIndex((layer) => layer.id === "model-mslp")
      > northPacific.layers.findIndex((layer) => layer.id === "hotspots"),
  );
});

test("deploy workflow uses the GitHub Pages artifact flow", async () => {
  const workflow = await readFile(new URL("../.github/workflows/pages.yml", import.meta.url), "utf8");
  assert.match(workflow, /npm run build:pages/);
  assert.match(workflow, /actions\/upload-pages-artifact@v3/);
  assert.match(workflow, /actions\/deploy-pages@v4/);
});

test("prefers buffered HLS on every capable browser, with native-only fallback", () => {
  // Hls.isSupported() includes iPad MediaSource and iOS ManagedMediaSource.
  // Safari/Chrome/request-desktop labels must not override these capabilities.
  assert.equal(selectHlsEngine(true, true), "hls-js");
  assert.equal(selectHlsEngine(false, true), "hls-js");
  assert.equal(selectHlsEngine(true, false), "native");
  assert.equal(selectHlsEngine(false, false), "unavailable");
});

test("native HLS failures reach the fallback and expose touch-accessible retry", async () => {
  const stage = await readFile(new URL("../app/video-composite-stage.tsx", import.meta.url), "utf8");
  const viewer = await readFile(new URL("../app/radar-viewer.tsx", import.meta.url), "utf8");
  assert.match(stage, /hlsEngineRef.current === "hls-js"/);
  assert.match(viewer, /Retry prebuilt loop/);
  assert.match(viewer, /setFailedCompositeProfiles\(\[\]\)/);
  assert.match(viewer, /setFailedCompositeMedia\(\{\}\)/);
});

test("an open viewer never rolls back to an older recovery catalog", async () => {
  const { catalogGenerationIsOlder } = await import("../app/video-selection-policy.ts");
  const current = "2026-09-08T22:00:00Z";
  assert.equal(catalogGenerationIsOlder("2026-09-08T21:00:00Z", current), true);
  assert.equal(catalogGenerationIsOlder(current, current), false);
  assert.equal(catalogGenerationIsOlder("2026-09-08T22:01:00Z", current), false);
  assert.equal(catalogGenerationIsOlder(current, ""), false);
});

test("manifest loading recovers transient errors without retrying malformed data", async () => {
  const { fetchManifestJson } = await import("../app/video-loop.ts");
  const caches = [], pauses = [];
  let calls = 0;
  const fetcher = async (_url, options) => {
    caches.push(options.cache);
    calls += 1;
    if (calls === 1) throw new TypeError("Failed to fetch");
    if (calls === 2) return new Response("busy", { status: 503 });
    return Response.json({ generation: "still-valid" });
  };
  assert.deepEqual(await fetchManifestJson("https://example.test/manifest", "Composite manifest", fetcher,
    async (ms) => { pauses.push(ms); }), { generation: "still-valid" });
  assert.deepEqual(caches, ["force-cache", "reload", "reload"]);
  assert.deepEqual(pauses, [1000, 2000]);
  for (const status of [403, 404, 429]) {
    let count = 0;
    await assert.rejects(fetchManifestJson("https://example.test/manifest", "Composite manifest",
      async () => { count += 1; return new Response("no", { status }); }, async () => {}));
    assert.equal(count, status === 403 ? 1 : 3);
  }
  let invalidCalls = 0;
  await assert.rejects(fetchManifestJson("https://example.test/manifest", "Composite manifest",
    async () => { invalidCalls += 1; return new Response("invalid JSON"); }, async () => {}), SyntaxError);
  assert.equal(invalidCalls, 1);
});


test("enhanced BC XL loops keep the encoded final frame instead of an untreated live edge", async () => {
  const { uniformCloudStyleProfile, permitsLiveEdgeReplacement } = await import("../app/video-selection-policy.ts");
  for (const hours of [3, 6, 12, 24, 168]) assert.equal(uniformCloudStyleProfile("bc-large-overlay", "eccc-geocolor", hours), true);
  assert.equal(uniformCloudStyleProfile("bc-small-overlay", "eccc-geocolor", 3), true);
  assert.equal(uniformCloudStyleProfile("bc-large-overlay", "raw-ir", 3), false);
  for (const product of ["north-pacific-overlay", "north-america-overlay"]) {
    for (const hours of [12, 24, 168]) assert.equal(uniformCloudStyleProfile(product, "raw-visir", hours), true);
    assert.equal(uniformCloudStyleProfile(product, "raw-ir", 12), false);
  }
  assert.equal(permitsLiveEdgeReplacement({ satelliteStyle: "layered-daylight-soft-50-v1-test" }), false);
  assert.equal(permitsLiveEdgeReplacement({}), true);
  const viewer = await readFile(new URL("../app/radar-viewer.tsx", import.meta.url), "utf8");
  assert.match(viewer, /if \(!permitsLiveEdgeReplacement\(playbackVideoManifest\)/);
});


test("decoded-frame dimensions validate BC XL independently of provisional iPad display metadata", async () => {
  const expected = { width: 1920, height: 1342 };
  assert.equal(decodedVideoDimensionsError({ width: 1920, height: 1342 }, expected), null);
  for (const frame of [
    { width: 1920, height: 1080 }, // a genuinely different media aspect
    { width: 1280, height: 894 }, // a different encoded rendition
    { width: 1920, height: 1326 }, // missing encoded clock strip
    { width: 0, height: 0 },
  ]) {
    assert.equal(decodedVideoDimensionsError(frame, expected),
      `Decoded video dimensions ${frame.width}×${frame.height} do not match its manifest (1920×1342).`);
  }
  const stage = await readFile(new URL("../app/video-composite-stage.tsx", import.meta.url), "utf8");
  const metadataHandler = stage.slice(stage.indexOf("const onMetadata = () => {"), stage.indexOf("const onError = () => {"));
  assert.doesNotMatch(metadataHandler, /fail\(|videoWidth !==|videoHeight !==/);
  assert.match(metadataHandler, /seekToIndexRef.current/);
  assert.match(stage, /requestVideoFrameCallback[\s\S]*?decodedVideoDimensionsError\(metadata, manifest.media\)[\s\S]*?if \(dimensionError\) \{[\s\S]*?return;[\s\S]*?handleVideoFrame\(metadata.mediaTime\)/);
});


test("legacy prebuilt bundles expose selectable menu entries without fetching every manifest", async () => {
  const { videoPrebuiltPointers } = await import("../app/video-loop.ts");
  const bundle = {
    generation: "archive-generation", manifestPath: "video-manifests/pacific/archive.json",
    composites: [{presetId: "default", layerIds: ["raw-visir", "radar-rain"], rangeHours: 168,
      generatedAt: "2026-09-11T18:30:00Z", endValidTime: "2026-09-11T18:00:00Z",
      endSourceTime: "2026-09-11T18:00:00Z", cadenceMinutes: 180}],
  };
  assert.deepEqual(videoPrebuiltPointers(bundle), [{...bundle.composites[0],
    generation: bundle.generation, manifestPath: bundle.manifestPath}]);
  assert.deepEqual(videoPrebuiltPointers({...bundle, composites: [null, {rangeHours: 168}]}), []);
  assert.deepEqual(videoPrebuiltPointers({generation: "old", manifestPath: "old.json"}), []);
});


test("full prebuilt frames do not claim missing fires or lightning are present", async () => {
  const { compositeLoopVideoManifest, videoFrameSourceTimeMap } = await import("../app/video-loop.ts");
  const time = "2026-09-14T12:00:00Z";
  const converted = compositeLoopVideoManifest({
    generation: "missing-field-regression", generatedAt: time,
    productId: "test", domainId: "test", layerId: "satellite", track: "live",
    presetId: "operational-default-v1", layerIds: ["satellite", "hotspots", "lightning-trail"],
    rangeHours: 3, cadenceMinutes: 10,
    viewport: {left: 0, top: 0, width: 1, height: 1},
    renditions: [{id: "high", media: {path: "videos/test.mp4", width: 10, height: 11, contentHeight: 10}}],
    frames: [null, time].map(sourceTime => ({
      validTime: time, sourceValidTime: time, durationSeconds: 1,
      layerSourceTimes: {satellite: time, "base-dark": null, hotspots: sourceTime, "lightning-trail": sourceTime},
    })),
  });
  assert.ok(converted);
  const [missing, available] = converted.manifest.frames;
  assert.deepEqual(missing.proxyLayers.map(layer => layer.id), ["satellite"]);
  assert.equal(videoFrameSourceTimeMap(missing).has("hotspots"), false);
  assert.equal(videoFrameSourceTimeMap(missing).has("lightning-trail"), false);
  assert.equal(videoFrameSourceTimeMap(available).has("hotspots"), true);
  assert.equal(videoFrameSourceTimeMap(available).has("lightning-trail"), true);
});

test("frame exports use portable region and unambiguous UTC filenames", async () => {
  const { frameExportFilename } = await import("../app/frame-export.ts");
  assert.equal(frameExportFilename("Pacific/WNA", "2026-09-14T03:10:00Z"), "radar-sat-pacific-wna-20260914T031000Z.png");
  assert.equal(frameExportFilename("BC XL", "2026-09-13T20:10:00-07:00"), "radar-sat-bc-xl-20260914T031000Z.png");
  assert.throws(() => frameExportFilename("BC XL", ""), /valid timestamp/);
});

test("Safari image exports preserve colour filtering order and alpha", async () => {
  const { applyColourFilter } = await import("../app/frame-export.ts");
  const pixels = new Uint8ClampedArray([200, 100, 50, 80, 255, 255, 255, 255]);
  applyColourFilter(pixels, "saturate(0) brightness(0.5) contrast(1)");
  assert.deepEqual([...pixels], [59, 59, 59, 80, 128, 128, 128, 255]);
  const identity = new Uint8ClampedArray([40, 180, 220, 0]);
  applyColourFilter(identity, "saturate(1) brightness(1) contrast(1)");
  assert.deepEqual([...identity], [40, 180, 220, 0]);
});


test("short windows reuse the 24-hour media timestamps instead of rebasing to zero", async () => {
  const { selectVideoFrames, videoFrameAtMediaTime } = await import("../app/video-loop.ts");
  const start = Date.UTC(2026, 11, 18);
  const frames = Array.from({ length: 49 }, (_unused, i) => ({
    ptsSeconds: i / 5,
    validTime: new Date(start + i * 30 * 60_000).toISOString(),
  }));
  for (const hours of [6, 12, 24]) {
    const plan = selectVideoFrames({ frames }, hours);
    assert.equal(plan[0], frames[48 - 2 * hours]);
    assert.equal(plan.at(-1), frames[48]);
    assert.equal(videoFrameAtMediaTime(plan, plan[0].ptsSeconds), 0);
    assert.equal(videoFrameAtMediaTime(plan, frames[48].ptsSeconds), plan.length - 1);
  }
});
