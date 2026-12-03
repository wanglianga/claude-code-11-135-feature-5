import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';

export interface CodeEditorHandle {
  /** 滚动并高亮到指定源码行（1-based），尽量把该行移到视口中部。 */
  revealLine: (line: number) => void;
  focus: () => void;
}

interface CodeEditorProps {
  value: string;
  onChange: (next: string) => void;
  breakpointLines: number[];
  /** 当前 PC 对应的源码行（1-based）；PC 越界时为 null */
  pcLine: number | null;
  /** 装载错误涉及的源码行 */
  errorLines: number[];
  onToggleBreakpoint: (line: number) => void;
}

const LINE_H = 22;
const PAD_Y = 10;

/**
 * 源码编辑器：透明 textarea 覆盖在行高亮层之上，左侧独立行号/断点槽，
 * 三者滚动同步。断点点击、PC 行/错误行高亮、Tab 缩进、错误行闪烁均在此实现。
 */
export const CodeEditor = forwardRef<CodeEditorHandle, CodeEditorProps>(function CodeEditor(
  { value, onChange, breakpointLines, pcLine, errorLines, onToggleBreakpoint },
  ref,
) {
  const taRef = useRef<HTMLTextAreaElement | null>(null);
  const gutterInnerRef = useRef<HTMLDivElement | null>(null);
  const hlInnerRef = useRef<HTMLDivElement | null>(null);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const [flashLine, setFlashLine] = useState<number | null>(null);
  const flashTimer = useRef<number | null>(null);

  const lines = value.split('\n');
  const bpSet = new Set(breakpointLines);
  const errSet = new Set(errorLines);

  const syncScroll = useCallback(() => {
    const ta = taRef.current;
    if (!ta) return;
    const { scrollTop, scrollLeft, scrollWidth } = ta;
    if (gutterInnerRef.current) {
      gutterInnerRef.current.style.transform = `translateY(${-scrollTop}px)`;
    }
    if (hlInnerRef.current) {
      hlInnerRef.current.style.transform = `translate(${-scrollLeft}px, ${-scrollTop}px)`;
      hlInnerRef.current.style.width = `${Math.max(scrollWidth, ta.clientWidth)}px`;
    }
  }, []);

  useLayoutEffect(() => {
    syncScroll();
  }, [value, syncScroll]);

  useEffect(() => {
    const ta = taRef.current;
    if (!ta) return;
    const ro = new ResizeObserver(() => syncScroll());
    ro.observe(ta);
    return () => ro.disconnect();
  }, [syncScroll]);

  useEffect(() => {
    return () => {
      if (flashTimer.current !== null) window.clearTimeout(flashTimer.current);
    };
  }, []);

  useImperativeHandle(ref, () => ({
    revealLine: (line: number) => {
      const ta = taRef.current;
      if (!ta) return;
      const target = PAD_Y + (line - 1) * LINE_H;
      ta.scrollTop = Math.max(0, target - ta.clientHeight / 2 + LINE_H / 2);
      // 把光标放到该行行首
      const lineStart = value.split('\n').slice(0, line - 1).reduce((acc, l) => acc + l.length + 1, 0);
      ta.focus();
      ta.setSelectionRange(lineStart, lineStart);
      syncScroll();
      setFlashLine(line);
      if (flashTimer.current !== null) window.clearTimeout(flashTimer.current);
      flashTimer.current = window.setTimeout(() => setFlashLine(null), 1400);
    },
    focus: () => taRef.current?.focus(),
  }));

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Tab') {
      e.preventDefault();
      const ta = e.currentTarget;
      const { selectionStart: s, selectionEnd: en, value: v } = ta;
      const next = v.slice(0, s) + '  ' + v.slice(en);
      onChange(next);
      requestAnimationFrame(() => {
        ta.selectionStart = ta.selectionEnd = s + 2;
      });
    }
  };

  return (
    <div className="code-editor" ref={wrapRef}>
      <div className="editor-gutter" aria-hidden={false}>
        <div className="gutter-inner" ref={gutterInnerRef}>
          {lines.map((_, i) => {
            const lineNo = i + 1;
            const isBp = bpSet.has(lineNo);
            const isPc = pcLine === lineNo;
            const isErr = errSet.has(lineNo);
            return (
              <button
                type="button"
                key={lineNo}
                className={[
                  'gutter-row',
                  isBp ? 'is-bp' : '',
                  isPc ? 'is-pc' : '',
                  isErr ? 'is-err' : '',
                ].join(' ')}
                style={{ height: LINE_H }}
                onClick={() => onToggleBreakpoint(lineNo)}
                title={
                  isBp
                    ? `第 ${lineNo} 行：断点已设置（点击移除）`
                    : `在第 ${lineNo} 行设置/移除断点（仅含指令的行有效）`
                }
                aria-label={`第 ${lineNo} 行断点切换`}
              >
                <span className="gutter-bp-slot">
                  {isBp ? <span className="bp-dot" /> : <span className="bp-dot bp-dot-empty" />}
                </span>
                <span className="gutter-pc-slot">{isPc ? <span className="pc-arrow">▶</span> : null}</span>
                <span className="gutter-line-no">{lineNo}</span>
              </button>
            );
          })}
        </div>
      </div>

      <div className="editor-main">
        <div className="hl-layer" aria-hidden="true">
          <div className="hl-inner" ref={hlInnerRef}>
            {lines.map((_, i) => {
              const lineNo = i + 1;
              const cls = [
                'hl-row',
                pcLine === lineNo ? 'hl-pc' : '',
                errSet.has(lineNo) ? 'hl-error' : '',
                flashLine === lineNo ? 'hl-flash' : '',
              ].join(' ');
              return <div key={lineNo} className={cls} style={{ height: LINE_H }} />;
            })}
          </div>
        </div>
        <textarea
          ref={taRef}
          className="editor-textarea"
          value={value}
          onChange={(e) => onChange(e.target.value)}
          onScroll={syncScroll}
          onKeyDown={handleKeyDown}
          spellCheck={false}
          autoCapitalize="off"
          autoCorrect="off"
          autoComplete="off"
          wrap="off"
          aria-label="汇编源码编辑区"
        />
      </div>
    </div>
  );
});
