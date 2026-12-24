import assert from "node:assert/strict";
import { PassThrough, Writable } from "node:stream";
import { test } from "node:test";
import { createTerminalPrompter, PromptAbortedError, TerminalRequiredError } from "../dist/prompter.js";

const SECRET = "sup3r-s3cret-pipe-password";

/**
 * A pair of streams that mimics a terminal closely enough for readline:
 * `isTTY` marks both streams, the output captures every byte the prompter
 * writes and the input can be fed line by line like keyboard input.
 */
function fakeTerminal() {
  const input = new PassThrough();
  input.isTTY = true;
  let text = "";
  const output = new Writable({
    write(chunk, _encoding, callback) {
      text += chunk;
      callback();
    },
  });
  output.isTTY = true;
  return { input, output, captured: () => text };
}

/** The bytes between the last occurrence of `label` and the next newline. */
function tailAfterLabel(text, label) {
  const index = text.lastIndexOf(label);
  assert.notEqual(index, -1, `${label} must appear in the output`);
  const newline = text.indexOf("\n", index);
  return text.slice(index + label.length, newline === -1 ? text.length : newline);
}

test("prompt writes its label and resolves with the typed line", async () => {
  const terminal = fakeTerminal();
  const io = createTerminalPrompter(terminal);
  const answer = io.prompt("E-Mail: ");
  terminal.input.write("parent@example.test\n");
  assert.equal(await answer, "parent@example.test");
  assert.match(terminal.captured(), /E-Mail: /);
  io.close?.();
});

test("the hidden prompt keeps its label visible and never writes the secret", async () => {
  const terminal = fakeTerminal();
  const io = createTerminalPrompter(terminal);
  const answer = io.promptHidden("Passwort: ");
  terminal.input.write(`${SECRET}\n`);
  assert.equal(await answer, SECRET);

  const captured = terminal.captured();
  assert.match(captured, /Passwort: /, "the label must be written");
  assert.equal(captured.includes(SECRET), false, "the secret must never be written");
  // A readline line redraw (ESC[0J erases from column 1) after the label would
  // wipe it from the screen; the label must be the last thing on its line.
  assert.equal(
    tailAfterLabel(captured, "Passwort: ").includes("\u001b[0J"),
    false,
    "the label must not be erased by a line redraw after it was written",
  );
  io.close?.();
});

test("two hidden prompts in a row keep both labels visible", async () => {
  const terminal = fakeTerminal();
  const io = createTerminalPrompter(terminal);
  const password = io.promptHidden("Passwort: ");
  terminal.input.write(`${SECRET}\n`);
  await password;
  const code = io.promptHidden("Einmalcode: ");
  terminal.input.write("654321\n");
  assert.equal(await code, "654321");

  const captured = terminal.captured();
  assert.equal(captured.includes(SECRET), false, "no secret may appear anywhere");
  assert.equal(tailAfterLabel(captured, "Passwort: ").includes("\u001b[0J"), false);
  assert.equal(tailAfterLabel(captured, "Einmalcode: ").includes("\u001b[0J"), false);
  io.close?.();
});

test("a visible prompt that loses its terminal fails instead of hanging", async () => {
  const terminal = fakeTerminal();
  const io = createTerminalPrompter(terminal);
  const answer = io.prompt("E-Mail: ");
  terminal.input.end();
  await assert.rejects(answer, PromptAbortedError);
  io.close?.();
});

test("a hidden prompt that loses its terminal fails instead of hanging", async () => {
  const terminal = fakeTerminal();
  const io = createTerminalPrompter(terminal);
  const answer = io.promptHidden("Passwort: ");
  terminal.input.end();
  await assert.rejects(answer, PromptAbortedError);
  io.close?.();
});

test("without a TTY every prompt fails with TerminalRequiredError", async () => {
  const input = new PassThrough();
  const chunks = [];
  const output = new Writable({
    write(chunk, _encoding, callback) {
      chunks.push(chunk);
      callback();
    },
  });
  const io = createTerminalPrompter({ input, output });
  await assert.rejects(io.prompt("E-Mail: "), TerminalRequiredError);
  await assert.rejects(io.promptHidden("Passwort: "), TerminalRequiredError);
  io.output("ok");
  assert.match(Buffer.concat(chunks).toString("utf8"), /ok/);
});
