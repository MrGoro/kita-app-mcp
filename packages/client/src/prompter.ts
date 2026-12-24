/**
 * The terminal prompter shared by the interactive CLIs of both packages.
 *
 * It lives apart from the live check so the MCP CLI can reuse exactly the
 * inspected prompt behaviour: password and one-time-code characters are
 * suppressed through readline's output hook and are never written to the
 * output stream. Without a TTY every prompt fails with `TerminalRequiredError`
 * instead of reading credentials from a pipe. A prompt that loses its terminal
 * before an answer is read (EOF, Ctrl-D) fails with `PromptAbortedError`
 * instead of leaving its promise unsettled.
 */

import { createInterface } from "node:readline";

export interface PrompterIO {
  prompt(label: string): Promise<string>;
  promptHidden(label: string): Promise<string>;
  output(line: string): void;
  close?(): void;
}

export class TerminalRequiredError extends Error {}

/** The terminal closed (EOF, Ctrl-D) while a prompt was waiting for an answer. */
export class PromptAbortedError extends Error {
  constructor() {
    super("The terminal prompt was closed before an answer was entered.");
    this.name = "PromptAbortedError";
  }
}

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
      return new Promise((resolve, reject) => {
        // readline emits `close` when the input reaches EOF (Ctrl-D on an empty
        // line) without ever answering a pending question; reject instead of
        // leaving the promise unsettled.
        const onClose = (): void => reject(new PromptAbortedError());
        rl.once("close", onClose);
        rl.question(label, (answer) => {
          rl.removeListener("close", onClose);
          resolve(answer);
        });
      });
    },
    /**
     * The label goes through readline (`setPrompt` + `prompt`) while the output
     * hook is briefly unmuted, so readline's internal line state knows about it.
     * A raw `output.write(label)` would be erased by readline's next line
     * redraw (ESC[1G ESC[0J clears from column 1), which made the password and
     * one-time-code prompts invisible. The answer itself is read through a
     * one-shot `line` listener while the hook stays muted; `rl.question("")`
     * would trigger another clearing redraw on top of the visible label.
     */
    promptHidden(label: string): Promise<string> {
      return new Promise((resolve, reject) => {
        const onLine = (answer: string): void => {
          rl.removeListener("close", onClose);
          muted = false;
          output.write("\n");
          resolve(answer);
        };
        const onClose = (): void => {
          rl.removeListener("line", onLine);
          muted = false;
          reject(new PromptAbortedError());
        };
        muted = false;
        rl.setPrompt(label);
        rl.prompt();
        muted = true;
        rl.once("line", onLine);
        rl.once("close", onClose);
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
