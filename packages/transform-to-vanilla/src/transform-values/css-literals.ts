// Call with increasing offsets into this pass's input. A literal's end is
// exclusive, so callers can copy its original spelling or skip a match in it.
export function createLiteralScanner(value: string) {
  const spans = literalSpans(value);
  let span = spans.next().value;
  return (offset: number) => {
    while (span && span.end <= offset) span = spans.next().value;
    return span && span.start <= offset ? span.end : offset;
  };
}

function* literalSpans(value: string) {
  let cursor = 0;
  while (cursor < value.length) {
    const start = cursor;
    const char = value[cursor];
    if (char === "/" && value[cursor + 1] === "*") {
      cursor = commentEnd(value, cursor);
    } else if (char === '"' || char === "'") {
      cursor = delimitedEnd(value, cursor);
    } else if (isNameChar(char) || char === "\\") {
      // Compare the complete decoded name. $url(...) is a DSL fallback.
      const { name, end, escapes } = readName(value, cursor);
      cursor = end;
      if (
        value[cursor] !== "(" ||
        name.toLowerCase() !== "url" ||
        value[start - 1] === "$" ||
        value[start - 1] === "@"
      ) {
        yield* escapes;
        continue;
      }
      cursor = delimitedEnd(value, cursor);
    } else {
      cursor++;
      continue;
    }
    yield { start, end: cursor };
  }
}

function isNameChar(char: string) {
  return /[\w-]/.test(char) || char.charCodeAt(0) >= 0x80;
}

function readName(value: string, start: number) {
  const escapes: { start: number; end: number }[] = [];
  let name = "";
  let end = start;
  while (end < value.length) {
    if (value[end] === "\\") {
      const escape = readEscape(value, end);
      escapes.push({ start: end, end: escape.end });
      name += escape.char;
      end = escape.end;
    } else if (isNameChar(value[end])) {
      name += value[end++];
    } else {
      break;
    }
  }
  return { name, end, escapes };
}

function readEscape(value: string, start: number) {
  const digits = start + 1;
  let end = digits;
  while (
    end < value.length &&
    end - digits < 6 &&
    /[\da-f]/i.test(value[end])
  ) {
    end++;
  }
  if (end === digits) {
    return { char: value[digits] ?? "", end: Math.min(end + 1, value.length) };
  }
  const code = parseInt(value.slice(digits, end), 16);
  if (value[end] === "\r" && value[end + 1] === "\n") end += 2;
  else if (/[ \t\r\n\f]/.test(value[end])) end++;
  return {
    char: String.fromCodePoint(code > 0x10ffff ? 0xfffd : code),
    end
  };
}

function commentEnd(value: string, start: number) {
  const close = value.indexOf("*/", start + 2);
  return close === -1 ? value.length : close + 2;
}

function delimitedEnd(value: string, start: number): number {
  const close = value[start] === "(" ? ")" : value[start];
  let cursor = start + 1;
  let quotedUrl = false;
  if (close === ")") {
    // Only CSS whitespace can precede the quote. In a URL token, /* is literal.
    while (/[ \t\r\n\f]/.test(value[cursor])) cursor++;
    quotedUrl = value[cursor] === '"' || value[cursor] === "'";
  }
  while (cursor < value.length) {
    const char = value[cursor++];
    if (char === close) return cursor;
    if (char === "\\") cursor++;
    else if (quotedUrl && char === "/" && value[cursor] === "*") {
      cursor = commentEnd(value, cursor - 1);
    } else if (close === ")" && (char === '"' || char === "'")) {
      cursor = delimitedEnd(value, cursor - 1);
    }
  }
  return value.length;
}
