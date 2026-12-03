import { useEffect, useState } from 'react';
import { Studio } from '../vm/studio';
import { SavedSessionRecord } from '../vm/storage';

interface SavePanelProps {
  studio: Studio;
  /** 恢复成功后通知 App 同步编辑稿/程序名 */
  onRestored: (record: SavedSessionRecord) => void;
}

function formatTime(ts: number): string {
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getMonth() + 1}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

const DEBUG_LABEL: Record<string, string> = {
  ready: '就绪',
  running: '运行中(快照)',
  paused: '暂停',
  halted: 'HALT 停止',
  error: '取指错误',
};

/** IndexedDB 存档：保存程序身份 + 完整机器态；列表支持恢复/删除。 */
export function SavePanel({ studio, onRestored }: SavePanelProps) {
  const s = studio.snap;
  const [name, setName] = useState('');
  const [busyId, setBusyId] = useState<string | null>(null);

  useEffect(() => {
    void studio.refreshSaves();
  }, [studio]);

  const handleSave = async () => {
    const record = await studio.saveCurrent(name || `${s.programName} · ${new Date().toLocaleTimeString()}`);
    if (record) setName('');
  };

  const handleRestore = async (id: string) => {
    setBusyId(id);
    try {
      const rec = await studio.restoreSession(id);
      if (rec) onRestored(rec);
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div className="save-panel">
      <div className="save-form">
        <input
          className="text-input"
          type="text"
          value={name}
          placeholder={`存档名称（默认：${s.programName}）`}
          onChange={(e) => setName(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') void handleSave();
          }}
          maxLength={60}
          aria-label="存档名称"
        />
        <button type="button" className="btn btn-primary btn-sm" onClick={() => void handleSave()} disabled={!s.program}>
          保存当前工作台
        </button>
      </div>
      <p className="save-hint">
        存档写入浏览器 IndexedDB（库 asm-studio-db），包含程序身份（id/源码指纹/精确源码）、断点、引擎与设置，
        以及完整机器态（R0–R3、256 个内存字、PC、已执行步数、HALT/取指错误与暂停原因）。
      </p>

      {s.saves.length === 0 ? (
        <div className="tab-empty">暂无存档。调试到任意位置后点击“保存当前工作台”，刷新页面也能从这里恢复现场。</div>
      ) : (
        <ul className="save-list">
          {s.saves.map((meta) => (
            <li key={meta.id} className="save-item">
              <div className="save-item-main">
                <div className="save-item-title">
                  {meta.name}
                  <span className={`save-status save-status-${meta.debug.status}`}>{DEBUG_LABEL[meta.debug.status] ?? meta.debug.status}</span>
                </div>
                <div className="save-item-meta">
                  {formatTime(meta.savedAt)} · {meta.programName} · 已执行 {meta.steps} 条 · PC={meta.debug.reason?.pc ?? '—'} ·{' '}
                  {meta.mode === 'blocks' ? '块编译' : '逐条解码'} · {meta.breakpoints.length} 断点
                </div>
                <div className="save-item-id" title={meta.programId}>
                  身份 {meta.programId} / 指纹 {meta.sourceHash}
                </div>
              </div>
              <div className="save-item-actions">
                <button
                  type="button"
                  className="btn btn-accent btn-sm"
                  disabled={busyId === meta.id}
                  onClick={() => void handleRestore(meta.id)}
                >
                  {busyId === meta.id ? '恢复中…' : '恢复'}
                </button>
                <button
                  type="button"
                  className="btn btn-ghost btn-sm btn-danger-text"
                  disabled={busyId === meta.id}
                  onClick={() => void studio.removeSession(meta.id)}
                >
                  删除
                </button>
              </div>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
