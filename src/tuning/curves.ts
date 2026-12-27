import { BridgeError } from "../types/protocol.js";
import type { VprController, VprPointEvent, VprVocalPart } from "../types/vpr.js";

/**
 * VOCALOID6 控制器值域与区间局部曲线变换引擎。
 * 所有修改严格限定在 [rangeStartTick, rangeEndTick] 区间内，绝不误伤区间外原有手调点。
 */

export interface ControllerSpec {
  name: string;
  min: number;
  max: number;
  defaultValue: number;
  trackScope: "ai" | "classic" | "both";
}

export const CONTROLLER_SPECS: Record<string, ControllerSpec> = {
  // AI 轨 S5 表现力曲线（实测含 s5Air 等）
  s5Air: { name: "s5Air", min: -100, max: 100, defaultValue: 0, trackScope: "ai" },
  s5Expression: { name: "s5Expression", min: 0, max: 100, defaultValue: 50, trackScope: "ai" },
  s5Character: { name: "s5Character", min: -100, max: 100, defaultValue: 0, trackScope: "ai" },
  // 经典轨 11 种标准曲线（也兼容部分 AI 轨读取）
  dynamics: { name: "dynamics", min: 0, max: 127, defaultValue: 64, trackScope: "both" },
  brightness: { name: "brightness", min: 0, max: 127, defaultValue: 64, trackScope: "classic" },
  clearness: { name: "clearness", min: 0, max: 127, defaultValue: 0, trackScope: "classic" },
  pitchBend: { name: "pitchBend", min: -8192, max: 8191, defaultValue: 0, trackScope: "both" },
  pitchBendSens: { name: "pitchBendSens", min: 0, max: 24, defaultValue: 2, trackScope: "both" },
  portamento: { name: "portamento", min: 0, max: 127, defaultValue: 64, trackScope: "classic" },
  breathiness: { name: "breathiness", min: 0, max: 127, defaultValue: 0, trackScope: "classic" },
  character: { name: "character", min: -127, max: 127, defaultValue: 0, trackScope: "classic" },
  air: { name: "air", min: 0, max: 127, defaultValue: 0, trackScope: "classic" },
  exciter: { name: "exciter", min: -127, max: 127, defaultValue: 0, trackScope: "classic" },
  growl: { name: "growl", min: 0, max: 127, defaultValue: 0, trackScope: "classic" },
};

export function clampControllerValue(name: string, value: number): number {
  const spec = CONTROLLER_SPECS[name];
  if (!spec) {
    return Math.round(value);
  }
  return Math.max(spec.min, Math.min(spec.max, Math.round(value)));
}

/** 线性插值读取曲线在指定 tick 的估计值 */
export function evaluateCurveAt(
  events: VprPointEvent[],
  tick: number,
  defaultValue: number,
): number {
  if (events.length === 0) return defaultValue;
  const sorted = [...events].sort((a, b) => a.pos - b.pos);
  const first = sorted[0]!;
  if (tick <= first.pos) return first.value;
  const last = sorted[sorted.length - 1]!;
  if (tick >= last.pos) return last.value;

  for (let i = 0; i < sorted.length - 1; i++) {
    const a = sorted[i]!;
    const b = sorted[i + 1]!;
    if (tick >= a.pos && tick <= b.pos) {
      if (b.pos === a.pos) return b.value;
      const ratio = (tick - a.pos) / (b.pos - a.pos);
      return a.value + (b.value - a.value) * ratio;
    }
  }
  return defaultValue;
}

export interface CurveSummaryResult {
  controllerName: string;
  spec: ControllerSpec | null;
  totalEventsInPart: number;
  rangeStartTick: number;
  rangeEndTick: number;
  eventsInRangeCount: number;
  min: number | null;
  max: number | null;
  mean: number | null;
  events?: VprPointEvent[];
  samples?: VprPointEvent[];
}

export function queryPartCurve(
  part: VprVocalPart,
  controllerName: string,
  options?: {
    rangeStartTick?: number;
    rangeEndTick?: number;
    sampleStepTicks?: number;
    includeRawEvents?: boolean;
  },
): CurveSummaryResult {
  const spec = CONTROLLER_SPECS[controllerName] ?? null;
  const ctrl = (part.controllers ?? []).find((c) => c.name === controllerName);
  const allEvents = ctrl ? [...ctrl.events].sort((a, b) => a.pos - b.pos) : [];
  const start = Math.max(0, Math.round(options?.rangeStartTick ?? 0));
  const end = Math.max(start, Math.round(options?.rangeEndTick ?? part.duration ?? 0));

  const inRange = allEvents.filter((e) => e.pos >= start && e.pos <= end);
  let min: number | null = null;
  let max: number | null = null;
  let mean: number | null = null;

  if (inRange.length > 0) {
    min = Math.min(...inRange.map((e) => e.value));
    max = Math.max(...inRange.map((e) => e.value));
    mean = Number((inRange.reduce((s, e) => s + e.value, 0) / inRange.length).toFixed(2));
  }

  const res: CurveSummaryResult = {
    controllerName,
    spec,
    totalEventsInPart: allEvents.length,
    rangeStartTick: start,
    rangeEndTick: end,
    eventsInRangeCount: inRange.length,
    min,
    max,
    mean,
  };

  if (options?.includeRawEvents !== false) {
    res.events = inRange;
  }

  if (options?.sampleStepTicks && options.sampleStepTicks > 0 && end > start) {
    const step = Math.max(30, Math.round(options.sampleStepTicks));
    const samples: VprPointEvent[] = [];
    const defVal = spec?.defaultValue ?? 0;
    for (let t = start; t <= end && samples.length < 256; t += step) {
      samples.push({
        pos: t,
        value: Math.round(evaluateCurveAt(allEvents, t, defVal)),
      });
    }
    res.samples = samples;
  }

  return res;
}

export type CurveTransformOp =
  | { mode: "clear" }
  | { mode: "replace"; events: VprPointEvent[] }
  | {
      mode: "ramp";
      startValue: number;
      endValue: number;
      stepTicks?: number;
      curveShape?: "linear" | "ease_in_out" | "exp";
    }
  | {
      mode: "offset";
      delta?: number;
      scale?: number;
      stepTicksIfEmpty?: number;
    }
  | {
      mode: "smooth";
      windowSize?: number;
      simplifyTolerance?: number;
    };

/**
 * 对 Part 内指定控制器在 [rangeStartTick, rangeEndTick] 区间执行局部曲线变换，
 * 区间外原有手调曲线点 100% 保持原样。
 */
export function transformPartCurve(
  part: VprVocalPart,
  controllerName: string,
  rangeStartTick: number,
  rangeEndTick: number,
  op: CurveTransformOp,
): { beforeInRange: number; afterInRange: number; totalEvents: number } {
  const start = Math.max(0, Math.round(rangeStartTick));
  const end = Math.round(rangeEndTick);
  if (end < start) {
    throw new BridgeError("INVALID_ARGS", `曲线区间无效: rangeEndTick (${end}) < rangeStartTick (${start})`);
  }

  if (!Array.isArray(part.controllers)) {
    part.controllers = [];
  }

  let ctrl: VprController | undefined = part.controllers.find((c) => c.name === controllerName);
  if (!ctrl) {
    ctrl = { name: controllerName, events: [] };
    part.controllers.push(ctrl);
  }

  const sorted = [...ctrl.events].sort((a, b) => a.pos - b.pos);
  const outside = sorted.filter((e) => e.pos < start || e.pos > end);
  const inside = sorted.filter((e) => e.pos >= start && e.pos <= end);
  const defVal = CONTROLLER_SPECS[controllerName]?.defaultValue ?? 0;

  let nextInside: VprPointEvent[] = [];

  if (op.mode === "clear") {
    nextInside = [];
  } else if (op.mode === "replace") {
    nextInside = op.events
      .map((e) => ({
        pos: Math.max(start, Math.min(end, Math.round(e.pos))),
        value: clampControllerValue(controllerName, e.value),
      }))
      .sort((a, b) => a.pos - b.pos);
  } else if (op.mode === "ramp") {
    const step = Math.max(30, Math.round(op.stepTicks ?? 120));
    const shape = op.curveShape ?? "linear";
    const span = Math.max(1, end - start);
    const points: VprPointEvent[] = [];

    for (let t = start; t <= end; t += step) {
      const u = Math.min(1, Math.max(0, (t - start) / span));
      let eased = u;
      if (shape === "ease_in_out") {
        eased = u * u * (3 - 2 * u);
      } else if (shape === "exp") {
        eased = u * u;
      }
      const val = op.startValue + (op.endValue - op.startValue) * eased;
      points.push({ pos: t, value: clampControllerValue(controllerName, val) });
    }
    const lastPt = points[points.length - 1];
    if (!lastPt || lastPt.pos < end) {
      points.push({ pos: end, value: clampControllerValue(controllerName, op.endValue) });
    }
    nextInside = points;
  } else if (op.mode === "offset") {
    const delta = op.delta ?? 0;
    const scale = op.scale ?? 1;
    if (inside.length > 0) {
      nextInside = inside.map((e) => ({
        pos: e.pos,
        value: clampControllerValue(controllerName, e.value * scale + delta),
      }));
    } else {
      // 区间内原本无事件点时，在起止点采样基线后施加偏移
      const baseStart = evaluateCurveAt(sorted, start, defVal);
      const baseEnd = evaluateCurveAt(sorted, end, defVal);
      nextInside = [
        { pos: start, value: clampControllerValue(controllerName, baseStart * scale + delta) },
        { pos: end, value: clampControllerValue(controllerName, baseEnd * scale + delta) },
      ];
    }
  } else if (op.mode === "smooth") {
    if (inside.length <= 2) {
      nextInside = inside;
    } else {
      const win = Math.max(1, Math.min(7, Math.floor(op.windowSize ?? 3)));
      const half = Math.floor(win / 2);
      const smoothed: VprPointEvent[] = inside.map((ev, idx) => {
        // 保持首尾端点稳定以平滑衔接区间外曲线
        if (idx === 0 || idx === inside.length - 1) return { ...ev };
        const lo = Math.max(0, idx - half);
        const hi = Math.min(inside.length - 1, idx + half);
        let sum = 0;
        let count = 0;
        for (let k = lo; k <= hi; k++) {
          sum += inside[k]!.value;
          count++;
        }
        return {
          pos: ev.pos,
          value: clampControllerValue(controllerName, sum / count),
        };
      });

      const tol = op.simplifyTolerance ?? 0;
      if (tol > 0 && smoothed.length > 2) {
        const simplified: VprPointEvent[] = [smoothed[0]!];
        for (let i = 1; i < smoothed.length - 1; i++) {
          const prev = simplified[simplified.length - 1]!;
          const curr = smoothed[i]!;
          const next = smoothed[i + 1]!;
          const interp =
            next.pos === prev.pos
              ? prev.value
              : prev.value + ((next.value - prev.value) * (curr.pos - prev.pos)) / (next.pos - prev.pos);
          if (Math.abs(curr.value - interp) > tol) {
            simplified.push(curr);
          }
        }
        simplified.push(smoothed[smoothed.length - 1]!);
        nextInside = simplified;
      } else {
        nextInside = smoothed;
      }
    }
  }

  ctrl.events = [...outside, ...nextInside].sort((a, b) => a.pos - b.pos);
  return {
    beforeInRange: inside.length,
    afterInRange: nextInside.length,
    totalEvents: ctrl.events.length,
  };
}
