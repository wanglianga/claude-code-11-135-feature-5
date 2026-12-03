import { DebugState, LoadedProgram } from '../vm/types';

export type PauseTone = 'idle' | 'run' | 'pause' | 'ok' | 'err';

export interface PauseCopy {
  tone: PauseTone;
  title: string;
  detail: string;
}

/** 把调试状态/暂停原因翻译成窗口中醒目的中文说明（只描述真实状态）。 */
export function describePause(debug: DebugState, program: LoadedProgram | null): PauseCopy {
  const r = debug.reason;
  const length = program?.instructions.length ?? 0;

  switch (debug.status) {
    case 'ready':
      return {
        tone: 'idle',
        title: '已装载 · 就绪',
        detail: program
          ? `「${program.name}」共 ${length} 条指令，PC=0，R0–R3 与内存 0–255 全部为零。可单步观察每条指令，或连续运行。`
          : '尚未装载程序。',
      };
    case 'running':
      return {
        tone: 'run',
        title: '连续运行中',
        detail: '每条指令都原子更新寄存器/内存；断点、指令预算与手动暂停均在准确的指令边界生效。',
      };
    case 'halted':
      return {
        tone: 'ok',
        title: 'HALT · 程序正常停止',
        detail: `PC 保持在 HALT 指令（下标 ${r?.pc ?? '?'}，源码第 ${r?.line ?? '?'} 行），寄存器与内存保留最终值。点击“重置”回到装载初态。`,
      };
    case 'error':
      return {
        tone: 'err',
        title: '取指错误 · 已暂停',
        detail: `下一次取指 PC=${r?.pc ?? '?'} 越出只读指令数组（长度 ${length}，合法下标 0..${Math.max(0, length - 1)}）。该次取指未执行指令、未改变机器态；请检查程序结尾是否缺少 HALT，或跳转目标是否越界。`,
      };
    case 'paused':
      switch (r?.kind) {
        case 'breakpoint':
          return {
            tone: 'pause',
            title: `断点命中 · 源码第 ${r.line ?? '?'} 行（PC=${r.pc ?? '?'}）`,
            detail: '目标指令执行前暂停，机器态尚未包含它。点击“继续”会只绕过本次刚停的断点一次，执行后立即恢复检测；循环再次到达同一行时会重新命中。',
          };
        case 'budget':
          return {
            tone: 'pause',
            title: `指令预算耗尽 · 本段已执行 ${r.budget ?? '?'} 条`,
            detail: '预算耗尽只导致暂停，既不是 HALT，也不能证明程序是死循环。可调高预算后继续，或重置后重新运行。',
          };
        case 'step':
          return {
            tone: 'pause',
            title: `单步暂停 · 下一条 PC=${r.pc ?? '?'}（源码第 ${r.line ?? '?'} 行）`,
            detail: '上一条指令已原子提交；在“指令解释”页可查看它的逐条解码说明与寄存器/内存差异。',
          };
        case 'user':
          return { tone: 'pause', title: '已手动暂停', detail: '暂停在最近一条已提交指令之后；可以单步推进或继续运行。' };
        case 'restored':
          return { tone: 'pause', title: '已恢复 IndexedDB 存档', detail: '程序身份与完整机器态（PC/寄存器/内存/暂停原因）已还原，可继续调试。' };
        default:
          return { tone: 'pause', title: '已暂停', detail: '' };
      }
  }
}
