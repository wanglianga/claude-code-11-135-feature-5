/**
 * 有界输入测试台测试：
 *  - 题目指定回绕分支程序：R0{0,65535} 分别走非零真边 / 零假边，回绕精确影响分支；
 *  - 枚举 vs 符号两路在声明域 + N 内逐用例等价（停止原因/步数/断言实际值/边覆盖）；
 *  - 失败断言、超界（预算）、取指越界、域内不可达的分类；
 *  - 内存初值域、配置校验与配置指纹失效；
 *  - 每个见证都由父任务参考机 stepDecode 在独立实例上重跑核对；
 *  - 双寄存器小域 + 长共同前缀场景的引擎工作量对比（符号复用前缀）。
 */
import { describe, expect, it } from 'vitest';
import { assemble } from './assembler';
import { stepDecode } from './engine';
import { BRANCH_WRAP_SOURCE, PREFIX_COMPARE_SOURCE } from './presets';
import { Studio } from './studio';
import {
  BENCH_SCENARIOS,
  buildAssignments,
  createAssignmentMachine,
  getBenchScenario,
  parseValueSetText,
  runTestBench,
  runTestBenchForSource,
  testBenchKey,
  TestBenchConfig,
} from './testbench';
import type { TestWitness } from './testbench';

function runScenario(id: 'branch-wrap' | 'prefix-compare', tweak?: (c: TestBenchConfig) => void) {
  const scenario = getBenchScenario(id)!;
  const assembled = assemble(scenario.source, scenario.title);
  if (!assembled.ok) throw new Error('场景程序汇编失败');
  const config = scenario.buildConfig(assembled.program);
  tweak?.(config);
  const result = runTestBench(assembled.program, config);
  if (!result.ok) throw new Error(`测试台运行失败：${result.errors.join('；')}`);
  return { result, config, program: assembled.program };
}

/** 用父任务权威参考路径独立重跑某组输入，返回最终机器（与见证核对相互独立的第三遍执行）。 */
function independentReferenceRun(source: string, assignment: ReturnType<typeof buildAssignments>[number], n: number) {
  const assembled = assemble(source, 'ref');
  if (!assembled.ok) throw new Error('参考程序汇编失败');
  let machine = createAssignmentMachine(assignment);
  let stop: string = 'budget';
  for (let i = 0; i < n; i += 1) {
    const r = stepDecode(assembled.program, machine);
    machine = r.machine;
    if (r.kind === 'fetch') {
      stop = 'fetch';
      break;
    }
    if (machine.halted) {
      stop = 'halt';
      break;
    }
  }
  return { machine, stop };
}

describe('题目指定场景 A：MOV R1,1 + ADD R0,R1 + JNZ 回绕分支', () => {
  it('R0={0,65535} 分别走非零真边与零假边；两路覆盖与断言完全一致；见证经参考机核对', () => {
    const { result } = runScenario('branch-wrap');
    expect(result.domainInfo.assignments).toBe(2);
    expect(result.equivalence.equivalent).toBe(true);
    expect(result.equivalence.mismatches).toEqual([]);

    // 输入顺序确定：#0 R0=0，#1 R0=65535
    const [a0, a1] = result.enumeration.cases.map((c) => c.assignment);
    expect(a0.regs[0]).toBe(0);
    expect(a1.regs[0]).toBe(65535);

    const jnzPc = result.config.jnzPcs[0];
    expect(jnzPc).toBe(2); // 0:MOV R1,1 1:ADD R0,R1 2:JNZ
    const trueCov = result.coverage.find((c) => c.jnzPc === jnzPc && c.edge === 'true')!;
    const falseCov = result.coverage.find((c) => c.jnzPc === jnzPc && c.edge === 'false')!;
    expect(trueCov.reachable).toBe(true);
    expect(trueCov.assignmentIndexes).toEqual([0]); // R0=0 → +1=1 非零
    expect(falseCov.reachable).toBe(true);
    expect(falseCov.assignmentIndexes).toEqual([1]); // R0=65535 → 回绕 0
    // 符号条件文本必须精确体现模 65536
    expect(trueCov.symbolicCondition).toContain('mod 65536');
    expect(falseCov.symbolicCondition).toContain('= 0');

    // 用例级结论
    const c0 = result.enumeration.cases[0];
    const c1 = result.enumeration.cases[1];
    expect(c0.stopReason).toBe('halt');
    expect(c1.stopReason).toBe('halt');
    expect(c0.finalRegs[2]).toBe(1); // 非零路 MOV R2,1
    expect(c1.finalRegs[2]).toBe(0); // 零路 MOV R2,0
    expect(c0.finalMem[7]).toBe(1);
    expect(c1.finalMem[7]).toBe(0);

    // 教师示例断言 mem[7]==1：R0=0 通过，R0=65535 失败（正是要找的走错分支输入）
    const summary = result.assertionSummary[0];
    expect(summary.evaluatedCases).toBe(2);
    expect(summary.passCount).toBe(1);
    expect(summary.failCount).toBe(1);
    expect(summary.failingIndexes).toEqual([1]);
    expect(result.enumeration.failureIndexes).toEqual([1]);
    expect(result.enumeration.counts.assertionFail).toBe(1);
    expect(result.enumeration.counts.budget).toBe(0);

    // 每个见证都通过参考机独立重跑逐步核对
    expect(result.witnesses.length).toBeGreaterThanOrEqual(3);
    for (const w of result.witnesses) {
      expect(w.reference.matched, `${w.title} 参考核对失败：${w.reference.mismatches.join('；')}`).toBe(true);
      expect(w.steps.length).toBeGreaterThan(0);
    }

    const edgeTrueW = result.witnesses.find((w) => w.kind === 'jnz-edge' && w.edge === 'true')!;
    const edgeFalseW = result.witnesses.find((w) => w.kind === 'jnz-edge' && w.edge === 'false')!;
    const failW = result.witnesses.find((w) => w.kind === 'assertion-failure')!;
    expect(edgeTrueW.assignment.regs[0]).toBe(0);
    expect(edgeFalseW.assignment.regs[0]).toBe(65535);
    expect(failW.assignment.regs[0]).toBe(65535);

    // 逐步见证中能看到回绕那一步：ADD 后 R0 由 FFFF → 0000，JNZ 记录假边
    const addStep = edgeFalseW.steps.find((s) => s.op === 'ADD')!;
    expect(addStep.after.regs[0]).toBe(0);
    expect(addStep.changes.regs.find((c) => c.index === 0)?.from).toBe(65535);
    expect(addStep.changes.regs.find((c) => c.index === 0)?.to).toBe(0);
    const jnzStep = edgeFalseW.steps.find((s) => s.op === 'JNZ')!;
    expect(jnzStep.branch?.edge).toBe('false');
    expect(jnzStep.branch?.regValue).toBe(0);
    const trueJnz = edgeTrueW.steps.find((s) => s.op === 'JNZ')!;
    expect(trueJnz.branch?.edge).toBe('true');
    expect(trueJnz.branch?.regValue).toBe(1);

    // 第三遍独立参考机重跑：最终状态与失败见证完全一致
    const ref = independentReferenceRun(BRANCH_WRAP_SOURCE, failW.assignment, result.config.maxSteps);
    expect(ref.stop).toBe('halt');
    expect(ref.machine.regs).toEqual(failW.finalState.regs);
    expect(ref.machine.mem).toEqual(failW.finalState.mem);
    expect(ref.machine.pc).toBe(5); // 零路 HALT 下标
  });

  it('题目最小序列（两条路径各自 HALT）同样精确区分两边', () => {
    const source = [
      'MOV R1, 1',
      'ADD R0, R1',
      'JNZ R0, nz',
      'HALT', // 假边顺序落到此 HALT（pc=3）
      'nz:',
      'HALT', // 真边目标（pc=4）
      '',
    ].join('\n');
    const assembled = assemble(source);
    if (!assembled.ok) throw new Error(assembled.errors.map((e) => e.message).join(';'));
    const config: TestBenchConfig = {
      maxSteps: 10,
      domain: { regs: [[0, 65535], [0], [0], [0]], mem: [] },
      assertions: [],
      jnzPcs: [2],
    };
    const r = runTestBench(assembled.program, config);
    if (!r.ok) throw new Error(r.errors.join('；'));
    expect(r.equivalence.equivalent).toBe(true);
    const t = r.coverage.find((c) => c.edge === 'true')!;
    const f = r.coverage.find((c) => c.edge === 'false')!;
    expect(t.assignmentIndexes).toEqual([0]);
    expect(f.assignmentIndexes).toEqual([1]);
    // 真边在 4 步内到达 pc=4 的 HALT；假边到达 pc=3 的 HALT
    expect(r.enumeration.cases[0].finalPc).toBe(4);
    expect(r.enumeration.cases[1].finalPc).toBe(3);
    expect(r.enumeration.cases.every((c) => c.stopReason === 'halt' && c.executed === 4)).toBe(true);
  });
});

describe('场景 B：双寄存器小域 + 长共同前缀，两路覆盖一致且符号法复用前缀', () => {
  it('6 组输入中仅 (R0=2,R1=1) 走零假边；符号工作量显著小于枚举重复执行', () => {
    const { result } = runScenario('prefix-compare');
    expect(result.domainInfo).toMatchObject({ regCounts: [3, 2, 1, 1], memCells: 0, assignments: 6 });
    expect(result.equivalence.equivalent).toBe(true);
    expect(result.equivalence.mismatches).toEqual([]);

    const jnzPc = result.config.jnzPcs[0];
    const t = result.coverage.find((c) => c.jnzPc === jnzPc && c.edge === 'true')!;
    const f = result.coverage.find((c) => c.jnzPc === jnzPc && c.edge === 'false')!;
    expect(f.assignmentIndexes).toEqual([5]); // 顺序：R0=2,R1=1
    expect(t.assignmentIndexes).toEqual([0, 1, 2, 3, 4]);

    const falseCase = result.enumeration.cases[5];
    expect(falseCase.stopReason).toBe('halt');
    expect(falseCase.finalRegs[2]).toBe(0);
    expect(falseCase.finalMem[7]).toBe(0);
    for (const i of [0, 1, 2, 3, 4]) {
      expect(result.enumeration.cases[i].finalMem[7]).toBe(1);
    }

    // 工作量对比：枚举对每组输入重复整条长前缀；符号前缀只转移一次
    const enumSteps = result.enumeration.work.concreteSteps;
    const symTransfers = result.symbolic.work.symbolicTransfers;
    expect(enumSteps).toBeGreaterThan(300); // 6 组 × 约 55 步
    expect(symTransfers).toBeLessThan(enumSteps / 2);
    expect(result.symbolic.work.branchSplits).toBe(1); // 长前缀后只有一个 JNZ 分裂点
    expect(result.symbolic.work.candidateEvals).toBe(6);
    // 符号叶节点数 = 2（一个分裂点产生两边）
    expect(result.symbolic.leaves).toBe(2);

    // 双引擎耗时字段为非负数，且结果都带参考核对见证
    expect(result.enumeration.work.durationMs).toBeGreaterThanOrEqual(0);
    expect(result.symbolic.work.durationMs).toBeGreaterThanOrEqual(0);
    for (const w of result.witnesses) expect(w.reference.matched).toBe(true);

    // 场景源确实是长前缀（>= 45 条指令）
    const prog = assemble(PREFIX_COMPARE_SOURCE);
    if (!prog.ok) throw new Error('前缀场景汇编失败');
    expect(prog.program.instructions.length).toBeGreaterThanOrEqual(55);
  });

  it('调整前缀长度后两路仍等价（生成器程序的回归）', () => {
    const source = [
      'MOV R2, 0',
      ...Array.from({ length: 8 }, (_, i) => [`MOV R2, ${i + 1}`, 'ADD R3, R2', `STORE ${200 + (i % 8)}, R3`]).flat(),
      'MOV R3, 65533',
      'ADD R0, R3',
      'ADD R1, R0',
      'JNZ R1, DONE',
      'MOV R2, 0',
      'STORE 7, R2',
      'HALT',
      'DONE:',
      'MOV R2, 1',
      'STORE 7, R2',
      'HALT',
      '',
    ].join('\n');
    const r = runTestBenchForSource(source, {
      maxSteps: 64,
      domain: { regs: [[0, 1, 2], [0, 1], [0], [0]], mem: [] },
      assertions: [],
      jnzPcs: [], // 不指定 JNZ 检查时仍应完整运行并等价
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.equivalence.equivalent).toBe(true);
    expect(r.enumeration.counts.halt).toBe(6);
  });
});

describe('分类：超界单列 / 取指越界 / 域内不可达', () => {
  it('预算耗尽记 budget（超界），不算断言失败，也不声称无限循环；两路一致', () => {
    const source = [
      'MOV R0, 1',
      'loop:',
      'ADD R0, R3', // R3 初值 0，R0 恒为 1
      'JNZ R0, loop',
      'HALT',
      '',
    ].join('\n');
    const r = runTestBenchForSource(
      source,
      {
        maxSteps: 10,
        domain: { regs: [[0], [0], [0], [0]], mem: [] },
        assertions: [{ id: 'should-not-matter', kind: 'reg', index: 0, expected: 999 }],
        jnzPcs: [2],
      },
      'budget-loop',
    );
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.equivalence.equivalent).toBe(true);
    expect(r.enumeration.counts.budget).toBe(1);
    expect(r.enumeration.counts.halt).toBe(0);
    expect(r.enumeration.budgetIndexes).toEqual([0]);
    const c = r.enumeration.cases[0];
    expect(c.stopReason).toBe('budget');
    expect(c.executed).toBe(10); // 恰好 N 条提交指令
    expect(c.assertionResults[0].evaluated).toBe(false); // 未 HALT → 断言不评估
    expect(r.assertionSummary[0].evaluatedCases).toBe(0);
    expect(r.assertionSummary[0].failCount).toBe(0); // 超界不是失败
    // JNZ 真边在 N 内反复可达；假边在 N 内不可达（但这是“N 内”结论）
    const t = r.coverage.find((x) => x.edge === 'true')!;
    const f = r.coverage.find((x) => x.edge === 'false')!;
    expect(t.reachable).toBe(true);
    expect(f.reachable).toBe(false);
    const bw = r.witnesses.find((w) => w.kind === 'budget')!;
    expect(bw.reference.matched).toBe(true);
    expect(bw.stopReason).toBe('budget');
    // 见证轨迹恰好 10 步且每步都有快照
    expect(bw.steps).toHaveLength(10);
  });

  it('缺少 HALT 顺序走出指令数组 → fetch 分类，机器态不被取指改变', () => {
    const source = ['MOV R0, 1', 'MOV R1, 2', 'ADD R0, R1', ''].join('\n');
    const r = runTestBenchForSource(source, {
      maxSteps: 50,
      domain: { regs: [[0], [0], [0], [0]], mem: [] },
      assertions: [],
      jnzPcs: [],
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.equivalence.equivalent).toBe(true);
    expect(r.enumeration.counts.fetch).toBe(1);
    expect(r.enumeration.fetchIndexes).toEqual([0]);
    const c = r.enumeration.cases[0];
    expect(c.stopReason).toBe('fetch');
    expect(c.executed).toBe(3); // 三条指令已提交
    expect(c.finalRegs).toEqual([3, 2, 0, 0]);
    const fw = r.witnesses.find((w) => w.kind === 'fetch')!;
    expect(fw.reference.matched).toBe(true);
  });

  it('常量零 JNZ：全部有限域排除后真边才称 N 内不可达，两路覆盖一致', () => {
    const source = ['MOV R0, 0', 'JNZ R0, target', 'HALT', 'target:', 'HALT', ''].join('\n');
    const r = runTestBenchForSource(source, {
      maxSteps: 10,
      domain: { regs: [[0, 1, 2], [0], [0], [0]], mem: [] }, // R0 域再大也被 MOV 覆盖
      assertions: [],
      jnzPcs: [1],
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.equivalence.equivalent).toBe(true);
    const t = r.coverage.find((x) => x.edge === 'true')!;
    const f = r.coverage.find((x) => x.edge === 'false')!;
    expect(t.reachable).toBe(false);
    expect(t.assignmentIndexes).toEqual([]); // 3 组有限输入全部过滤后仍无真边
    expect(f.reachable).toBe(true);
    expect(f.assignmentIndexes).toEqual([0, 1, 2]);
  });
});

describe('内存初值域与断言', () => {
  it('有限内存单元取值集合作为初态应用；LOAD 读到域值并驱动分支与断言', () => {
    const source = [
      'LOAD R0, 10',
      'JNZ R0, nz',
      'MOV R1, 0',
      'STORE 11, R1',
      'HALT',
      'nz:',
      'MOV R1, 9',
      'STORE 11, R1',
      'HALT',
      '',
    ].join('\n');
    const r = runTestBenchForSource(source, {
      maxSteps: 20,
      domain: { regs: [[0], [0], [0], [0]], mem: [{ addr: 10, values: [0, 5] }] },
      assertions: [{ id: 'm11', kind: 'mem', index: 11, expected: 9 }],
      jnzPcs: [1],
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.domainInfo).toMatchObject({ memCells: 1, assignments: 2 });
    expect(r.equivalence.equivalent).toBe(true);
    const t = r.coverage.find((c) => c.edge === 'true')!;
    const f = r.coverage.find((c) => c.edge === 'false')!;
    expect(t.assignmentIndexes).toEqual([1]); // M[10]=5
    expect(f.assignmentIndexes).toEqual([0]); // M[10]=0
    expect(r.assertionSummary[0]).toMatchObject({ passCount: 1, failCount: 1, failingIndexes: [0] });
    const failW = r.witnesses.find((w) => w.kind === 'assertion-failure')!;
    expect(failW.assignment.memInputs).toEqual([{ addr: 10, value: 0 }]);
    expect(failW.finalState.mem[11]).toBe(0);
    expect(failW.reference.matched).toBe(true);
    const edgeW = r.witnesses.find((w) => w.kind === 'jnz-edge' && w.edge === 'true')!;
    expect(edgeW.assignment.memInit[10]).toBe(5);
    expect(edgeW.reference.matched).toBe(true);
  });

  it('parseValueSetText 支持多种分隔与进制并去重排序、收集错误', () => {
    const p = parseValueSetText('65535, 0xFFFF  0b10; 7', 'R0');
    // 65535 与 0xFFFF 是同一个值（去重）；0b10=2
    expect(p.values).toEqual([2, 7, 65535]);
    expect(p.errors).toEqual([]);
    const bad = parseValueSetText('0, 70000, R1', 'R2');
    expect(bad.values).toEqual([0]);
    expect(bad.errors).toHaveLength(2); // 70000 越界、R1 非数字
  });
});

describe('配置校验与失效键', () => {
  it('非法 N / 非法 JNZ PC / 超大域返回中文错误而不是抛异常', () => {
    const assembled = assemble(BRANCH_WRAP_SOURCE);
    if (!assembled.ok) throw new Error('汇编失败');
    const base = BENCH_SCENARIOS[0].buildConfig(assembled.program);

    const badN = runTestBench(assembled.program, { ...base, maxSteps: 0 });
    expect(badN.ok).toBe(false);
    if (!badN.ok) expect(badN.errors.join('；')).toContain('N');

    const badJnz = runTestBench(assembled.program, { ...base, jnzPcs: [99] });
    expect(badJnz.ok).toBe(false);
    if (!badJnz.ok) expect(badJnz.errors.some((e) => e.includes('不是 JNZ') || e.includes('超出'))).toBe(true);

    const huge = runTestBench(assembled.program, {
      ...base,
      domain: { regs: [Array.from({ length: 4097 }, (_, i) => i), [0], [0], [0]], mem: [] },
    });
    expect(huge.ok).toBe(false);
    if (!huge.ok) expect(huge.errors.some((e) => e.includes('上限') || e.includes('最多'))).toBe(true);

    const badAssert = runTestBench(assembled.program, {
      ...base,
      assertions: [{ id: 'x', kind: 'reg', index: 9, expected: 1 }],
    });
    expect(badAssert.ok).toBe(false);
  });

  it('程序 / 域 / N / 断言改变都会改变结果键（旧覆盖失效）', () => {
    const assembled = assemble(BRANCH_WRAP_SOURCE);
    if (!assembled.ok) throw new Error('汇编失败');
    const p = assembled.program;
    const c1 = BENCH_SCENARIOS[0].buildConfig(p);
    const k1 = testBenchKey(p, c1);
    const kN = testBenchKey(p, { ...c1, maxSteps: 8 });
    const kDomain = testBenchKey(p, { ...c1, domain: { ...c1.domain, regs: [[0], [0], [0], [0]] } });
    const kAssert = testBenchKey(p, { ...c1, assertions: [{ id: 'other', kind: 'mem', index: 7, expected: 0 }] });
    expect(kN).not.toBe(k1);
    expect(kDomain).not.toBe(k1);
    expect(kAssert).not.toBe(k1);

    const other = assemble(PREFIX_COMPARE_SOURCE);
    if (!other.ok) throw new Error('汇编失败');
    expect(testBenchKey(other.program, BENCH_SCENARIOS[1].buildConfig(other.program))).not.toBe(k1);
  });
});

describe('符号引擎深层语义回归', () => {
  it('STORE 表达式后 LOAD 同一地址：符号内存别名与枚举一致', () => {
    const source = [
      'MOV R0, 0',
      'ADD R0, R1', // R0 = 输入 R1（域 {0,7}），ADD 表达式带精确回绕
      'STORE 20, R0',
      'LOAD R2, 20', // 读回刚写入的同一地址
      'JNZ R2, nz',
      'MOV R3, 0',
      'STORE 21, R3',
      'HALT',
      'nz:',
      'MOV R3, 1',
      'STORE 21, R3',
      'HALT',
      '',
    ].join('\n');
    const r = runTestBenchForSource(source, {
      maxSteps: 20,
      domain: { regs: [[0], [0, 7], [0], [0]], mem: [] },
      assertions: [{ id: 'm21', kind: 'mem', index: 21, expected: 1 }],
      jnzPcs: [4],
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.equivalence.equivalent).toBe(true);
    expect(r.equivalence.mismatches).toEqual([]);
    expect(r.coverage.find((c) => c.edge === 'true')?.assignmentIndexes).toEqual([1]); // R1=7
    expect(r.coverage.find((c) => c.edge === 'false')?.assignmentIndexes).toEqual([0]); // R1=0
    expect(r.assertionSummary[0]).toMatchObject({ passCount: 1, failCount: 1, failingIndexes: [0] });
    for (const w of r.witnesses) expect(w.reference.matched).toBe(true);
  });

  it('数据相关递减循环：同一 JNZ 多次出现（真回边 + 末次假边），两路逐用例边集合一致', () => {
    const source = [
      'MOV R3, 65535', // -1 的 16 位表示
      'loop:',
      'ADD R0, R3', // R0 = (R0 - 1) mod 65536
      'JNZ R0, loop',
      'HALT',
      '',
    ].join('\n');
    const r = runTestBenchForSource(source, {
      maxSteps: 20,
      domain: { regs: [[1, 2], [0], [0], [0]], mem: [] },
      assertions: [],
      jnzPcs: [2],
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.equivalence.equivalent).toBe(true);
    // R0=1：一次减法到 0 → 假边；R0=2：先真边回跳、再减到 0 → 假边
    expect(r.coverage.find((c) => c.edge === 'true')?.assignmentIndexes).toEqual([1]);
    expect(r.coverage.find((c) => c.edge === 'false')?.assignmentIndexes).toEqual([0, 1]);
    const c0 = r.enumeration.cases[0];
    const c1 = r.enumeration.cases[1];
    expect(c0.stopReason).toBe('halt');
    expect(c1.stopReason).toBe('halt');
    expect(c0.executed).toBe(4); // MOV + ADD + JNZ(假) + HALT
    expect(c1.executed).toBe(6); // MOV + 两轮(ADD+JNZ) + HALT
    // 符号路也得到两个叶路径，且每用例边键与枚举相同（交叉校验已保证，这里显式断言）
    expect(r.symbolic.leaves).toBe(2);
    expect(r.symbolic.verdicts.map((v) => v.executed)).toEqual([4, 6]);
    for (const w of r.witnesses) expect(w.reference.matched).toBe(true);
  });
});

describe('Studio 接线：独立实例运行 + 见证重新装载为新调试初态', () => {
  it('runTestBench 不污染当前手工调试局；loadWitnessIntoDebug 明确重新装载并应用初态', async () => {
    const st = new Studio();
    st.loadSource(BRANCH_WRAP_SOURCE, '分支回绕测试台用例');
    st.stepOnce(); // 手工局执行一条：R1=1、steps=1
    expect(st.snap.machine.steps).toBe(1);

    const assembled = assemble(BRANCH_WRAP_SOURCE);
    if (!assembled.ok) throw new Error('汇编失败');
    const config = BENCH_SCENARIOS[0].buildConfig(assembled.program);
    const outcome = await st.runTestBench(config);
    expect(outcome?.ok).toBe(true);
    expect(st.snap.tbRunning).toBe(false);
    expect(st.snap.tbRun?.ok).toBe(true);

    // 测试台在独立实例运行：手工局机器态保持 stepOnce 后的样子
    expect(st.snap.machine.steps).toBe(1);
    expect(st.snap.machine.regs[1]).toBe(1);

    const run = st.snap.tbRun;
    if (!run || !run.ok) throw new Error('tbRun 未就绪');
    const failWitness = run.witnesses.find((w: TestWitness) => w.kind === 'assertion-failure')!;

    // 采用见证作为新调试初态：必须重新装载（全新机器），而不是硬写当前暂停机
    st.loadWitnessIntoDebug(failWitness);
    expect(st.snap.program?.source).toBe(BRANCH_WRAP_SOURCE);
    expect(st.snap.machine.steps).toBe(0);
    expect(st.snap.machine.pc).toBe(0);
    expect(st.snap.machine.halted).toBe(false);
    expect(st.snap.machine.regs[0]).toBe(65535); // 见证输入 R0=65535
    expect(st.snap.debug.status).toBe('ready');

    // 在新初态上单步复现：第一条 MOV R1,1；第二条 ADD 后 R0 回绕为 0
    st.stepOnce();
    expect(st.snap.machine.pc).toBe(1);
    st.stepOnce();
    expect(st.snap.machine.pc).toBe(2);
    expect(st.snap.machine.regs[0]).toBe(0);
  });
});
