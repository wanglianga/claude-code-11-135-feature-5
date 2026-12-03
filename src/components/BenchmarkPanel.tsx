import { useEffect, useRef } from 'react';
import { Studio } from '../vm/studio';
import { BenchResult } from '../vm/benchmark';

/** 用 Canvas 绘制解码 vs 块编译耗时柱状图（dpr 自适应）。 */
function BenchChart({ result }: { result: BenchResult }) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const wrapRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    const wrap = wrapRef.current;
    if (!canvas || !wrap) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const draw = () => {
      const cssW = Math.max(280, wrap.clientWidth);
      const cssH = 190;
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      canvas.style.width = `${cssW}px`;
      canvas.style.height = `${cssH}px`;
      canvas.width = Math.round(cssW * dpr);
      canvas.height = Math.round(cssH * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, cssW, cssH);

      const padL = 46;
      const padR = 16;
      const padT = 26;
      const padB = 40;
      const plotW = cssW - padL - padR;
      const plotH = cssH - padT - padB;
      const maxMs = Math.max(result.decodeMs, result.blockMs) * 1.15;

      // 网格与纵轴刻度
      ctx.strokeStyle = 'rgba(139,151,171,0.18)';
      ctx.fillStyle = 'rgba(139,151,171,0.85)';
      ctx.font = '10px ui-monospace, Menlo, Consolas, monospace';
      ctx.textAlign = 'right';
      ctx.textBaseline = 'middle';
      for (let i = 0; i <= 4; i++) {
        const y = padT + plotH - (plotH * i) / 4;
        ctx.beginPath();
        ctx.moveTo(padL, y);
        ctx.lineTo(cssW - padR, y);
        ctx.stroke();
        ctx.fillText(`${((maxMs * i) / 4).toFixed(1)}ms`, padL - 6, y);
      }

      const bars = [
        { label: '逐条解码', value: result.decodeMs, color: '#f0883e', sub: `${result.decodeIps.toLocaleString()} 条/s` },
        { label: '基本块编译', value: result.blockMs, color: '#3fb950', sub: `${result.blockIps.toLocaleString()} 条/s` },
      ];
      const barW = Math.min(120, plotW / 3);
      bars.forEach((b, i) => {
        const cx = padL + plotW * (i === 0 ? 0.32 : 0.68);
        const h = Math.max(2, (b.value / maxMs) * plotH);
        const x = cx - barW / 2;
        const y = padT + plotH - h;
        const grad = ctx.createLinearGradient(0, y, 0, y + h);
        grad.addColorStop(0, b.color);
        grad.addColorStop(1, `${b.color}55`);
        ctx.fillStyle = grad;
        roundRectPath(ctx, x, y, barW, h, 6);
        ctx.fill();

        ctx.fillStyle = '#e6edf3';
        ctx.font = '700 13px ui-monospace, Menlo, Consolas, monospace';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'bottom';
        ctx.fillText(`${b.value.toFixed(2)} ms`, cx, y - 4);

        ctx.fillStyle = '#c9d4e3';
        ctx.font = '600 12px system-ui, sans-serif';
        ctx.textBaseline = 'top';
        ctx.fillText(b.label, cx, padT + plotH + 8);
        ctx.fillStyle = '#8b97ab';
        ctx.font = '10px ui-monospace, Menlo, Consolas, monospace';
        ctx.fillText(b.sub, cx, padT + plotH + 24);
      });
    };

    draw();
    const ro = new ResizeObserver(draw);
    ro.observe(wrap);
    return () => ro.disconnect();
  }, [result]);

  return (
    <div className="bench-chart-wrap" ref={wrapRef}>
      <canvas ref={canvasRef} className="bench-chart" aria-label="解码与块编译耗时对比柱状图" />
    </div>
  );
}

function roundRectPath(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number): void {
  const radius = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.arcTo(x + w, y, x + w, y + h, radius);
  ctx.arcTo(x + w, y + h, x, y + h, radius);
  ctx.arcTo(x, y + h, x, y, radius);
  ctx.arcTo(x, y, x + w, y, radius);
  ctx.closePath();
}

/** “性能对比”页：在当前已装载的热循环程序上比较两条执行路径。 */
export function BenchmarkPanel({ studio }: { studio: Studio }) {
  const s = studio.snap;
  const r = s.bench;

  return (
    <div className="bench-panel">
      <div className="bench-intro">
        <p>
          同一程序、同一初始机器态，跑相同轮数：<b>逐条解码</b>路径每执行一条指令都重新解码文本；
          <b>基本块编译</b>路径在装载后把基本块一次性编成内部操作并复用。两条路径共用同一个原子状态转移核心，
          基准结束后逐字段比对最终机器态。
        </p>
        <button
          type="button"
          className="btn btn-primary btn-sm"
          disabled={s.benchRunning || !s.program}
          onClick={() => void studio.runBenchmark()}
        >
          {s.benchRunning ? '基准运行中…' : r ? '重新运行基准（24 轮）' : '运行热循环基准（24 轮）'}
        </button>
      </div>

      {!r && !s.benchRunning ? (
        <div className="tab-empty">
          建议先在左上角预设中选择「热循环基准（计数+累加+写内存）」并装载，再运行基准。
          基准会执行约 28.8 万条动态指令（默认热循环单轮 12005 条 × 24）。
        </div>
      ) : null}

      {s.benchRunning ? <div className="bench-running">正在紧凑执行两条路径并比对状态…</div> : null}

      {r ? (
        <div className="bench-result">
          <div className={`bench-equivalence ${r.statesMatch ? 'is-ok' : 'is-bad'}`}>
            {r.statesMatch
              ? `✓ 两路最终机器态完全一致：R0=${r.finalRegs[0]}、R1=${r.finalRegs[1]}、mem[16]=${r.finalMem16}、PC=${r.finalPc}、steps=${r.finalSteps}`
              : '✗ 两路最终机器态不一致，请检查块编译路径！'}
          </div>

          <div className="bench-stats">
            <div className="bench-stat">
              <span className="bench-stat-label">逐条解码耗时</span>
              <b className="bench-stat-value bench-color-decode">{r.decodeMs.toFixed(2)} ms</b>
              <span className="bench-stat-sub">{r.decodeIps.toLocaleString()} 指令/秒 · 解码 {r.decodePathDecodes.toLocaleString()} 次</span>
            </div>
            <div className="bench-stat">
              <span className="bench-stat-label">基本块编译耗时</span>
              <b className="bench-stat-value bench-color-block">{r.blockMs.toFixed(2)} ms</b>
              <span className="bench-stat-sub">{r.blockIps.toLocaleString()} 指令/秒 · 静态解码仅 {r.blockStaticDecodes} 次 · {r.blockCount} 个块</span>
            </div>
            <div className="bench-stat">
              <span className="bench-stat-label">块路径相对加速</span>
              <b className="bench-stat-value">{r.speedup.toFixed(2)}×</b>
              <span className="bench-stat-sub">总动态指令 {r.totalInstructions.toLocaleString()} 条（{r.rounds} 轮 × {r.instructionsPerRound}）</span>
            </div>
          </div>

          <BenchChart result={r} />
          <p className="bench-note">
            注：耗时含每步不可避免的状态数组复制与差异记录；块路径省下的是重复解码与指令分派开销。
            交互调试时即使使用块模式，循环仍按每条指令边界检查断点/预算，不会整块跨过断点。
          </p>
        </div>
      ) : null}
    </div>
  );
}
