import express from "express";
import dotenv from "dotenv";

import redis from "../config/redis.js";

import { getOrCreateBridge, updateBridge } from "../utils/bridgeHelper.js";

dotenv.config();
const router = express.Router();

router.post("/", async (req, res) => {
  try {
    const events = req.body || [];
    console.log(`📬 Received ${events.length} call-events`);

    for (const e of events) {
      const { type, data } = e;
      console.log(`📡 Event: ${type}`);

      // =========================================================
      //  PARTICIPANTS UPDATED EVENT
      // =========================================================
      if (type === "Microsoft.Communication.ParticipantsUpdated") {
        console.log("👥 Participants updated");

        const callId = data.callConnectionId;

        // We don't know the bridgeId directly so use convention:
        // Every callConnectionId belongs to a leg (A or B)
        //
        // ---> We scan bridges inside Redis.
        // ---> Optimized: just pull bridgeId from metadata stored
        //                 with the leg.
        //
        // For now: fetch all bridges (not many in real systems).
        const bridgeIds = await redis.keys("BRIDGE:*");

        for (const key of bridgeIds) {
          const bridgeId = key.split(":")[1];

          let bridge = await getOrCreateBridge(bridgeId);
          if (!bridge) {
            console.warn(`⚠️ Bridge ${bridgeId} not found in store`);
            continue;
          }

          // Ensure legs object exists
          if (!bridge.legs) {
            console.warn(`⚠️ Bridge ${bridgeId} has no legs yet`);
            continue;
          }

          let updated = false;

          for (const legKey of ["A", "B"]) {
            // Check leg exists before reading callConnectionId
            const leg = bridge.legs[legKey];
            if (!leg) {
              console.warn(`⚠️ Bridge ${bridgeId} missing leg ${legKey}`);
              continue;
            }

            if (leg.callConnectionId === callId) {
              leg.participants = (data.participants || []).map((p) => ({
                rawId: p.identifier?.rawId,
                commId: p.identifier?.communicationUser?.id,
              }));

              console.log(`✅ Updated participants for ${bridgeId}/${legKey}`);
              updated = true;
            }
          }

          if (updated) {
            await updateBridge(bridge);
          }
        }
      }
    }

    return res.sendStatus(200);
  } catch (err) {
    console.error("❌ Error handling call-events:", err);
    return res.sendStatus(500);
  }
});

export default router;
