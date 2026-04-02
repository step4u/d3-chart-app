/**
 * DualCanvasChart.tsx
 *
 * ┌─ 마우스 인터랙션 ─────────────────────────────────────────────┐
 * │  좌클릭 드래그    → 2D 사각형 선택 → X·Y 축 확대 (Rect Zoom)  │
 * │  우클릭 드래그    → 차트 Pan (이동)                           │
 * │  우클릭 (클릭)    → Context Menu (이동거리 < 5px 판별)        │
 * │  ESC / 버튼      → Zoom · Pan 초기화                         │
 * └───────────────────────────────────────────────────────────────┘
 *
 * ┌─ Canvas 구조 ──────────────────────────────────────────────────┐
 * │  mainCanvas   (하단) : D3 데이터 렌더링                        │
 * │  overlayCanvas(상단) : 크로스헤어, 선택사각형, Pan 커서 표시    │
 * └───────────────────────────────────────────────────────────────┘
 *
 * ── Pan 동작 원리 ─────────────────────────────────────────────────
 *  우클릭 mousedown  → panRef.active = true, 시작좌표 기록
 *  mousemove         → delta 계산 → xScale / yScale 도메인을
 *                      invert(px + delta) 방식으로 실시간 이동
 *  mouseup(이동 < 5px) → Context Menu 표시
 *  mouseup(이동 ≥ 5px) → Pan 확정
 * ────────────────────────────────────────────────────────────────
 */

import React, {
  useRef,
  useEffect,
  useCallback,
  useState,
  useMemo,
} from "react";
import * as d3 from "d3";

// ─────────────────────────────────────────────
// Types
// ─────────────────────────────────────────────
interface DataPoint {
  date: Date;
  value: number;
  volume: number;
}

interface ChartMargin {
  top: number;
  right: number;
  bottom: number;
  left: number;
}

/**
 * X(날짜) + Y(값) 양축 뷰포트 도메인.
 * Zoom, Pan 모두 이 하나로 관리한다.
 */
interface ViewDomain {
  xMin: Date;
  xMax: Date;
  yMin: number;
  yMax: number;
}

interface TooltipState {
  visible: boolean;
  /** 논리 canvas px (margin 포함) */
  cx: number;
  cy: number;
  point: DataPoint | null;
}

interface ContextMenuState {
  visible: boolean;
  /** viewport fixed px */
  x: number;
  y: number;
}

/** 좌클릭 드래그 – 확대 사각형 (inner coord = margin 제외) */
interface SelectRect {
  active: boolean;
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

/** 우클릭 드래그 – Pan */
interface PanState {
  active: boolean;
  /** mousedown 시 inner 좌표 */
  startX: number;
  startY: number;
  /** mousedown 시 domain 스냅샷 */
  domainSnap: ViewDomain | null;
  /** 누적 이동 거리 (클릭 판별용) */
  totalDist: number;
}

interface ScalesSnapshot {
  xScale: d3.ScaleTime<number, number>;
  yScale: d3.ScaleLinear<number, number>;
  visible: DataPoint[];
  iW: number;
  iH: number;
}

// ─────────────────────────────────────────────
// 데이터 생성 (random walk)
// ─────────────────────────────────────────────
function generateData(days = 240): DataPoint[] {
  const pts: DataPoint[] = [];
  let v = 100;
  const now = new Date();
  for (let i = days; i >= 0; i--) {
    const d = new Date(now);
    d.setDate(d.getDate() - i);
    v = Math.max(10, v + (Math.random() - 0.475) * 4.5);
    pts.push({
      date: d,
      value: +v.toFixed(2),
      volume: Math.floor(Math.random() * 1_200_000 + 150_000),
    });
  }
  return pts;
}

/** 전체 데이터의 기본 ViewDomain 계산 */
function calcFullDomain(data: DataPoint[]): ViewDomain {
  const [mn, mx] = d3.extent(data, (d) => d.value) as [number, number];
  const pad = (mx - mn) * 0.12;
  return {
    xMin: data[0].date,
    xMax: data[data.length - 1].date,
    yMin: mn - pad,
    yMax: mx + pad,
  };
}

// ─────────────────────────────────────────────
// mainCanvas 렌더러
// ─────────────────────────────────────────────
function renderMain(
  canvas: HTMLCanvasElement,
  data: DataPoint[],
  margin: ChartMargin,
  domain: ViewDomain
): ScalesSnapshot | null {
  const ctx = canvas.getContext("2d")!;
  const W = canvas.width;
  const H = canvas.height;
  const iW = W - margin.left - margin.right;
  const iH = H - margin.top - margin.bottom;

  ctx.clearRect(0, 0, W, H);

  // X 범위 내 데이터만 렌더 (약간 여유있게 필터)
  const visible = data.filter(
    (d) => d.date >= domain.xMin && d.date <= domain.xMax
  );
  if (visible.length < 2) return null;

  // ── Scales
  const xScale = d3
    .scaleTime()
    .domain([domain.xMin, domain.xMax])
    .range([0, iW]);

  const yScale = d3
    .scaleLinear()
    .domain([domain.yMin, domain.yMax])
    .range([iH, 0]);

  const volMax = d3.max(visible, (d) => d.volume)!;
  const volScale = d3.scaleLinear().domain([0, volMax]).range([0, iH * 0.18]);

  ctx.save();
  ctx.translate(margin.left, margin.top);

  // 배경
  ctx.fillStyle = "#0d1117";
  ctx.fillRect(0, 0, iW, iH);

  // 격자선
  const xTicks = xScale.ticks(7);
  const yTicks = yScale.ticks(6);
  ctx.lineWidth = 1;
  ctx.strokeStyle = "rgba(255,255,255,0.055)";
  xTicks.forEach((t) => {
    const x = Math.round(xScale(t));
    ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, iH); ctx.stroke();
  });
  yTicks.forEach((t) => {
    const y = Math.round(yScale(t));
    ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(iW, y); ctx.stroke();
  });

  // 볼륨 바
  const barW = Math.max(1, iW / visible.length - 0.5);
  visible.forEach((d) => {
    const x = xScale(d.date);
    const bh = volScale(d.volume);
    ctx.fillStyle = "rgba(99,179,237,0.15)";
    ctx.fillRect(x - barW / 2, iH - bh, barW, bh);
  });

  // 영역 그라디언트
  const grad = ctx.createLinearGradient(0, 0, 0, iH);
  grad.addColorStop(0, "rgba(56,189,248,0.28)");
  grad.addColorStop(0.7, "rgba(56,189,248,0.06)");
  grad.addColorStop(1, "rgba(56,189,248,0.00)");

  // clip 영역 안에서 fill
  ctx.save();
  ctx.beginPath(); ctx.rect(0, 0, iW, iH); ctx.clip();
  ctx.beginPath();
  ctx.moveTo(xScale(visible[0].date), yScale(visible[0].value));
  visible.forEach((d) => ctx.lineTo(xScale(d.date), yScale(d.value)));
  ctx.lineTo(xScale(visible[visible.length - 1].date), iH);
  ctx.lineTo(xScale(visible[0].date), iH);
  ctx.closePath();
  ctx.fillStyle = grad;
  ctx.fill();

  // 가격 라인
  ctx.beginPath();
  ctx.strokeStyle = "#38bdf8";
  ctx.lineWidth = 2;
  ctx.lineJoin = "round";
  ctx.lineCap = "round";
  visible.forEach((d, i) => {
    const x = xScale(d.date);
    const y = yScale(d.value);
    i === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y);
  });
  ctx.stroke();
  ctx.restore();

  // X축 레이블
  ctx.fillStyle = "rgba(148,163,184,0.65)";
  ctx.font = '11px "JetBrains Mono","Courier New",monospace';
  ctx.textAlign = "center";
  xTicks.forEach((t) => {
    ctx.fillText(d3.timeFormat("%m/%d")(t), xScale(t), iH + 16);
  });

  // Y축 레이블
  ctx.textAlign = "right";
  yTicks.forEach((t) => {
    ctx.fillText(t.toFixed(1), -8, yScale(t) + 4);
  });

  // 테두리
  ctx.strokeStyle = "rgba(255,255,255,0.1)";
  ctx.lineWidth = 1;
  ctx.strokeRect(0, 0, iW, iH);

  ctx.restore();
  return { xScale, yScale, visible, iW, iH };
}

// ─────────────────────────────────────────────
// overlayCanvas 렌더러
// ─────────────────────────────────────────────
function renderOverlay(
  canvas: HTMLCanvasElement,
  margin: ChartMargin,
  mx: number | null,
  my: number | null,
  sel: SelectRect,
  pan: PanState,
  iW: number,
  iH: number
) {
  const ctx = canvas.getContext("2d")!;
  ctx.clearRect(0, 0, canvas.width, canvas.height);

  ctx.save();
  ctx.translate(margin.left, margin.top);
  ctx.beginPath(); ctx.rect(0, 0, iW, iH); ctx.clip();

  const isInteracting = sel.active || pan.active;

  // ── ① Crosshair (인터랙션 중 숨김)
  if (!isInteracting && mx !== null && my !== null) {
    ctx.lineWidth = 1;
    ctx.setLineDash([4, 4]);
    ctx.strokeStyle = "rgba(148,163,184,0.5)";
    ctx.beginPath(); ctx.moveTo(mx, 0); ctx.lineTo(mx, iH); ctx.stroke();
    ctx.beginPath(); ctx.moveTo(0, my); ctx.lineTo(iW, my); ctx.stroke();
    ctx.setLineDash([]);
    // 교차점 dot
    ctx.fillStyle = "rgba(56,189,248,0.9)";
    ctx.beginPath(); ctx.arc(mx, my, 4, 0, Math.PI * 2); ctx.fill();
  }

  // ── ② 선택 사각형 (좌클릭 드래그)
  if (sel.active) {
    const rx = Math.min(sel.x0, sel.x1);
    const ry = Math.min(sel.y0, sel.y1);
    const rw = Math.abs(sel.x1 - sel.x0);
    const rh = Math.abs(sel.y1 - sel.y0);

    if (rw > 2 && rh > 2) {
      // 바깥 마스크 (4방향)
      ctx.fillStyle = "rgba(0,0,0,0.38)";
      ctx.fillRect(0,       0,       iW,           ry);
      ctx.fillRect(0,       ry + rh, iW,           iH - ry - rh);
      ctx.fillRect(0,       ry,      rx,            rh);
      ctx.fillRect(rx + rw, ry,      iW - rx - rw, rh);

      // 선택 내부 하이라이트
      ctx.fillStyle = "rgba(56,189,248,0.07)";
      ctx.fillRect(rx, ry, rw, rh);

      // 테두리 점선
      ctx.strokeStyle = "rgba(56,189,248,0.8)";
      ctx.lineWidth = 1.5;
      ctx.setLineDash([5, 3]);
      ctx.strokeRect(rx, ry, rw, rh);
      ctx.setLineDash([]);

      // 4 모서리 dot
      ctx.fillStyle = "#38bdf8";
      ([[rx, ry], [rx + rw, ry], [rx, ry + rh], [rx + rw, ry + rh]] as [number, number][])
        .forEach(([cx, cy]) => {
          ctx.beginPath(); ctx.arc(cx, cy, 4.5, 0, Math.PI * 2); ctx.fill();
        });

      // 중앙 레이블 배지
      if (rw > 70 && rh > 28) {
        const label = "확대 보기";
        ctx.font = 'bold 12px "JetBrains Mono",monospace';
        const tw = ctx.measureText(label).width;
        const lx = rx + rw / 2;
        const ly = ry + rh / 2;
        ctx.fillStyle = "rgba(10,14,22,0.88)";
        ctx.beginPath();
        (ctx as any).roundRect(lx - tw / 2 - 10, ly - 11, tw + 20, 22, 5);
        ctx.fill();
        ctx.strokeStyle = "rgba(56,189,248,0.55)";
        ctx.lineWidth = 1;
        ctx.stroke();
        ctx.fillStyle = "#38bdf8";
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText(label, lx, ly);
        ctx.textBaseline = "alphabetic";
      }

      // 좌상단 크기
      if (rw > 55 && rh > 22) {
        ctx.font = '10px "JetBrains Mono",monospace';
        ctx.fillStyle = "rgba(148,163,184,0.6)";
        ctx.textAlign = "left";
        ctx.fillText(`${Math.round(rw)} × ${Math.round(rh)} px`, rx + 5, ry + 14);
      }
    }
  }

  // ── ③ Pan 표시 (이동 중인 경우 화살표 + 흐릿한 오버레이)
  if (pan.active && pan.totalDist > 5) {
    ctx.fillStyle = "rgba(99,179,237,0.04)";
    ctx.fillRect(0, 0, iW, iH);
    // 이동 커서 힌트 (중앙 십자 화살표)
    const cx = iW / 2, cy = iH / 2;
    const sz = 14;
    ctx.strokeStyle = "rgba(99,179,237,0.5)";
    ctx.lineWidth = 2;
    ctx.lineCap = "round";
    ctx.setLineDash([]);
    // 수평 화살표
    ctx.beginPath();
    ctx.moveTo(cx - sz, cy); ctx.lineTo(cx + sz, cy);
    ctx.moveTo(cx + sz - 5, cy - 4); ctx.lineTo(cx + sz, cy); ctx.lineTo(cx + sz - 5, cy + 4);
    ctx.moveTo(cx - sz + 5, cy - 4); ctx.lineTo(cx - sz, cy); ctx.lineTo(cx - sz + 5, cy + 4);
    // 수직 화살표
    ctx.moveTo(cx, cy - sz); ctx.lineTo(cx, cy + sz);
    ctx.moveTo(cx - 4, cy + sz - 5); ctx.lineTo(cx, cy + sz); ctx.lineTo(cx + 4, cy + sz - 5);
    ctx.moveTo(cx - 4, cy - sz + 5); ctx.lineTo(cx, cy - sz); ctx.lineTo(cx + 4, cy - sz + 5);
    ctx.stroke();
  }

  ctx.restore();
}

// ─────────────────────────────────────────────
// 상수
// ─────────────────────────────────────────────
const MARGIN: ChartMargin = { top: 20, right: 24, bottom: 28, left: 64 };
const MIN_SELECT = 10;   // px – 이하 선택 무시
const PAN_CLICK_THRESHOLD = 5; // px – 이하이면 클릭으로 판별

// ─────────────────────────────────────────────
// Component
// ─────────────────────────────────────────────
const DualCanvasChart: React.FC = () => {
  const containerRef = useRef<HTMLDivElement>(null);
  const mainRef      = useRef<HTMLCanvasElement>(null);
  const overlayRef   = useRef<HTMLCanvasElement>(null);
  const rafRef       = useRef<number>(0);

  const [size, setSize]             = useState({ w: 900, h: 480 });
  const [domain, setDomain]         = useState<ViewDomain | null>(null); // null = full
  const [tooltip, setTooltip]       = useState<TooltipState>({ visible: false, cx: 0, cy: 0, point: null });
  const [ctxMenu, setCtxMenu]       = useState<ContextMenuState>({ visible: false, x: 0, y: 0 });
  const [cursorStyle, setCursorStyle] = useState<string>("crosshair");

  // ref로 관리 (렌더 지연 없이 즉각 반영)
  const mouseRef  = useRef<{ x: number | null; y: number | null }>({ x: null, y: null });
  const selRef    = useRef<SelectRect>({ active: false, x0: 0, y0: 0, x1: 0, y1: 0 });
  const panRef    = useRef<PanState>({ active: false, startX: 0, startY: 0, domainSnap: null, totalDist: 0 });
  const scalesRef = useRef<ScalesSnapshot | null>(null);

  const data       = useMemo(() => generateData(240), []);
  const fullDomain = useMemo(() => calcFullDomain(data), [data]);

  /** 현재 활성 domain (null이면 fullDomain 사용) */
  const activeDomain = domain ?? fullDomain;
  const isZoomed = domain !== null;

  // ── ResizeObserver
  useEffect(() => {
    const ro = new ResizeObserver((entries) => {
      for (const e of entries) {
        const w = Math.floor(e.contentRect.width);
        setSize({ w, h: Math.floor(w * 0.48) });
      }
    });
    if (containerRef.current) ro.observe(containerRef.current);
    return () => ro.disconnect();
  }, []);

  // ── 렌더 루프
  const render = useCallback(
    (overrideDomain?: ViewDomain) => {
      if (!mainRef.current || !overlayRef.current) return;
      const d = overrideDomain ?? activeDomain;
      const snap = renderMain(mainRef.current, data, MARGIN, d);
      if (snap) scalesRef.current = snap;
      const { x, y } = mouseRef.current;
      const iW = size.w - MARGIN.left - MARGIN.right;
      const iH = size.h - MARGIN.top - MARGIN.bottom;
      renderOverlay(overlayRef.current, MARGIN, x, y, selRef.current, panRef.current, iW, iH);
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [data, size, activeDomain]
  );

  useEffect(() => { render(); }, [render]);

  // ESC → 초기화
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      setDomain(null);
      selRef.current = { active: false, x0: 0, y0: 0, x1: 0, y1: 0 };
      panRef.current = { active: false, startX: 0, startY: 0, domainSnap: null, totalDist: 0 };
      setCursorStyle("crosshair");
      cancelAnimationFrame(rafRef.current);
      rafRef.current = requestAnimationFrame(() => render());
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [render]);

  // 외부 클릭 → Context menu 닫기
  useEffect(() => {
    const close = () => setCtxMenu({ visible: false, x: 0, y: 0 });
    window.addEventListener("click", close);
    return () => window.removeEventListener("click", close);
  }, []);

  // ── canvas 이벤트 좌표 → inner 좌표 변환 (margin 제외, clamp 포함)
  const toInner = useCallback(
    (clientX: number, clientY: number) => {
      const rect = overlayRef.current!.getBoundingClientRect();
      const scaleX = size.w / rect.width;
      const scaleY = size.h / rect.height;
      const iW = size.w - MARGIN.left - MARGIN.right;
      const iH = size.h - MARGIN.top - MARGIN.bottom;
      const rawX = (clientX - rect.left) * scaleX - MARGIN.left;
      const rawY = (clientY - rect.top)  * scaleY - MARGIN.top;
      return {
        innerX: Math.max(0, Math.min(iW, rawX)),
        innerY: Math.max(0, Math.min(iH, rawY)),
        rawX, rawY, // clamp 전 값 (pan에 필요)
      };
    },
    [size]
  );

  // ── nearest point 검색
  const findNearest = useCallback((innerX: number): DataPoint | null => {
    const sc = scalesRef.current;
    if (!sc || sc.visible.length === 0) return null;
    const date = sc.xScale.invert(innerX);
    const bisect = d3.bisector<DataPoint, Date>((d) => d.date).left;
    const idx = bisect(sc.visible, date, 1);
    const a = sc.visible[idx - 1];
    const b = sc.visible[idx];
    if (!a) return b ?? null;
    if (!b) return a;
    return Math.abs(+sc.xScale(a.date) - innerX) <=
           Math.abs(+sc.xScale(b.date) - innerX) ? a : b;
  }, []);

  // ─────────────────────────────────────────────
  // mousedown
  // ─────────────────────────────────────────────
  const handleMouseDown = useCallback(
    (e: React.MouseEvent<HTMLCanvasElement>) => {
      const { innerX, innerY } = toInner(e.clientX, e.clientY);

      if (e.button === 0) {
        // ── 좌클릭 : 선택 사각형 시작
        setCtxMenu({ visible: false, x: 0, y: 0 });
        selRef.current = { active: true, x0: innerX, y0: innerY, x1: innerX, y1: innerY };
        setCursorStyle("crosshair");
        setTooltip((t) => ({ ...t, visible: false }));

      } else if (e.button === 2) {
        // ── 우클릭 : Pan 시작
        setCtxMenu({ visible: false, x: 0, y: 0 });
        panRef.current = {
          active: true,
          startX: innerX,
          startY: innerY,
          domainSnap: { ...activeDomain },
          totalDist: 0,
        };
        setCursorStyle("grab");
        setTooltip((t) => ({ ...t, visible: false }));
      }
    },
    [toInner, activeDomain]
  );

  // ─────────────────────────────────────────────
  // mousemove
  // ─────────────────────────────────────────────
  const handleMouseMove = useCallback(
    (e: React.MouseEvent<HTMLCanvasElement>) => {
      const { innerX, innerY } = toInner(e.clientX, e.clientY);
      mouseRef.current = { x: innerX, y: innerY };

      // ── 좌클릭 드래그 : 선택 사각형 업데이트
      if (selRef.current.active) {
        selRef.current.x1 = innerX;
        selRef.current.y1 = innerY;
        setTooltip((t) => ({ ...t, visible: false }));
        cancelAnimationFrame(rafRef.current);
        rafRef.current = requestAnimationFrame(() => render());
        return;
      }

      // ── 우클릭 드래그 : Pan
      if (panRef.current.active) {
        const { startX, startY, domainSnap } = panRef.current;
        if (!domainSnap) return;

        const dx = innerX - startX;
        const dy = innerY - startY;
        panRef.current.totalDist += Math.sqrt(dx * dx + dy * dy);
        setCursorStyle("grabbing");

        const sc = scalesRef.current;
        if (!sc) return;

        // 현재 스케일 기준으로 px → domain 단위 변환
        const xRange = +domainSnap.xMax - +domainSnap.xMin;        // ms
        const yRange = domainSnap.yMax - domainSnap.yMin;
        const xPerPx = xRange / sc.iW;
        const yPerPx = yRange / sc.iH;

        const newXMin = new Date(+domainSnap.xMin - dx * xPerPx);
        const newXMax = new Date(+domainSnap.xMax - dx * xPerPx);
        const newYMin = domainSnap.yMin + dy * yPerPx;
        const newYMax = domainSnap.yMax + dy * yPerPx;

        // 데이터 범위 밖으로 나가지 않도록 clamp
        const dataXMin = data[0].date;
        const dataXMax = data[data.length - 1].date;
        const xSpan = xRange;

        let clampedXMin = newXMin;
        let clampedXMax = newXMax;
        if (+clampedXMin < +dataXMin) {
          clampedXMin = dataXMin;
          clampedXMax = new Date(+dataXMin + xSpan);
        }
        if (+clampedXMax > +dataXMax) {
          clampedXMax = dataXMax;
          clampedXMin = new Date(+dataXMax - xSpan);
        }

        const pannedDomain: ViewDomain = {
          xMin: clampedXMin,
          xMax: clampedXMax,
          yMin: newYMin,
          yMax: newYMax,
        };

        cancelAnimationFrame(rafRef.current);
        rafRef.current = requestAnimationFrame(() => render(pannedDomain));

        // domain state는 mouseup에서 확정 (렌더 중 flicker 방지)
        // 중간값은 pannedDomainRef에 저장
        pannedDomainRef.current = pannedDomain;
        return;
      }

      // ── 일반 이동 : Crosshair + Tooltip
      const pt = findNearest(innerX);
      const sc = scalesRef.current;
      if (pt && sc) {
        setTooltip({
          visible: true,
          cx: sc.xScale(pt.date) + MARGIN.left,
          cy: sc.yScale(pt.value) + MARGIN.top,
          point: pt,
        });
      }

      cancelAnimationFrame(rafRef.current);
      rafRef.current = requestAnimationFrame(() => render());
    },
    [toInner, render, findNearest, data]
  );

  // pan 중간 domain 임시 저장 ref
  const pannedDomainRef = useRef<ViewDomain | null>(null);

  // ─────────────────────────────────────────────
  // mouseup
  // ─────────────────────────────────────────────
  const handleMouseUp = useCallback(
    (e: React.MouseEvent<HTMLCanvasElement>) => {

      // ── 좌클릭 드래그 확정 → Rect Zoom
      if (e.button === 0 && selRef.current.active) {
        const { x0, y0, x1, y1 } = selRef.current;
        selRef.current = { active: false, x0: 0, y0: 0, x1: 0, y1: 0 };

        const dw = Math.abs(x1 - x0);
        const dh = Math.abs(y1 - y0);
        const sc = scalesRef.current;

        if (sc && dw >= MIN_SELECT && dh >= MIN_SELECT) {
          const lx = Math.min(x0, x1);
          const rx = Math.max(x0, x1);
          const ty = Math.min(y0, y1); // top px → 큰 Y 값
          const by = Math.max(y0, y1); // bottom px → 작은 Y 값

          setDomain({
            xMin: sc.xScale.invert(lx),
            xMax: sc.xScale.invert(rx),
            yMin: sc.yScale.invert(by),
            yMax: sc.yScale.invert(ty),
          });
        } else {
          // 너무 작은 드래그 → 무시, 그냥 재렌더
          render();
        }
        setCursorStyle("crosshair");
        return;
      }

      // ── 우클릭 확정
      if (e.button === 2 && panRef.current.active) {
        const dist = panRef.current.totalDist;
        panRef.current = { active: false, startX: 0, startY: 0, domainSnap: null, totalDist: 0 };
        setCursorStyle("crosshair");

        if (dist < PAN_CLICK_THRESHOLD) {
          // ── 클릭으로 판별 → Context Menu
          setCtxMenu({ visible: true, x: e.clientX, y: e.clientY });
          render();
        } else {
          // ── Pan 확정 → domain state 업데이트
          if (pannedDomainRef.current) {
            setDomain(pannedDomainRef.current);
            pannedDomainRef.current = null;
          }
        }
        return;
      }
    },
    [render]
  );

  // ─────────────────────────────────────────────
  // mouseleave – 드래그 중이면 중단
  // ─────────────────────────────────────────────
  const handleMouseLeave = useCallback(() => {
    mouseRef.current = { x: null, y: null };
    setTooltip((t) => ({ ...t, visible: false }));

    // 드래그 중 영역 이탈 → 강제 종료
    if (selRef.current.active) {
      selRef.current = { active: false, x0: 0, y0: 0, x1: 0, y1: 0 };
    }
    if (panRef.current.active) {
      if (pannedDomainRef.current) {
        setDomain(pannedDomainRef.current);
        pannedDomainRef.current = null;
      }
      panRef.current = { active: false, startX: 0, startY: 0, domainSnap: null, totalDist: 0 };
    }
    setCursorStyle("crosshair");
    render();
  }, [render]);

  // ── contextmenu 기본 동작 억제
  const handleContextMenu = useCallback(
    (e: React.MouseEvent<HTMLCanvasElement>) => {
      e.preventDefault(); // 브라우저 기본 context menu 차단
      // 실제 context menu 표시는 mouseup에서 처리
    },
    []
  );

  const resetView = useCallback(() => {
    setDomain(null);
    setCtxMenu({ visible: false, x: 0, y: 0 });
  }, []);

  // ── 포맷 헬퍼
  const fmtDate = (d: Date) => d3.timeFormat("%Y-%m-%d")(d);
  const fmtVol  = (v: number) =>
    v >= 1_000_000 ? (v / 1_000_000).toFixed(2) + "M" : (v / 1_000).toFixed(0) + "K";

  // ── 컨테이너 CSS px 비율 (tooltip 위치 계산)
  const cssRatio = () => (containerRef.current?.offsetWidth ?? size.w) / size.w;

  return (
    <div style={{
      fontFamily: '"JetBrains Mono","Courier New",monospace',
      background: "#070c14",
      minHeight: "100vh",
      padding: "32px 24px",
      color: "#e2e8f0",
      userSelect: "none",
    }}>

      {/* ── Header ── */}
      <div style={{ marginBottom: 20 }}>
        <div style={{ display: "flex", alignItems: "baseline", gap: 12, marginBottom: 6 }}>
          <h1 style={{ margin: 0, fontSize: 22, fontWeight: 700,
                       letterSpacing: "-0.02em", color: "#f1f5f9" }}>
            DUAL CANVAS CHART
          </h1>
          {isZoomed && (
            <span style={{ fontSize: 11, background: "rgba(56,189,248,0.15)",
                           color: "#38bdf8", border: "1px solid rgba(56,189,248,0.3)",
                           borderRadius: 4, padding: "2px 8px" }}>
              ZOOM ACTIVE
            </span>
          )}
        </div>
        {/* 조작 안내 */}
        <div style={{ display: "flex", gap: 18, fontSize: 11,
                      color: "rgba(148,163,184,0.5)", flexWrap: "wrap" }}>
          {[
            ["🖱 좌클릭 드래그", "사각형 선택 → 확대"],
            ["🖱 우클릭 드래그", "차트 이동 (Pan)"],
            ["🖱 우클릭",        "메뉴"],
            ["⌨ ESC",           "전체 보기"],
          ].map(([key, val]) => (
            <span key={key}>
              <span style={{ color: "rgba(148,163,184,0.85)", marginRight: 4 }}>{key}</span>
              {val}
            </span>
          ))}
        </div>
      </div>

      {/* ── Toolbar ── */}
      <div style={{ marginBottom: 12, display: "flex", gap: 8, alignItems: "center" }}>
        <button
          onClick={resetView}
          disabled={!isZoomed}
          style={{
            padding: "6px 14px", fontSize: 12, borderRadius: 6,
            border: "1px solid rgba(56,189,248,0.35)",
            background: isZoomed ? "rgba(56,189,248,0.12)" : "rgba(255,255,255,0.04)",
            color: isZoomed ? "#38bdf8" : "rgba(148,163,184,0.35)",
            cursor: isZoomed ? "pointer" : "not-allowed",
            transition: "all 0.18s", letterSpacing: "0.04em",
          }}
        >
          ↩ RESET ZOOM
        </button>
        {isZoomed && domain && (
          <span style={{ fontSize: 11, color: "rgba(148,163,184,0.5)" }}>
            {fmtDate(domain.xMin)} ~ {fmtDate(domain.xMax)}
            &nbsp;&nbsp;Y: {domain.yMin.toFixed(1)} ~ {domain.yMax.toFixed(1)}
          </span>
        )}
      </div>

      {/* ── Canvas Container ── */}
      <div
        ref={containerRef}
        style={{
          position: "relative", width: "100%", borderRadius: 12,
          overflow: "hidden",
          boxShadow: "0 0 0 1px rgba(255,255,255,0.07), 0 8px 40px rgba(0,0,0,0.6)",
          cursor: cursorStyle,
        }}
      >
        {/* mainCanvas – 데이터 렌더링 전용 */}
        <canvas
          ref={mainRef}
          width={size.w}
          height={size.h}
          style={{ display: "block", width: "100%", height: "auto" }}
        />

        {/* overlayCanvas – 이벤트 수신 전담, mainCanvas 위에 겹침 */}
        <canvas
          ref={overlayRef}
          width={size.w}
          height={size.h}
          style={{ position: "absolute", top: 0, left: 0,
                   width: "100%", height: "auto" }}
          onMouseMove={handleMouseMove}
          onMouseLeave={handleMouseLeave}
          onMouseDown={handleMouseDown}
          onMouseUp={handleMouseUp}
          onContextMenu={handleContextMenu}
        />

        {/* ── Tooltip DOM overlay ── */}
        {tooltip.visible && tooltip.point && (() => {
          const r     = cssRatio();
          const tipX  = tooltip.cx * r;
          const tipY  = tooltip.cy * r;
          const contW = containerRef.current?.offsetWidth ?? size.w;
          const flipX = tipX > contW * 0.72;
          return (
            <div style={{
              position: "absolute", left: tipX, top: tipY, pointerEvents: "none", zIndex: 20,
              transform: `translate(${flipX ? "calc(-100% - 14px)" : "14px"}, -50%)`,
            }}>
              <div style={{
                background: "rgba(10,14,22,0.96)",
                border: "1px solid rgba(56,189,248,0.38)",
                borderRadius: 8, padding: "10px 14px",
                fontSize: 12, lineHeight: 1.85, minWidth: 158,
                boxShadow: "0 4px 24px rgba(0,0,0,0.65)",
                backdropFilter: "blur(8px)",
              }}>
                <div style={{ color: "#38bdf8", fontWeight: 700,
                              marginBottom: 5, fontSize: 11, letterSpacing: "0.06em" }}>
                  {fmtDate(tooltip.point.date)}
                </div>
                {([
                  ["VALUE", tooltip.point.value.toFixed(2), "#f1f5f9"],
                  ["VOL",   fmtVol(tooltip.point.volume),   "#63b3ed"],
                ] as [string, string, string][]).map(([lbl, val, color]) => (
                  <div key={lbl} style={{ display: "flex", justifyContent: "space-between", gap: 16 }}>
                    <span style={{ color: "rgba(148,163,184,0.65)" }}>{lbl}</span>
                    <span style={{ color, fontWeight: 600 }}>{val}</span>
                  </div>
                ))}
              </div>
            </div>
          );
        })()}
      </div>

      {/* ── Legend ── */}
      <div style={{ marginTop: 12, display: "flex", gap: 20, fontSize: 11,
                    color: "rgba(148,163,184,0.42)" }}>
        <span>
          <span style={{ display: "inline-block", width: 24, height: 2,
                         background: "#38bdf8", verticalAlign: "middle", marginRight: 6 }}/>
          Price
        </span>
        <span>
          <span style={{ display: "inline-block", width: 12, height: 12,
                         background: "rgba(99,179,237,0.3)", verticalAlign: "middle",
                         marginRight: 6, borderRadius: 2 }}/>
          Volume
        </span>
        <span style={{ marginLeft: "auto" }}>{data.length}개 데이터 포인트</span>
      </div>

      {/* ── Context Menu ── */}
      {ctxMenu.visible && (
        <div
          style={{
            position: "fixed", top: ctxMenu.y, left: ctxMenu.x, zIndex: 200,
            background: "#151c2c",
            border: "1px solid rgba(255,255,255,0.1)",
            borderRadius: 9, padding: "5px 0",
            boxShadow: "0 8px 32px rgba(0,0,0,0.8), 0 0 0 1px rgba(56,189,248,0.1)",
            minWidth: 200, fontSize: 13, overflow: "hidden",
          }}
          onClick={(e) => e.stopPropagation()}
        >
          {/* 메뉴 헤더 */}
          <div style={{ padding: "6px 14px 8px", fontSize: 10,
                        color: "rgba(148,163,184,0.4)", letterSpacing: "0.1em",
                        borderBottom: "1px solid rgba(255,255,255,0.07)",
                        marginBottom: 4 }}>
            CHART MENU
          </div>

          {([
            {
              icon: "↩", label: "전체 보기 (Reset Zoom)",
              disabled: !isZoomed, color: "#38bdf8",
              action: resetView,
            },
            {
              icon: "📋", label: "현재 데이터 복사 (CSV)",
              disabled: false, color: "#e2e8f0",
              action: () => {
                const sc = scalesRef.current;
                if (!sc) return;
                const rows = sc.visible
                  .map((d) => `${fmtDate(d.date)},${d.value},${d.volume}`)
                  .join("\n");
                navigator.clipboard.writeText("date,value,volume\n" + rows);
                setCtxMenu({ visible: false, x: 0, y: 0 });
              },
            },
            {
              icon: "📷", label: "차트 이미지 저장",
              disabled: false, color: "#e2e8f0",
              action: () => {
                const a = document.createElement("a");
                a.download = "chart.png";
                a.href = mainRef.current!.toDataURL();
                a.click();
                setCtxMenu({ visible: false, x: 0, y: 0 });
              },
            },
          ] as const).map((item, i) => (
            <div
              key={i}
              onClick={item.disabled ? undefined : item.action}
              style={{
                padding: "8px 14px", display: "flex", gap: 10, alignItems: "center",
                cursor: item.disabled ? "not-allowed" : "pointer",
                color: item.disabled ? "rgba(148,163,184,0.25)" : item.color,
                transition: "background 0.1s",
              }}
              onMouseEnter={(e) => {
                if (!item.disabled)
                  (e.currentTarget as HTMLDivElement).style.background = "rgba(255,255,255,0.07)";
              }}
              onMouseLeave={(e) => {
                (e.currentTarget as HTMLDivElement).style.background = "transparent";
              }}
            >
              <span style={{ fontSize: 15 }}>{item.icon}</span>
              <span>{item.label}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
};

export default DualCanvasChart;
