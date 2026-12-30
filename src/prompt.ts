import { createInterface, emitKeypressEvents } from "node:readline";
import { Writable } from "node:stream";
import { ZebracatError } from "./errors.js";

/** The person pressed Esc or Ctrl-C. */
export class CancelledError extends ZebracatError {
  constructor() {
    super("Cancelled. Nothing was saved.");
  }
}

/** Whether a person is there to answer. A CI job can have a terminal, but nobody at it. */
export function canAsk(): boolean {
  return Boolean(process.stdin.isTTY && process.stderr.isTTY && !process.env.CI);
}

/** Read one line. A hidden answer is not shown while it is typed or pasted. */
export function ask(question: string, options: { hidden?: boolean } = {}): Promise<string> {
  process.stderr.write(question);
  const silent = new Writable({ write: (_chunk, _encoding, done) => done() });
  return new Promise((resolve, reject) => {
    const lines = createInterface({ input: process.stdin, output: options.hidden ? silent : process.stderr, terminal: true });
    lines.once("line", (line) => {
      resolve(line.trim());
      lines.close();
      if (options.hidden) process.stderr.write("\n");
    });
    lines.once("SIGINT", () => lines.close());
    lines.once("close", () => reject(new CancelledError()));
  });
}

export interface Choice {
  label: string;
  note: string;
}

/** A menu: arrow keys and Enter, or the choice's number. Esc cancels. Resolves to the choice's index. */
export function choose(title: string, choices: Choice[]): Promise<number> {
  const { stdin, stderr } = process;
  let at = 0;
  const draw = () => {
    for (const [i, choice] of choices.entries()) {
      const label = i === at ? `\x1b[1m> ${choice.label}\x1b[0m` : `  ${choice.label}`;
      stderr.write(`\x1b[2K${label}\n\x1b[2K\x1b[2m    ${choice.note}\x1b[0m\n`);
    }
  };
  stderr.write(`${title}\n\n`);
  draw();
  emitKeypressEvents(stdin);
  stdin.setRawMode(true);
  stdin.resume();
  return new Promise((resolve, reject) => {
    const finish = (settle: () => void) => {
      stdin.off("keypress", onKey);
      stdin.setRawMode(false);
      stdin.pause();
      stderr.write("\n");
      settle();
    };
    const onKey = (text: string | undefined, key: { name?: string; ctrl?: boolean }) => {
      const number = Number(text) - 1;
      if (key.name === "escape" || (key.ctrl && key.name === "c")) return finish(() => reject(new CancelledError()));
      if (key.name === "return") return finish(() => resolve(at));
      if (choices[number]) return finish(() => resolve(number));
      if (key.name === "up") at = (at + choices.length - 1) % choices.length;
      else if (key.name === "down") at = (at + 1) % choices.length;
      else return;
      stderr.write(`\x1b[${choices.length * 2}A`);
      draw();
    };
    stdin.on("keypress", onKey);
  });
}
