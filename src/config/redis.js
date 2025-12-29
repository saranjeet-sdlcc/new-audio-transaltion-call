import { createClient } from "redis";
import dotenv from "dotenv";

dotenv.config();

const redisUrl = process.env.REDIS_URL;

const redis = createClient({
  url: redisUrl,
  socket: {
    tls: true,              
    rejectUnauthorized: false  
  }
});

redis.on("connect", () => {
  console.log("🔗 Redis connected");
});

redis.on("error", (err) => {
  console.error("❌ Redis connection error:", err);
});

await redis.connect();

export default redis;
