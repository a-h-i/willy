import { ollamaConnector } from "../../src/connectors/ollama";
import { createCooldowns } from "../../src/cooldowns";
import { silentLogger } from "../../src/log";

const delayMs = Number(process.argv[2]);
const body = JSON.stringify({ message: { role: "assistant", content: '{"founded":1850}' } });
const server = Bun.listen({
  hostname: "127.0.0.1",
  port: 0,
  socket: {
    data(socket) {
      setTimeout(() => {
        socket.write(
          `HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: ${body.length}\r\nconnection: close\r\n\r\n${body}`,
        );
        socket.end();
      }, delayMs);
    },
  },
});
const connector = ollamaConnector({ baseUrl: `http://127.0.0.1:${server.port}` })({
  cooldowns: createCooldowns(),
  log: silentLogger,
});
try {
  const answer = await connector.generateJson({
    model: "qwen3:14b",
    system: "s",
    prompt: "p",
    jsonSchema: { type: "object" },
    signal: new AbortController().signal,
  });
  console.log(JSON.stringify({ answer }));
} catch (err) {
  console.log(
    JSON.stringify({ error: err instanceof Error ? `${err.name}: ${err.message}` : String(err) }),
  );
}
server.stop(true);
