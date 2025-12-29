import { CommunicationIdentityClient } from "@azure/communication-identity";
import { CallAutomationClient } from "@azure/communication-call-automation";
import dotenv from "dotenv";

import { User } from "../models/User.model.js";
import { getOrCreateBridge, updateBridge } from "../utils/bridgeHelper.js";

dotenv.config();

const ACS_CONNECTION_STRING = process.env.ACS_CONNECTION_STRING;
const NGROK_BASE = process.env.NGROK_HOST;
const COGNITIVE_SERVICE_ENDPOINT = process.env.COGNITIVE_SERVICE_ENDPOINT;

if (!ACS_CONNECTION_STRING) {
  throw new Error("ACS_CONNECTION_STRING not set");
}

if (!NGROK_BASE) {
  throw new Error("NGROK_HOST not set");
}

const identityClient = new CommunicationIdentityClient(ACS_CONNECTION_STRING);
const callAutomationClient = new CallAutomationClient(ACS_CONNECTION_STRING);

const AUDIO_STREAM_URL = `wss://${NGROK_BASE}/audio-stream`;
const CALLBACK_URL = `https://${NGROK_BASE}/call-events`;

/**
 * Get or create ACS user for app user
 */
export async function getOrCreateAcsUser(userId) {
  try {
    const userDoc = await User.findOne({ userId });
    if (!userDoc) {
      throw new Error(`User not found: ${userId}`);
    }

    // Existing ACS user
    if (userDoc.acsUserId) {
      const tokenResponse = await identityClient.getToken(
        { communicationUserId: userDoc.acsUserId },
        ["voip"]
      );

      return {
        acsUserId: userDoc.acsUserId,
        token: tokenResponse.token,
        expiresOn: tokenResponse.expiresOn,
      };
    }

    // Create new ACS user
    const acsUser = await identityClient.createUser();
    const tokenResponse = await identityClient.getToken(acsUser, ["voip"]);

    userDoc.acsUserId = acsUser.communicationUserId;
    await userDoc.save();

    return {
      acsUserId: acsUser.communicationUserId,
      token: tokenResponse.token,
      expiresOn: tokenResponse.expiresOn,
    };
  } catch (err) {
    console.error("❌ getOrCreateAcsUser failed:", err);
    throw err;
  }
}

/**
 * Connect Media Bot to one leg of a bridge (LISTEN-ONLY)
 */
export async function connectBotToBridgeLeg({ bridgeId, groupId, leg }) {
  try {
    const legKey = leg === "B" ? "B" : "A";

    console.log(
      `🔗 Connecting media bot | bridge=${bridgeId} leg=${legKey} group=${groupId}`
    );

    const groupCallLocator = {
      kind: "groupCallLocator",
      id: groupId,
    };

    const transportUrl = `${AUDIO_STREAM_URL}?bridgeId=${bridgeId}&leg=${legKey}`;

    const mediaStreamingOptions = {
      transportUrl,
      transportType: "websocket",
      contentType: "audio",
      audioChannelType: "unmixed",
      audioFormat: "Pcm16KMono",

      // 🔒 LISTEN-ONLY BOT
      enableBidirectional: false,
      startMediaStreaming: true,
    };

    if (!COGNITIVE_SERVICE_ENDPOINT) {
      throw new Error("COGNITIVE_SERVICE_ENDPOINT not set");
    }

    const result = await callAutomationClient.connectCall(
      groupCallLocator,
      CALLBACK_URL,
      {
        mediaStreamingOptions,
        callIntelligenceOptions: {
          cognitiveServicesEndpoint: COGNITIVE_SERVICE_ENDPOINT,
        },
      }
    );

    const callConnectionId =
      result.callConnectionProperties.callConnectionId;

    const bridge = await getOrCreateBridge(bridgeId);
    bridge.legs[legKey].callConnectionId = callConnectionId;

    await updateBridge(bridge);

    console.log(
      `✅ Media bot connected | bridge=${bridgeId} leg=${legKey} callConnectionId=${callConnectionId}`
    );

    return {
      success: true,
      bridgeId,
      leg: legKey,
      callConnectionId,
    };
  } catch (err) {
    console.error("❌ connectBotToBridgeLeg failed:", err);
    throw err;
  }
}
