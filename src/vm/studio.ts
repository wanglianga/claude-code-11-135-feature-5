/**
 * Studio：与 React 无关的调试台控制器（可在 Node 测试中直接驱动）。
 *
 * 关键并发/语义保证：
 *  1. 编辑稿与已装载程序分离：loadSource 成功才替换 program/machine；
 *     装载失败只更新错误列表，当前执行不受影响。
 *  2. 代次令牌 generation + runToken：每次装载/重置都令旧异步运行循环失效，
 *     旧循环在每个指令边界检查令牌后退出，绝不可能推进新装载的程序
 *     （“旧运行回调不得推进新装载程序”）。
 *  3. 断点在“执行目标指令之前”暂停；从断点暂停点“继续”时，设置一次性
 *     bypassPc 绕过本次刚停的断点，该指令执行后立即清除，下一轮再次到达
 *     同一 PC（循环回边）时正常命中——不会永远停原处，也不会漏掉循环再到达。
 *  4. 连续运行带指令数预算；耗尽只进入 budget 暂停，不等于 HALT 或死循环证明。
 *  5. 两条执行路径共用 engine.applyDecoded 原子核心，逐条指令提交状态。
 */
import { compileBlocks, CompiledProgram } from './blocks';
import { runBenchmark, BenchResult } from './benchmark';
import { assemble } from './assembler';
import {
  createAssignmentMachine,
  runTestBench,
  TestBenchConfig,
  TestBenchOutcome,
  TestBenchRun,
  TestWitness,
} from './testbench';
import {
  createInitialMachine,
  stepCompiled,
  stepDecode,
} from './engine';
import { DEFAULT_PRESET } from './presets';
import {
  createSessionRecord,
  deleteSession,
  getAllSessions,
  getSession,
  putSession,
  sanitizeMachine,
  SavedSessionMeta,
  SavedSessionRecord,
} from './storage';
import {
  DebugState,
  EngineMode,
  LoadedProgram,
  MachineState,
  SourceError,
  TraceEvent,
} from './types';
import { clampInt, sleep, yieldToUi } from './util';

const EVENT_CAP = 400;
export const DEFAULT_BUDGET = 20000;
export const DEFAULT_SPEED_MS = 20;

export interface Notice {
  kind: 'info' | 'success' | 'error';
  text: string;
  nonce: number;
}

export interface StudioSnapshot {
  version: number;
  program: LoadedProgram | null;
  programName: string;
  loadErrors: SourceError[];
  machine: MachineState;
  debug: DebugState;
  breakpointLines: number[];
  mode: EngineMode;
  speedMs: number;
  budget: number;
  events: TraceEvent[];
  selectedAddr: number | null;
  bench: BenchResult | null;
  benchRunning: boolean;
  /** 有界输入测试台最近一次成功结果（键含程序身份与配置指纹；配置变更后由面板判旧） */
  tbRun: TestBenchRun | null;
  tbError: string[] | null;
  tbRunning: boolean;
  saves: SavedSessionMeta[];
  savesLoaded: boolean;
  notice: Notice | null;
}

function initialSnapshot(): StudioSnapshot {
  return {
    version: 0,
    program: null,
    programName: DEFAULT_PRESET.name,
    loadErrors: [],
    machine: createInitialMachine(),
    debug: { status: 'ready', reason: null },
    breakpointLines: [],
    mode: 'decode',
    speedMs: DEFAULT_SPEED_MS,
    budget: DEFAULT_BUDGET,
    events: [],
    selectedAddr: null,
    bench: null,
    benchRunning: false,
    tbRun: null,
    tbError: null,
    tbRunning: false,
    saves: [],
    savesLoaded: false,
    notice: null,
  };
}

export type Unsubscribe = () => void;

export class Studio {
  snap: StudioSnapshot = initialSnapshot();

  private listeners = new Set<() => void>();
  private bpLines = new Set<number>();
  private compiled: CompiledProgram | null = null;

  /** 装载代次：每次成功/失败的装载尝试与重置都会 +1，旧循环据此退出。 */
  private generation = 0;
  /** 运行令牌：每次启动运行 +1；装载/重置也 +1 以取消在途循环。 */
  private runToken = 0;
  private cancelRequested = false;
  /** 从断点继续时一次性绕过的 PC。 */
  private bypassPc: number | null = null;
  private noticeNonce = 0;

  constructor() {
    // 启动即装载题目回绕用例，打开页面即可单步/运行
    this.loadSource(DEFAULT_PRESET.source, DEFAULT_PRESET.name);
  }

  subscribe(listener: () => void): Unsubscribe {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(): void {
    this.snap = { ...this.snap, version: this.snap.version + 1 };
    this.listeners.forEach((l) => l());
  }

  private notify(kind: Notice['kind'], text: string): void {
    this.noticeNonce += 1;
    this.snap = { ...this.snap, notice: { kind, text, nonce: this.noticeNonce } };
    this.emit();
  }

  clearNotice(): void {
    if (this.snap.notice) {
      this.snap = { ...this.snap, notice: null };
      this.emit();
    }
  }

  // ---- 装载 / 重置 -------------------------------------------------------

  /**
   * 装载编辑稿。成功才替换只读程序并把机器态重置为装载初态（全零、PC=0），
   * 同时递增代次/令牌终止任何在途运行；失败仅记录行号错误，
   * 当前已装载程序、机器态乃至正在运行的循环都原样保留
   * （“编辑未装载不改变当前执行”）。
   */
  loadSource(source: string, name?: string): { ok: boolean; errors?: SourceError[]; program?: LoadedProgram } {
    // 先做装载前校验：失败时不触碰任何执行态与运行令牌
    const result = assemble(source, name ?? this.snap.programName);
    if (!result.ok) {
      this.snap = { ...this.snap, loadErrors: result.errors };
      this.emit();
      return { ok: false, errors: result.errors };
    }

    // 装载成功：让任何在途运行/旧回调立即失效，旧块随旧程序被丢弃
    this.generation += 1;
    this.runToken += 1;
    this.cancelRequested = true;
    this.bypassPc = null;

    const program = result.program;
    this.compiled = compileBlocks(program);
    this.snap = {
      ...this.snap,
      program,
      programName: program.name,
      loadErrors: [],
      machine: createInitialMachine(),
      debug: { status: 'ready', reason: null },
      events: [],
      breakpointLines: [...this.bpLines].sort((a, b) => a - b),
      bench: null,
      benchRunning: false,
      tbRunning: false,
    };
    this.emit();
    return { ok: true, program };
  }

  /** 重置回“装载初态”：保留程序、断点与设置，机器态全零、PC=0。 */
  reset(): void {
    if (!this.snap.program) return;
    this.generation += 1;
    this.runToken += 1;
    this.cancelRequested = true;
    this.bypassPc = null;
    this.snap = {
      ...this.snap,
      machine: createInitialMachine(),
      debug: { status: 'ready', reason: null },
      events: [],
      tbRunning: false,
    };
    this.emit();
  }

  // ---- 断点 / 设置 -------------------------------------------------------

  toggleBreakpoint(line: number): void {
    if (this.bpLines.has(line)) this.bpLines.delete(line);
    else this.bpLines.add(line);
    this.snap = { ...this.snap, breakpointLines: [...this.bpLines].sort((a, b) => a - b) };
    this.emit();
  }

  setMode(mode: EngineMode): void {
    if (this.snap.mode === mode) return;
    this.snap = { ...this.snap, mode };
    this.emit();
  }

  setSpeedMs(ms: number): void {
    this.snap = { ...this.snap, speedMs: clampInt(ms, 0, 200) };
    this.emit();
  }

  setBudget(n: number): void {
    this.snap = { ...this.snap, budget: clampInt(n, 1, 1_000_000) };
    this.emit();
  }

  selectAddr(addr: number | null): void {
    this.snap = { ...this.snap, selectedAddr: addr };
    this.emit();
  }

  // ---- 单步（永远走逐条参考解码，解释最完整） ------------------------------

  stepOnce(): void {
    const program = this.snap.program;
    if (!program) return;
    if (this.snap.debug.status === 'running') return;
    if (this.snap.debug.status === 'halted' || this.snap.debug.status === 'error') return;

    // 手动单步不消费断点绕过令牌；下一次 Continue 重新按断点检测
    this.bypassPc = null;
    const result = stepDecode(program, this.snap.machine);
    const events = appendEvent(this.snap.events, result.event);

    if (result.kind === 'fetch') {
      this.snap = {
        ...this.snap,
        machine: result.machine,
        events,
        debug: { status: 'error', reason: { kind: 'fetch', pc: result.machine.pc, length: program.instructions.length } },
      };
    } else if (result.machine.halted) {
      this.snap = {
        ...this.snap,
        machine: result.machine,
        events,
        debug: { status: 'halted', reason: { kind: 'halt', line: result.event.line, pc: result.event.pc } },
      };
    } else {
      this.snap = {
        ...this.snap,
        machine: result.machine,
        events,
        debug: { status: 'paused', reason: { kind: 'step', line: result.event.line, pc: result.event.pc } },
      };
    }
    this.emit();
  }

  // ---- 连续运行（Run / Continue 同一个入口） ------------------------------

  /** 请求暂停：循环在下一条指令边界停下，当前指令已原子提交。 */
  requestPause(): void {
    if (this.snap.debug.status === 'running') {
      this.cancelRequested = true;
    }
  }

  async run(): Promise<void> {
    const program = this.snap.program;
    if (!program) return;
    if (this.snap.debug.status === 'running') return;
    if (this.snap.debug.status === 'halted' || this.snap.debug.status === 'error') return;

    // 若当前停在断点上，Continue 必须绕过“本次刚停的那个 PC”一次
    if (this.snap.debug.reason?.kind === 'breakpoint') {
      this.bypassPc = this.snap.machine.pc;
    } else {
      this.bypassPc = null;
    }

    const gen = this.generation;
    const myToken = ++this.runToken;
    this.cancelRequested = false;
    const budget = clampInt(this.snap.budget, 1, 1_000_000);

    this.snap = { ...this.snap, debug: { status: 'running', reason: null } };
    this.emit();

    let remaining = budget;

    for (;;) {
      // 令牌/代次检查：装载新程序、重置或新一轮运行都会使本循环退出
      if (gen !== this.generation || myToken !== this.runToken) return;

      if (this.cancelRequested) {
        this.snap = { ...this.snap, debug: { status: 'paused', reason: { kind: 'user' } } };
        this.emit();
        return;
      }

      const machine = this.snap.machine;
      const pc = machine.pc;
      const length = program.instructions.length;

      // 取指越界：进入取指错误暂停，不改变机器态（stepDecode 的 fetch 分支不提交状态）
      if (pc < 0 || pc >= length) {
        const result = stepDecode(program, machine);
        this.snap = {
          ...this.snap,
          machine: result.machine,
          events: appendEvent(this.snap.events, result.event),
          debug: { status: 'error', reason: { kind: 'fetch', pc, length } },
        };
        this.emit();
        return;
      }

      // 断点门：在目标指令执行前暂停
      const line = program.instructions[pc].line;
      if (this.bpLines.has(line) && this.bypassPc !== pc) {
        this.bypassPc = null;
        this.snap = {
          ...this.snap,
          debug: { status: 'paused', reason: { kind: 'breakpoint', line, pc } },
        };
        this.emit();
        return;
      }
      // 一次性绕过已消费
      this.bypassPc = null;

      // 执行一条指令：按当前引擎选择解码路径或块编译路径，核心原子转移相同
      const result =
        this.snap.mode === 'blocks' && this.compiled
          ? stepCompiled(this.compiled, this.snap.machine)
          : stepDecode(program, this.snap.machine);

      if (result.kind === 'fetch') {
        this.snap = {
          ...this.snap,
          machine: result.machine,
          events: appendEvent(this.snap.events, result.event),
          debug: { status: 'error', reason: { kind: 'fetch', pc: result.machine.pc, length } },
        };
        this.emit();
        return;
      }

      remaining -= 1;
      this.snap = {
        ...this.snap,
        machine: result.machine,
        events: appendEvent(this.snap.events, result.event),
      };
      this.emit();

      if (result.machine.halted) {
        this.snap = {
          ...this.snap,
          debug: { status: 'halted', reason: { kind: 'halt', line: result.event.line, pc: result.event.pc } },
        };
        this.emit();
        return;
      }

      if (remaining <= 0) {
        // 预算耗尽只是暂停：不代表 HALT，也不证明死循环
        this.snap = {
          ...this.snap,
          debug: { status: 'paused', reason: { kind: 'budget', budget, pc: result.machine.pc } },
        };
        this.emit();
        return;
      }

      // 速度控制；极速模式下每 64 条让出一次事件循环，保证取消/UI 可响应
      const delay = this.snap.speedMs;
      if (delay > 0) {
        await sleep(delay);
      } else if ((result.machine.steps & 63) === 0) {
        await yieldToUi();
      }
    }
  }

  // ---- 性能基准 ----------------------------------------------------------

  async runBenchmark(): Promise<BenchResult | null> {
    const program = this.snap.program;
    if (!program || this.snap.benchRunning) return null;
    const gen = this.generation;
    this.snap = { ...this.snap, benchRunning: true };
    this.emit();
    await yieldToUi(); // 让“基准运行中”状态先绘制
    try {
      const result = runBenchmark(program, 24);
      if (gen !== this.generation) return result; // 期间已装载/重置，结果不覆盖新工作台
      this.snap = { ...this.snap, bench: result, benchRunning: false };
      this.emit();
      return result;
    } catch (e) {
      if (gen === this.generation) {
        this.snap = { ...this.snap, benchRunning: false };
        this.notify('error', `基准运行失败：${(e as Error).message}`);
      }
      return null;
    }
  }

  // ---- 有界输入测试台（独立机器实例，不碰手工调试局） ----------------------

  /**
   * 运行有界输入测试台。核心计算是纯同步的（枚举 + 符号双路），
   * 先让出一帧绘制“运行中”状态；完成后只在代次未变（期间没有装载/重置）时回填。
   * 测试台内部为每组输入创建全新机器，绝不读写 this.snap.machine。
   */
  async runTestBench(config: TestBenchConfig): Promise<TestBenchOutcome | null> {
    const program = this.snap.program;
    if (!program || this.snap.tbRunning) return null;
    const gen = this.generation;
    this.snap = { ...this.snap, tbRunning: true, tbError: null };
    this.emit();
    await yieldToUi(); // 让“测试台运行中”先绘制

    let outcome: TestBenchOutcome;
    try {
      outcome = runTestBench(program, config);
    } catch (e) {
      outcome = { ok: false, errors: [`测试台运行异常：${(e as Error).message}`] };
    }

    if (gen !== this.generation) return outcome; // 期间已装载/重置，结果不覆盖新工作台
    this.snap = {
      ...this.snap,
      tbRunning: false,
      tbRun: outcome.ok ? outcome : null,
      tbError: outcome.ok ? null : outcome.errors,
    };
    this.emit();
    if (!outcome.ok) {
      this.notify('error', `测试台配置无效：${outcome.errors[0] ?? '未知错误'}`);
    }
    return outcome;
  }

  /**
   * 把某个见证的具体输入采用为“新调试初态”：
   * 明确先用见证携带的源码【重新装载】程序（loadSource 会重建只读程序、
   * 把机器重置为全零初态并令旧运行循环失效），再在这个全新机器上应用见证初态。
   * 绝不会把输入硬写进当前暂停的手工机器。随后教师可单步/运行逐步复现见证。
   */
  loadWitnessIntoDebug(witness: TestWitness): void {
    const loaded = this.loadSource(witness.programSource, witness.programName);
    if (!loaded.ok || !loaded.program) {
      this.notify('error', '见证所属程序重新装载失败，无法应用为调试初态。');
      return;
    }
    const machine = createAssignmentMachine(witness.assignment);
    this.snap = {
      ...this.snap,
      machine,
      debug: { status: 'ready', reason: null },
      events: [],
      notice: null,
    };
    this.emit();
    this.notify(
      'success',
      `已按见证重新装载「${witness.programName}」并应用初态（${witness.assignment.label}）：PC=0、0 步，可单步复现该见证。`,
    );
  }

  // ---- IndexedDB 存档 / 恢复 ---------------------------------------------

  async refreshSaves(): Promise<void> {
    try {
      const all = await getAllSessions();
      this.snap = { ...this.snap, saves: all.map(toMeta), savesLoaded: true };
      this.emit();
    } catch (e) {
      this.snap = { ...this.snap, savesLoaded: true };
      this.notify('error', `读取 IndexedDB 存档失败：${(e as Error).message}`);
    }
  }

  async saveCurrent(name: string): Promise<SavedSessionRecord | null> {
    const program = this.snap.program;
    if (!program) {
      this.notify('error', '当前没有已装载程序，无法保存。');
      return null;
    }
    const record = createSessionRecord({
      name: name.trim() || this.snap.programName,
      programId: program.id,
      sourceHash: program.sourceHash,
      source: program.source,
      programName: this.snap.programName,
      breakpoints: [...this.bpLines].sort((a, b) => a - b),
      mode: this.snap.mode,
      speedMs: this.snap.speedMs,
      budget: this.snap.budget,
      steps: this.snap.machine.steps,
      machine: this.snap.machine,
      debug: this.snap.debug,
    });
    try {
      await putSession(record);
      await this.refreshSaves();
      this.notify('success', `已保存存档“${record.name}”（程序身份 ${program.id}，已执行 ${record.machine.steps} 条）。`);
      return record;
    } catch (e) {
      this.notify('error', `保存失败：${(e as Error).message}`);
      return null;
    }
  }

  /**
   * 恢复存档：先取回记录，再用存档源码重新汇编（程序身份校验），
   * 然后回填完整机器态与调试态；装载代次 +1 会终止任何旧运行回调。
   */
  async restoreSession(id: string): Promise<SavedSessionRecord | null> {
    let record: SavedSessionRecord | undefined;
    try {
      record = await getSession(id);
    } catch (e) {
      this.notify('error', `读取存档失败：${(e as Error).message}`);
      return null;
    }
    if (!record) {
      this.notify('error', '存档不存在或已被删除。');
      return null;
    }

    const assembled = assemble(record.source, record.programName);
    if (!assembled.ok) {
      this.notify('error', `存档中的程序无法重新装载：第 ${assembled.errors[0]?.line ?? '?'} 行 ${assembled.errors[0]?.message ?? ''}`);
      return null;
    }
    if (assembled.program.id !== record.programId || assembled.program.sourceHash !== record.sourceHash) {
      this.notify('error', '程序身份校验失败：存档源码指纹与记录不一致，已拒绝恢复。');
      return null;
    }

    // loadSource 会使旧循环失效并重置到初态，随后我们用存档机器态覆盖
    this.loadSource(record.source, record.programName);
    const restoredMachine = sanitizeMachine(record.machine, assembled.program.instructions.length);
    const machine: MachineState = restoredMachine ?? createInitialMachine();
    // 存档时若恰好在运行态（快照瞬间），恢复后转为“已恢复暂停”，由用户决定继续
    const debug: DebugState =
      record.debug && record.debug.status === 'running'
        ? { status: 'paused', reason: { kind: 'restored' } }
        : record.debug && record.debug.status
          ? record.debug
          : { status: 'ready', reason: null };

    this.bpLines = new Set((record.breakpoints ?? []).filter((l) => Number.isInteger(l) && l > 0));
    this.snap = {
      ...this.snap,
      machine,
      debug,
      breakpointLines: [...this.bpLines].sort((a, b) => a - b),
      mode: record.mode === 'blocks' ? 'blocks' : 'decode',
      speedMs: clampInt(record.speedMs ?? DEFAULT_SPEED_MS, 0, 200),
      budget: clampInt(record.budget ?? DEFAULT_BUDGET, 1, 1_000_000),
      events: [],
      notice: null,
    };
    this.emit();
    this.notify('success', `已恢复存档“${record.name}”：PC=${machine.pc}，已执行 ${machine.steps} 条，可继续单步或运行。`);
    return record;
  }

  async removeSession(id: string): Promise<void> {
    try {
      await deleteSession(id);
      await this.refreshSaves();
      this.notify('info', '存档已删除。');
    } catch (e) {
      this.notify('error', `删除存档失败：${(e as Error).message}`);
    }
  }
}

function appendEvent(events: TraceEvent[], event: TraceEvent): TraceEvent[] {
  if (events.length < EVENT_CAP) return [...events, event];
  return [...events.slice(-(EVENT_CAP - 1)), event];
}

function toMeta(r: SavedSessionRecord): SavedSessionMeta {
  return {
    id: r.id,
    name: r.name,
    savedAt: r.savedAt,
    programId: r.programId,
    sourceHash: r.sourceHash,
    programName: r.programName,
    breakpoints: r.breakpoints,
    mode: r.mode,
    speedMs: r.speedMs,
    budget: r.budget,
    steps: r.steps,
    debug: r.debug,
  };
}
