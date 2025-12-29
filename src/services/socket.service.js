let io;

export function initializeSocketService(ioInstance) {
  io = ioInstance;

  io.on("connection", (socket) => {
    console.log(`🔌 Socket connected: ${socket.id}`);
    console.log("KOI TO AAYA H FRONTEND PE!");

    socket.on("join_user_room", (userId) => {
      if (!userId) return;
      console.log(`🚪 Socket ${socket.id} joined room for user ${userId}`);
      socket.join(userId);
    });

    socket.on("disconnect", () => {
      console.log(`🔌 Socket disconnected: ${socket.id}`);
    });
  });
}

// returns the initialized Socket.io instance.
export function getIoInstance() {
  if (!io) {
    throw new Error(
      "Socket.io has not been initialized. Call initializeSocketService first."
    );
  }
  return io;
}