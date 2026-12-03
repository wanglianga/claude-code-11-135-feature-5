import { describe, expect, it } from 'vitest';
import { assemble } from './assembler';
import { compileBlocks } from './blocks';
import {
  createInitialMachine,
  runReference,
  stepCompiled,
  stepDecode,
} from './engine';
import { HOT_LOOP_PRESET, SUM_LOAD_PRESET, WRAP_CHECK_SOURCE } from './presets';
import { MachineState } from './types';

function load(source: string) {
  const r = assemble(source);
  if (!r.ok) throw new Error('测试程序装配失败: ' + r.errors.map((e) => e.message).join('; '));
  return r.program;
}

describe('题目指定回绕检查', () => {
  it('MOV R0,65535; MOV R1,1; ADD R0,R1; STORE 7,R0; HALT => R0=0 且 mem[7]=0', () => {
    const program = load(WRAP_CHECK_SOURCE);
    const run = runReference(program);
    expect(run.stopReason).toBe('halt');
    expect(run.machine.halted).toBe(true);
    expect(run.machine.regs[0]).toBe(0);
    expect(run.machine.regs[1]).toBe(1);
    expect(run.machine.mem[7]).toBe(0);
    // HALT 保持 PC 在自身下标 4，且总共执行 5 条
    expect(run.machine.pc).toBe(4);
    expect(run.machine.steps).toBe(5);
    // 回绕那一步的差异必须记录 from 65535 -> to 0
    const addEvent = run.events.find((e) => e.op === 'ADD')!;
    expect(addEvent.changes.regs).toEqual([{ index: 0, from: 65535, to: 0 }]);
    const storeEvent = run.events.find((e) => e.op === 'STORE')!;
    // 回绕后 R0=0，而内存初值也是 0：本次 STORE 没有产生真实差异
    expect(storeEvent.changes.mem).toEqual([]);
    expect(run.machine.mem[7]).toBe(0);
  });

  it('STORE 到非零旧地址时记录旧->新差异', () => {
    const p = load('MOV R0, 1234\nSTORE 7, R0\nMOV R0, 5678\nSTORE 7, R0\nHALT\n');
    const run = runReference(p);
    const stores = run.events.filter((e) => e.op === 'STORE');
    expect(stores[0].changes.mem[0]).toMatchObject({ addr: 7, from: 0, to: 1234 });
    expect(stores[1].changes.mem[0]).toMatchObject({ addr: 7, from: 1234, to: 5678 });
    expect(run.machine.mem[7]).toBe(5678);
  });
});

describe('指令语义边界', () => {
  it('ADD 模 65536 回绕（多组）', () => {
    const cases: Array<[number, number, number]> = [
      [65535, 1, 0],
      [65535, 65535, 65534],
      [100, 200, 300],
      [0, 65535, 65535],
    ];
    for (const [a, b, want] of cases) {
      const p = load(`MOV R0, ${a}\nMOV R1, ${b}\nADD R0, R1\nHALT\n`);
      const m = runReference(p).machine;
      expect(m.regs[0]).toBe(want);
    }
  });

  it('LOAD 从字面地址读取此前 STORE 的值', () => {
    const p = load('MOV R0, 42\nSTORE 10, R0\nMOV R0, 0\nLOAD R0, 10\nHALT\n');
    const m = runReference(p).machine;
    expect(m.regs[0]).toBe(42);
    expect(m.mem[10]).toBe(42);
  });

  it('JNZ 非零跳转、零顺序执行，循环次数正确', () => {
    const p = load(SUM_LOAD_PRESET.source);
    const run = runReference(p);
    expect(run.stopReason).toBe('halt');
    expect(run.machine.regs[1]).toBe(55); // 10+9+...+1
    expect(run.machine.mem[32]).toBe(55);
    expect(run.machine.mem[33]).toBe(55); // LOAD 读回后再存储
    expect(run.machine.regs[3]).toBe(55); // LOAD 覆盖了 -1 常量寄存器
    // 动态指令数：3 MOV + 10*(ADD/STORE/ADD/JNZ) + LOAD + STORE + HALT = 3+40+3 = 46
    expect(run.machine.steps).toBe(46);
  });

  it('JNZ 在 R=0 时不跳转并 PC+1', () => {
    const p = load('MOV R0, 0\nJNZ R0, target\nMOV R1, 9\ntarget:\nHALT\n');
    const run = runReference(p);
    expect(run.machine.regs[1]).toBe(9);
    expect(run.machine.pc).toBe(3); // HALT 下标（target 标签是纯标签行，指向 HALT=3）
  });

  it('缺少 HALT：最后一条执行后下一次取指越界，fetch 暂停且机器态不变', () => {
    const p = load('MOV R0, 1\nMOV R1, 2\nADD R0, R1\n');
    let m = createInitialMachine();
    const s1 = stepDecode(p, m); // MOV
    m = s1.machine;
    const s2 = stepDecode(p, m); // MOV
    m = s2.machine;
    const s3 = stepDecode(p, m); // ADD -> R0=3, pc=3
    m = s3.machine;
    expect(m.regs[0]).toBe(3);
    expect(m.pc).toBe(3);
    expect(m.steps).toBe(3);

    const fetch = stepDecode(p, m); // 越界取指
    expect(fetch.kind).toBe('fetch');
    expect(fetch.machine.pc).toBe(3); // PC 未被取指改变
    expect(fetch.machine.regs).toEqual([3, 2, 0, 0]); // 机器态不变
    expect(fetch.machine.steps).toBe(3); // 取指失败不计数
    expect(fetch.machine.fetchError).toEqual({ pc: 3, length: 3 });
  });

  it('HALT 后再 step 不会改变状态（控制器层拦截，引擎层 HALT 转移也保持 PC）', () => {
    const p = load(WRAP_CHECK_SOURCE);
    const run = runReference(p);
    const after = stepDecode(p, run.machine); // 理论上控制器不会调用；引擎再次执行 HALT
    expect(after.machine.halted).toBe(true);
    expect(after.machine.pc).toBe(4);
    expect(after.machine.steps).toBe(6); // HALT 指令本身可再被原子执行一次（控制器已拦截）
  });
});

describe('双路等价：逐条解码 vs 基本块编译', () => {
  it('热循环全程每一步机器态与事件关键信息一致', () => {
    const program = load(HOT_LOOP_PRESET.source);
    const compiled = compileBlocks(program);
    expect(compiled.blocks.length).toBeGreaterThanOrEqual(2); // 循环块 + HALT 块等

    let a = createInitialMachine();
    let b = createInitialMachine();
    const max = 20000;
    for (let i = 0; i < max; i++) {
      const ra = stepDecode(program, a);
      const rb = stepCompiled(compiled, b);
      expect(rb.kind).toBe(ra.kind);
      expect(rb.machine).toEqual(ra.machine);
      expect(rb.event.text).toBe(ra.event.text);
      expect(rb.event.op).toBe(ra.event.op);
      a = ra.machine;
      b = rb.machine;
      if (a.halted || ra.kind === 'fetch') break;
    }
    expect(a.halted).toBe(true);
    expect(a.steps).toBe(12005); // 4 MOV + 3000*4 + HALT
    expect(a.regs[0]).toBe(0);
    expect(a.regs[1]).toBe(3000);
    expect(a.mem[16]).toBe(3000);
    expect(b).toEqual(a);
  });

  it('块结构：循环体四条指令同属一个块，JNZ 位于块尾，目标为块首', () => {
    const program = load(HOT_LOOP_PRESET.source);
    const compiled = compileBlocks(program);
    const loopBlock = compiled.blockByStart.get(4)!; // loop 标签 -> ADD 下标 4
    expect(loopBlock).toBeTruthy();
    expect(loopBlock.ops.map((o) => o.decoded.kind)).toEqual(['ADD', 'STORE', 'ADD', 'JNZ']);
    expect(loopBlock.endPc).toBe(7);
    expect(compiled.blockByStart.get(8)?.ops[0].decoded.kind).toBe('HALT');
  });

  it('随机小序列双路状态一致（含多次跳转）', () => {
    const src = [
      'MOV R0, 5',
      'MOV R1, 0',
      'MOV R2, 65535',
      'top:',
      'ADD R1, R0',
      'ADD R0, R2',
      'JNZ R0, top',
      'STORE 50, R1',
      'LOAD R3, 50',
      'HALT',
      '',
    ].join('\n');
    const program = load(src);
    const compiled = compileBlocks(program);
    let a: MachineState = createInitialMachine();
    let b: MachineState = createInitialMachine();
    for (let i = 0; i < 100000; i++) {
      const ra = stepDecode(program, a);
      const rb = stepCompiled(compiled, b);
      expect(rb.machine).toEqual(ra.machine);
      a = ra.machine;
      b = rb.machine;
      if (a.halted) break;
    }
    expect(a.halted).toBe(true);
    expect(a.mem[50]).toBe(15); // 5+4+3+2+1? R0 从5递减：累加 5+4+3+2+1=15
    expect(a.regs[3]).toBe(15);
  });
});
