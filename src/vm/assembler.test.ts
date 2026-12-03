import { describe, expect, it } from 'vitest';
import { assemble, parseNumberToken, parseRegToken } from './assembler';
import { ERROR_DEMO_PRESET, WRAP_CHECK_SOURCE } from './presets';

describe('assembler - 题目回绕用例', () => {
  it('五行程序全部合法且下标/行号正确', () => {
    const r = assemble(WRAP_CHECK_SOURCE, 'wrap');
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const ins = r.program.instructions;
    expect(ins.map((i) => i.op)).toEqual(['MOV', 'MOV', 'ADD', 'STORE', 'HALT']);
    expect(ins.map((i) => i.index)).toEqual([0, 1, 2, 3, 4]);
    expect(ins.map((i) => i.line)).toEqual([1, 2, 3, 4, 5]);
    expect(ins[0].operands).toMatchObject({ regs: [0], imm: 65535 });
    expect(ins[2].operands).toMatchObject({ regs: [0, 1] });
    expect(ins[3].operands).toMatchObject({ addr: 7, regs: [0] });
  });

  it('兼容小写助记符/寄存器与 0x 立即数', () => {
    const r = assemble('mov r0, 0xffff\nadd r0, r1\nhalt\n');
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.program.instructions[0].text).toBe('MOV R0, 65535');
  });

  it('支持行内标签与纯标签行，标签指向后续指令下标', () => {
    const src = 'start: MOV R0, 1\nloop:\nADD R0, R1\nJNZ R0, loop\nHALT\n';
    const r = assemble(src);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.program.labels.START.pc).toBe(0);
    expect(r.program.labels.LOOP.pc).toBe(1); // 纯标签行后第一条 ADD 的下标（MOV 占下标 0）
  });
});

describe('assembler - 装载前错误定位', () => {
  it('立即数越界（65536 / 70000 / 负数形态）定位到行', () => {
    const r = assemble('MOV R0, 65536\n');
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.errors[0]).toMatchObject({ line: 1, code: 'BAD_IMMEDIATE' });

    const r2 = assemble('MOV R0, 70000\n');
    expect(r2.ok).toBe(false);
    if (!r2.ok) expect(r2.errors[0].line).toBe(1);
  });

  it('非法寄存器 R9 / R4 被拒绝', () => {
    const r = assemble('MOV R9, 1\n');
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errors[0].code).toBe('BAD_REGISTER');
  });

  it('非法地址 256 与 -1 被拒绝', () => {
    const r = assemble('STORE 256, R0\n');
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errors[0]).toMatchObject({ line: 1, code: 'BAD_ADDRESS' });

    const r2 = assemble('LOAD R0, -1\n');
    expect(r2.ok).toBe(false);
    if (!r2.ok) expect(r2.errors[0].code).toBe('BAD_ADDRESS');
  });

  it('参数类型错误：ADD 第二操作数是立即数、LOAD 地址是寄存器、JNZ 目标是数字', () => {
    const a = assemble('ADD R0, 1\n');
    expect(a.ok).toBe(false);
    if (!a.ok) expect(a.errors[0].code).toBe('BAD_OPERAND_TYPE');

    const b = assemble('LOAD R0, R1\n');
    expect(b.ok).toBe(false);
    if (!b.ok) expect(b.errors[0].code).toBe('BAD_OPERAND_TYPE');

    const c = assemble('JNZ R0, 123\n');
    expect(c.ok).toBe(false);
    if (!c.ok) expect(c.errors[0].code).toBe('BAD_OPERAND_TYPE');
  });

  it('未定义标签定位到 JNZ 行', () => {
    const r = assemble('JNZ R0, nowhere\nHALT\n');
    expect(r.ok).toBe(false);
    if (r.ok) return;
    const e = r.errors.find((x) => x.code === 'UNDEFINED_LABEL');
    expect(e).toBeTruthy();
    expect(e!.line).toBe(1);
  });

  it('重复标签定位到第二次声明行', () => {
    const src = 'loop: MOV R0, 1\nJNZ R0, loop\nloop: HALT\n';
    const r = assemble(src);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      const dup = r.errors.find((x) => x.code === 'DUPLICATE_LABEL');
      expect(dup).toBeTruthy();
      expect(dup!.line).toBe(3);
    }
  });

  it('标签指向数组外（末尾标签被 JNZ 引用）拒绝且定位跳转行', () => {
    const src = 'MOV R0, 1\nJNZ R0, end\nend:\n';
    const r = assemble(src);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      const e = r.errors.find((x) => x.code === 'LABEL_OUT_OF_RANGE');
      expect(e).toBeTruthy();
      expect(e!.line).toBe(2);
      expect(e!.message).toContain('数组外');
    }
  });

  it('未知指令与操作数个数错误', () => {
    const r = assemble('FOO R0, 1\n');
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errors[0].code).toBe('UNKNOWN_OPCODE');

    const r2 = assemble('MOV R0\n');
    expect(r2.ok).toBe(false);
    if (!r2.ok) expect(r2.errors[0].code).toBe('BAD_OPERAND_COUNT');

    const r3 = assemble('HALT R0\n');
    expect(r3.ok).toBe(false);
    if (!r3.ok) expect(r3.errors[0].code).toBe('BAD_OPERAND_COUNT');
  });

  it('错误示例预设同时报出多类问题且行号正确', () => {
    const r = assemble(ERROR_DEMO_PRESET.source);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    const codes = r.errors.map((e) => e.code);
    expect(codes).toContain('BAD_IMMEDIATE');
    expect(codes).toContain('BAD_REGISTER');
    expect(codes).toContain('BAD_ADDRESS');
    expect(codes).toContain('UNDEFINED_LABEL');
    expect(codes).toContain('DUPLICATE_LABEL');
    // 第 2 行立即数、第 3 行寄存器、第 4 行地址、第 5 行未定义标签、第 9 行重复标签
    expect(r.errors.find((e) => e.code === 'BAD_IMMEDIATE')!.line).toBe(2);
    expect(r.errors.find((e) => e.code === 'BAD_REGISTER')!.line).toBe(3);
    expect(r.errors.find((e) => e.code === 'BAD_ADDRESS')!.line).toBe(4);
    expect(r.errors.find((e) => e.code === 'UNDEFINED_LABEL')!.line).toBe(5);
    expect(r.errors.find((e) => e.code === 'DUPLICATE_LABEL')!.line).toBe(9);
  });

  it('parseNumberToken / parseRegToken 边界', () => {
    expect(parseNumberToken('65535')).toBe(65535);
    expect(parseNumberToken('0xffff')).toBe(65535);
    expect(parseNumberToken('0b1111')).toBe(15);
    expect(parseNumberToken('1.5')).toBeNull();
    expect(parseRegToken('r3')).toBe(3);
    expect(parseRegToken('R4')).toBeNull();
  });
});
