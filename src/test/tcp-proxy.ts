import type { Socket, TCPSocketListener } from "bun";

interface ClientState {
  upstream?: Socket<undefined>;
  pending: Buffer[];
}

export class ControllableProxy {
  private readonly sockets = new Set<Socket<unknown>>();
  private listener!: TCPSocketListener<ClientState>;
  private available = true;

  private constructor(
    private readonly targetHost: string,
    private readonly targetPort: number,
  ) {}

  static start(targetHost: string, targetPort: number): ControllableProxy {
    const proxy = new ControllableProxy(targetHost, targetPort);
    proxy.listen();
    return proxy;
  }

  get port(): number {
    return this.listener.port;
  }

  isUp(): boolean {
    return this.available;
  }

  cut(): void {
    this.available = false;
    for (const socket of this.sockets) socket.terminate();
    this.sockets.clear();
  }

  restore(): void {
    this.available = true;
  }

  stop(): void {
    this.cut();
    this.listener.stop(true);
  }

  private listen(): void {
    const proxy = this;
    this.listener = Bun.listen<ClientState>({
      hostname: "127.0.0.1",
      port: 0,
      socket: {
        async open(client) {
          client.data = { pending: [] };
          proxy.sockets.add(client);
          if (!proxy.available) {
            client.terminate();
            return;
          }
          try {
            const upstream = await Bun.connect({
              hostname: proxy.targetHost,
              port: proxy.targetPort,
              socket: {
                data(_socket, chunk) {
                  client.write(chunk);
                },
                close() {
                  client.end();
                },
                error() {
                  client.terminate();
                },
              },
            });
            proxy.sockets.add(upstream);
            if (!proxy.available) {
              upstream.terminate();
              client.terminate();
              return;
            }
            client.data.upstream = upstream;
            for (const chunk of client.data.pending) upstream.write(chunk);
            client.data.pending = [];
          } catch {
            client.terminate();
          }
        },
        data(client, chunk) {
          if (client.data.upstream) client.data.upstream.write(chunk);
          else client.data.pending.push(Buffer.from(chunk));
        },
        close(client) {
          proxy.sockets.delete(client);
          client.data?.upstream?.end();
        },
        error(client) {
          proxy.sockets.delete(client);
          client.data?.upstream?.terminate();
        },
      },
    });
  }
}
