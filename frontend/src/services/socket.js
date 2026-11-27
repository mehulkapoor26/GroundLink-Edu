import { io } from "socket.io-client";

const { origin, protocol, hostname, port } = window.location;
const hasViteProxy = port === '5173' || port === '4173';
const socketOrigin = hasViteProxy ? origin : `${protocol}//${hostname}:8000`;

// Dev and preview use their same-origin proxy; the built app connects to its
// local HTTPS backend on port 8000.
export const socket = io(socketOrigin, {
  autoConnect: false,
  path: "/socket.io/",
  // Start with polling and upgrade when the WebSocket proxy is available.
  transports: ["polling", "websocket"],
  reconnection: true,
  reconnectionAttempts: Infinity,
  reconnectionDelay: 800,
});
