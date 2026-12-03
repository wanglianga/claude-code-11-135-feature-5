import { MachineState, TraceEvent } from '../vm/types';
import { hex4 } from '../vm/util';

interface RegisterPanelProps {
  machine: MachineState;
  lastEvent: TraceEvent | null;
}

/** R0..R3 四个无符号 16 位寄存器卡片；最近一步被改写的寄存器播放高亮动画。 */
export function RegisterPanel({ machine, lastEvent }: RegisterPanelProps) {
  const changed = new Set((lastEvent?.kind === 'instruction' ? lastEvent.changes.regs : []).map((c) => c.index));
  const seq = lastEvent?.seq ?? 0;

  return (
    <div className="register-grid">
      {machine.regs.map((value, i) => {
        const isChanged = changed.has(i as 0 | 1 | 2 | 3);
        return (
          <div key={i} className={`reg-card ${isChanged ? 'is-changed' : ''}`}>
            {isChanged ? <span key={seq} className="reg-flash" aria-hidden="true" /> : null}
            <div className="reg-name">R{i}</div>
            <div className="reg-hex">{hex4(value)}</div>
            <div className="reg-dec">{value} <span className="reg-unit">dec</span></div>
            <div className="reg-range">0–65535 · u16</div>
          </div>
        );
      })}
    </div>
  );
}
