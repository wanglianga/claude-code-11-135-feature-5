/**
 * 执行引擎：
 *  - decodeInstruction：把一条 SourceInstruction 解码为内部 DecodedOp，并生成中文逐条解释；
 *  - applyDecoded：对 MachineState 做一次“原子”指令转移（先复制 regs/mem，再一次性提交）；
 *  - stepDecode：逐条解码参考路径（单步与权威对照实现）；
 *  - stepCompiled：基本块编译路径（操作数已预解码，状态转移核心完全相同）。
 *
 * 语义严格按题目：
 *  - R0..R3 为无符号 16 位；ADD 按模 65536 回绕；
 *  - LOAD/STORE 地址为字面量 0..255；
 *  - JNZ 非零跳标签下标，否则 PC+1；
 *  - 其他成功指令 PC+1；
 *  - HALT 置 halted 且 PC 保持在该指令；
 *  - 取指时 PC 越出指令数组 -> fetch 结果，不改变任何机器态字段。
 */
import {
  ChangeSet,
  DecodedOp,
  LoadedProgram,
  MachineState,
  RegIndex,
  SourceInstruction,
  StepResult,
  TraceEvent,
  WORD_MASK,
} from './types';
import { hex4, regName } from './util';

export function createInitialMachine(): MachineState {
  return {
    regs: [0, 0, 0, 0],
    mem: new Array<number>(256).fill(0),
    pc: 0,
    steps: 0,
    halted: false,
    fetchError: null,
  };
}

/** 逐条解码并生成面向初学者的解释文本（只依赖指令本身，不依赖运行态）。 */
export function decodeInstruction(ins: SourceInstruction, program?: LoadedProgram): DecodedOp {
  const pc = ins.index;
  const line = ins.line;
  switch (ins.op) {
    case 'MOV': {
      const rd = ins.operands.regs[0];
      const imm = ins.operands.imm ?? 0;
      return {
        kind: 'MOV',
        line,
        pc,
        rd,
        imm,
        text: ins.text,
        explain: `MOV ${regName(rd)}, ${imm}：把立即数 ${imm}（十六进制 0x${hex4(imm)}）写入寄存器 ${regName(rd)}。这是一次常数装载，不访问内存；执行后 PC 加 1。`,
      };
    }
    case 'ADD': {
      const rd = ins.operands.regs[0];
      const rs = ins.operands.regs[1];
      return {
        kind: 'ADD',
        line,
        pc,
        rd,
        rs,
        text: ins.text,
        explain: `ADD ${regName(rd)}, ${regName(rs)}：计算 ${regName(rd)} + ${regName(rs)}，结果按模 65536 回绕（只保留低 16 位）后写回 ${regName(rd)}。例如 65535 + 1 = 0。执行后 PC 加 1。`,
      };
    }
    case 'LOAD': {
      const rd = ins.operands.regs[0];
      const addr = ins.operands.addr ?? 0;
      return {
        kind: 'LOAD',
        line,
        pc,
        rd,
        addr,
        text: ins.text,
        explain: `LOAD ${regName(rd)}, ${addr}：从数据内存地址 ${addr}（0x${addr.toString(16).toUpperCase().padStart(2, '0')}）读取一个 16 位字，写入 ${regName(rd)}。地址是源码里的字面量，不会随寄存器变化。执行后 PC 加 1。`,
      };
    }
    case 'STORE': {
      const addr = ins.operands.addr ?? 0;
      const rs = ins.operands.regs[0];
      return {
        kind: 'STORE',
        line,
        pc,
        addr,
        rs,
        text: ins.text,
        explain: `STORE ${addr}, ${regName(rs)}：把寄存器 ${regName(rs)} 中的 16 位值写入数据内存地址 ${addr}（0x${addr.toString(16).toUpperCase().padStart(2, '0')}）。写入后该地址的旧值被覆盖。执行后 PC 加 1。`,
      };
    }
    case 'JNZ': {
      const rs = ins.operands.regs[0];
      const label = ins.operands.label ?? '';
      const targetPc = program?.labels[label]?.pc ?? -1;
      return {
        kind: 'JNZ',
        line,
        pc,
        rs,
        label,
        targetPc,
        text: ins.text,
        explain:
          targetPc >= 0
            ? `JNZ ${regName(rs)}, ${label}：检查 ${regName(rs)}；若其值非 0，则把 PC 改为标签 ${label} 指向的指令下标 ${targetPc}（跳回循环/分支）；若为 0，则不跳转，PC 加 1 顺序执行下一条。`
            : `JNZ ${regName(rs)}, ${label}：检查 ${regName(rs)}；非 0 跳转到标签 ${label}，否则顺序执行。`,
      };
    }
    case 'HALT':
      return {
        kind: 'HALT',
        line,
        pc,
        text: ins.text,
        explain: `HALT：程序停止。机器进入停止态，PC 保持在本条 HALT 指令的下标 ${pc}（不会变成 ${pc + 1}）；寄存器与内存保留最终值。`,
      };
  }
}

/**
 * 原子执行一条已解码操作：返回全新 MachineState 与差异集。
 * 任何调用方都拿到“指令执行前/后”的完整快照，不会出现半条指令的中间态。
 */
export function applyDecoded(machine: MachineState, op: DecodedOp): { machine: MachineState; changes: ChangeSet } {
  const regs = machine.regs.slice();
  const mem = machine.mem.slice();
  const regChanges: ChangeSet['regs'] = [];
  const memChanges: ChangeSet['mem'] = [];
  const pcFrom = machine.pc;
  let pcTo = pcFrom + 1;
  let halted = machine.halted;

  const writeReg = (index: RegIndex, value: number): void => {
    const to = value & WORD_MASK;
    const from = regs[index];
    if (from !== to) regChanges.push({ index, from, to });
    regs[index] = to;
  };

  switch (op.kind) {
    case 'MOV':
      writeReg(op.rd, op.imm);
      break;
    case 'ADD':
      writeReg(op.rd, (regs[op.rd] + regs[op.rs]) & WORD_MASK);
      break;
    case 'LOAD':
      writeReg(op.rd, mem[op.addr] & WORD_MASK);
      break;
    case 'STORE': {
      const from = mem[op.addr];
      const to = regs[op.rs] & WORD_MASK;
      if (from !== to) memChanges.push({ addr: op.addr, from, to });
      mem[op.addr] = to;
      break;
    }
    case 'JNZ':
      if (regs[op.rs] !== 0) pcTo = op.targetPc;
      break;
    case 'HALT':
      halted = true;
      pcTo = pcFrom; // PC 保持在 HALT 指令
      break;
  }

  const next: MachineState = {
    regs,
    mem,
    pc: pcTo,
    steps: machine.steps + 1,
    halted,
    fetchError: null,
  };

  return { machine: next, changes: { regs: regChanges, mem: memChanges, pcFrom, pcTo } };
}

function makeInstructionEvent(seq: number, op: DecodedOp, changes: ChangeSet): TraceEvent {
  return {
    seq,
    kind: 'instruction',
    line: op.line,
    pc: op.pc,
    op: op.kind,
    text: op.text,
    explanation: op.explain,
    changes,
  };
}

/** 取指越界：不执行指令，机器态字段保持不变，仅附加 fetchError 供暂停原因展示。 */
function makeFetchResult(machine: MachineState, length: number): StepResult {
  const pc = machine.pc;
  const next: MachineState = { ...machine, fetchError: { pc, length } };
  const event: TraceEvent = {
    seq: machine.steps,
    kind: 'fetch',
    line: 0,
    pc,
    op: null,
    text: `取指失败：PC=${pc}`,
    explanation: `下一次取指的 PC=${pc} 已经超出只读指令数组（长度 ${length}，合法下标 0..${length - 1}）。本次取指没有执行任何指令，寄存器、内存、PC 均保持不变；请检查程序是否缺少 HALT 或跳转目标。`,
    changes: { regs: [], mem: [], pcFrom: pc, pcTo: pc },
  };
  return { kind: 'fetch', machine: next, event };
}

/** 逐条解码参考路径：每次都从 SourceInstruction 现解码，再走共用原子核心。 */
export function stepDecode(program: LoadedProgram, machine: MachineState): StepResult {
  if (machine.pc < 0 || machine.pc >= program.instructions.length) {
    return makeFetchResult(machine, program.instructions.length);
  }
  const ins = program.instructions[machine.pc];
  const op = decodeInstruction(ins, program);
  const { machine: next, changes } = applyDecoded(machine, op);
  return { kind: 'instruction', machine: next, event: makeInstructionEvent(next.steps, op, changes) };
}

/**
 * 块编译路径：compiled.opByPc 中持有预解码 DecodedOp。
 * 取指边界检查与状态转移核心与 stepDecode 完全一致，保证两路状态严格等价。
 */
export function stepCompiled(
  compiled: { opByPc: Map<number, DecodedOp>; length: number },
  machine: MachineState,
): StepResult {
  if (machine.pc < 0 || machine.pc >= compiled.length) {
    return makeFetchResult(machine, compiled.length);
  }
  const op = compiled.opByPc.get(machine.pc);
  if (!op) {
    // 理论不可达：编译覆盖全部指令下标
    return makeFetchResult(machine, compiled.length);
  }
  const { machine: next, changes } = applyDecoded(machine, op);
  return { kind: 'instruction', machine: next, event: makeInstructionEvent(next.steps, op, changes) };
}

export interface ReferenceRun {
  machine: MachineState;
  events: TraceEvent[];
  stopReason: 'halt' | 'fetch' | 'budget';
}

/** 权威参考执行：纯同步逐条跑到 HALT / 取指错误 / 预算耗尽，供测试与对照。 */
export function runReference(program: LoadedProgram, maxSteps = 1_000_000): ReferenceRun {
  let machine = createInitialMachine();
  const events: TraceEvent[] = [];
  for (let i = 0; i < maxSteps; i++) {
    const result = stepDecode(program, machine);
    events.push(result.event);
    machine = result.machine;
    if (result.kind === 'fetch') return { machine, events, stopReason: 'fetch' };
    if (machine.halted) return { machine, events, stopReason: 'halt' };
  }
  return { machine, events, stopReason: 'budget' };
}
