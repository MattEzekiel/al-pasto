import type { Socket } from "socket.io-client";
import { io } from "socket.io-client";
import type { ClientToServer, ServerToClient } from "@/types/game";

/**
 * Thin typed wrapper around socket.io-client.
 *
 * The wire vocabulary uses a single `msg` channel: outbound is the
 * `ClientToServer` union, inbound the `ServerToClient` union.
 */

const URL = import.meta.env.VITE_SIGNAL_URL ?? "http://localhost:3001";

export interface CortaSocket {
  send(msg: ClientToServer): void;
  on(handler: (msg: ServerToClient) => void): () => void;
  onConnect(handler: () => void): () => void;
  onConnectError(handler: (err: Error) => void): () => void;
  onDisconnect(handler: (reason: string) => void): () => void;
  disconnect(): void;
  readonly id: string | undefined;
}

export function connect(): CortaSocket {
  const socket: Socket = io(URL, {
    transports: ["websocket"],
    reconnection: true,
    reconnectionDelay: 800,
    reconnectionDelayMax: 4000,
  });

  return {
    get id() {
      return socket.id;
    },
    send(msg) {
      socket.emit("msg", msg);
    },
    on(handler) {
      const wrapped = (msg: ServerToClient) => handler(msg);
      socket.on("msg", wrapped);
      return () => socket.off("msg", wrapped);
    },
    onConnect(handler) {
      socket.on("connect", handler);
      return () => socket.off("connect", handler);
    },
    onConnectError(handler) {
      socket.on("connect_error", handler);
      return () => socket.off("connect_error", handler);
    },
    onDisconnect(handler) {
      socket.on("disconnect", handler);
      return () => socket.off("disconnect", handler);
    },
    disconnect() {
      socket.disconnect();
    },
  };
}
