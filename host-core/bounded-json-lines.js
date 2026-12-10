export async function* readBoundedJsonLines(input, maxBytes, policy) {
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let parts = null;
  let prefixBytes = 0;

  for await (const chunk of input) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    let start = 0;
    do {
      const lf = buf.indexOf(0x0a, start);
      if (lf === -1) {
        prefixBytes += buf.length - start;
        if (prefixBytes > maxBytes) throw policy.oversize();
        // Even an empty chunk starts a fragmented line; don't retain empty buffers.
        parts ??= [];
        if (start < buf.length) parts.push(start === 0 ? buf : buf.subarray(start));
        break;
      }

      let line = buf.subarray(start, lf);
      if (line.at(-1) === 0x0d) line = line.subarray(0, -1);
      // Only a line wholly in one chunk excludes its trailing CR from the budget.
      const bytes = parts === null ? line.length : prefixBytes + (lf - start);
      if (bytes > maxBytes) throw policy.oversize();
      if (prefixBytes > 0) {
        parts.push(line);
        line = Buffer.concat(parts, prefixBytes + line.length);
      }
      parts = null;
      prefixBytes = 0;
      start = lf + 1;

      let text;
      try {
        text = decoder.decode(line);
      } catch {
        throw policy.invalidUtf8();
      }
      let parsed;
      try {
        parsed = JSON.parse(text);
      } catch {
        throw policy.invalidJson();
      }
      policy.checkParsedSize?.(parsed, bytes);
      yield parsed;
    } while (start < buf.length);
  }
  if (prefixBytes > 0) throw policy.incomplete();
}
