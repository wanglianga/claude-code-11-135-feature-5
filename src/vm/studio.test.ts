import { describe, expect, it } from 'vitest';
import { assemble } from './assembler';
import { createInitialMachine, stepDecode } from './engine';
import { HOT_LOOP_PRESET, WRAP_CHECK_SOURCE } from './presets';
import { Studio } from './studio';

function referenceAfter(source: string, steps: number) {
  const r = assemble(source);
  if (!r.ok) throw new Error('装配失败');
  let m = createInitialMachine();
  for (let i = 0; i < steps; i++) m = stepDecode(r.program, m).machine;
  return { program: r.program, machine: m };
}

describe('Studio 单步与重置', () => {
  it('单步逐条推进并给出 step 暂停原因；重置回到装载初态', () => {
    const st = new Studio();
    st.loadSource(WRAP_CHECK_SOURCE, 'wrap');
    st.stepOnce();
    expect(st.snap.machine.regs[0]).toBe(65535);
    expect(st.snap.machine.pc).toBe(1);
    expect(st.snap.debug.status).toBe('paused');
    expect(st.snap.debug.reason?.kind).toBe('step');

    st.stepOnce();
    expect(st.snap.machine.regs[1]).toBe(1);
    expect(st.snap.machine.pc).toBe(2);
    expect(st.snap.events).toHaveLength(2);

    st.reset();
    expect(st.snap.machine).toEqual(createInitialMachine());
    expect(st.snap.debug).toEqual({ status: 'ready', reason: null });
    expect(st.snap.events).toEqual([]);
    // 程序仍在
    expect(st.snap.program?.instructions).toHaveLength(5);
  });

  it('装载失败不改变当前执行状态，只产生行号错误', () => {
    const st = new Studio();
    st.loadSource(WRAP_CHECK_SOURCE, 'wrap');
    st.stepOnce();
    const machineRef = st.snap.machine;

    const r = st.loadSource('MOV R0, 70000\nMOV R9, 1\n');
    expect(r.ok).toBe(false);
    expect(st.snap.loadErrors.length).toBe(2);
    expect(st.snap.program?.instructions).toHaveLength(5);
    expect(st.snap.machine).toBe(machineRef); // 机器态引用未被替换
    expect(st.snap.machine.regs[0]).toBe(65535);
    expect(st.snap.debug.status).toBe('paused');
  });
});

describe('Studio 断点：执行前暂停 + 继续一次性绕过 + 循环再命中', () => {
  it('热循环断点在循环头：每次 Continue 恰好执行一轮并在同一 PC 再停，状态与参考一致', async () => {
    const st = new Studio();
    st.loadSource(HOT_LOOP_PRESET.source, HOT_LOOP_PRESET.name);
    st.setSpeedMs(0);
    st.setBudget(100000);
    st.toggleBreakpoint(8); // 第 8 行 = loop 后的 ADD（pc=4）

    await st.run();
    expect(st.snap.debug.status).toBe('paused');
    expect(st.snap.debug.reason?.kind).toBe('breakpoint');
    expect(st.snap.debug.reason?.line).toBe(8);
    expect(st.snap.machine.steps).toBe(4); // 4 条 MOV 已执行
    expect(st.snap.machine.pc).toBe(4);
    expect(st.snap.machine).toEqual(referenceAfter(HOT_LOOP_PRESET.source, 4).machine);

    // 第一次 Continue：绕过本次断点，执行完整一轮（4 条），回到 pc=4 再次命中
    await st.run();
    expect(st.snap.debug.reason?.kind).toBe('breakpoint');
    expect(st.snap.machine.steps).toBe(8);
    expect(st.snap.machine.pc).toBe(4);
    expect(st.snap.machine.regs[1]).toBe(1);
    expect(st.snap.machine.mem[16]).toBe(1);
    expect(st.snap.machine.regs[0]).toBe(2999);
    expect(st.snap.machine).toEqual(referenceAfter(HOT_LOOP_PRESET.source, 8).machine);

    // 再继续两轮
    await st.run();
    expect(st.snap.machine.steps).toBe(12);
    await st.run();
    expect(st.snap.machine.steps).toBe(16);
    expect(st.snap.machine).toEqual(referenceAfter(HOT_LOOP_PRESET.source, 16).machine);

    // 移除断点后一路跑到 HALT
    st.toggleBreakpoint(8);
    await st.run();
    expect(st.snap.debug.status).toBe('halted');
    expect(st.snap.debug.reason?.kind).toBe('halt');
    expect(st.snap.machine.steps).toBe(12005);
    expect(st.snap.machine.regs[1]).toBe(3000);
    expect(st.snap.machine.mem[16]).toBe(3000);
    expect(st.snap.machine.pc).toBe(8); // HALT 下标
  });

  it('块编译模式下断点边界同样准确', async () => {
    const st = new Studio();
    st.loadSource(HOT_LOOP_PRESET.source);
    st.setMode('blocks');
    st.setSpeedMs(0);
    st.setBudget(100000);
    st.toggleBreakpoint(11); // JNZ 行（pc=7，块尾）
    await st.run();
    expect(st.snap.debug.reason?.kind).toBe('breakpoint');
    expect(st.snap.debug.reason?.pc).toBe(7);
    expect(st.snap.machine.steps).toBe(7); // 4 MOV + 循环体 ADD/STORE/ADD；JNZ 尚未执行
    await st.run(); // 绕过 JNZ 断点执行 JNZ 跳回，再跑完下一轮 ADD/STORE/ADD 后到达 JNZ
    expect(st.snap.debug.reason?.kind).toBe('breakpoint');
    expect(st.snap.machine.steps).toBe(11);
    st.toggleBreakpoint(11);
    await st.run();
    expect(st.snap.debug.status).toBe('halted');
  });
});

describe('Studio 预算与暂停', () => {
  it('预算耗尽只暂停，不判 HALT', async () => {
    const st = new Studio();
    st.loadSource(HOT_LOOP_PRESET.source);
    st.setSpeedMs(0);
    st.setBudget(10);
    await st.run();
    expect(st.snap.debug.status).toBe('paused');
    expect(st.snap.debug.reason?.kind).toBe('budget');
    expect(st.snap.debug.reason?.budget).toBe(10);
    expect(st.snap.machine.steps).toBe(10);
    expect(st.snap.machine.halted).toBe(false);

    // 再给预算可继续
    st.setBudget(4);
    await st.run();
    expect(st.snap.machine.steps).toBe(14);
    expect(st.snap.debug.reason?.kind).toBe('budget');
  });

  it('requestPause 在指令边界停止', async () => {
    const st = new Studio();
    st.loadSource(HOT_LOOP_PRESET.source);
    st.setSpeedMs(0);
    st.setBudget(1_000_000);
    const p = st.run();
    st.requestPause();
    await p;
    expect(st.snap.debug.status).toBe('paused');
    expect(st.snap.debug.reason?.kind).toBe('user');
    expect(st.snap.machine.steps).toBeGreaterThanOrEqual(64);
    expect(st.snap.machine.halted).toBe(false);
  });

  it('取指越界进入 error 暂停且机器态不被取指改变', async () => {
    const st = new Studio();
    st.loadSource('MOV R0, 1\nMOV R1, 2\nADD R0, R1\n');
    st.setSpeedMs(0);
    st.setBudget(100);
    await st.run();
    expect(st.snap.debug.status).toBe('error');
    expect(st.snap.debug.reason?.kind).toBe('fetch');
    expect(st.snap.machine.regs).toEqual([3, 2, 0, 0]);
    expect(st.snap.machine.pc).toBe(3);
    expect(st.snap.machine.steps).toBe(3);
  });
});

describe('Studio 代次令牌：旧运行回调不得推进新装载程序', () => {
  it('长跑途中装载新程序，旧循环退出且新程序保持初态', async () => {
    const st = new Studio();
    st.loadSource(HOT_LOOP_PRESET.source);
    st.setSpeedMs(0);
    st.setBudget(1_000_000);
    const oldRun = st.run();
    // run 同步执行约 64 条后在让出点停车；立即装载回绕程序
    st.loadSource(WRAP_CHECK_SOURCE, 'wrap');
    await oldRun;

    expect(st.snap.program?.source).toBe(WRAP_CHECK_SOURCE);
    expect(st.snap.machine.steps).toBe(0);
    expect(st.snap.machine.regs).toEqual([0, 0, 0, 0]);
    expect(st.snap.debug.status).toBe('ready');

    // 新程序可正常运行到 HALT
    st.setSpeedMs(0);
    st.setBudget(100);
    await st.run();
    expect(st.snap.debug.status).toBe('halted');
    expect(st.snap.machine.mem[7]).toBe(0);
  });

  it('块编译模式连续运行结果与参考一致', async () => {
    const st = new Studio();
    st.loadSource(HOT_LOOP_PRESET.source);
    st.setMode('blocks');
    st.setSpeedMs(0);
    st.setBudget(100000);
    await st.run();
    expect(st.snap.debug.status).toBe('halted');
    expect(st.snap.machine).toEqual(referenceAfter(HOT_LOOP_PRESET.source, 12005).machine);
  });

  it('运行途中装载非法源码：拒绝装载且不影响在途运行，循环继续到 HALT', async () => {
    const st = new Studio();
    st.loadSource(HOT_LOOP_PRESET.source);
    st.setSpeedMs(0);
    st.setBudget(1_000_000);
    const runPromise = st.run();
    // run 同步执行约 64 条后在让出点停车；此时发起一次必然失败的装载
    const bad = st.loadSource('MOV R0, 70000\n');
    expect(bad.ok).toBe(false);
    expect(st.snap.loadErrors.length).toBe(1);
    // 当前程序与运行态不变，循环令牌未被作废
    expect(st.snap.program?.source).toBe(HOT_LOOP_PRESET.source);
    expect(st.snap.debug.status).toBe('running');

    await runPromise;
    expect(st.snap.debug.status).toBe('halted');
    expect(st.snap.machine.steps).toBe(12005);
    expect(st.snap.program?.source).toBe(HOT_LOOP_PRESET.source);
    // 随后成功装载仍能正常切换
    const ok = st.loadSource(WRAP_CHECK_SOURCE);
    expect(ok.ok).toBe(true);
    expect(st.snap.debug.status).toBe('ready');
    expect(st.snap.machine.steps).toBe(0);
  });
});
