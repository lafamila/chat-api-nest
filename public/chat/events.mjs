export class ChatError extends Error {
  constructor(message, status) { super(message); this.name = 'ChatError'; this.status = status; }
}

export async function* parseEventStream(stream) {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let type = 'message';
  let id;
  let data = [];
  let eventBytes = 0;
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) return;
      buffer += decoder.decode(chunk.value, { stream: true });
      let newline;
      while ((newline = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, newline).replace(/\r$/, '');
        buffer = buffer.slice(newline + 1);
        eventBytes += line.length;
        if (eventBytes > 65_536) throw new ChatError('Event is too large', 400);
        if (!line) {
          if (data.length) yield { type, id, data: JSON.parse(data.join('\n')) };
          type = 'message'; id = undefined; data = []; eventBytes = 0;
          continue;
        }
        if (line.startsWith(':')) continue;
        const separator = line.indexOf(':');
        const field = separator < 0 ? line : line.slice(0, separator);
        const value = separator < 0 ? '' : line.slice(separator + 1).replace(/^ /, '');
        if (field === 'event') type = value;
        if (field === 'id' && !value.includes('\0')) id = value;
        if (field === 'data') data.push(value);
      }
      if (buffer.length + eventBytes > 65_536) throw new ChatError('Event is too large', 400);
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
