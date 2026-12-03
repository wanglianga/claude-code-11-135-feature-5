/**
 * 汇编器：把源码文本解析为只读 LoadedProgram。
 *
 * 所有问题都在“装载前”定位到具体源码行并收集返回（不抛异常、不产出程序）：
 * 未知指令、操作数个数/类型错误、寄存器非法、立即数越界、地址非法、
 * 标签重复、标签未定义、标签跳到指令数组外。
 */
import {
  MEM_SIZE,
  OpCode,
  RegIndex,
  SourceError,
  SourceInstruction,
  AssembleResult,
  LoadedProgram,
  WORD_MAX,
} from './types';
import { fnv1aHex } from './util';

const OPCODES: ReadonlySet<string> = new Set<OpCode>([
  'MOV',
  'ADD',
  'LOAD',
  'STORE',
  'JNZ',
  'HALT',
]);

const LABEL_RE = /^([A-Za-z_][A-Za-z0-9_]*)\s*:\s*(.*)$/;
const REG_RE = /^R([0-3])$/i;
const IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** 解析数字词元：支持十进制、0x 十六进制、0b 二进制；无法解析返回 null。 */
export function parseNumberToken(token: string): number | null {
  const t = token.trim();
  if (/^[0-9]+$/.test(t)) return Number(t);
  if (/^0x[0-9a-f]+$/i.test(t)) return Number.parseInt(t, 16);
  if (/^0b[01]+$/i.test(t)) return Number.parseInt(t.slice(2), 2);
  return null;
}

/** 解析 R0..R3；非法（含 R4、R9、R00、数字）返回 null。 */
export function parseRegToken(token: string): RegIndex | null {
  const m = REG_RE.exec(token.trim());
  if (!m) return null;
  return Number(m[1]) as RegIndex;
}

function stripComment(line: string): string {
  // 语法中没有字符串，; 、# 与 // 都可作为注释起始
  const idx = line.search(/;|#|\/\//);
  return idx >= 0 ? line.slice(0, idx) : line;
}

/** 把指令体切成操作数词元：既支持 "R0, 1"，也宽容 "R0 1"。 */
function tokenizeArgs(argText: string): string[] {
  const args: string[] = [];
  for (const commaPart of argText.split(',')) {
    for (const piece of commaPart.trim().split(/\s+/)) {
      if (piece.length > 0) args.push(piece);
    }
  }
  return args;
}

export function assemble(source: string, name = '未命名程序'): AssembleResult {
  const lines = source.split(/\r?\n/);
  const errors: SourceError[] = [];
  const instructions: SourceInstruction[] = [];
  // 标签名一律大写规范化；值为 { 声明行, 指向下一条指令下标 }
  const labels = new Map<string, { line: number; pc: number; raw: string }>();

  const addError = (
    line: number,
    message: string,
    code: SourceError['code'],
    column?: number,
  ): void => {
    errors.push({ line, message, code, column });
  };

  // ---- 第一遍：逐行切分标签与指令，做词法/操作数校验 ----
  for (let i = 0; i < lines.length; i++) {
    const lineNo = i + 1;
    const code = stripComment(lines[i]).trim();
    if (code.length === 0) continue;

    let body = code;

    const labelMatch = LABEL_RE.exec(code);
    if (labelMatch) {
      const rawName = labelMatch[1];
      const nameKey = rawName.toUpperCase();
      body = labelMatch[2].trim();

      if (labels.has(nameKey)) {
        const first = labels.get(nameKey)!;
        addError(
          lineNo,
          `标签 "${rawName}" 重复定义：首次声明在第 ${first.line} 行；标签名必须唯一。`,
          'DUPLICATE_LABEL',
          code.indexOf(rawName) + 1,
        );
      } else {
        // 标签声明指向下一条指令的下标（此刻 instructions.length 即该下标）
        labels.set(nameKey, { line: lineNo, pc: instructions.length, raw: rawName });
      }
    }

    if (body.length === 0) continue; // 纯标签行

    const headMatch = /^([A-Za-z_][A-Za-z0-9_]*)\s*(.*)$/.exec(body);
    if (!headMatch) {
      addError(lineNo, `无法解析的指令行："${body}"。`, 'SYNTAX');
      continue;
    }

    const opRaw = headMatch[1];
    const op = opRaw.toUpperCase() as OpCode;
    const args = tokenizeArgs(headMatch[2] ?? '');
    const opColumn = body.indexOf(opRaw) + 1;

    if (!OPCODES.has(op)) {
      addError(
        lineNo,
        `未知指令 "${opRaw}"；本虚拟机只支持 MOV、ADD、LOAD、STORE、JNZ、HALT。`,
        'UNKNOWN_OPCODE',
        opColumn,
      );
      continue;
    }

    const pushInstruction = (ins: Omit<SourceInstruction, 'index'>): void => {
      instructions.push({ ...ins, index: instructions.length });
    };

    switch (op) {
      case 'MOV': {
        if (args.length !== 2) {
          addError(lineNo, `MOV 需要 2 个操作数：MOV R, 立即数（得到 ${args.length} 个）。`, 'BAD_OPERAND_COUNT');
          break;
        }
        const rd = parseRegToken(args[0]);
        if (rd === null) {
          addError(lineNo, `MOV 的目标必须是寄存器 R0–R3，"${args[0]}" 不是合法寄存器。`, 'BAD_REGISTER');
        }
        const imm = parseNumberToken(args[1]);
        if (imm === null) {
          addError(
            lineNo,
            `MOV 立即数 "${args[1]}" 无法识别；必须是 0–65535 的整数（可写十进制、0x 十六进制、0b 二进制）。`,
            'BAD_IMMEDIATE',
          );
        } else if (imm < 0 || imm > WORD_MAX || !Number.isInteger(imm)) {
          addError(lineNo, `MOV 立即数 ${imm} 越界：允许范围 0–65535（16 位无符号）。`, 'BAD_IMMEDIATE');
        }
        if (rd !== null && imm !== null && imm >= 0 && imm <= WORD_MAX && Number.isInteger(imm)) {
          pushInstruction({
            line: lineNo,
            raw: body,
            op,
            operands: { regs: [rd], imm },
            text: `MOV R${rd}, ${imm}`,
          });
        }
        break;
      }

      case 'ADD': {
        if (args.length !== 2) {
          addError(lineNo, `ADD 需要 2 个操作数：ADD R, 寄存器（得到 ${args.length} 个）。`, 'BAD_OPERAND_COUNT');
          break;
        }
        const rd = parseRegToken(args[0]);
        const rs = parseRegToken(args[1]);
        if (rd === null) {
          addError(lineNo, `ADD 的目标必须是寄存器 R0–R3，"${args[0]}" 不是合法寄存器。`, 'BAD_REGISTER');
        }
        if (rs === null) {
          const asNum = parseNumberToken(args[1]);
          if (asNum !== null) {
            addError(
              lineNo,
              `ADD 的第二个操作数必须是寄存器（如 R1），不能是立即数 ${args[1]}；加法按模 65536 回绕。`,
              'BAD_OPERAND_TYPE',
            );
          } else {
            addError(lineNo, `ADD 的源操作数必须是寄存器 R0–R3，"${args[1]}" 不是合法寄存器。`, 'BAD_REGISTER');
          }
        }
        if (rd !== null && rs !== null) {
          pushInstruction({
            line: lineNo,
            raw: body,
            op,
            operands: { regs: [rd, rs] },
            text: `ADD R${rd}, R${rs}`,
          });
        }
        break;
      }

      case 'LOAD': {
        if (args.length !== 2) {
          addError(lineNo, `LOAD 需要 2 个操作数：LOAD R, 地址（得到 ${args.length} 个）。`, 'BAD_OPERAND_COUNT');
          break;
        }
        const rd = parseRegToken(args[0]);
        if (rd === null) {
          addError(lineNo, `LOAD 的目标必须是寄存器 R0–R3，"${args[0]}" 不是合法寄存器。`, 'BAD_REGISTER');
        }
        const addr = parseAddress(args[1], lineNo, addError);
        if (rd !== null && addr !== null) {
          pushInstruction({
            line: lineNo,
            raw: body,
            op,
            operands: { regs: [rd], addr },
            text: `LOAD R${rd}, ${addr}`,
          });
        }
        break;
      }

      case 'STORE': {
        if (args.length !== 2) {
          addError(lineNo, `STORE 需要 2 个操作数：STORE 地址, R（得到 ${args.length} 个）。`, 'BAD_OPERAND_COUNT');
          break;
        }
        const addr = parseAddress(args[0], lineNo, addError);
        const rs = parseRegToken(args[1]);
        if (rs === null) {
          addError(lineNo, `STORE 的数据来源必须是寄存器 R0–R3，"${args[1]}" 不是合法寄存器。`, 'BAD_REGISTER');
        }
        if (addr !== null && rs !== null) {
          pushInstruction({
            line: lineNo,
            raw: body,
            op,
            operands: { regs: [rs], addr },
            text: `STORE ${addr}, R${rs}`,
          });
        }
        break;
      }

      case 'JNZ': {
        if (args.length !== 2) {
          addError(lineNo, `JNZ 需要 2 个操作数：JNZ R, 标签（得到 ${args.length} 个）。`, 'BAD_OPERAND_COUNT');
          break;
        }
        const rs = parseRegToken(args[0]);
        if (rs === null) {
          addError(lineNo, `JNZ 的判断寄存器必须是 R0–R3，"${args[0]}" 不是合法寄存器。`, 'BAD_REGISTER');
        }
        const labelTok = args[1];
        if (!IDENT_RE.test(labelTok)) {
          const asNum = parseNumberToken(labelTok);
          addError(
            lineNo,
            `JNZ 的第二个操作数必须是标签名（如 loop），"${labelTok}"${asNum !== null ? ' 是数字而非标签' : ' 不是合法标识符'}。`,
            'BAD_OPERAND_TYPE',
          );
        } else if (rs !== null) {
          pushInstruction({
            line: lineNo,
            raw: body,
            op,
            operands: { regs: [rs], label: labelTok.toUpperCase() },
            text: `JNZ R${rs}, ${labelTok}`,
          });
        }
        break;
      }

      case 'HALT': {
        if (args.length !== 0) {
          addError(lineNo, `HALT 不接受操作数（得到 ${args.length} 个）。`, 'BAD_OPERAND_COUNT');
          break;
        }
        pushInstruction({ line: lineNo, raw: body, op, operands: { regs: [] }, text: 'HALT' });
        break;
      }
    }
  }

  // ---- 第二遍：标签解析（未定义 / 跳到数组外） ----
  for (const ins of instructions) {
    if (ins.op !== 'JNZ' || !ins.operands.label) continue;
    const labelName = ins.operands.label;
    const def = labels.get(labelName);
    if (!def) {
      addError(
        ins.line,
        `JNZ 引用了未定义标签 "${labelName}"：请在某条指令前用 "${labelName.toLowerCase()}:" 声明。`,
        'UNDEFINED_LABEL',
      );
      continue;
    }
    if (def.pc >= instructions.length) {
      addError(
        ins.line,
        `跳转目标标签 "${def.raw}"（声明于第 ${def.line} 行）指向指令数组外下标 ${def.pc}，数组长度为 ${instructions.length}；标签必须指向一条真实指令。`,
        'LABEL_OUT_OF_RANGE',
      );
    }
  }

  if (errors.length > 0) {
    // 按行号、列号稳定排序，方便 UI 逐条定位
    errors.sort((a, b) => a.line - b.line || (a.column ?? 0) - (b.column ?? 0));
    return { ok: false, errors };
  }

  const sourceHash = fnv1aHex(source);
  const program: LoadedProgram = {
    id: `prog-${sourceHash}`,
    sourceHash,
    source,
    name,
    instructions,
    labels: Object.fromEntries(
      [...labels.entries()].map(([name, def]) => [name, { name, line: def.line, pc: def.pc }]),
    ),
    lineCount: lines.length,
  };
  return { ok: true, program };
}

/** 校验字面地址词元：必须是 0..255 的整数；返回 null 表示已记录错误。 */
function parseAddress(
  token: string,
  lineNo: number,
  addError: (line: number, message: string, code: SourceError['code'], column?: number) => void,
): number | null {
  const t = token.trim();
  if (/^R[0-3]$/i.test(t)) {
    addError(lineNo, `地址必须是 0–255 的字面量，不能使用寄存器 "${t}"。`, 'BAD_OPERAND_TYPE');
    return null;
  }
  const value = parseNumberToken(t);
  if (value === null || !Number.isInteger(value)) {
    addError(lineNo, `地址 "${t}" 无法识别；必须是 0–255 的整数（支持十进制/0x 十六进制）。`, 'BAD_ADDRESS');
    return null;
  }
  if (value < 0 || value > MEM_SIZE - 1) {
    addError(lineNo, `地址 ${value} 非法：数据内存只有 0–255 共 ${MEM_SIZE} 个 16 位字。`, 'BAD_ADDRESS');
    return null;
  }
  return value;
}
