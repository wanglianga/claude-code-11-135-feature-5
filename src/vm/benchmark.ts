/**
 * 热循环性能对比：同一程序、同一初始机器态，分别用两条路径跑相同轮数，
 * 比较“每条指令都重新解码”与“基本块预编译、复用内部操作”的工作量与耗时，
 * 并校验两路最终机器态逐字段一致（等价性）。
 *
 * 基准是纯 CPU 同步代码；调用方应先让出一帧再调用，避免阻塞 UI 绘制。
 */
import { CompiledProgram, compileBlocks } from './blocks';
import { applyDecoded, createInitialMachine, decodeInstruction } from './engine';
import { LoadedProgram, MachineState } from './types';

export interface BenchResult {
  programId: string;
  programName: string;
  rounds: number;
  /** 单轮动态执行指令数（跑到 HALT） */
  instructionsPerRound: number;
  /** 总动态指令数 */
  totalInstructions: number;
  /** 逐条解码路径耗时（毫秒，performance.now 差值） */
  decodeMs: number;
  /** 块编译路径耗时（毫秒） */
  blockMs: number;
  /** 解码路径的解码次数 = 动态指令数（每条都现解码） */
  decodePathDecodes: number;
  /** 块路径的静态解码次数 = 静态指令条数（编译一次） */
  blockStaticDecodes: number;
  blockCount: number;
  /** 吞吐：指令/秒 */
  decodeIps: number;
  blockIps: number;
  /** blockMs / decodeMs，>1 表示块路径更快的倍数 */
  speedup: number;
  /** 两路最终机器态是否完全一致 */
  statesMatch: boolean;
  /** 最终机器态摘要（用于结果展示） */
  finalRegs: number[];
  finalPc: number;
  finalSteps: number;
  finalMem16: number;
}

/** 逐条解码紧凑执行：每步 decodeInstruction，再走共用原子核心。 */
function runDecodeTight(program: LoadedProgram, rounds: number): { machine: MachineState; total: number; decodes: number } {
  let machine = createInitialMachine();
  let total = 0;
  let decodes = 0;
  for (let r = 0; r < rounds; r++) {
    machine = createInitialMachine();
    let guard = 0;
    while (true) {
      if (machine.pc < 0 || machine.pc >= program.instructions.length) break;
      const ins = program.instructions[machine.pc];
      const op = decodeInstruction(ins, program);
      decodes += 1;
      machine = applyDecoded(machine, op).machine;
      total += 1;
      if (machine.halted) break;
      // 防御性上限，避免错误程序导致基准死循环
      guard += 1;
      if (guard > 5_000_000) break;
    }
  }
  return { machine, total, decodes };
}

/** 基本块紧凑执行：按块遍历预编译 op，块内每条仍原子 apply。 */
function runBlockTight(compiled: CompiledProgram, rounds: number): { machine: MachineState; total: number } {
  let machine = createInitialMachine();
  let total = 0;
  for (let r = 0; r < rounds; r++) {
    machine = createInitialMachine();
    let guard = 0;
    while (!machine.halted) {
      if (machine.pc < 0 || machine.pc >= compiled.length) break;
      const block = compiled.blockByStart.get(machine.pc);
      if (!block) {
        // pc 一定是 leader（入口/跳转目标/终结符下一条）；兜底按单 op 推进
        const op = compiled.opByPc.get(machine.pc);
        if (!op) break;
        machine = applyDecoded(machine, op).machine;
        total += 1;
        if (machine.halted) break;
      } else {
        for (const cop of block.ops) {
          machine = applyDecoded(machine, cop.decoded).machine;
          total += 1;
          if (machine.halted) break;
        }
      }
      guard += 1;
      if (guard > 5_000_000) break;
    }
  }
  return { machine, total };
}

function machinesEqual(a: MachineState, b: MachineState): boolean {
  return (
    a.pc === b.pc &&
    a.steps === b.steps &&
    a.halted === b.halted &&
    a.regs.length === b.regs.length &&
    a.mem.length === b.mem.length &&
    a.regs.every((v, i) => v === b.regs[i]) &&
    a.mem.every((v, i) => v === b.mem[i])
  );
}

export function runBenchmark(program: LoadedProgram, rounds = 24): BenchResult {
  const compiled = compileBlocks(program);

  // 先单跑一轮得到每轮指令数（权威参考）
  const one = runDecodeTight(program, 1);
  const instructionsPerRound = one.total;

  // 预热一次，避免 JIT/缓存偏差影响
  runDecodeTight(program, 1);
  runBlockTight(compiled, 1);

  const t0 = performance.now();
  const decodeRun = runDecodeTight(program, rounds);
  const t1 = performance.now();
  const blockRun = runBlockTight(compiled, rounds);
  const t2 = performance.now();

  const decodeMs = Math.max(t1 - t0, 0.001);
  const blockMs = Math.max(t2 - t1, 0.001);
  const totalInstructions = decodeRun.total;
  const statesMatch = machinesEqual(decodeRun.machine, blockRun.machine);

  return {
    programId: program.id,
    programName: program.name,
    rounds,
    instructionsPerRound,
    totalInstructions,
    decodeMs,
    blockMs,
    decodePathDecodes: decodeRun.decodes,
    blockStaticDecodes: compiled.staticDecodeCount,
    blockCount: compiled.blocks.length,
    decodeIps: Math.round(totalInstructions / (decodeMs / 1000)),
    blockIps: Math.round(totalInstructions / (blockMs / 1000)),
    speedup: blockMs > 0 ? decodeMs / blockMs : 1,
    statesMatch,
    finalRegs: decodeRun.machine.regs.slice(),
    finalPc: decodeRun.machine.pc,
    finalSteps: decodeRun.machine.steps,
    finalMem16: decodeRun.machine.mem[16] ?? 0,
  };
}
