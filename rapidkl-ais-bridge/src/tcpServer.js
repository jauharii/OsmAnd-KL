import net from 'node:net';

const MAX_CLIENT_BUFFER_BYTES = 512 * 1024;
const KEEPALIVE_INITIAL_DELAY_MS = 30_000;

export class AisTcpServer {
  constructor({ host = '0.0.0.0', port = 4001, getInitialSentences = () => [], logger = null } = {}) {
    this.host = host;
    this.port = port;
    this.getInitialSentences = getInitialSentences;
    this.logger = logger;
    this.clients = new Set();
    this.server = null;
  }

  get clientCount() {
    return this.clients.size;
  }

  address() {
    return this.server ? this.server.address() : null;
  }

  handleConnection(socket) {
    socket.setNoDelay(true);
    socket.setKeepAlive(true, KEEPALIVE_INITIAL_DELAY_MS);
    this.clients.add(socket);

    const remote = `${socket.remoteAddress ?? 'unknown'}:${socket.remotePort ?? '?'}`;
    this.logger?.info(`TCP client connected: ${remote} (clients=${this.clients.size})`);

    const cleanup = () => {
      if (this.clients.delete(socket)) {
        this.logger?.info(`TCP client disconnected: ${remote} (clients=${this.clients.size})`);
      }
    };

    socket.on('close', cleanup);
    socket.on('error', (err) => {
      this.logger?.debug(`TCP client error (${remote}): ${err.message}`);
      cleanup();
    });

    try {
      const initial = this.getInitialSentences();
      if (Array.isArray(initial) && initial.length > 0 && !socket.destroyed && socket.writable) {
        // Write replay payload as one chunk so multi-part Type 5 fragments stay contiguous.
        socket.write(initial.join(''));
        this.logger?.debug(`Replayed ${initial.length} AIS sentence(s) to ${remote}`);
      }
    } catch (err) {
      this.logger?.warn(`Failed to replay cached AIS sentences to ${remote}: ${err.message}`);
    }
  }

  broadcast(sentences) {
    if (!Array.isArray(sentences) || sentences.length === 0 || this.clients.size === 0) {
      return 0;
    }

    // Join into a single buffer write so OsmAnd's sequential fragment parser never sees interleaving.
    const chunk = sentences.join('');
    let sent = 0;

    for (const socket of this.clients) {
      if (socket.destroyed || !socket.writable) {
        this.clients.delete(socket);
        continue;
      }
      if (socket.writableLength > MAX_CLIENT_BUFFER_BYTES) {
        this.logger?.warn(
          `Dropping slow TCP client ${socket.remoteAddress ?? 'unknown'}:${socket.remotePort ?? '?'} (buffered=${socket.writableLength}B)`
        );
        this.clients.delete(socket);
        socket.destroy();
        continue;
      }
      socket.write(chunk);
      sent += 1;
    }

    return sent;
  }

  start() {
    if (this.server) {
      return Promise.resolve(this.server.address());
    }

    return new Promise((resolve, reject) => {
      const server = net.createServer((socket) => this.handleConnection(socket));
      const onStartupError = (err) => {
        server.removeListener('listening', onListening);
        reject(err);
      };
      const onListening = () => {
        server.removeListener('error', onStartupError);
        server.on('error', (err) => {
          this.logger?.error(`TCP server error: ${err.message}`);
        });
        this.server = server;
        const addr = server.address();
        const hostLabel = typeof addr === 'object' && addr ? addr.address : this.host;
        const portLabel = typeof addr === 'object' && addr ? addr.port : this.port;
        this.logger?.info(`AIS TCP server listening on ${hostLabel}:${portLabel}`);
        resolve(addr);
      };

      server.once('error', onStartupError);
      server.once('listening', onListening);
      server.listen(this.port, this.host);
    });
  }

  stop() {
    const server = this.server;
    this.server = null;

    for (const socket of this.clients) {
      socket.destroy();
    }
    this.clients.clear();

    if (!server) return Promise.resolve();
    return new Promise((resolve) => {
      server.close(() => resolve());
    });
  }
}
