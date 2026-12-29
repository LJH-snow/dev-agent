const QUERY = "\x1b[?u";
const RESPONSE = /\x1b\[\?\d{1,28}u/gu;
const PROBE_LIMIT = 64 * 1024;

/**
 * Own stdin exclusively while probing. Ink's automatic probe buffers and
 * unshifts bytes even when the mounted composer already consumed them.
 * Let Ink manage enabling and restoring the protocol after this handoff.
 */
export async function prepareInkKeyboard(
  input: NodeJS.ReadStream, output: NodeJS.WriteStream, timeoutMs = 200,
): Promise<{ mode: "enabled" | "disabled"; restore: () => void }> {
  if (!input.isTTY || !output.isTTY || input.destroyed || input.readableEnded
    || input.listenerCount("data") || input.listenerCount("readable")) return { mode: "disabled", restore() {} };

  const wasRaw = input.isRaw;
  const restore = () => {
    if (!wasRaw && input.isRaw && !input.destroyed) {
      try { input.setRawMode(false); } catch { /* The TTY may have disconnected. */ }
    }
  };
  return new Promise(resolve => {
    // One byte per character keeps an incomplete UTF-8 sequence intact across the handoff.
    let bytes = "";
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      input.off("readable", consume);
      input.off("end", finish);
      input.off("close", finish);
      input.off("error", finish);
      const pending = bytes.replace(RESPONSE, "");
      // Remain in raw mode through the first paint. The composer attaches its
      // input listener just after that paint, when users can already type.
      if (pending && !input.destroyed && !input.readableEnded) input.unshift(Buffer.from(pending, "latin1"));
      resolve({ mode: pending.length !== bytes.length ? "enabled" : "disabled", restore });
    };
    function consume() {
      while (!done && input.readableLength > 0) {
        const size = Math.min(input.readableLength, PROBE_LIMIT - bytes.length);
        const part = input.read(size);
        if (!part) return;
        bytes += Buffer.from(part).toString("latin1");
        if (bytes.length >= PROBE_LIMIT || bytes.includes("\x03") || bytes.search(RESPONSE) >= 0) finish();
      }
    }
    const timer = setTimeout(finish, timeoutMs);
    try {
      if (!wasRaw) input.setRawMode(true);
      input.on("readable", consume);
      input.once("end", finish);
      input.once("close", finish);
      input.once("error", finish);
      output.write(QUERY);
    } catch { finish(); }
  });
}
