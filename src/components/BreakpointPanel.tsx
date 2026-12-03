import { Studio } from '../vm/studio';

/** 断点列表：按源码行列出，标注该行对应的指令；可单行移除或全部清除。 */
export function BreakpointPanel({ studio }: { studio: Studio }) {
  const s = studio.snap;
  const lines = s.breakpointLines;
  const program = s.program;

  const instructionAtLine = (line: number) => program?.instructions.find((i) => i.line === line) ?? null;

  if (lines.length === 0) {
    return (
      <div className="tab-empty">
        暂无断点。在左侧编辑器行号槽点击任意<b>含指令的行</b>即可设置断点；
        连续运行会在执行目标指令前暂停。从断点继续时只绕过本次断点一次，循环再次到达会重新命中。
      </div>
    );
  }

  return (
    <div className="bp-panel">
      <div className="bp-toolbar">
        <span className="bp-count">共 {lines.length} 个断点</span>
        <button type="button" className="btn btn-ghost btn-sm" onClick={() => lines.forEach((l) => studio.toggleBreakpoint(l))}>
          全部清除
        </button>
      </div>
      <ul className="bp-list">
        {lines.map((line) => {
          const ins = instructionAtLine(line);
          return (
            <li key={line} className="bp-item">
              <span className="bp-dot bp-dot-solid" />
              <span className="bp-line">第 {line} 行</span>
              {ins ? (
                <code className="bp-ins">
                  PC={ins.index} · {ins.text}
                </code>
              ) : (
                <span className="bp-warn">该行没有指令（标签声明/空行/注释），不会触发</span>
              )}
              <button
                type="button"
                className="btn btn-ghost btn-sm bp-remove"
                onClick={() => studio.toggleBreakpoint(line)}
                aria-label={`移除第 ${line} 行断点`}
              >
                移除
              </button>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
