  import { WebSocketServer } from "ws";
  import { handleLegWebSocket } from "./speech.service.js";

  export function createWsServer(server, NGROK_BASE, AUDIO_STREAM_PATH) {
    const wss = new WebSocketServer({ noServer: true });

    server.on("upgrade", (req, socket, head) => {
      if (req.url.startsWith(AUDIO_STREAM_PATH)) {
        console.log("🌐 Upgrade → WebSocket Audio Stream");

        wss.handleUpgrade(req, socket, head, (ws) => {
          wss.emit("connection", ws, req);
        });
      } else {
        socket.destroy();
      }
    });

    wss.on("connection", (ws, req) => {
      handleLegWebSocket(ws, req, NGROK_BASE);
    });

    return wss;
  }
