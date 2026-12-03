import { Studio } from '../vm/studio';

const RENDER_CAP = 160;

/** 执行追踪日志：最新在最上，含行号/PC/指令与逐条解释。 */
export function TraceLog({ studio }: { studio: Studio }) {
  const events = studio.snap.events;
  const visible = events.slice(-RENDER_CAP).reverse();

  if (events.length === 0) {
    return (
      <div className="tab-empty">
        还没有执行记录。装载程序后点击“单步”或“连续运行”，这里会按指令边界记录 PC、源码行、指令文本与解释。
      </div>
    );
  }

  return (
    <div className="trace-log">
      {events.length > RENDER_CAP ? (
        <div className="trace-cap">仅显示最近 {RENDER_CAP} 条（控制器保留最近 400 条）。</div>
      ) : null}
      {visible.map((e) => (
        <div key={e.seq + '-' + e.pc + '-' + e.line} className={`trace-row ${e.kind === 'fetch' ? 'trace-fetch' : ''}`}>
          <div className="trace-row-head">
            <span className="trace-seq">#{e.seq}</span>
            {e.kind === 'fetch' ? (
              <span className="trace-op trace-op-fetch">FETCH-ERROR</span>
            ) : (
              <span className={`trace-op trace-op-${(e.op ?? '').toLowerCase()}`}>{e.op}</span>
            )}
            <span className="trace-loc">L{e.line} · PC={e.pc}</span>
            <code className="trace-text">{e.text}</code>
          </div>
          <div className="trace-explain">{e.explanation}</div>
        </div>
      ))}
    </div>
  );
}
