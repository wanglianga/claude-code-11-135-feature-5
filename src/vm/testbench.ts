/**
 * 有界输入测试台（Bounded Input Test Bench）——仅针对父任务的 16 位基本机。
 *
 * 教师声明：
 *  - R0..R3 各自的有限初值集合（0..65535）；
 *  - 有限个初始内存单元的取值集合（地址 0..255，值 0..65535），其余内存初值为 0；
 *  - 每个测试最多执行 N 条“已提交”指令；
 *  - HALT 时对寄存器/固定地址的等值断言；
 *  - 关心的某条 JNZ 的真边（非零跳转）/假边（为零顺序）可达性。
 *
 * 本模块提供两条完整、可互相校验的路线：
 *  1. enumerate：枚举笛卡尔积中的每一组具体输入，在**独立机器实例**上用父任务权威
 *     参考路径 stepDecode 逐条执行，记录用例结果与见证；
 *  2. symbolic：共享同一条符号控制前缀，在 JNZ 处按 16 位表达式的精确零/非零
 *     判定分裂有限候选集；表达式只含常量/输入变量/add16（语义即 (a+b)&0xffff），
 *     不使用外部求解器，条件直接在有限输入域上过滤——绝不把 16 位算术当成无界整数
 *     而剪掉真实路径。
 *
 * 两条路线在同一声明域与同一 N 下产出逐用例结论，runTestBench 会交叉比对
 * 停止原因、步数、断言实际值、目标边覆盖；任何不一致都在 equivalence 中暴露。
 *
 * 超界语义：执行满 N 条已提交指令仍未 HALT/取指的用例记为 budget（单列“超界”），
 * 不算断言失败，也不能据此证明无限循环。取指越界单列 fetch。
 */
import { assemble, parseNumberToken } from './assembler';
import { createInitialMachine, decodeInstruction, stepDecode } from './engine';
import { BRANCH_WRAP_SOURCE, buildPrefixCompareSource } from './presets';
import {
  ChangeSet,
  LoadedProgram,
  MachineState,
  MEM_SIZE,
  OpCode,
  WORD_MASK,
  WORD_MAX,
} from './types';
import { fnv1aHex, hex4 } from './util';

// ---- 安全边界（教学规模；超出时给出可操作的配置错误，而不是静默截断） ----
export const TB_VERSION = 1;
/** 单个取值集合最多元素数 */
export const MAX_DOMAIN_VALUES = 4096;
/** 笛卡尔积（具体输入组数）硬上限 */
export const MAX_ASSIGNMENTS = 20_000;
/** N 的上限 */
export const MAX_N = 100_000;
/** 枚举路线工作量上界：组数 × N（每条至多 N 步） */
export const MAX_ENUM_WORK = 4_000_000;
/** 符号探索的符号指令转移硬保护（正常教学程序远低于此） */
export const MAX_SYMBOLIC_TRANSFERS = 500_000;
/** 每类失败/边见证保留的详细逐步见证上限（完整失败输入清单仍全部返回） */
export const WITNESS_FAILURE_CAP = 12;
export const WITNESS_TOTAL_CAP = 48;
/** 界面/场景默认 N */
export const DEFAULT_BENCH_N = 64;
const N_FALLBACK = DEFAULT_BENCH_N;

export type StopReason = 'halt' | 'budget' | 'fetch';
export type JnzEdge = 'true' | 'false';

// ============================================================================
// 声明式配置
// ============================================================================

export interface MemDomainInput {
  addr: number;
  values: number[];
}

/** 教师声明的有限初值域。regs 长度固定 4，分别对应 R0..R3。 */
export interface TestBenchDomain {
  regs: number[][];
  mem: MemDomainInput[];
}

/** HALT 时的等值断言：target=reg 时 index 为寄存器号 0..3；mem 时为地址 0..255。 */
export interface EqualityAssertion {
  id: string;
  kind: 'reg' | 'mem';
  index: number;
  expected: number;
  note?: string;
}

export interface TestBenchConfig {
  /** 每个测试最多执行的已提交指令条数 N */
  maxSteps: number;
  domain: TestBenchDomain;
  assertions: EqualityAssertion[];
  /** 需要检查真/假边可达性的 JNZ 指令下标（PC）列表 */
  jnzPcs: number[];
}

export interface ConfigValidation {
  config: TestBenchConfig | null;
  errors: string[];
}

/** 解析界面文本框里的取值集合：支持逗号/空格/分号/顿号/换行分隔，十进制/0x/0b。 */
export function parseValueSetText(text: string, label: string): { values: number[]; errors: string[] } {
  const tokens = text
    .split(/[,;，、\s]+/)
    .map((t) => t.trim())
    .filter((t) => t.length > 0);
  const errors: string[] = [];
  const seen = new Set<number>();
  const values: number[] = [];
  for (const tok of tokens) {
    const v = parseNumberToken(tok);
    if (v === null || !Number.isInteger(v) || v < 0 || v > WORD_MAX) {
      errors.push(`${label} 的取值 “${tok}” 不是 0–65535 的整数（支持十进制、0xFFFF、0b 形式）。`);
      continue;
    }
    if (!seen.has(v)) {
      seen.add(v);
      values.push(v);
    }
  }
  values.sort((a, b) => a - b);
  return { values, errors };
}

function isIntIn(v: unknown, min: number, max: number): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max;
}

/**
 * 校验并规范化配置：排序去重域值、合并重复内存地址、补齐/校正断言 id、
 * 校验 JNZ PC 确实是程序中的 JNZ。任何错误都以中文信息返回（不抛异常）。
 */
export function normalizeConfig(raw: TestBenchConfig, program: LoadedProgram): ConfigValidation {
  const errors: string[] = [];
  const n = program.instructions.length;

  if (!isIntIn(raw.maxSteps, 1, MAX_N)) {
    errors.push(`指令预算 N 必须是 1–${MAX_N} 的整数（当前：${String(raw.maxSteps)}）。`);
  }
  const maxSteps = isIntIn(raw.maxSteps, 1, MAX_N) ? raw.maxSteps : N_FALLBACK;

  if (!Array.isArray(raw.domain?.regs) || raw.domain.regs.length !== 4) {
    errors.push('域配置必须包含 R0–R3 四个寄存器的取值集合。');
    return { config: null, errors };
  }

  const regs: number[][] = [];
  raw.domain.regs.map((set, r) => {
    const label = `R${r}`;
    const arr = Array.isArray(set) ? set : [];
    const cleaned = [...new Set(arr.filter((v) => isIntIn(v, 0, WORD_MAX)))].sort((a, b) => a - b);
    const badCount = Array.isArray(set) ? set.filter((v) => !isIntIn(v, 0, WORD_MAX)).length : 0;
    if (badCount > 0) errors.push(`${label} 域中有 ${badCount} 个值不在 0–65535。`);
    if (cleaned.length === 0) {
      // 空集合按“该寄存器初值固定为 0”处理（界面留空即 0）
      regs.push([0]);
    } else {
      if (cleaned.length > MAX_DOMAIN_VALUES) {
        errors.push(`${label} 取值集合最多 ${MAX_DOMAIN_VALUES} 个值（当前 ${cleaned.length}）。`);
      }
      regs.push(cleaned);
    }
  });

  const memMap = new Map<number, Set<number>>();
  for (const d of raw.domain.mem ?? []) {
    if (!d || !isIntIn(d.addr, 0, MEM_SIZE - 1)) {
      errors.push(`初始内存单元地址非法（必须是 0–${MEM_SIZE - 1} 的整数）：${JSON.stringify(d?.addr)}`);
      continue;
    }
    const vals = Array.isArray(d.values) ? d.values : [];
    const cleaned = [...new Set(vals.filter((v) => isIntIn(v, 0, WORD_MAX)))];
    if (vals.length === 0 || cleaned.length === 0) {
      errors.push(`内存地址 ${d.addr} 的取值集合为空：每个声明的初始内存单元至少要有一个 0–65535 的值。`);
      continue;
    }
    if (cleaned.length > MAX_DOMAIN_VALUES) {
      errors.push(`内存地址 ${d.addr} 的取值集合最多 ${MAX_DOMAIN_VALUES} 个值。`);
    }
    if (!memMap.has(d.addr)) memMap.set(d.addr, new Set());
    for (const v of cleaned) memMap.get(d.addr)!.add(v);
  }
  const mem: MemDomainInput[] = [...memMap.entries()]
    .map(([addr, set]) => ({ addr, values: [...set].sort((a, b) => a - b) }))
    .sort((a, b) => a.addr - b.addr);

  const assertions: EqualityAssertion[] = [];
  const usedIds = new Set<string>();
  (raw.assertions ?? []).forEach((a, i) => {
    if (!a || (a.kind !== 'reg' && a.kind !== 'mem')) {
      errors.push(`第 ${i + 1} 条断言类型非法（必须是 reg 或 mem）。`);
      return;
    }
    const bound = a.kind === 'reg' ? 3 : MEM_SIZE - 1;
    if (!isIntIn(a.index, 0, bound)) {
      errors.push(`第 ${i + 1} 条断言的${a.kind === 'reg' ? '寄存器号' : '内存地址'} ${String(a.index)} 越界（允许 0–${bound}）。`);
      return;
    }
    if (!isIntIn(a.expected, 0, WORD_MAX)) {
      errors.push(`第 ${i + 1} 条断言期望值 ${String(a.expected)} 必须是 0–65535 的整数。`);
      return;
    }
    let id = typeof a.id === 'string' && a.id.trim() ? a.id.trim() : `assert-${i + 1}`;
    if (usedIds.has(id)) id = `assert-${i + 1}-${id}`;
    usedIds.add(id);
    assertions.push({ id, kind: a.kind, index: a.index, expected: a.expected, note: a.note });
  });

  const jnzPcs = [...new Set((raw.jnzPcs ?? []).filter((p) => isIntIn(p, 0, n - 1)))].sort((a, b) => a - b);
  for (const p of raw.jnzPcs ?? []) {
    if (!isIntIn(p, 0, n - 1)) {
      errors.push(`JNZ 检查目标 PC=${String(p)} 超出指令数组长度 ${n}。`);
    } else if (program.instructions[p].op !== 'JNZ') {
      errors.push(`PC=${p}（${program.instructions[p].text}）不是 JNZ 指令，不能作为分支边检查目标。`);
    }
  }

  const assignmentCount = regs.reduce((k, set) => k * set.length, 1) * mem.reduce((k, d) => k * d.values.length, 1);
  if (assignmentCount > MAX_ASSIGNMENTS) {
    errors.push(
      `声明域展开后共有 ${assignmentCount.toLocaleString()} 组输入，超过单轮上限 ${MAX_ASSIGNMENTS.toLocaleString()}；请缩小 R0–R3 或内存单元的取值集合（例如只保留题目关心的 {0,65535}）。`,
    );
  }
  if (assignmentCount * maxSteps > MAX_ENUM_WORK) {
    errors.push(
      `枚举工作量上界约 ${(assignmentCount * maxSteps).toLocaleString()} 条指令（组数 ${assignmentCount} × N=${maxSteps}），超过保护上限 ${MAX_ENUM_WORK.toLocaleString()}；请减小域或 N。`,
    );
  }

  if (errors.length > 0) return { config: null, errors };
  return {
    config: { maxSteps, domain: { regs, mem }, assertions, jnzPcs },
    errors: [],
  };
}

/** 配置指纹：程序身份之外，域/N/断言/JNZ 目标任一改变都会使旧覆盖失效。 */
export function configFingerprint(config: TestBenchConfig): string {
  const canonical = JSON.stringify({
    v: TB_VERSION,
    n: config.maxSteps,
    r: config.domain.regs,
    m: config.domain.mem.map((d) => [d.addr, d.values]),
    a: config.assertions.map((x) => [x.id, x.kind, x.index, x.expected]),
    j: config.jnzPcs,
  });
  return fnv1aHex(canonical);
}

export function testBenchKey(program: LoadedProgram, config: TestBenchConfig): string {
  return `${program.id}#${configFingerprint(config)}`;
}

// ============================================================================
// 具体输入组合与独立机器初态
// ============================================================================

export interface ConcreteAssignment {
  /** 笛卡尔积中的稳定下标（枚举顺序） */
  index: number;
  /** R0..R3 初值（长度 4，均 0..65535） */
  regs: number[];
  /** 长度 256 的初始内存向量（未声明单元为 0） */
  memInit: number[];
  /** 教师显式声明的内存输入单元（见证展示用） */
  memInputs: Array<{ addr: number; value: number }>;
  /** 人类可读的具体输入，如 "R0=65535(FFFF) · M[7]=3" */
  label: string;
  /** 稳定键 */
  key: string;
}

interface Dim {
  kind: 'reg' | 'mem';
  index?: number;
  addr?: number;
  values: number[];
}

function valueTag(v: number): string {
  return `${v}（0x${hex4(v)}）`;
}

/** 展开声明域为全部具体输入组合（顺序确定，两路共用同一组下标）。 */
export function buildAssignments(domain: TestBenchDomain): ConcreteAssignment[] {
  const dims: Dim[] = [
    ...domain.regs.map((values, i) => ({ kind: 'reg' as const, index: i, values })),
    ...domain.mem.map((d) => ({ kind: 'mem' as const, addr: d.addr, values: d.values })),
  ];

  interface Combo {
    regs: number[];
    mem: Array<{ addr: number; value: number }>;
  }
  let combos: Combo[] = [{ regs: [0, 0, 0, 0], mem: [] }];
  for (const dim of dims) {
    const next: Combo[] = [];
    for (const c of combos) {
      for (const v of dim.values) {
        if (dim.kind === 'reg' && dim.index !== undefined) {
          const regs = c.regs.slice();
          regs[dim.index] = v;
          next.push({ regs, mem: c.mem });
        } else if (dim.addr !== undefined) {
          next.push({ regs: c.regs, mem: [...c.mem, { addr: dim.addr, value: v }] });
        }
      }
    }
    combos = next;
  }

  return combos.map((c, index) => {
    const memInit = new Array<number>(MEM_SIZE).fill(0);
    for (const cell of c.mem) memInit[cell.addr] = cell.value & WORD_MASK;
    const parts: string[] = c.regs.map((v, r) => `R${r}=${valueTag(v)}`);
    for (const cell of c.mem) parts.push(`M[${cell.addr}]=${valueTag(cell.value)}`);
    const key = `${c.regs.join('.')}|${c.mem.map((m) => `${m.addr}:${m.value}`).join(',')}`;
    return {
      index,
      regs: c.regs.slice(),
      memInit,
      memInputs: c.mem.map((m) => ({ ...m })),
      label: parts.join(' · '),
      key,
    };
  });
}

/** 在全新机器上应用本轮初态：先全零装载初态，再写入该组输入（绝不触碰手工调试局）。 */
export function createAssignmentMachine(a: ConcreteAssignment): MachineState {
  const machine = createInitialMachine();
  machine.regs = a.regs.slice();
  machine.mem = a.memInit.slice();
  return machine;
}

// ============================================================================
// 逐步见证与参考机重跑核对
// ============================================================================

export interface MachineSnapshot {
  regs: number[];
  mem: number[];
  pc: number;
  steps: number;
  halted: boolean;
  fetchError: MachineState['fetchError'];
}

export function snapshotOf(m: MachineState): MachineSnapshot {
  return {
    regs: m.regs.slice(),
    mem: m.mem.slice(),
    pc: m.pc,
    steps: m.steps,
    halted: m.halted,
    fetchError: m.fetchError ? { ...m.fetchError } : null,
  };
}

/** 一条 JNZ 实际走边的精确记录（用执行前寄存器值按语义判定，避免 target==pc+1 的歧义）。 */
export interface BranchObs {
  jnzPc: number;
  edge: JnzEdge;
  seq: number;
  regValue: number;
  targetPc: number;
}

export interface WitnessStep {
  seq: number;
  pc: number;
  line: number;
  op: OpCode | null;
  text: string;
  explanation: string;
  /** 该条指令提交后的完整机器快照 */
  after: MachineSnapshot;
  changes: ChangeSet;
  branch?: BranchObs;
}

export interface ExecutedCase {
  stopReason: StopReason;
  /** 已提交指令条数（不含取指失败的尝试） */
  executed: number;
  steps: WitnessStep[];
  edges: BranchObs[];
  final: MachineSnapshot;
}

/**
 * 在独立机器实例上执行一组输入，最多 maxSteps 条提交指令。
 * trace=true 时保留每步完整快照（供见证）；紧凑扫描时 trace=false。
 * 执行内核就是父任务权威参考路径 stepDecode（逐条解码 + 共用原子转移核心）。
 */
export function executeAssignment(
  program: LoadedProgram,
  assignment: ConcreteAssignment,
  maxSteps: number,
  trace: boolean,
): ExecutedCase {
  let machine = createAssignmentMachine(assignment);
  const steps: WitnessStep[] = [];
  const edges: BranchObs[] = [];
  let stopReason: StopReason = 'budget';

  for (let i = 0; i < maxSteps; i += 1) {
    const before = machine;
    const result = stepDecode(program, machine);
    machine = result.machine;

    if (result.kind === 'fetch') {
      if (trace) {
        const ev = result.event;
        steps.push({
          seq: ev.seq,
          pc: ev.pc,
          line: ev.line,
          op: ev.op,
          text: ev.text,
          explanation: ev.explanation,
          after: snapshotOf(machine),
          changes: ev.changes,
        });
      }
      return { stopReason: 'fetch', executed: machine.steps, steps, edges, final: snapshotOf(machine) };
    }

    const ev = result.event;
    let branch: BranchObs | undefined;
    if (ev.op === 'JNZ') {
      const op = decodeInstruction(program.instructions[ev.pc], program);
      if (op.kind === 'JNZ') {
        // JNZ 不写寄存器；用执行前的值做零判断，与 applyDecoded 语义一致
        const regValue = before.regs[op.rs] & WORD_MASK;
        const taken = regValue !== 0;
        branch = {
          jnzPc: ev.pc,
          edge: taken ? 'true' : 'false',
          seq: ev.seq,
          regValue,
          targetPc: op.targetPc,
        };
        edges.push(branch);
      }
    }

    if (trace) {
      steps.push({
        seq: ev.seq,
        pc: ev.pc,
        line: ev.line,
        op: ev.op,
        text: ev.text,
        explanation: ev.explanation,
        after: snapshotOf(machine),
        changes: ev.changes,
        branch,
      });
    }

    if (machine.halted) {
      stopReason = 'halt';
      break;
    }
    if (i === maxSteps - 1) stopReason = 'budget';
  }

  return { stopReason, executed: machine.steps, steps, edges, final: snapshotOf(machine) };
}

// ============================================================================
// 断言结果与覆盖汇总
// ============================================================================

export interface AssertionOutcome {
  id: string;
  kind: 'reg' | 'mem';
  index: number;
  expected: number;
  /** 非 HALT 终止时为 null 且 evaluated=false（超界不是断言失败） */
  actual: number | null;
  evaluated: boolean;
  pass: boolean;
}

function notEvaluated(a: EqualityAssertion): AssertionOutcome {
  return { id: a.id, kind: a.kind, index: a.index, expected: a.expected, actual: null, evaluated: false, pass: false };
}

export function evaluateAssertionsAt(
  assertions: EqualityAssertion[],
  final: MachineSnapshot,
  stopReason: StopReason,
): AssertionOutcome[] {
  if (stopReason !== 'halt') return assertions.map(notEvaluated);
  return assertions.map((a) => {
    const actual = a.kind === 'reg' ? final.regs[a.index] : final.mem[a.index];
    return { id: a.id, kind: a.kind, index: a.index, expected: a.expected, actual, evaluated: true, pass: actual === a.expected };
  });
}

export interface EdgeCoverage {
  jnzPc: number;
  edge: JnzEdge;
  reachable: boolean;
  /** 观察到该边的全部输入组下标（去重、升序） */
  assignmentIndexes: number[];
  representativeIndex: number | null;
  representativeLabel: string | null;
  /** 符号引擎给出的精确 16 位条件文本（如 "(R0 + 1) mod 65536 ≠ 0"） */
  symbolicCondition?: string;
  symbolicRepValue?: number;
}

export interface AssertionSummary {
  id: string;
  kind: 'reg' | 'mem';
  index: number;
  expected: number;
  evaluatedCases: number;
  passCount: number;
  failCount: number;
  failingIndexes: number[];
}

function buildAssertionSummary(
  config: TestBenchConfig,
  rows: Array<{ index: number; outcomes: AssertionOutcome[] }>,
): AssertionSummary[] {
  return config.assertions.map((a) => {
    const failingIndexes: number[] = [];
    let evaluatedCases = 0;
    let passCount = 0;
    for (const row of rows) {
      const o = row.outcomes.find((x) => x.id === a.id);
      if (!o || !o.evaluated) continue;
      evaluatedCases += 1;
      if (o.pass) passCount += 1;
      else failingIndexes.push(row.index);
    }
    return {
      id: a.id,
      kind: a.kind,
      index: a.index,
      expected: a.expected,
      evaluatedCases,
      passCount,
      failCount: failingIndexes.length,
      failingIndexes,
    };
  });
}

function buildEdgeCoverage(
  config: TestBenchConfig,
  assignments: ConcreteAssignment[],
  observe: (index: number) => BranchObs[],
): EdgeCoverage[] {
  const map = new Map<string, EdgeCoverage>();
  for (const pc of config.jnzPcs) {
    for (const edge of ['true', 'false'] as JnzEdge[]) {
      map.set(`${pc}:${edge}`, {
        jnzPc: pc,
        edge,
        reachable: false,
        assignmentIndexes: [],
        representativeIndex: null,
        representativeLabel: null,
      });
    }
  }
  const sets = new Map<string, Set<number>>();
  for (const a of assignments) {
    for (const e of observe(a.index)) {
      if (!config.jnzPcs.includes(e.jnzPc)) continue;
      const key = `${e.jnzPc}:${e.edge}`;
      const cov = map.get(key);
      if (!cov) continue;
      if (!sets.has(key)) sets.set(key, new Set());
      const set = sets.get(key)!;
      if (!set.has(a.index)) {
        set.add(a.index);
        cov.assignmentIndexes.push(a.index);
        if (cov.representativeIndex === null) {
          cov.representativeIndex = a.index;
          cov.representativeLabel = a.label;
        }
      }
      cov.reachable = true;
    }
  }
  for (const cov of map.values()) cov.assignmentIndexes.sort((x, y) => x - y);
  return [...map.values()].sort((a, b) => a.jnzPc - b.jnzPc || (a.edge === 'false' ? -1 : 1));
}

// ============================================================================
// 见证 + 父任务参考机重跑核对
// ============================================================================

export interface ReferenceCheck {
  matched: boolean;
  stopReason: StopReason;
  steps: number;
  checkedSteps: number;
  mismatches: string[];
}

export interface TestWitness {
  id: string;
  kind: 'assertion-failure' | 'jnz-edge' | 'budget' | 'fetch';
  title: string;
  detail: string;
  assertionId?: string;
  jnzPc?: number;
  edge?: JnzEdge;
  assignmentIndex: number;
  assignment: ConcreteAssignment;
  maxSteps: number;
  stopReason: StopReason;
  executedSteps: number;
  steps: WitnessStep[];
  finalState: MachineSnapshot;
  /** 用父任务参考机（stepDecode）在全新实例上重跑该输入并逐步比对的结果 */
  reference: ReferenceCheck;
  /** 哪些引擎产出/确认了该见证 */
  foundBy: Array<'enumerate' | 'symbolic'>;
  programSource: string;
  programName: string;
}

function compareSnapshot(actual: MachineState, expected: MachineSnapshot, where: string, out: string[]): void {
  if (actual.pc !== expected.pc) out.push(`${where}：PC ${actual.pc} ≠ 见证 ${expected.pc}`);
  if (actual.steps !== expected.steps) out.push(`${where}：已执行步数 ${actual.steps} ≠ ${expected.steps}`);
  if (actual.halted !== expected.halted) out.push(`${where}：halted ${actual.halted} ≠ ${expected.halted}`);
  for (let r = 0; r < 4; r += 1) {
    if ((actual.regs[r] ?? 0) !== expected.regs[r]) {
      out.push(`${where}：R${r}=${actual.regs[r]} ≠ 见证 ${expected.regs[r]}`);
    }
  }
  for (let a = 0; a < MEM_SIZE; a += 1) {
    if ((actual.mem[a] ?? 0) !== expected.mem[a]) {
      out.push(`${where}：内存[${a}]=${actual.mem[a]} ≠ 见证 ${expected.mem[a]}`);
      if (out.length > 24) return;
    }
  }
  if (JSON.stringify(actual.fetchError) !== JSON.stringify(expected.fetchError)) {
    out.push(`${where}：fetchError 不一致`);
  }
}

/** 独立参考机重跑见证所用的具体输入，逐步比对快照与最终状态。 */
export function verifyWitnessReference(program: LoadedProgram, w: TestWitness): ReferenceCheck {
  let machine = createAssignmentMachine(w.assignment);
  const mismatches: string[] = [];
  let stopReason: StopReason = 'budget';
  let checkedSteps = 0;

  for (let i = 0; i < w.maxSteps; i += 1) {
    const ref = stepDecode(program, machine);
    machine = ref.machine;
    const ws = w.steps[i];
    if (!ws) {
      mismatches.push(`参考机第 ${i + 1} 步与见证记录错位（见证只有 ${w.steps.length} 条记录）。`);
      break;
    }
    compareSnapshot(machine, ws.after, `第 ${i + 1} 步「${ws.text}」`, mismatches);
    checkedSteps += 1;
    if (ref.kind === 'fetch') {
      stopReason = 'fetch';
      break;
    }
    if (machine.halted) {
      stopReason = 'halt';
      break;
    }
    if (i === w.maxSteps - 1) stopReason = 'budget';
  }

  compareSnapshot(machine, w.finalState, '最终状态', mismatches);
  if (stopReason !== w.stopReason) {
    mismatches.push(`停止原因不一致：参考机为 ${stopReason}，见证记录为 ${w.stopReason}。`);
  }
  return {
    matched: mismatches.length === 0,
    stopReason,
    steps: machine.steps,
    checkedSteps,
    mismatches: mismatches.slice(0, 12),
  };
}

export type WitnessMeta = {
  id: string;
  kind: TestWitness['kind'];
  title: string;
  detail: string;
  assertionId?: string;
  jnzPc?: number;
  edge?: JnzEdge;
};

/** 为任意一组具体输入构建带逐步见证与参考机核对的 Witness（UI 行内“查看见证”也用它）。 */
export function createWitness(
  program: LoadedProgram,
  assignment: ConcreteAssignment,
  maxSteps: number,
  meta: WitnessMeta,
): TestWitness {
  const executed = executeAssignment(program, assignment, maxSteps, true);
  const witness: TestWitness = {
    ...meta,
    assignmentIndex: assignment.index,
    assignment,
    maxSteps,
    stopReason: executed.stopReason,
    executedSteps: executed.executed,
    steps: executed.steps,
    finalState: executed.final,
    reference: { matched: false, stopReason: executed.stopReason, steps: executed.executed, checkedSteps: 0, mismatches: [] },
    foundBy: ['enumerate'],
    programSource: program.source,
    programName: program.name,
  };
  witness.reference = verifyWitnessReference(program, witness);
  return witness;
}

// ============================================================================
// 路线一：全量枚举
// ============================================================================

export interface CaseRecord {
  index: number;
  assignment: ConcreteAssignment;
  stopReason: StopReason;
  executed: number;
  assertionResults: AssertionOutcome[];
  /** 仅目标 JNZ 的去重边键，如 "2:true" */
  edgeKeys: string[];
  edges: BranchObs[];
  finalRegs: number[];
  finalMem: number[];
  finalPc: number;
  failed: boolean;
}

export interface EnumerationReport {
  engine: 'enumerate';
  cases: CaseRecord[];
  counts: {
    total: number;
    halt: number;
    budget: number;
    fetch: number;
    assertionPass: number;
    assertionFail: number;
  };
  assertionSummary: AssertionSummary[];
  edgeCoverage: EdgeCoverage[];
  budgetIndexes: number[];
  fetchIndexes: number[];
  failureIndexes: number[];
  work: { concreteSteps: number; decodedInstructions: number; durationMs: number };
}

export function runEnumeration(
  program: LoadedProgram,
  config: TestBenchConfig,
  assignments: ConcreteAssignment[],
): EnumerationReport {
  const t0 = performance.now();
  const cases: CaseRecord[] = [];
  let concreteSteps = 0;
  let halt = 0;
  let budget = 0;
  let fetch = 0;
  let assertionPass = 0;
  let assertionFail = 0;
  const budgetIndexes: number[] = [];
  const fetchIndexes: number[] = [];
  const failureIndexes: number[] = [];

  for (const assignment of assignments) {
    const executed = executeAssignment(program, assignment, config.maxSteps, false);
    concreteSteps += executed.executed;
    const assertionResults = evaluateAssertionsAt(config.assertions, executed.final, executed.stopReason);
    const failed = assertionResults.some((o) => o.evaluated && !o.pass);
    const edgeKeys = [...new Set(
      executed.edges
        .filter((e) => config.jnzPcs.includes(e.jnzPc))
        .map((e) => `${e.jnzPc}:${e.edge}`),
    )].sort();

    if (executed.stopReason === 'halt') halt += 1;
    if (executed.stopReason === 'budget') {
      budget += 1;
      budgetIndexes.push(assignment.index);
    }
    if (executed.stopReason === 'fetch') {
      fetch += 1;
      fetchIndexes.push(assignment.index);
    }
    for (const o of assertionResults) {
      if (!o.evaluated) continue;
      if (o.pass) assertionPass += 1;
      else assertionFail += 1;
    }
    if (failed) failureIndexes.push(assignment.index);

    cases.push({
      index: assignment.index,
      assignment,
      stopReason: executed.stopReason,
      executed: executed.executed,
      assertionResults,
      edgeKeys,
      edges: executed.edges,
      finalRegs: executed.final.regs.slice(),
      finalMem: executed.final.mem.slice(),
      finalPc: executed.final.pc,
      failed,
    });
  }

  const durationMs = performance.now() - t0;
  const assertionSummary = buildAssertionSummary(
    config,
    cases.map((c) => ({ index: c.index, outcomes: c.assertionResults })),
  );
  const edgeCoverage = buildEdgeCoverage(config, assignments, (i) => cases[i].edges);

  return {
    engine: 'enumerate',
    cases,
    counts: { total: assignments.length, halt, budget, fetch, assertionPass, assertionFail },
    assertionSummary,
    edgeCoverage,
    budgetIndexes,
    fetchIndexes,
    failureIndexes,
    work: { concreteSteps, decodedInstructions: concreteSteps, durationMs },
  };
}

// ============================================================================
// 路线二：符号前缀共享 + 分支处有限域分裂（精确 16 位语义）
// ============================================================================

/** 16 位符号表达式 DAG（树）：常量 / 输入变量 / 模 65536 加法。 */
type SymExpr =
  | { t: 'const'; v: number }
  | { t: 'var'; key: string; label: string }
  | { t: 'add16'; a: SymExpr; b: SymExpr };

const symConst = (v: number): SymExpr => ({ t: 'const', v: v & WORD_MASK });
const symVarReg = (r: number): SymExpr => ({ t: 'var', key: `r${r}`, label: `R${r}` });
const symVarMem = (addr: number): SymExpr => ({ t: 'var', key: `m${addr}`, label: `M[${addr}]` });
const symAdd16 = (a: SymExpr, b: SymExpr): SymExpr => ({ t: 'add16', a, b });

/** 用某组具体输入精确求值符号表达式；add16 节点自带模 65536，绝不按无界整数计算。 */
function evalSym(e: SymExpr, a: ConcreteAssignment): number {
  switch (e.t) {
    case 'const':
      return e.v & WORD_MASK;
    case 'var':
      if (e.key[0] === 'r') return a.regs[Number(e.key.slice(1))] & WORD_MASK;
      return a.memInit[Number(e.key.slice(1))] & WORD_MASK;
    case 'add16':
      return (evalSym(e.a, a) + evalSym(e.b, a)) & WORD_MASK;
  }
}

/** 生成教师可读的 16 位表达式文本。 */
function formatSym(e: SymExpr): string {
  switch (e.t) {
    case 'const':
      return String(e.v);
    case 'var':
      return e.label;
    case 'add16':
      return `(${formatSym(e.a)} + ${formatSym(e.b)}) mod 65536`;
  }
}

function constraintText(e: SymExpr, edge: JnzEdge): string {
  return `${formatSym(e)} ${edge === 'true' ? '≠ 0 → 真边跳转' : '= 0 → 假边顺序'}`;
}

interface SymJnzNote {
  jnzPc: number;
  edge: JnzEdge;
  regExpr: SymExpr;
  regValue: number;
  repIndex: number;
  targetPc: number;
}

interface SymPathStep {
  seq: number;
  pc: number;
  line: number;
  op: OpCode | null;
  text: string;
  jnz?: SymJnzNote;
}

interface SymConstraint {
  jnzPc: number;
  edge: JnzEdge;
  text: string;
}

interface SymState {
  pc: number;
  steps: number;
  regs: SymExpr[];
  mem: SymExpr[];
  path: SymPathStep[];
  /** 满足当前路径条件的输入组下标（有限域候选集） */
  live: number[];
  conds: SymConstraint[];
}

interface SymLeaf {
  id: number;
  outcome: StopReason;
  steps: number;
  live: number[];
  path: SymPathStep[];
  conds: SymConstraint[];
  regs: SymExpr[];
  mem: SymExpr[];
}

export interface SymbolicVerdict {
  assignmentIndex: number;
  leafId: number;
  outcome: StopReason;
  executed: number;
  assertionResults: AssertionOutcome[];
  edgeKeys: string[];
}

export interface SymbolicReport {
  engine: 'symbolic';
  leaves: number;
  verdicts: SymbolicVerdict[];
  assertionSummary: AssertionSummary[];
  edgeCoverage: EdgeCoverage[];
  work: {
    /** 符号方式转移的指令次数（共享前缀只计一次） */
    symbolicTransfers: number;
    branchSplits: number;
    candidateEvals: number;
    durationMs: number;
    queuePeak?: number;
  };
}

export class TestBenchLimitError extends Error {}

function initSymbolicStore(config: TestBenchConfig): { regs: SymExpr[]; mem: SymExpr[] } {
  const regs: SymExpr[] = [];
  for (let r = 0; r < 4; r += 1) {
    const set = config.domain.regs[r] ?? [0];
    regs.push(set.length === 1 ? symConst(set[0]) : symVarReg(r));
  }
  const mem: SymExpr[] = new Array(MEM_SIZE).fill(null).map(() => symConst(0));
  for (const d of config.domain.mem) {
    mem[d.addr] = d.values.length === 1 ? symConst(d.values[0]) : symVarMem(d.addr);
  }
  return { regs, mem };
}

function leafFromState(st: SymState, id: number, outcome: StopReason): SymLeaf {
  return {
    id,
    outcome,
    steps: st.steps,
    live: st.live,
    path: st.path,
    conds: st.conds,
    regs: st.regs,
    mem: st.mem,
  };
}

export function runSymbolic(
  program: LoadedProgram,
  config: TestBenchConfig,
  assignments: ConcreteAssignment[],
): SymbolicReport {
  const t0 = performance.now();
  const length = program.instructions.length;
  const store = initSymbolicStore(config);
  const root: SymState = {
    pc: 0,
    steps: 0,
    regs: store.regs,
    mem: store.mem,
    path: [],
    live: assignments.map((_, i) => i),
    conds: [],
  };

  const leaves: SymLeaf[] = [];
  const stack: SymState[] = [root];
  let symbolicTransfers = 0;
  let branchSplits = 0;
  let candidateEvals = 0;
  let guard = 0;
  let queuePeak = 1;
  let leafId = 0;

  while (stack.length > 0) {
    queuePeak = Math.max(queuePeak, stack.length);
    const st = stack.pop()!;
    let cur = st;

    for (;;) {
      guard += 1;
      if (guard > MAX_SYMBOLIC_TRANSFERS) {
        throw new TestBenchLimitError(
          `符号探索超过 ${MAX_SYMBOLIC_TRANSFERS.toLocaleString()} 次符号转移保护上限（可能是长循环 + 多分支导致路径树膨胀）；请减小 N 或域。`,
        );
      }
      if (cur.steps >= config.maxSteps) {
        leaves.push(leafFromState(cur, leafId++, 'budget'));
        break;
      }
      if (cur.pc < 0 || cur.pc >= length) {
        leaves.push(leafFromState(cur, leafId++, 'fetch'));
        break;
      }

      const ins = program.instructions[cur.pc];
      const op = decodeInstruction(ins, program);
      symbolicTransfers += 1;
      cur.steps += 1;
      const baseStep: SymPathStep = { seq: cur.steps, pc: op.pc, line: op.line, op: op.kind, text: op.text };

      switch (op.kind) {
        case 'MOV':
          cur.regs[op.rd] = symConst(op.imm);
          cur.pc = op.pc + 1;
          cur.path = [...cur.path, baseStep];
          break;
        case 'ADD':
          cur.regs[op.rd] = symAdd16(cur.regs[op.rd], cur.regs[op.rs]);
          cur.pc = op.pc + 1;
          cur.path = [...cur.path, baseStep];
          break;
        case 'LOAD':
          cur.regs[op.rd] = cur.mem[op.addr];
          cur.pc = op.pc + 1;
          cur.path = [...cur.path, baseStep];
          break;
        case 'STORE':
          cur.mem[op.addr] = cur.regs[op.rs];
          cur.pc = op.pc + 1;
          cur.path = [...cur.path, baseStep];
          break;
        case 'HALT':
          cur.pc = op.pc; // HALT 的 PC 保持
          cur.path = [...cur.path, baseStep];
          leaves.push(leafFromState(cur, leafId++, 'halt'));
          break;
        case 'JNZ': {
          const expr = cur.regs[op.rs];
          const taken: number[] = [];
          const fallen: number[] = [];
          let repTaken = -1;
          let repFallen = -1;
          let valueTaken = 0;
          let valueFallen = 0;
          // 有限域条件过滤：对每个候选精确求值 16 位表达式后做零判断
          for (const idx of cur.live) {
            const v = evalSym(expr, assignments[idx]);
            candidateEvals += 1;
            if (v !== 0) {
              taken.push(idx);
              if (repTaken < 0) {
                repTaken = idx;
                valueTaken = v;
              }
            } else {
              fallen.push(idx);
              if (repFallen < 0) {
                repFallen = idx;
                valueFallen = v;
              }
            }
          }
          branchSplits += 1;

          if (taken.length > 0) {
            const note: SymJnzNote = {
              jnzPc: op.pc,
              edge: 'true',
              regExpr: expr,
              regValue: valueTaken,
              repIndex: repTaken,
              targetPc: op.targetPc,
            };
            const child: SymState = {
              pc: op.targetPc,
              steps: cur.steps,
              regs: cur.regs.slice(),
              mem: cur.mem.slice(),
              path: [...cur.path, { ...baseStep, jnz: note }],
              live: taken,
              conds: [...cur.conds, { jnzPc: op.pc, edge: 'true', text: constraintText(expr, 'true') }],
            };
            stack.push(child);
          }
          if (fallen.length > 0) {
            const note: SymJnzNote = {
              jnzPc: op.pc,
              edge: 'false',
              regExpr: expr,
              regValue: valueFallen,
              repIndex: repFallen,
              targetPc: op.targetPc,
            };
            const child: SymState = {
              pc: op.pc + 1,
              steps: cur.steps,
              regs: cur.regs.slice(),
              mem: cur.mem.slice(),
              path: [...cur.path, { ...baseStep, jnz: note }],
              live: fallen,
              conds: [...cur.conds, { jnzPc: op.pc, edge: 'false', text: constraintText(expr, 'false') }],
            };
            stack.push(child);
          }
          // 父状态到此丢弃；两个子状态各自继续，前缀路径已通过不可变扩展共享
          break;
        }
      }
      if (op.kind === 'JNZ' || op.kind === 'HALT') break;
    }
  }

  // ---- 把叶节点结论物化到每一组具体输入（每个下标恰好属于一个叶） ----
  const verdicts: SymbolicVerdict[] = new Array(assignments.length);
  const rowsForSummary: Array<{ index: number; outcomes: AssertionOutcome[] }> = [];
  const covMap = new Map<string, EdgeCoverage>();
  const covSets = new Map<string, Set<number>>();
  for (const pc of config.jnzPcs) {
    for (const edge of ['true', 'false'] as JnzEdge[]) {
      covMap.set(`${pc}:${edge}`, {
        jnzPc: pc,
        edge,
        reachable: false,
        assignmentIndexes: [],
        representativeIndex: null,
        representativeLabel: null,
      });
    }
  }

  for (const leaf of leaves) {
    const outcomesByIndex = new Map<number, AssertionOutcome[]>();
    for (const idx of leaf.live) {
      const outcomes: AssertionOutcome[] =
        leaf.outcome === 'halt'
          ? config.assertions.map((a) => {
              const expr = a.kind === 'reg' ? leaf.regs[a.index] : leaf.mem[a.index];
              const actual = evalSym(expr, assignments[idx]);
              return { id: a.id, kind: a.kind, index: a.index, expected: a.expected, actual, evaluated: true, pass: actual === a.expected };
            })
          : config.assertions.map(notEvaluated);
      outcomesByIndex.set(idx, outcomes);
      rowsForSummary.push({ index: idx, outcomes });

      const edgeKeys = new Set<string>();
      for (const step of leaf.path) {
        if (!step.jnz || !config.jnzPcs.includes(step.jnz.jnzPc)) continue;
        const note = step.jnz;
        edgeKeys.add(`${note.jnzPc}:${note.edge}`);
        const key = `${note.jnzPc}:${note.edge}`;
        const cov = covMap.get(key)!;
        if (!covSets.has(key)) covSets.set(key, new Set());
        const set = covSets.get(key)!;
        // 该叶的全部候选都在这一次 JNZ 处走了同一边
        for (const liveIdx of leaf.live) {
          if (!set.has(liveIdx)) {
            set.add(liveIdx);
            cov.assignmentIndexes.push(liveIdx);
          }
        }
        cov.reachable = true;
        if (cov.representativeIndex === null) {
          cov.representativeIndex = note.repIndex;
          cov.representativeLabel = assignments[note.repIndex].label;
          cov.symbolicCondition = constraintText(note.regExpr, note.edge);
          cov.symbolicRepValue = note.regValue;
        }
      }

      for (const idx of leaf.live) {
        verdicts[idx] = {
          assignmentIndex: idx,
          leafId: leaf.id,
          outcome: leaf.outcome,
          executed: leaf.steps,
          assertionResults: outcomesByIndex.get(idx)!,
          edgeKeys: [...edgeKeys].sort(),
        };
      }
    }
  }

  for (const cov of covMap.values()) cov.assignmentIndexes.sort((a, b) => a - b);
  const edgeCoverage = [...covMap.values()].sort(
    (a, b) => a.jnzPc - b.jnzPc || (a.edge === 'false' ? -1 : 1),
  );
  const assertionSummary = buildAssertionSummary(config, rowsForSummary);
  const durationMs = performance.now() - t0;

  return {
    engine: 'symbolic',
    leaves: leaves.length,
    verdicts,
    assertionSummary,
    edgeCoverage,
    work: { symbolicTransfers, branchSplits, candidateEvals, durationMs, queuePeak },
  };
}

// ============================================================================
// 双路等价交叉校验
// ============================================================================

export interface EquivalenceCheck {
  equivalent: boolean;
  comparedAssignments: number;
  outcomeMatches: boolean;
  stepsMatches: boolean;
  assertionMatches: boolean;
  coverageMatches: boolean;
  mismatches: string[];
}

export function crossCheckEngines(
  enumReport: EnumerationReport,
  symReport: SymbolicReport,
): EquivalenceCheck {
  const mismatches: string[] = [];
  let outcomeMatches = true;
  let stepsMatches = true;
  let assertionMatches = true;
  let coverageMatches = true;
  const K = enumReport.cases.length;

  for (let i = 0; i < K; i += 1) {
    const c = enumReport.cases[i];
    const v = symReport.verdicts[i];
    const where = `输入组 #${i}（${c.assignment.label}）`;
    if (!v) {
      coverageMatches = false;
      mismatches.push(`${where}：符号引擎缺少该输入的叶结论。`);
      continue;
    }
    if (c.stopReason !== v.outcome) {
      outcomeMatches = false;
      if (mismatches.length < 20) mismatches.push(`${where}：停止原因枚举=${c.stopReason} 符号=${v.outcome}。`);
    }
    if (c.executed !== v.executed) {
      stepsMatches = false;
      if (mismatches.length < 20) mismatches.push(`${where}：执行步数枚举=${c.executed} 符号=${v.executed}。`);
    }
    const ea = c.assertionResults;
    const sa = v.assertionResults;
    if (ea.length !== sa.length) {
      assertionMatches = false;
      mismatches.push(`${where}：断言数量不一致。`);
    } else {
      for (let a = 0; a < ea.length; a += 1) {
        const x = ea[a];
        const y = sa[a];
        if (x.evaluated !== y.evaluated || x.pass !== y.pass || x.actual !== y.actual) {
          assertionMatches = false;
          if (mismatches.length < 20) {
            mismatches.push(
              `${where}：断言 ${x.id} 不一致（枚举 evaluated=${x.evaluated},actual=${x.actual},pass=${x.pass}；符号 evaluated=${y.evaluated},actual=${y.actual},pass=${y.pass}）。`,
            );
          }
        }
      }
    }
    if (JSON.stringify(c.edgeKeys) !== JSON.stringify(v.edgeKeys)) {
      coverageMatches = false;
      if (mismatches.length < 20) {
        mismatches.push(`${where}：目标边集合不一致（枚举 [${c.edgeKeys.join(',')}]；符号 [${v.edgeKeys.join(',')}]）。`);
      }
    }
  }

  // 聚合覆盖（含具体下标集合）也必须一致
  const enumCov = new Map(enumReport.edgeCoverage.map((c) => [`${c.jnzPc}:${c.edge}`, c]));
  const symCov = new Map(symReport.edgeCoverage.map((c) => [`${c.jnzPc}:${c.edge}`, c]));
  for (const key of new Set([...enumCov.keys(), ...symCov.keys()])) {
    const e = enumCov.get(key);
    const s = symCov.get(key);
    if (!e || !s || e.reachable !== s.reachable || JSON.stringify(e.assignmentIndexes) !== JSON.stringify(s.assignmentIndexes)) {
      coverageMatches = false;
      if (mismatches.length < 20) {
        mismatches.push(`边覆盖 ${key} 不一致：枚举=${e ? `可达[${e.assignmentIndexes.join(',')}]` : '缺失'}；符号=${s ? `可达[${s.assignmentIndexes.join(',')}]` : '缺失'}。`);
      }
    }
  }

  return {
    equivalent: outcomeMatches && stepsMatches && assertionMatches && coverageMatches && mismatches.length === 0,
    comparedAssignments: K,
    outcomeMatches,
    stepsMatches,
    assertionMatches,
    coverageMatches,
    mismatches,
  };
}

// ============================================================================
// 见证收集（失败 + 每条可达边 + 超界/取指代表）
// ============================================================================

function collectWitnesses(
  program: LoadedProgram,
  config: TestBenchConfig,
  assignments: ConcreteAssignment[],
  report: EnumerationReport,
): TestWitness[] {
  const witnesses: TestWitness[] = [];
  const seen = new Set<string>();
  const push = (w: TestWitness): void => {
    if (seen.has(w.id)) return;
    seen.add(w.id);
    witnesses.push(w);
  };

  // 1) 每条被检查 JNZ 的每条可达边：一个具体输入 + 逐步见证 + 最终状态
  for (const cov of report.edgeCoverage) {
    if (!cov.reachable || cov.representativeIndex === null) continue;
    const a = assignments[cov.representativeIndex];
    const ins = program.instructions[cov.jnzPc];
    push(
      createWitness(program, a, config.maxSteps, {
        id: `edge-pc${cov.jnzPc}-${cov.edge}`,
        kind: 'jnz-edge',
        title: `JNZ @PC${cov.jnzPc}「${ins.text}」${cov.edge === 'true' ? '真边（非零跳转）' : '假边（为零顺序）'}可达`,
        detail: `代表输入 ${a.label}；该输入在 N=${config.maxSteps} 内观察到${cov.edge === 'true' ? '寄存器非零、跳转到标签目标' : '寄存器为 0、顺序执行下一条'}。`,
        jnzPc: cov.jnzPc,
        edge: cov.edge,
      }),
    );
  }

  // 2) 每个断言失败的输入（有上限保留详细轨迹；完整失败清单在 summary 中）
  let failureAdded = 0;
  for (const idx of report.failureIndexes) {
    if (failureAdded >= WITNESS_FAILURE_CAP) break;
    const c = report.cases[idx];
    const firstBad = c.assertionResults.find((o) => o.evaluated && !o.pass);
    const badDesc = c.assertionResults
      .filter((o) => o.evaluated && !o.pass)
      .map((o) => `${o.id}(${o.kind === 'reg' ? `R${o.index}` : `M[${o.index}]`}=${o.actual}≠期望${o.expected})`)
      .join('，');
    push(
      createWitness(program, c.assignment, config.maxSteps, {
        id: `failure-idx${idx}-${firstBad?.id ?? 'assert'}`,
        kind: 'assertion-failure',
        title: `断言失败：输入组 #${idx} 走到 HALT 但等值断言不成立`,
        detail: `${badDesc}。输入：${c.assignment.label}。`,
        assertionId: firstBad?.id,
      }),
    );
    failureAdded += 1;
  }

  // 3) 超界代表（N 内未 HALT）——单列，不是断言失败
  if (report.budgetIndexes.length > 0) {
    const idx = report.budgetIndexes[0];
    const c = report.cases[idx];
    push(
      createWitness(program, c.assignment, config.maxSteps, {
        id: `budget-idx${idx}`,
        kind: 'budget',
        title: `超界（指令预算 N=${config.maxSteps} 耗尽仍未 HALT）：输入组 #${idx}`,
        detail: `输入 ${c.assignment.label}；已提交 ${c.executed} 条指令，预算耗尽时 PC=${c.finalPc}（超界单列，既不是断言失败，也不能证明无限循环）。`,
      }),
    );
  }

  // 4) 取指越界代表
  if (report.fetchIndexes.length > 0) {
    const idx = report.fetchIndexes[0];
    const c = report.cases[idx];
    push(
      createWitness(program, c.assignment, config.maxSteps, {
        id: `fetch-idx${idx}`,
        kind: 'fetch',
        title: `取指越界：输入组 #${idx}`,
        detail: `输入 ${c.assignment.label}；执行 ${c.executed} 条后 PC 越出指令数组（长度 ${program.instructions.length}）。`,
      }),
    );
  }

  return witnesses.slice(0, WITNESS_TOTAL_CAP);
}

/** 把符号引擎的确认标记到统一见证上（双路等价时）。 */
function tagSymbolicConfirmations(witnesses: TestWitness[], sym: SymbolicReport, equivalent: boolean): void {
  if (!equivalent) return;
  const verdictByIndex = new Map(sym.verdicts.map((v) => [v.assignmentIndex, v]));
  const covByKey = new Map(sym.edgeCoverage.map((c) => [`${c.jnzPc}:${c.edge}`, c]));
  for (const w of witnesses) {
    if (w.kind === 'jnz-edge' && w.jnzPc !== undefined && w.edge) {
      if (covByKey.get(`${w.jnzPc}:${w.edge}`)?.reachable) w.foundBy.push('symbolic');
    } else if (w.kind === 'assertion-failure' && w.assertionId) {
      const v = verdictByIndex.get(w.assignmentIndex);
      if (v?.assertionResults.some((r) => r.id === w.assertionId && !r.pass)) w.foundBy.push('symbolic');
    } else if (w.kind === 'budget') {
      if (verdictByIndex.get(w.assignmentIndex)?.outcome === 'budget') w.foundBy.push('symbolic');
    } else if (w.kind === 'fetch') {
      if (verdictByIndex.get(w.assignmentIndex)?.outcome === 'fetch') w.foundBy.push('symbolic');
    }
  }
}

// ============================================================================
// 顶层入口
// ============================================================================

export interface TestBenchRun {
  ok: true;
  key: string;
  programId: string;
  programName: string;
  sourceHash: string;
  config: TestBenchConfig;
  domainInfo: { regCounts: number[]; memCells: number; assignments: number };
  enumeration: EnumerationReport;
  symbolic: SymbolicReport;
  equivalence: EquivalenceCheck;
  /** 统一覆盖表（枚举具体下标 + 符号条件文本） */
  coverage: EdgeCoverage[];
  assertionSummary: AssertionSummary[];
  witnesses: TestWitness[];
  startedAt: number;
}

export interface TestBenchRunError {
  ok: false;
  errors: string[];
}

export type TestBenchOutcome = TestBenchRun | TestBenchRunError;

/**
 * 运行有界输入测试台：校验配置 → 展开域 → 枚举全量执行 → 符号分裂探索 →
 * 双路交叉校验 → 收集并经参考机重跑核对见证。纯同步、无外部求解器、不触碰 Studio 手工机器。
 */
export function runTestBench(program: LoadedProgram, rawConfig: TestBenchConfig): TestBenchOutcome {
  const validation = normalizeConfig(rawConfig, program);
  if (!validation.config) return { ok: false, errors: validation.errors };
  const config = validation.config;

  const assignments = buildAssignments(config.domain);
  if (assignments.length === 0) return { ok: false, errors: ['声明域没有展开出任何输入组合。'] };

  const enumeration = runEnumeration(program, config, assignments);

  let symbolic: SymbolicReport;
  try {
    symbolic = runSymbolic(program, config, assignments);
  } catch (e) {
    return { ok: false, errors: [`符号引擎运行失败：${(e as Error).message}`] };
  }

  const equivalence = crossCheckEngines(enumeration, symbolic);
  const witnesses = collectWitnesses(program, config, assignments, enumeration);
  tagSymbolicConfirmations(witnesses, symbolic, equivalence.equivalent);

  const symCov = new Map(symbolic.edgeCoverage.map((c) => [`${c.jnzPc}:${c.edge}`, c]));
  const coverage: EdgeCoverage[] = enumeration.edgeCoverage.map((c) => {
    const s = symCov.get(`${c.jnzPc}:${c.edge}`);
    return {
      ...c,
      symbolicCondition: s?.symbolicCondition,
      symbolicRepValue: s?.symbolicRepValue,
    };
  });

  return {
    ok: true,
    key: testBenchKey(program, config),
    programId: program.id,
    programName: program.name,
    sourceHash: program.sourceHash,
    config,
    domainInfo: {
      regCounts: config.domain.regs.map((s) => s.length),
      memCells: config.domain.mem.length,
      assignments: assignments.length,
    },
    enumeration,
    symbolic,
    equivalence,
    coverage,
    assertionSummary: enumeration.assertionSummary,
    witnesses,
    startedAt: typeof performance !== 'undefined' ? performance.now() : 0,
  };
}

/** 直接从源码运行测试台（先汇编；汇编失败把行号错误转成配置错误）。供测试/脚本使用。 */
export function runTestBenchForSource(source: string, config: TestBenchConfig, name = '测试台程序'): TestBenchOutcome {
  const assembled = assemble(source, name);
  if (!assembled.ok) {
    return {
      ok: false,
      errors: assembled.errors.map((e) => `第 ${e.line} 行${e.column ? `:${e.column}` : ''} ${e.message}`),
    };
  }
  return runTestBench(assembled.program, config);
}

// ============================================================================
// 题目指定的两个标准场景（面板“一键载入场景”与测试共用）
// ============================================================================

export interface BenchScenario {
  id: 'branch-wrap' | 'prefix-compare';
  title: string;
  description: string;
  source: string;
  /** 用汇编后的程序确定 JNZ PC，生成标准声明配置 */
  buildConfig: (program: LoadedProgram) => TestBenchConfig;
}

function jnzPcsOf(program: LoadedProgram): number[] {
  return program.instructions.filter((ins) => ins.op === 'JNZ').map((ins) => ins.index);
}

export const BENCH_SCENARIOS: BenchScenario[] = [
  {
    id: 'branch-wrap',
    title: '题目指定 · 回绕分支（R0 域 {0, 65535}）',
    description:
      'MOV R1,1 → ADD R0,R1 → JNZ R0,非零路：R0=0 经 +1 得 1 走真边（非零路，mem[7]=1）；R0=65535 经模 65536 回绕为 0 走假边（零路，mem[7]=0）。',
    source: BRANCH_WRAP_SOURCE,
    buildConfig: (program) => ({
      maxSteps: 16,
      domain: { regs: [[0, 65535], [0], [0], [0]], mem: [] },
      assertions: [
        { id: 'mem7-eq-1', kind: 'mem', index: 7, expected: 1, note: '教师示例期望：非零路标记 mem[7]=1' },
      ],
      jnzPcs: jnzPcsOf(program),
    }),
  },
  {
    id: 'prefix-compare',
    title: '双寄存器小域 · 长共同前缀（引擎工作量对比）',
    description:
      'R0∈{0,1,2}、R1∈{0,1} 共 6 组；约 49 条与输入无关的长前缀后用 65533 制造回绕组合，仅 (R0=2,R1=1) 走零假边，其余 5 组走真边。对比枚举重复前缀与符号复用前缀的工作量。',
    source: buildPrefixCompareSource(16),
    buildConfig: (program) => ({
      maxSteps: 64,
      domain: { regs: [[0, 1, 2], [0, 1], [0], [0]], mem: [] },
      assertions: [{ id: 'mem7-eq-1', kind: 'mem', index: 7, expected: 1 }],
      jnzPcs: jnzPcsOf(program),
    }),
  },
];

export function getBenchScenario(id: string): BenchScenario | undefined {
  return BENCH_SCENARIOS.find((s) => s.id === id);
}
