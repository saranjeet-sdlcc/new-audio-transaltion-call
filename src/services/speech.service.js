// speech.service.js
import sdk from "microsoft-cognitiveservices-speech-sdk";
import dotenv from "dotenv";
import { getOrCreateBridge, otherLeg } from "../utils/bridgeHelper.js";
import { getIoInstance } from "./socket.service.js";

dotenv.config();


const CHUNK_INTERVAL_MS = 600;
const SPEECH_END_SILENCE_MS = "500";

const LOCALE_TO_TRANSLATION_CODE = {
  "en-US": "en",
  "hi-IN": "hi",
  "fr-FR": "fr",
  "es-ES": "es",
  "de-DE": "de",
  "zh-CN": "zh-Hans",
  "ja-JP": "ja",
  "ar-SA": "ar",
  "pt-BR": "pt",
  "it-IT": "it",
  "ko-KR": "ko",
  "ru-RU": "ru",
};

const LANGUAGE_TO_VOICE = {
  "en-US": "en-US-GuyNeural",
  "hi-IN": "hi-IN-AaravNeural",
  "fr-FR": "fr-FR-DeniseNeural",
  "es-ES": "es-ES-AlvaroNeural",
  "de-DE": "de-DE-ConradNeural",
  "zh-CN": "zh-CN-XiaoxiaoNeural",
  "ja-JP": "ja-JP-NanamiNeural",
  "ar-SA": "ar-SA-ZariyahNeural",
  "pt-BR": "pt-BR-AntonioNeural",
  "it-IT": "it-IT-DiegoNeural",
  "ko-KR": "ko-KR-InJoonNeural",
  "ru-RU": "ru-RU-DmitryNeural",
};


/**
 * Initialize STT + Translation recognizer for a call leg
 */
function initializeRecognizer(bridge, legKey, pushStream) {
  const storedLeg = bridge.legs[legKey];
  const targetLegKey = otherLeg(legKey);
  const targetStoredLeg = bridge.legs[targetLegKey];

  const myLanguage = storedLeg.language;
  const targetLanguage = targetStoredLeg.language;

  if (!myLanguage || !targetLanguage) {
    console.log(
      `⏳ Cannot init recognizer ${bridge.id}/${legKey} (languages missing)`
    );
    return null;
  }

  const translationConfig = sdk.SpeechTranslationConfig.fromSubscription(
    process.env.AZURE_SPEECH_KEY,
    process.env.AZURE_SPEECH_REGION
  );

  translationConfig.speechRecognitionLanguage = myLanguage;

  const targetTranslationCode =
    LOCALE_TO_TRANSLATION_CODE[targetLanguage] || "en";

  translationConfig.addTargetLanguage(targetTranslationCode);

  translationConfig.setProperty(
    sdk.PropertyId.SpeechServiceConnection_EndSilenceTimeoutMs,
    SPEECH_END_SILENCE_MS
  );

  const recognizer = new sdk.TranslationRecognizer(
    translationConfig,
    sdk.AudioConfig.fromStreamInput(pushStream)
  );

  console.log(
    `🎧 Recognizer ready [${bridge.id}/${legKey}] ${myLanguage} → ${targetLanguage}`
  );

  return {
    recognizer,
    targetTranslationCode,
    myLanguage,
    targetLanguage,
  };
}

/**
 * Handle incoming ACS Media Streaming WebSocket
 */
export async function handleLegWebSocket(ws, req, NGROK_BASE) {
  const url = new URL(req.url, `https://${NGROK_BASE}`);
  const bridgeId = url.searchParams.get("bridgeId");
  const legKey = url.searchParams.get("leg") || "A";

  const bridge = await getOrCreateBridge(bridgeId);
  const runtimeLeg = bridge.runtime.legs[legKey];

  console.log(`🌐 WS connected | bridge=${bridgeId} leg=${legKey}`);

  const pushStream = sdk.AudioInputStream.createPushStream(
    sdk.AudioStreamFormat.getWaveFormatPCM(16000, 16, 1)
  );

  runtimeLeg.pushStream = pushStream;

  let recognizerData = initializeRecognizer(bridge, legKey, pushStream);

  if (!recognizerData) {
    runtimeLeg.pendingInit = true;

    ws.on("message", (data) => {
      const msg = JSON.parse(data.toString());
      if (msg.kind === "AudioData" && msg.audioData?.data) {
        // console.log(
        //   `🎙️ PCM chunk received | bridge=${bridgeId} leg=${legKey} size=${msg.audioData.data.length}`
        // );
        pushStream.write(Buffer.from(msg.audioData.data, "base64"));
      }
    });

    ws.on("close", () => {
      pushStream.close();
    });

    return;
  }

  setupRecognizerHandlers(recognizerData, bridge, bridgeId, legKey);

  recognizerData.recognizer.startContinuousRecognitionAsync();
  runtimeLeg.recognizer = recognizerData.recognizer;

  ws.on("message", (data) => {
    const msg = JSON.parse(data.toString());
    if (msg.kind === "AudioData" && msg.audioData?.data) {
      pushStream.write(Buffer.from(msg.audioData.data, "base64"));
    }
  });

  ws.on("close", () => {
    pushStream.close();
    runtimeLeg.recognizer?.stopContinuousRecognitionAsync();
  });
}

/**
 * STT + Translation → Socket.IO (TEXT ONLY)
 */
function setupRecognizerHandlers(recognizerData, bridge, bridgeId, legKey) {
  const { recognizer, targetTranslationCode, myLanguage, targetLanguage } =
    recognizerData;

  recognizer.recognized = (_s, e) => {
    if (e.result.reason !== sdk.ResultReason.TranslatedSpeech) return;

    const originalText = e.result.text?.trim();
    const translatedText = e.result.translations.get(targetTranslationCode);

    if (!originalText || !translatedText) return;

    const targetLegKey = otherLeg(legKey);
    const targetStoredLeg = bridge.legs[targetLegKey];

    if (!targetStoredLeg?.userId) return;

    console.log(
      `📝 [Translated][${bridgeId}] ${originalText} → ${translatedText}`
    );

    const io = getIoInstance();

    console.log("🎯 Socket target:", {
      targetUserId: targetStoredLeg.userId,
      availableLegs: bridge.legs,
    });

    io.to(targetStoredLeg.userId).emit("translated_audio_text", {
      bridgeId,
      fromUserId: bridge.legs[legKey].userId,
      toUserId: targetStoredLeg.userId,
      originalText,
      translatedText,
      sourceLanguage: myLanguage,
      targetLanguage,
      timestamp: new Date().toISOString(),
    });
  };
}

/**
 * Reinitialize recognizer once both languages are known
 */
export async function reinitializePendingLeg(bridgeId, legKey) {
  const bridge = await getOrCreateBridge(bridgeId);
  const runtimeLeg = bridge.runtime.legs[legKey];

  if (!runtimeLeg.pendingInit || !runtimeLeg.pushStream) return;

  const recognizerData = initializeRecognizer(
    bridge,
    legKey,
    runtimeLeg.pushStream
  );

  if (!recognizerData) return;

  setupRecognizerHandlers(recognizerData, bridge, bridgeId, legKey);

  recognizerData.recognizer.startContinuousRecognitionAsync();
  runtimeLeg.recognizer = recognizerData.recognizer;
  runtimeLeg.pendingInit = false;

  console.log(`✅ Leg ${legKey} reinitialized for ${bridgeId}`);
}
