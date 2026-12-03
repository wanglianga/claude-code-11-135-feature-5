/**
 * 虚构 16 位教学汇编虚拟机的核心类型。
 * 该虚拟机只存在于浏览器/测试进程中，绝不执行本机机器码。
 */

export const REG_COUNT = 4;
export const MEM_SIZE = 256;
export const WORD_MASK = 0xffff;
export const WORD_MAX = 65535;

/** 寄存器下标：R0..R3 */
export type RegIndex = 0 | 1 | 2 | 3;

/** 题目规定的全部指令助记符 */
export type OpCode = 'MOV' | 'ADD' | 'LOAD' | 'STORE' | 'JNZ' | 'HALT';

/** 汇编后、尚未解码为内部操作的一条源码指令 */
export interface SourceInstruction {
  /** 指令数组下标（PC 指向它） */
  index: number;
  /** 1-based 源码行号（错误定位、断点、PC 高亮都用它） */
  line: number;
  /** 该行去掉标签/注释后的指令原文 */
  raw: string;
  op: OpCode;
  /** 已通过类型/范围校验的操作数 */
  operands: {
    regs: RegIndex[];
    /** MOV 立即数（0..65535） */
    imm?: number;
    /** LOAD/STORE 字面地址（0..255） */
    addr?: number;
    /** JNZ 目标标签（已规范化为大写） */
    label?: string;
  };
  /** 规范化展示文本，例如 "MOV R0, 65535" */
  text: string;
}

export interface LabelDef {
  /** 规范化标签名（大写） */
  name: string;
  /** 标签声明所在源码行（1-based） */
  line: number;
  /** 标签指向的下一条指令下标 */
  pc: number;
}

/** 装载成功后的只读程序：独立指令数组 + 标签表 + 程序身份 */
export interface LoadedProgram {
  /** 程序身份 id：内容哈希派生，用于存档身份校验 */
  id: string;
  /** 装载源码的 FNV-1a 哈希 */
  sourceHash: string;
  /** 精确的装载源码（编辑稿与它分离） */
  source: string;
  name: string;
  instructions: SourceInstruction[];
  labels: Record<string, LabelDef>;
  /** 源码总行数（含空行/注释） */
  lineCount: number;
}

export type ErrorCode =
  | 'UNKNOWN_OPCODE'
  | 'BAD_OPERAND_COUNT'
  | 'BAD_REGISTER'
  | 'BAD_IMMEDIATE'
  | 'BAD_ADDRESS'
  | 'BAD_OPERAND_TYPE'
  | 'DUPLICATE_LABEL'
  | 'UNDEFINED_LABEL'
  | 'LABEL_OUT_OF_RANGE'
  | 'SYNTAX';

/** 装载前定位到源码行的错误 */
export interface SourceError {
  /** 1-based 行号 */
  line: number;
  /** 可选列号（1-based，尽量指向出错词元） */
  column?: number;
  message: string;
  code: ErrorCode;
}

export type AssembleResult =
  | { ok: true; program: LoadedProgram }
  | { ok: false; errors: SourceError[] };

/**
 * 完整机器态（纯数据，可结构化克隆 / JSON 序列化到 IndexedDB）。
 * 装载后 regs/mem 全零、pc=0、steps=0、未 halted、无取指错误。
 */
export interface MachineState {
  /** R0..R3，无符号 16 位 */
  regs: number[];
  /** 0..255 地址的 16 位数据内存 */
  mem: number[];
  /** 指向指令下标的 PC；合法执行区间为 [0, instructions.length-1] */
  pc: number;
  /** 已原子执行的指令条数（不含取指失败的那次尝试） */
  steps: number;
  /** 是否已执行 HALT（HALT 后 PC 保持在 HALT 指令） */
  halted: boolean;
  /** 最近一次取指越界信息；非 null 时机器态字段本身未被该次取指改变 */
  fetchError: { pc: number; length: number } | null;
}

export type DebugStatusKind = 'ready' | 'running' | 'paused' | 'halted' | 'error';

export type PauseReasonKind =
  | 'ready'
  | 'step'
  | 'breakpoint'
  | 'budget'
  | 'fetch'
  | 'halt'
  | 'user'
  | 'restored';

export interface PauseReason {
  kind: PauseReasonKind;
  /** 相关源码行 */
  line?: number;
  /** 相关指令下标 */
  pc?: number;
  /** 本次连续运行的指令预算 */
  budget?: number;
  /** 取指越界时指令数组长度 */
  length?: number;
}

export interface DebugState {
  status: DebugStatusKind;
  reason: PauseReason | null;
}

export type EngineMode = 'decode' | 'blocks';

/** 一条指令执行造成的状态差异（用于寄存器/内存差异展示） */
export interface ChangeSet {
  regs: Array<{ index: RegIndex; from: number; to: number }>;
  mem: Array<{ addr: number; from: number; to: number }>;
  pcFrom: number;
  pcTo: number;
}

/** 执行日志 / 逐条解码解释事件 */
export interface TraceEvent {
  /** 执行后的累计指令序号（= machine.steps） */
  seq: number;
  kind: 'instruction' | 'fetch';
  line: number;
  pc: number;
  op: OpCode | null;
  text: string;
  /** 面向初学者的逐条解码解释 */
  explanation: string;
  changes: ChangeSet;
}

/** 解码后的内部执行操作（解码路径每步现造；块编译路径只造一次并复用） */
export type DecodedOp =
  | {
      kind: 'MOV';
      line: number;
      pc: number;
      rd: RegIndex;
      imm: number;
      text: string;
      explain: string;
    }
  | {
      kind: 'ADD';
      line: number;
      pc: number;
      rd: RegIndex;
      rs: RegIndex;
      text: string;
      explain: string;
    }
  | {
      kind: 'LOAD';
      line: number;
      pc: number;
      rd: RegIndex;
      addr: number;
      text: string;
      explain: string;
    }
  | {
      kind: 'STORE';
      line: number;
      pc: number;
      addr: number;
      rs: RegIndex;
      text: string;
      explain: string;
    }
  | {
      kind: 'JNZ';
      line: number;
      pc: number;
      rs: RegIndex;
      label: string;
      targetPc: number;
      text: string;
      explain: string;
    }
  | {
      kind: 'HALT';
      line: number;
      pc: number;
      text: string;
      explain: string;
    };

export interface StepResult {
  /** fetch = 取指越界，未执行任何指令、未改变机器态 */
  kind: 'fetch' | 'instruction';
  machine: MachineState;
  event: TraceEvent;
}
