import { useEffect, useRef } from 'react';
import { MachineState, TraceEvent } from '../vm/types';
import { hex2, hex4 } from '../vm/util';

interface MemoryCanvasProps {
  machine: MachineState;
  selectedAddr: number | null;
  onSelect: (addr: number | null) => void;
  /** 最近一条执行事件，用于给本步变更的地址加脉冲框 */
  lastEvent: TraceEvent | null;
}

const COLS = 16;
const ROWS = 16;
const PAD = 10;
const GAP = 2;
const FLASH_MS = 1100;

interface Geometry {
  cell: number;
  gridW: number;
  gridH: number;
  cssW: number;
  cssH: number;
  dpr: number;
}

/**
 * Canvas 绘制 16×16 的 256 个 16 位内存字：
 *  - 底色/色阶表示数值大小（相对 0..65535）；
 *  - 非零格带顶部小圆点，表示相对“装载初态全零”存在差异；
 *  - 最近一步写入的地址有琥珀色脉冲框；
 *  - 选中地址有青色描边；点击/悬停可查看。
 * 使用 rAF 持续绘制以驱动脉冲动画，尺寸经 ResizeObserver + devicePixelRatio 适配。
 */
export function MemoryCanvas({ machine, selectedAddr, onSelect, lastEvent }: MemoryCanvasProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const propsRef = useRef({ machine, selectedAddr, lastEvent });
  propsRef.current = { machine, selectedAddr, lastEvent };
  const onSelectRef = useRef(onSelect);
  onSelectRef.current = onSelect;

  const flashRef = useRef<Map<number, number>>(new Map());
  const hoverRef = useRef<number | null>(null);
  const geoRef = useRef<Geometry | null>(null);

  // 记录最近一步的内存变更时间戳
  const lastSeqRef = useRef<number>(-1);
  useEffect(() => {
    if (!lastEvent || lastEvent.kind !== 'instruction') return;
    if (lastEvent.seq === lastSeqRef.current) return;
    lastSeqRef.current = lastEvent.seq;
    const now = performance.now();
    for (const ch of lastEvent.changes.mem) {
      flashRef.current.set(ch.addr, now);
    }
  }, [lastEvent]);

  useEffect(() => {
    const canvas = canvasRef.current;
    const wrap = wrapRef.current;
    if (!canvas || !wrap) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const resize = (): Geometry => {
      const cssW = Math.max(240, wrap.clientWidth);
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const cell = Math.floor((cssW - PAD * 2 - GAP * (COLS - 1)) / COLS);
      const gridW = COLS * cell + GAP * (COLS - 1);
      const gridH = ROWS * cell + GAP * (ROWS - 1);
      const cssH = PAD * 2 + gridH;
      canvas.style.width = `${cssW}px`;
      canvas.style.height = `${cssH}px`;
      canvas.width = Math.round(cssW * dpr);
      canvas.height = Math.round(cssH * dpr);
      const geo: Geometry = { cell, gridW, gridH, cssW, cssH, dpr };
      geoRef.current = geo;
      return geo;
    };

    const ro = new ResizeObserver(() => resize());
    ro.observe(wrap);
    resize();

    let raf = 0;
    const draw = (now: number) => {
      const geo = geoRef.current ?? resize();
      const { cell, dpr } = geo;
      const { machine: m, selectedAddr: sel, lastEvent: ev } = propsRef.current;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, geo.cssW, geo.cssH);

      // 背景
      roundRect(ctx, 0, 0, geo.cssW, geo.cssH, 10);
      ctx.fillStyle = '#0c1220';
      ctx.fill();

      for (let addr = 0; addr < 256; addr++) {
        const r = Math.floor(addr / COLS);
        const c = addr % COLS;
        const x = PAD + c * (cell + GAP);
        const y = PAD + r * (cell + GAP);
        const v = m.mem[addr] ?? 0;
        const t = v / 65535;

        // 格子底色：0 为深石板色；非零按值在蓝→亮蓝间变化
        if (v === 0) {
          ctx.fillStyle = '#151d2e';
        } else {
          const light = 20 + 30 * t;
          ctx.fillStyle = `hsl(${214 - 14 * t}, 72%, ${light}%)`;
        }
        roundRect(ctx, x, y, cell, cell, 4);
        ctx.fill();

        // 相对初态（全零）有差异：左上角小亮点
        if (v !== 0) {
          ctx.beginPath();
          ctx.arc(x + 5, y + 5, 2, 0, Math.PI * 2);
          ctx.fillStyle = 'rgba(125, 176, 255, 0.9)';
          ctx.fill();
        }

        // 地址（左上，小号）
        ctx.font = '8.5px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
        ctx.textAlign = 'left';
        ctx.textBaseline = 'top';
        ctx.fillStyle = v === 0 ? 'rgba(139,151,171,0.75)' : 'rgba(220,232,255,0.85)';
        ctx.fillText(hex2(addr), x + 4, y + 3);

        // 值（居中，等宽）
        ctx.font = `700 ${cell >= 30 ? 10.5 : 9}px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace`;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillStyle = v === 0 ? 'rgba(139,151,171,0.55)' : '#f2f7ff';
        ctx.fillText(hex4(v), x + cell / 2, y + cell / 2 + 3);

        // 本步变更脉冲框
        const flashedAt = flashRef.current.get(addr);
        if (flashedAt !== undefined) {
          const age = now - flashedAt;
          if (age > FLASH_MS) {
            flashRef.current.delete(addr);
          } else {
            const alpha = 1 - age / FLASH_MS;
            ctx.save();
            ctx.lineWidth = 2;
            ctx.strokeStyle = `rgba(255, 205, 92, ${0.35 + 0.6 * alpha})`;
            roundRect(ctx, x + 0.5, y + 0.5, cell - 1, cell - 1, 4);
            ctx.stroke();
            ctx.restore();
          }
        }

        // 选中框
        if (sel === addr) {
          ctx.save();
          ctx.lineWidth = 2;
          ctx.strokeStyle = '#46e0c8';
          roundRect(ctx, x + 1, y + 1, cell - 2, cell - 2, 4);
          ctx.stroke();
          ctx.restore();
        } else if (hoverRef.current === addr) {
          ctx.save();
          ctx.lineWidth = 1.5;
          ctx.strokeStyle = 'rgba(230,237,243,0.55)';
          roundRect(ctx, x + 1, y + 1, cell - 2, cell - 2, 4);
          ctx.stroke();
          ctx.restore();
        }
      }

      // 最近事件若含内存变更，驱动一下引用（ev 仅用于保持 props 被读取）
      void ev;
      raf = requestAnimationFrame(draw);
    };
    raf = requestAnimationFrame(draw);

    const addrFromEvent = (e: MouseEvent): number | null => {
      const rect = canvas.getBoundingClientRect();
      const geo = geoRef.current;
      if (!geo) return null;
      const x = e.clientX - rect.left;
      const y = e.clientY - rect.top;
      const c = Math.floor((x - PAD) / (geo.cell + GAP));
      const r = Math.floor((y - PAD) / (geo.cell + GAP));
      if (c < 0 || c >= COLS || r < 0 || r >= ROWS) return null;
      // 排除格子间隙
      const cx = PAD + c * (geo.cell + GAP);
      const cy = PAD + r * (geo.cell + GAP);
      if (x > cx + geo.cell || y > cy + geo.cell) return null;
      return r * COLS + c;
    };

    const onMove = (e: MouseEvent) => {
      hoverRef.current = addrFromEvent(e);
      canvas.style.cursor = hoverRef.current !== null ? 'pointer' : 'default';
    };
    const onLeave = () => {
      hoverRef.current = null;
    };
    const onClick = (e: MouseEvent) => {
      const addr = addrFromEvent(e);
      onSelectRef.current(addr);
    };

    canvas.addEventListener('mousemove', onMove);
    canvas.addEventListener('mouseleave', onLeave);
    canvas.addEventListener('click', onClick);

    return () => {
      cancelAnimationFrame(raf);
      ro.disconnect();
      canvas.removeEventListener('mousemove', onMove);
      canvas.removeEventListener('mouseleave', onLeave);
      canvas.removeEventListener('click', onClick);
    };
  }, []);

  return (
    <div className="memory-canvas-wrap" ref={wrapRef}>
      <canvas ref={canvasRef} className="memory-canvas" aria-label="256 个 16 位数据内存格的 Canvas 可视化" />
    </div>
  );
}

function roundRect(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number): void {
  const radius = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.arcTo(x + w, y, x + w, y + h, radius);
  ctx.arcTo(x + w, y + h, x, y + h, radius);
  ctx.arcTo(x, y + h, x, y, radius);
  ctx.arcTo(x, y, x + w, y, radius);
  ctx.closePath();
}
