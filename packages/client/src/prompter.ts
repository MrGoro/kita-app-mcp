/**
 * The terminal prompter shared by the interactive CLIs of both packages.
 *
 * It lives apart from the live check so the MCP CLI can reuse exactly the
 * inspected prompt behaviour: password and one-time-code characters are
 * suppressed through readline's output hook and are never written to the
 * output stream. Without a TTY every prompt fails with `TerminalRequiredError`
 * instead of reading credentials from a pipe.
 */

import { createInterface } from "node:readline";

export interface PrompterIO {
  prompt(label: string): Promise<string>;
  promptHidden(label: string): Promise<string>;
  output(line: string): void;
  close?(): void;
}

export class TerminalRequiredError extends Error {}

export interface TerminalPrompterStreams {
  input?: NodeJS.ReadableStream & { isTTY?: boolean };
  output?: NodeJS.WritableStream & { isTTY?: boolean };
}

/**
 * The actual terminal prompter used by the CLIs. Password and one-time-code
 * characters are suppressed through readline's output hook and are never
 * written to the output stream.
 */
export function createTerminalPrompter(streams: TerminalPrompterStreams = {}): PrompterIO {
  const input = streams.input ?? process.stdin;
  const output = streams.output ?? process.stdout;
  if (!input.isTTY) {
    const requireTerminal = async (): Promise<string> => { throw new TerminalRequiredError(); };
    return {
      prompt: requireTerminal,
      promptHidden: requireTerminal,
      output: (line) => output.write(`${line}\n`),
    };
  }
  const rl = createInterface({
    input,
    output,
    terminal: true,
  });
  let muted = false;
  const writeOutput = (text: string) => {
    if (!muted) output.write(text);
  };
  // Node's internal readline output hook is verified by the CLI pseudo-terminal test.
  (rl as unknown as { _writeToOutput?: (text: string) => void })._writeToOutput = writeOutput;

  return {
    prompt(label: string): Promise<string> {
      return new Promise((resolve) => {
        rl.question(label, (answer) => resolve(answer));
      });
    },
    promptHidden(label: string): Promise<string> {
      output.write(label);
      muted = true;
      return new Promise((resolve) => {
        rl.question("", (answer) => {
          muted = false;
          output.write("\n");
          resolve(answer);
        });
      });
    },
    output(line: string): void {
      output.write(`${line}\n`);
    },
    close(): void {
      rl.close();
    },
  };
}
