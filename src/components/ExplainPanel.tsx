import { Studio } from '../vm/studio';
import { decodeInstruction } from '../vm/engine';
import { hex4 } from '../vm/util';

/** “指令解释”页：当前 PC 指令的逐条解码说明 + 最近一步的真实状态差异。 */
export function ExplainPanel({ studio }: { studio: Studio }) {
  const s = studio.snap;
  const program = s.program;
  const m = s.machine;
  const last = s.events.length > 0 ? s.events[s.events.length - 1] : null;

  const current =
    program && m.pc >= 0 && m.pc < program.instructions.length
      ? decodeInstruction(program.instructions[m.pc], program)
      : null;

  return (
    <div className="explain-panel">
      <section className="explain-card">
        <div className="explain-card-head">
          <span className="explain-badge">当前 PC</span>
          {current ? (
            <span className="explain-loc">
              下标 PC={current.pc} · 源码第 {current.line} 行 · <code>{current.text}</code>
            </span>
          ) : (
            <span className="explain-loc explain-fetch">PC={m.pc} 越出指令数组（长度 {program?.instructions.length ?? 0}）</span>
          )}
        </div>
        {current ? (
          <p className="explain-text">{current.explain}</p>
        ) : (
          <p className="explain-text explain-fetch-text">
            没有可解码的指令：下一次取指将触发取指错误暂停，且不会改变机器态。请重新装载或重置程序。
          </p>
        )}
      </section>

      <section className="explain-card">
        <div className="explain-card-head">
          <span className="explain-badge explain-badge-alt">最近一步差异</span>
          {last ? (
            <span className="explain-loc">
              #{last.seq} · {last.kind === 'fetch' ? '取指' : `第 ${last.line} 行 ${last.text}`} · PC {last.changes.pcFrom} → {last.changes.pcTo}
            </span>
          ) : (
            <span className="explain-loc">尚未执行指令</span>
          )}
        </div>

        {!last ? (
          <p className="explain-text muted">点击工具栏“单步”逐条执行，或“连续运行”；每条指令的解码解释与寄存器/内存变化会显示在这里。</p>
        ) : last.kind === 'fetch' ? (
          <p className="explain-text explain-fetch-text">{last.explanation}</p>
        ) : (
          <div className="diff-chips">
            {last.changes.regs.length === 0 && last.changes.mem.length === 0 ? (
              <span className="diff-empty">本指令没有改变寄存器或内存（例如 HALT，或写入了相同的值）。</span>
            ) : (
              <>
                {last.changes.regs.map((c) => (
                  <span key={`r${c.index}`} className="diff-chip diff-reg">
                    R{c.index} <b>{hex4(c.from)}</b> → <b className="diff-to">{hex4(c.to)}</b>
                    <em>（{c.from} → {c.to}）</em>
                  </span>
                ))}
                {last.changes.mem.map((c) => (
                  <span key={`m${c.addr}`} className="diff-chip diff-mem">
                    内存[{c.addr}] <b>{hex4(c.from)}</b> → <b className="diff-to">{hex4(c.to)}</b>
                    <em>（{c.from} → {c.to}）</em>
                  </span>
                ))}
              </>
            )}
          </div>
        )}
      </section>

      <section className="explain-card explain-tip">
        <div className="explain-card-head"><span className="explain-badge">教学提示</span></div>
        <p className="explain-text muted">
          切换到“基本块编译”后连续运行，热循环里的指令只在装载时解码一次、块内复用内部操作；
          但单步、断点和预算仍按每条指令的准确边界生效，状态与逐条参考执行完全一致（见“性能对比”页的自动校验）。
        </p>
      </section>
    </div>
  );
}
