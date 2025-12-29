import express from "express";
import { v4 as uuidv4 } from "uuid";
import { authenticateToken } from "../middleware/auth.middleware.js";
import { Call } from "../models/Call.model.js";
import { User } from "../models/User.model.js";
import {
  connectBotToBridgeLeg,
  getOrCreateAcsUser,
} from "../services/call.service.js";
import { getIoInstance } from "../services/socket.service.js";
import { reinitializePendingLeg } from "../services/speech.service.js";
import {
  getOrCreateBridge,
  removeBridge,
  updateBridge,
} from "../utils/bridgeHelper.js";

const router = express.Router();

router.post("/initiate", authenticateToken, async (req, res) => {
  const callerUserId = req.user.userId;

  try {
    const { calleeUserId, callerLanguage } = req.body;

    if (!callerUserId || !calleeUserId) {
      return res
        .status(400)
        .json({ error: "callerUserId and calleeUserId are required" });
    }

    if (!callerLanguage) {
      return res.status(400).json({ error: "callerLanguage is required" });
    }

    const callerUser = await User.findOne({ userId: callerUserId });
    if (!callerUser) {
      return res.status(404).json({ error: "Caller not found" });
    }

    const calleeUser = await User.findOne({ userId: calleeUserId });
    if (!calleeUser) {
      return res.status(404).json({ error: "Callee not found" });
    }

    const acsUser = await getOrCreateAcsUser(callerUserId);

    const bridgeId = uuidv4();
    const callId = uuidv4();
    const callerGroupId = uuidv4();

    // Load or create a bridge in Redis
    const bridge = await getOrCreateBridge(
      bridgeId,
      callerUserId,
      calleeUserId
    );

    // Store language and call ID
    bridge.legs.A.language = callerLanguage;
    bridge.callId = callId;

    bridge.legs.A.userId = callerUserId;
    bridge.legs.B.userId = calleeUserId; // pre-fill for routing

    // 🔥 Persist changes to Redis
    await updateBridge(bridge);

    const callRecord = await Call.create({
      callId: callId,
      bridgeId: bridgeId,
      callType: "audio",
      caller: {
        userId: callerUserId,
        language: callerLanguage,
        acsUserId: acsUser.acsUserId,
        groupId: callerGroupId,
      },
      callee: {
        userId: calleeUserId,
      },
      status: "initiated",
      initiatedAt: new Date(),
    });

    // Connect bot to Caller side (Leg A)
    await connectBotToBridgeLeg({
      bridgeId: bridgeId,
      groupId: callerGroupId,
      leg: "A",
    });

    // Notify Callee via socket
    const io = getIoInstance();
    io.to(calleeUserId).emit("incoming_call", {
      callId: callId,
      bridgeId: bridgeId,
      callerUserId: callerUserId,
      callerName: `${callerUser.firstName} ${callerUser.lastName}`,
      callerLanguage: callerLanguage,
    });

    console.log(
      `📞 Call initiated. CallID: ${callId}, Bridge: ${bridgeId}, Caller: ${callerUserId}, Language: ${callerLanguage}`
    );

    return res.json({
      callId: callId,
      acsUser,
      bridgeId,
      groupId: callerGroupId,
      leg: "A",
      callerLanguage: callerLanguage,
    });
  } catch (err) {
    console.error("❌ /call/initiate failed:", err);
    return res.status(500).json({ error: err.message });
  }
});

// after connecting bot to Leg B
router.post("/accept", authenticateToken, async (req, res) => {
  const calleeUserId = req.user.userId;

  try {
    const { bridgeId, calleeLanguage } = req.body;

    if (!calleeUserId || !bridgeId) {
      return res
        .status(400)
        .json({ error: "calleeUserId and bridgeId are required" });
    }

    if (!calleeLanguage) {
      return res.status(400).json({ error: "calleeLanguage is required" });
    }

    const calleeUser = await User.findOne({ userId: calleeUserId });
    if (!calleeUser) {
      return res.status(404).json({ error: "Callee not found" });
    }

    const bridge = await getOrCreateBridge(bridgeId);
    if (!bridge.legs.A.language) {
      return res
        .status(400)
        .json({ error: "Caller language not set in bridge" });
    }

    const callRecord = await Call.findOne({ bridgeId: bridgeId });
    if (!callRecord) {
      return res.status(404).json({ error: "Call record not found" });
    }

    const acsUser = await getOrCreateAcsUser(calleeUserId);
    const calleeGroupId = uuidv4();

    // Store callee's language in bridge
    bridge.legs.B.language = calleeLanguage;

    bridge.legs.B.userId = calleeUserId;

    await updateBridge(bridge);

    // Update call record
    callRecord.callee.language = calleeLanguage;
    callRecord.callee.acsUserId = acsUser.acsUserId;
    callRecord.callee.groupId = calleeGroupId;
    callRecord.status = "accepted";
    callRecord.acceptedAt = new Date();
    await callRecord.save();

    // Connect the BOT to the CALLEE'S leg (Leg B)
    await connectBotToBridgeLeg({
      bridgeId: bridgeId,
      groupId: calleeGroupId,
      leg: "B",
    });

    //  Reinitialize Leg A now that Leg B's language is set
    setTimeout(() => {
      reinitializePendingLeg(bridgeId, "A");
      console.log(
        `🔄 Triggered reinitialization of Leg A for bridge ${bridgeId}`
      );
    }, 1000); // Wait 1 second for WebSocket to be fully connected

    // Emit socket event back to the CALLER
    if (bridge.callerUserId) {
      const io = getIoInstance();
      io.to(bridge.callerUserId).emit("call_accepted", {
        callId: callRecord.callId,
        bridgeId: bridgeId,
        calleeUserId: calleeUserId,
        calleeName: `${calleeUser.firstName} ${calleeUser.lastName}`,
        calleeLanguage: calleeLanguage,
      });
    }

    console.log(
      `✅ Call accepted. CallID: ${callRecord.callId}, Bridge: ${bridgeId}, Callee: ${calleeUserId}, Language: ${calleeLanguage}`
    );

    res.json({
      callId: callRecord.callId,
      acsUser,
      bridgeId,
      groupId: calleeGroupId,
      leg: "B",
      callerLanguage: bridge.legs.A.language,
      calleeLanguage: calleeLanguage,
    });
  } catch (err) {
    console.error("❌ /call/accept failed:", err);
    res.status(500).json({ error: err.message });
  }
});

router.post("/reject", authenticateToken, async (req, res) => {
  const calleeUserId = req.user.userId;

  try {
    const { bridgeId } = req.body;

    if (!calleeUserId || !bridgeId) {
      return res
        .status(400)
        .json({ error: "calleeUserId and bridgeId are required" });
    }

    const callRecord = await Call.findOne({ bridgeId: bridgeId });
    if (!callRecord) {
      return res.status(404).json({ error: "Call record not found" });
    }

    callRecord.status = "rejected";
    callRecord.rejectedAt = new Date();
    callRecord.rejectedBy = calleeUserId;
    callRecord.endedAt = new Date();
    await callRecord.save();

    const bridge = await getOrCreateBridge(bridgeId);
    if (bridge.callerUserId) {
      const io = getIoInstance();
      io.to(bridge.callerUserId).emit("call_rejected", {
        callId: callRecord.callId,
        bridgeId: bridgeId,
        rejectedBy: calleeUserId,
      });
    }

    removeBridge(bridgeId);

    console.log(
      `❌ Call rejected. CallID: ${callRecord.callId}, Bridge: ${bridgeId}, Rejected by: ${calleeUserId}`
    );

    res.json({
      success: true,
      message: "Call rejected",
      callId: callRecord.callId,
    });
  } catch (err) {
    console.error("❌ /call/reject failed:", err);
    res.status(500).json({ error: err.message });
  }
});

router.post("/cancel", authenticateToken, async (req, res) => {
  const callerUserId = req.user.userId;
  try {
    const { bridgeId } = req.body;

    if (!callerUserId || !bridgeId) {
      return res
        .status(400)
        .json({ error: "callerUserId and bridgeId are required" });
    }

    const callRecord = await Call.findOne({ bridgeId: bridgeId });
    if (!callRecord) {
      return res.status(404).json({ error: "Call record not found" });
    }

    callRecord.status = "cancelled";
    callRecord.endedAt = new Date();
    callRecord.endedBy = "caller";
    await callRecord.save();

    const bridge = await getOrCreateBridge(bridgeId);
    if (bridge.calleeUserId) {
      const io = getIoInstance();
      io.to(bridge.calleeUserId).emit("call_cancelled", {
        callId: callRecord.callId,
        bridgeId: bridgeId,
        cancelledBy: callerUserId,
      });
    }

    removeBridge(bridgeId);

    console.log(
      `🚫 Call cancelled. CallID: ${callRecord.callId}, Bridge: ${bridgeId}, Cancelled by: ${callerUserId}`
    );

    res.json({
      success: true,
      message: "Call cancelled",
      callId: callRecord.callId,
    });
  } catch (err) {
    console.error("❌ /call/cancel failed:", err);
    res.status(500).json({ error: err.message });
  }
});

router.post("/end", authenticateToken, async (req, res) => {
  const userId = req.user.userId;
  try {
    const { bridgeId } = req.body;

    if (!userId || !bridgeId) {
      return res
        .status(400)
        .json({ error: "userId and bridgeId are required" });
    }

    const callRecord = await Call.findOne({ bridgeId: bridgeId });
    if (!callRecord) {
      return res.status(404).json({ error: "Call record not found" });
    }

    if (callRecord.status !== "accepted") {
      return res.status(400).json({ error: "Call is not in active state" });
    }

    const endedBy = userId === callRecord.caller.userId ? "caller" : "callee";

    callRecord.status = "ended";
    callRecord.endedAt = new Date();
    callRecord.endedBy = endedBy;
    callRecord.calculateDuration();
    await callRecord.save();

    // Get bridge and notify the other party
    const bridge = await getOrCreateBridge(bridgeId);
    const otherUserId =
      userId === bridge.callerUserId
        ? bridge.calleeUserId
        : bridge.callerUserId;

    if (otherUserId) {
      const io = getIoInstance();
      io.to(otherUserId).emit("call_ended", {
        callId: callRecord.callId,
        bridgeId: bridgeId,
        endedBy: userId,
        duration: callRecord.duration,
      });
    }

    removeBridge(bridgeId);

    console.log(
      `📴 Call ended. CallID: ${callRecord.callId}, Bridge: ${bridgeId}, Duration: ${callRecord.formattedDuration}, Ended by: ${endedBy}`
    );

    res.json({
      success: true,
      message: "Call ended",
      callId: callRecord.callId,
      duration: callRecord.duration,
      formattedDuration: callRecord.formattedDuration,
    });
  } catch (err) {
    console.error("❌ /call/end failed:", err);
    res.status(500).json({ error: err.message });
  }
});

router.get("/history", authenticateToken, async (req, res) => {
  try {
    const userId = req.user.userId;
    const { limit = 50, skip = 0, status } = req.query;

    const query = {
      $or: [{ "caller.userId": userId }, { "callee.userId": userId }],
    };

    if (status) {
      query.status = status;
    }

    const calls = await Call.find(query)
      .sort({ initiatedAt: -1 })
      .limit(parseInt(limit))
      .skip(parseInt(skip))
      .lean();

    const total = await Call.countDocuments(query);

    res.json({
      success: true,
      total,
      calls,
    });
  } catch (err) {
    console.error("❌ /call/history failed:", err);
    res.status(500).json({ error: err.message });
  }
});

router.get("/details/:callId", authenticateToken, async (req, res) => {
  try {
    const { callId } = req.params;

    const callRecord = await Call.findOne({ callId: callId }).lean();

    if (!callRecord) {
      return res.status(404).json({ error: "Call not found" });
    }

    res.json({
      success: true,
      call: callRecord,
    });
  } catch (err) {
    console.error("❌ /call/details failed:", err);
    res.status(500).json({ error: err.message });
  }
});

export default router;
