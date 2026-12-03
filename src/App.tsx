import { useEffect, useMemo, useRef, useState } from 'react';
import { useStudio } from './hooks/useStudio';
import { CodeEditor, CodeEditorHandle } from './components/CodeEditor';
import { MemoryCanvas } from './components/MemoryCanvas';
import { RegisterPanel } from './components/RegisterPanel';
import { ExplainPanel } from './components/ExplainPanel';
import { TraceLog } from './components/TraceLog';
import { BreakpointPanel } from './components/BreakpointPanel';
import { SavePanel } from './components/SavePanel';
import { BenchmarkPanel } from './components/BenchmarkPanel';
import { TestBenchPanel } from './components/TestBenchPanel';
import { HelpCard } from './components/HelpCard';
import { describePause } from './components/pauseText';
import { PRESETS } from './vm/presets';
import type { SavedSessionRecord } from './vm/storage';
import { hex2, hex4 } from './vm/util';

type TabKey = 'explain' | 'trace' | 'bp' | 'save' | 'bench' | 'testbench';

const TABS: Array<{ key: TabKey; label: string }> = [
  { key: 'explain', label: '指令解释' },
  { key: 'trace', label: '执行日志' },
  { key: 'bp', label: '断点' },
  { key: 'save', label: '存档（IndexedDB）' },
  { key: 'bench', label: '解码 vs 块编译' },
  { key: 'testbench', label: '有界输入测试台' },
];

export function App() {
  const studio = useStudio();
  const s = studio.snap;

  // 编辑稿是 App 持有的草稿状态；只有点击“装载”/选择预设/恢复存档才进入控制器
  const [draft, setDraft] = useState<string>(() => studio.snap.program?.source ?? '');
  const [programName, setProgramName] = useState<string>(studio.snap.programName);
  const [presetId, setPresetId] = useState<string>(studio.snap.program?.id ?? PRESETS[0].id);
  const [tab, setTab] = useState<TabKey>('explain');
  const editorRef = useRef<CodeEditorHandle>(null);

  const lastEvent = s.events.length > 0 ? s.events[s.events.length - 1] : null;
  const pcLine =
    s.program && s.machine.pc >= 0 && s.machine.pc < s.program.instructions.length
      ? s.program.instructions[s.machine.pc].line
      : null;
  const errorLines = useMemo(() => [...new Set(s.loadErrors.map((e) => e.line))], [s.loadErrors]);
  const pause = describePause(s.debug, s.program);
  const touchedCount = useMemo(() => s.machine.mem.reduce((n, v) => n + (v !== 0 ? 1 : 0), 0), [s.machine]);

  // 提示条自动关闭
  useEffect(() => {
    if (!s.notice) return;
    const t = window.setTimeout(() => studio.clearNotice(), 4600);
    return () => window.clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [s.notice?.nonce]);

  // 全局快捷键：Ctrl/⌘+Enter 运行/继续，F10 单步，Esc 暂停
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
        e.preventDefault();
        void studio.run();
      } else if (e.key === 'F10') {
        e.preventDefault();
        studio.stepOnce();
      } else if (e.key === 'Escape') {
        studio.requestPause();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [studio]);

  const handleLoad = () => {
    const r = studio.loadSource(draft, programName.trim() || '我的程序');
    if (!r.ok && r.errors && r.errors.length > 0) {
      const line = r.errors[0].line;
      window.setTimeout(() => editorRef.current?.revealLine(line), 60);
    }
  };

  const handlePresetChange = (id: string) => {
    setPresetId(id);
    const p = PRESETS.find((x) => x.id === id);
    if (!p) return;
    setDraft(p.source);
    setProgramName(p.name);
    studio.loadSource(p.source, p.name);
    if (id === 'error-demo') {
      window.setTimeout(() => {
        const first = studio.snap.loadErrors[0]?.line;
        if (first) editorRef.current?.revealLine(first);
      }, 90);
    }
  };

  const handleRestored = (rec: SavedSessionRecord) => {
    setDraft(rec.source);
    setProgramName(rec.programName);
  };

  const running = s.debug.status === 'running';
  const terminal = s.debug.status === 'halted' || s.debug.status === 'error';
  const canStep = !!s.program && !running && !terminal;
  const canRun = !!s.program && !running && !terminal;
  const runLabel = running
    ? '运行中…'
    : s.debug.reason?.kind === 'breakpoint'
      ? '继续 · 绕过本次断点'
      : s.debug.status === 'paused'
        ? '继续运行'
        : '连续运行';

  const selectedAddr = s.selectedAddr;
  const selectedValue = selectedAddr !== null ? s.machine.mem[selectedAddr] : null;

  return (
    <div className="app-shell">
      <header className="app-header">
        <div className="brand">
          <div className="brand-logo" aria-hidden="true">
            <svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
              <rect x="3" y="4" width="18" height="16" rx="2" />
              <path d="M7 9h4M7 13h7M7 17h5" />
              <path d="M16 9l2 2-2 2" />
            </svg>
          </div>
          <div className="brand-text">
            <h1>汇编教学调试台</h1>
            <p>ASM Studio · React + TypeScript + Canvas + IndexedDB · 虚构 16 位虚拟机，不执行本机机器码</p>
          </div>
        </div>
        <div className="header-right">
          <div className="identity-badge" title="当前已装载程序的身份（内容哈希）">
            <span className={`identity-dot ${running ? 'is-running' : ''}`} />
            <div className="identity-text">
              <div className="identity-name">{s.program?.name ?? '无程序'}</div>
              <div className="identity-id">{s.program ? `${s.program.id} · 指纹 ${s.program.sourceHash}` : '—'}</div>
            </div>
          </div>
          <div className="mode-switch" role="group" aria-label="执行引擎">
            <button type="button" className={s.mode === 'decode' ? 'active' : ''} onClick={() => studio.setMode('decode')} title="每条指令现场解码并解释">
              逐条解码
            </button>
            <button type="button" className={s.mode === 'blocks' ? 'active' : ''} onClick={() => studio.setMode('blocks')} title="装载时编译基本块为内部操作，热循环复用；重装后旧块废弃">
              基本块编译
            </button>
          </div>
        </div>
      </header>

      <div className="control-bar card">
        <div className="control-group">
          <button type="button" className="btn btn-primary" onClick={handleLoad} title="汇编编辑稿；有错误时定位到源码行且不影响当前程序">
            <IconLoad /> 装载
          </button>
          <button type="button" className="btn" onClick={() => studio.stepOnce()} disabled={!canStep} title="执行一条指令并暂停（F10）">
            <IconStep /> 单步
          </button>
          <button type="button" className="btn btn-run" onClick={() => void studio.run()} disabled={!canRun} title="连续运行，遇断点/预算/错误暂停（Ctrl+Enter）">
            {running ? <IconSpinner /> : <IconPlay />} {runLabel}
          </button>
          <button type="button" className="btn" onClick={() => studio.requestPause()} disabled={!running} title="在下一条指令边界暂停（Esc）">
            <IconPause /> 暂停
          </button>
          <button type="button" className="btn" onClick={() => studio.reset()} disabled={!s.program} title="回到装载初态：PC=0，寄存器/内存全零，清空日志">
            <IconReset /> 重置
          </button>
        </div>
        <div className="control-group control-settings">
          <label className="field">
            <span>指令预算</span>
            <input
              type="number"
              className="num-input"
              min={1}
              max={1_000_000}
              value={s.budget}
              onChange={(e) => studio.setBudget(Number(e.target.value))}
              aria-label="连续运行指令数预算"
            />
          </label>
          <label className="field speed-field">
            <span>速度 · {s.speedMs === 0 ? '极速' : `${s.speedMs}ms/步`}</span>
            <input
              type="range"
              min={0}
              max={120}
              step={5}
              value={s.speedMs}
              onChange={(e) => studio.setSpeedMs(Number(e.target.value))}
              aria-label="每步延迟毫秒"
            />
          </label>
          <div className="step-counter" title="本次装载以来已原子执行的指令总数">
            <b>{s.machine.steps.toLocaleString()}</b>
            <span>条已执行</span>
          </div>
        </div>
      </div>

      <div className={`pause-banner tone-${pause.tone}`} role="status" aria-live="polite">
        <span className={`pause-dot pause-dot-${pause.tone}`} />
        <div className="pause-copy">
          <b>{pause.title}</b>
          <span>{pause.detail}</span>
        </div>
        <div className="pause-pc">
          PC <b>{s.machine.pc}</b>
          <span>/ {s.program?.instructions.length ?? 0} 条指令</span>
        </div>
      </div>

      <main className="main-grid">
        <section className="col-left">
          <div className="card editor-card">
            <div className="card-head editor-card-head">
              <h2>源码编辑 <span className="head-sub">编辑稿与已装载程序分离</span></h2>
              <div className="editor-head-tools">
                <select className="select" value={presetId} onChange={(e) => handlePresetChange(e.target.value)} aria-label="选择内置程序">
                  {PRESETS.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name}
                    </option>
                  ))}
                </select>
                <input
                  className="text-input program-name-input"
                  value={programName}
                  onChange={(e) => setProgramName(e.target.value)}
                  placeholder="程序名"
                  aria-label="程序名称"
                  maxLength={40}
                />
              </div>
            </div>

            <CodeEditor
              ref={editorRef}
              value={draft}
              onChange={setDraft}
              breakpointLines={s.breakpointLines}
              pcLine={pcLine}
              errorLines={errorLines}
              onToggleBreakpoint={(line) => studio.toggleBreakpoint(line)}
            />

            <div className="editor-footer">
              {s.loadErrors.length > 0 ? (
                <ul className="error-list">
                  {s.loadErrors.slice(0, 8).map((e, i) => (
                    <li key={`${e.line}-${e.code}-${i}`}>
                      <button type="button" className="error-item" onClick={() => editorRef.current?.revealLine(e.line)}>
                        <span className="error-line">第 {e.line} 行</span>
                        <span className="error-msg">{e.message}</span>
                      </button>
                    </li>
                  ))}
                  {s.loadErrors.length > 8 ? <li className="error-more">…共 {s.loadErrors.length} 个错误，点击上方条目可定位</li> : null}
                </ul>
              ) : (
                <div className="load-ok">
                  <span className="load-ok-icon">✓</span>
                  已装载 <b>{s.program?.instructions.length ?? 0}</b> 条指令、{Object.keys(s.program?.labels ?? {}).length} 个标签
                  {draft !== s.program?.source ? (
                    <span className="dirty-tag">编辑稿有未装载修改（执行仍用旧装载程序）</span>
                  ) : (
                    <span className="clean-tag">编辑稿 = 已装载</span>
                  )}
                </div>
              )}
            </div>
          </div>

          <HelpCard />
        </section>

        <section className="col-right">
          <div className="card">
            <div className="card-head">
              <h2>寄存器</h2>
              <span className="card-hint">R0–R3 · 无符号 16 位 · 黄色闪烁为本步写入</span>
            </div>
            <RegisterPanel machine={s.machine} lastEvent={lastEvent} />
          </div>

          <div className="card memory-card">
            <div className="card-head">
              <h2>数据内存 · Canvas 视图</h2>
              <span className="card-hint">256 个 16 位字 · 点击格子查看</span>
            </div>
            <div className="memory-body">
              <MemoryCanvas machine={s.machine} selectedAddr={s.selectedAddr} onSelect={(a) => studio.selectAddr(a)} lastEvent={lastEvent} />
              <aside className="memory-detail">
                {selectedAddr === null || selectedValue === null ? (
                  <div className="mem-detail-empty">点击左侧内存格，查看该地址的十进制 / 十六进制 / 二进制值。</div>
                ) : (
                  <div className="mem-selected">
                    <div className="mem-sel-addr">
                      地址 {selectedAddr} <code>0x{hex2(selectedAddr)}</code>
                    </div>
                    <div className="mem-sel-value">
                      {selectedValue} <span>dec</span>
                    </div>
                    <div className="mem-sel-hex">
                      0x{hex4(selectedValue)} · u16
                    </div>
                    <div className="mem-sel-bin">{selectedValue.toString(2).padStart(16, '0')}₂</div>
                    <button type="button" className="btn btn-ghost btn-sm" onClick={() => studio.selectAddr(null)}>
                      取消选中
                    </button>
                  </div>
                )}
                <div className="mem-recent">
                  <div className="mem-recent-title">最近一步内存差异</div>
                  {lastEvent?.kind === 'instruction' && lastEvent.changes.mem.length > 0 ? (
                    <ul>
                      {lastEvent.changes.mem.map((c) => (
                        <li key={c.addr}>
                          <code>[{c.addr}]</code> {hex4(c.from)} → <b>{hex4(c.to)}</b>
                          <span className="mem-diff-dec">（{c.from}→{c.to}）</span>
                        </li>
                      ))}
                    </ul>
                  ) : (
                    <div className="mem-recent-empty">最近一步没有内存写入变化</div>
                  )}
                  <div className="mem-touched">与装载初态（全零）不同的格子：{touchedCount} / 256</div>
                </div>
              </aside>
            </div>
            <div className="memory-legend">
              <span className="legend-scale">
                0
                <i className="legend-gradient" />
                65535
              </span>
              <span className="legend-item">
                <i className="legend-dot legend-dot-blue" />非零格（内存差异）
              </span>
              <span className="legend-item">
                <i className="legend-ring" />本步写入脉冲
              </span>
              <span className="legend-item">
                <i className="legend-box-selected" />选中
              </span>
            </div>
          </div>

          <div className="card tabs-card">
            <div className="tabs" role="tablist">
              {TABS.map((t) => (
                <button
                  key={t.key}
                  type="button"
                  role="tab"
                  aria-selected={tab === t.key}
                  className={`tab-btn ${tab === t.key ? 'active' : ''}`}
                  onClick={() => setTab(t.key)}
                >
                  {t.label}
                  {t.key === 'bp' && s.breakpointLines.length > 0 ? <span className="tab-badge">{s.breakpointLines.length}</span> : null}
                </button>
              ))}
            </div>
            <div className="tab-content">
              {tab === 'explain' ? <ExplainPanel studio={studio} /> : null}
              {tab === 'trace' ? <TraceLog studio={studio} /> : null}
              {tab === 'bp' ? <BreakpointPanel studio={studio} /> : null}
              {tab === 'save' ? <SavePanel studio={studio} onRestored={handleRestored} /> : null}
              {tab === 'bench' ? <BenchmarkPanel studio={studio} /> : null}
              {tab === 'testbench' ? <TestBenchPanel studio={studio} onLoadPreset={handlePresetChange} /> : null}
            </div>
          </div>
        </section>
      </main>

      <footer className="app-footer">
        所有程序均为题目规定的虚构指令，在浏览器内由教学虚拟机解释执行，不生成、不执行任何本机机器码；存档数据仅保存在当前浏览器的 IndexedDB 中。
      </footer>

      {s.notice ? (
        <div className={`toast toast-${s.notice.kind}`} role="alert">
          <span>{s.notice.text}</span>
          <button type="button" onClick={() => studio.clearNotice()} aria-label="关闭提示">
            ×
          </button>
        </div>
      ) : null}
    </div>
  );
}

/* ---- 内联图标（无第三方图标依赖） ---- */

function IconLoad() {
  return (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M12 3v12" />
      <path d="M7 10l5 5 5-5" />
      <path d="M4 21h16" />
    </svg>
  );
}

function IconStep() {
  return (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      <path d="M6 5v14l10-7z" />
      <rect x="17" y="5" width="2.6" height="14" rx="1" />
    </svg>
  );
}

function IconPlay() {
  return (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      <path d="M7 4.5v15l13-7.5z" />
    </svg>
  );
}

function IconPause() {
  return (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      <rect x="6" y="5" width="4" height="14" rx="1" />
      <rect x="14" y="5" width="4" height="14" rx="1" />
    </svg>
  );
}

function IconReset() {
  return (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M3 12a9 9 0 1 0 3-6.7" />
      <path d="M3 4v5h5" />
    </svg>
  );
}

function IconSpinner() {
  return (
    <svg className="icon-spin" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" aria-hidden="true">
      <path d="M21 12a9 9 0 1 1-6.2-8.56" />
    </svg>
  );
}
