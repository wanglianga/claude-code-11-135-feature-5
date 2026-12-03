import { describe, expect, it } from 'vitest';
import { assemble } from './assembler';
import { runBenchmark } from './benchmark';
import { HOT_LOOP_PRESET } from './presets';

describe('解码 vs 基本块编译基准', () => {
  it('热循环两路工作量不同且最终状态一致', () => {
    const r = assemble(HOT_LOOP_PRESET.source);
    if (!r.ok) throw new Error('热循环程序装配失败');
    const result = runBenchmark(r.program, 4);

    expect(result.statesMatch).toBe(true);
    expect(result.rounds).toBe(4);
    expect(result.instructionsPerRound).toBe(12005);
    expect(result.totalInstructions).toBe(4 * 12005);
    // 解码路径动态解码次数 = 动态指令数；块路径只静态解码 9 条
    expect(result.decodePathDecodes).toBe(result.totalInstructions);
    expect(result.blockStaticDecodes).toBe(r.program.instructions.length);
    expect(result.blockStaticDecodes).toBeLessThan(result.decodePathDecodes);
    expect(result.blockCount).toBeGreaterThanOrEqual(2);
    expect(result.decodeMs).toBeGreaterThan(0);
    expect(result.blockMs).toBeGreaterThan(0);
    expect(result.finalRegs[1]).toBe(3000);
    expect(result.finalMem16).toBe(3000);
    expect(Number.isFinite(result.speedup)).toBe(true);
  });
});
