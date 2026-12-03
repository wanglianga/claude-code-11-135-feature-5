/**
 * 基本块编译路径。
 *
 * 基本块划分（经典 leader 规则）：
 *  - 下标 0 是 leader；
 *  - 每条 JNZ 的跳转目标是 leader；
 *  - 每条 JNZ / HALT 的下一条指令（若存在）是 leader。
 * 两个相邻 leader 之间的指令构成一个基本块；块内顺序执行，
 * JNZ/HALT 一定位于块尾（它们都会改变或终结控制流）。
 *
 * 编译时把每条 SourceInstruction 一次性解码为内部 DecodedOp 并按块组织；
 * 热循环重复到达同一指令时直接复用 op，不再反复解码文本。
 * 重新装载会生成全新 CompiledProgram，旧块随旧程序一起被丢弃
 * （Studio 持有新对象引用，旧运行回调通过 generation 令牌失效）。
 *
 * 交互执行仍然在“每条指令边界”做断点/预算/取消检查，
 * 状态转移逐条原子提交，因此块绝不会跨过断点。
 */
import { DecodedOp, LoadedProgram, SourceInstruction } from './types';
import { decodeInstruction } from './engine';

export interface CompiledOp {
  pc: number;
  line: number;
  decoded: DecodedOp;
}

export interface BasicBlock {
  /** 块序号（从 0 开始） */
  id: number;
  /** 块首指令下标 */
  startPc: number;
  /** 块尾指令下标（含） */
  endPc: number;
  /** 块内编译后的操作（按执行顺序） */
  ops: CompiledOp[];
  /** 成为 leader 的原因，供 UI 块图解释 */
  leaderReason: string;
  /** 若块首恰好是某个标签，记录标签名 */
  label?: string;
}

export interface CompiledProgram {
  programId: string;
  blocks: BasicBlock[];
  /** pc -> 预解码操作，供单步/交互循环按 PC 取用 */
  opByPc: Map<number, DecodedOp>;
  /** 块首 pc -> 块，供块级紧凑执行 */
  blockByStart: Map<number, BasicBlock>;
  length: number;
  /** 静态解码次数 = 指令条数（对比解码路径的动态解码次数） */
  staticDecodeCount: number;
}

export function compileBlocks(program: LoadedProgram): CompiledProgram {
  const insns = program.instructions;
  const n = insns.length;

  const leaderReasons = new Map<number, string>();
  const markLeader = (pc: number, reason: string): void => {
    if (pc >= 0 && pc < n && !leaderReasons.has(pc)) leaderReasons.set(pc, reason);
  };

  markLeader(0, '程序入口（PC=0）');
  for (const ins of insns) {
    if (ins.op === 'JNZ' && ins.operands.label) {
      const target = program.labels[ins.operands.label]?.pc;
      if (target !== undefined) markLeader(target, `JNZ ${ins.operands.label} 的跳转目标`);
    }
    if (ins.op === 'JNZ' || ins.op === 'HALT') {
      markLeader(ins.index + 1, `${ins.op} 之后的顺序下一条`);
    }
  }

  const leaders = [...leaderReasons.keys()].sort((a, b) => a - b);
  const labelAtPc = new Map<number, string>();
  for (const [name, def] of Object.entries(program.labels)) {
    if (def.pc >= 0 && def.pc < n) labelAtPc.set(def.pc, name);
  }

  const opByPc = new Map<number, DecodedOp>();
  const blockByStart = new Map<number, BasicBlock>();
  const blocks: BasicBlock[] = [];

  for (let b = 0; b < leaders.length; b++) {
    const startPc = leaders[b];
    const endPc = b + 1 < leaders.length ? leaders[b + 1] - 1 : n - 1;
    const ops: CompiledOp[] = [];
    for (let pc = startPc; pc <= endPc; pc++) {
      const ins: SourceInstruction = insns[pc];
      const decoded = decodeInstruction(ins, program);
      opByPc.set(pc, decoded);
      ops.push({ pc, line: ins.line, decoded });
    }
    const block: BasicBlock = {
      id: b,
      startPc,
      endPc,
      ops,
      leaderReason: leaderReasons.get(startPc) ?? 'leader',
      label: labelAtPc.get(startPc),
    };
    blocks.push(block);
    blockByStart.set(startPc, block);
  }

  return {
    programId: program.id,
    blocks,
    opByPc,
    blockByStart,
    length: n,
    staticDecodeCount: n,
  };
}
