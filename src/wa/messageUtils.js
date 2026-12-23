export function cleanInvisible(text = '') {
  return String(text)
    .replace(/\r\n?/g, '\n')
    .replace(/[\u2060\u200b\u200c\u200d\ufeff]/g, '')
    .replace(/\u00a0/g, ' ');
}

export function normalizeJid(jid = '') {
  if (!jid) return '';
  const raw = String(jid).trim();
  if (!raw.includes('@')) {
    const digits = raw.replace(/\D/g, '');
    return digits.length >= 8 ? `${digits}@s.whatsapp.net` : raw;
  }
  const [userPart, domain] = raw.split('@');
  const cleanUser = userPart.split(':')[0];
  return `${cleanUser}@${domain}`;
}

export function jidToPhone(jid = '') {
  return normalizeJid(jid).split('@')[0] || '';
}

export function unwrapMessage(message) {
  let current = message;
  let wasEdited = false;

  for (let i = 0; i < 6 && current; i++) {
    if (current.ephemeralMessage?.message) {
      current = current.ephemeralMessage.message;
      continue;
    }
    if (current.viewOnceMessage?.message) {
      current = current.viewOnceMessage.message;
      continue;
    }
    if (current.viewOnceMessageV2?.message) {
      current = current.viewOnceMessageV2.message;
      continue;
    }
    if (current.viewOnceMessageV2Extension?.message) {
      current = current.viewOnceMessageV2Extension.message;
      continue;
    }
    if (current.documentWithCaptionMessage?.message) {
      current = current.documentWithCaptionMessage.message;
      continue;
    }
    if (current.editedMessage?.message) {
      wasEdited = true;
      current = current.editedMessage.message;
      continue;
    }
    if (current.lottieStickerMessage?.message) {
      current = current.lottieStickerMessage.message;
      continue;
    }
    if (current.audioStickerMessage?.message) {
      current = current.audioStickerMessage.message;
      continue;
    }
    if (current.groupMentionedMessage?.message) {
      current = current.groupMentionedMessage.message;
      continue;
    }
    if (current.associatedChildMessage?.message) {
      current = current.associatedChildMessage.message;
      continue;
    }
    break;
  }

  return { content: current, wasEdited };
}

function getContextInfo(content) {
  if (!content) return null;
  return (
    content.extendedTextMessage?.contextInfo ||
    content.imageMessage?.contextInfo ||
    content.stickerMessage?.contextInfo ||
    content.videoMessage?.contextInfo ||
    content.ptvMessage?.contextInfo ||
    content.audioMessage?.contextInfo ||
    content.documentMessage?.contextInfo ||
    content.buttonsResponseMessage?.contextInfo ||
    content.listResponseMessage?.contextInfo ||
    null
  );
}

function extractTextFromContent(content) {
  if (!content) return '';
  if (typeof content.conversation === 'string') return content.conversation;
  if (typeof content.extendedTextMessage?.text === 'string') return content.extendedTextMessage.text;
  if (typeof content.imageMessage?.caption === 'string') return content.imageMessage.caption;
  if (typeof content.videoMessage?.caption === 'string') return content.videoMessage.caption;
  if (typeof content.ptvMessage?.caption === 'string') return content.ptvMessage.caption;
  if (typeof content.documentMessage?.caption === 'string') return content.documentMessage.caption;
  if (typeof content.pollCreationMessage?.name === 'string') {
    const options = (content.pollCreationMessage.options || [])
      .map((o) => o.optionName)
      .filter(Boolean)
      .join(' | ');
    return `Poll: ${content.pollCreationMessage.name}${options ? ` [${options}]` : ''}`;
  }
  if (typeof content.pollCreationMessageV3?.name === 'string') {
    const options = (content.pollCreationMessageV3.options || [])
      .map((o) => o.optionName)
      .filter(Boolean)
      .join(' | ');
    return `Poll: ${content.pollCreationMessageV3.name}${options ? ` [${options}]` : ''}`;
  }
  return '';
}

function toSafeNumber(val) {
  if (val === null || val === undefined) return 0;
  if (typeof val === 'number') return Number.isFinite(val) ? val : 0;
  if (typeof val === 'bigint') return Number(val);
  if (typeof val === 'object' && typeof val.toNumber === 'function') {
    const n = val.toNumber();
    return Number.isFinite(n) ? n : 0;
  }
  const n = Number(val);
  return Number.isFinite(n) ? n : 0;
}

function toTimestampMs(rawTs) {
  if (!rawTs) return Date.now();
  if (typeof rawTs === 'number') return rawTs < 1e12 ? rawTs * 1000 : rawTs;
  if (typeof rawTs === 'bigint') {
    const num = Number(rawTs);
    return num < 1e12 ? num * 1000 : num;
  }
  if (typeof rawTs === 'object' && typeof rawTs.toNumber === 'function') {
    const num = rawTs.toNumber();
    return num < 1e12 ? num * 1000 : num;
  }
  const num = Number(rawTs);
  if (Number.isFinite(num) && num > 0) {
    return num < 1e12 ? num * 1000 : num;
  }
  return Date.now();
}

export function extractMessageInfo(msg) {
  if (!msg?.key) return null;

  const { content, wasEdited } = unwrapMessage(msg.message);
  const protocolMsg = content?.protocolMessage;

  // Type 0 = REVOKE (delete for everyone), Type 14 = MESSAGE_EDIT
  const isRevoke = protocolMsg?.type === 0;
  const isEditProtocol = protocolMsg?.type === 14;
  const targetContent = isEditProtocol
    ? unwrapMessage(protocolMsg?.editedMessage).content
    : content;

  const rawText = extractTextFromContent(targetContent);
  const text = cleanInvisible(rawText).trim();
  const contextInfo = getContextInfo(targetContent);
  const quotedRaw = unwrapMessage(contextInfo?.quotedMessage).content;
  const quotedText = cleanInvisible(extractTextFromContent(quotedRaw)).trim();

  const isForwarded =
    contextInfo?.isForwarded === true ||
    Number(contextInfo?.forwardingScore || 0) > 0 ||
    /^\[forwarded\]/i.test(text);

  const isPoll = Boolean(
    targetContent?.pollCreationMessage || targetContent?.pollCreationMessageV3
  );
  const isReaction = Boolean(targetContent?.reactionMessage);
  const docMsg = targetContent?.documentMessage || null;
  const hasDocument = Boolean(docMsg);
  const imgMsg = targetContent?.imageMessage || null;
  const hasImage = Boolean(imgMsg);
  const stickerMsg = targetContent?.stickerMessage || null;
  const hasSticker = Boolean(stickerMsg);
  const stickerAudioMsg = stickerMsg?.audioMessage || null;
  const hasStickerAudio = Boolean(stickerAudioMsg);
  const stickerAudioRawMsg = hasStickerAudio
    ? { key: { ...msg.key }, message: { audioMessage: stickerAudioMsg } }
    : null;
  const videoMsg = targetContent?.videoMessage || targetContent?.ptvMessage || null;
  const hasVideo = Boolean(videoMsg);
  const audioMsg = targetContent?.audioMessage || null;
  const hasAudio = Boolean(audioMsg);
  const quotedImgMsg = quotedRaw?.imageMessage || null;
  const hasQuotedImage = Boolean(quotedImgMsg);
  const quotedStickerMsg = quotedRaw?.stickerMessage || null;
  const hasQuotedSticker = Boolean(quotedStickerMsg);
  const quotedStickerAudioMsg = quotedStickerMsg?.audioMessage || null;
  const hasQuotedStickerAudio = Boolean(quotedStickerAudioMsg);
  const quotedVideoMsg = quotedRaw?.videoMessage || quotedRaw?.ptvMessage || null;
  const hasQuotedVideo = Boolean(quotedVideoMsg);
  const quotedAudioMsg = quotedRaw?.audioMessage || null;
  const hasQuotedAudio = Boolean(quotedAudioMsg);
  const quotedRawMsg =
    quotedRaw && contextInfo?.stanzaId
      ? {
          key: {
            remoteJid: msg.key.remoteJid,
            id: contextInfo.stanzaId,
            participant: contextInfo.participant,
            fromMe: false,
          },
          message: quotedRaw,
        }
      : null;
  const quotedStickerAudioRawMsg =
    hasQuotedStickerAudio && quotedRawMsg
      ? { key: { ...quotedRawMsg.key }, message: { audioMessage: quotedStickerAudioMsg } }
      : null;

  const senderPn = normalizeJid(msg.key.senderPn || msg.key.participantPn || '');
  const senderLid = normalizeJid(msg.key.senderLid || msg.key.participantLid || '');

  return {
    id: msg.key.id || '',
    remoteJid: normalizeJid(msg.key.remoteJid || ''),
    remoteJidAlt: normalizeJid(msg.key.remoteJidAlt || msg.key.senderPn || ''),
    fromMe: Boolean(msg.key.fromMe),
    participant: normalizeJid(msg.key.participant || msg.participant || msg.key.remoteJid || ''),
    participantAlt: normalizeJid(
      msg.key.participantAlt || msg.key.participantPn || msg.key.senderPn || ''
    ),
    senderPn,
    senderLid,
    pushName: msg.pushName || '',
    timestampMs: toTimestampMs(msg.messageTimestamp),
    text,
    isForwarded,
    isPoll,
    isReaction,
    isRevoke,
    revokedId: isRevoke ? protocolMsg?.key?.id || '' : '',
    isEdit: wasEdited || isEditProtocol,
    editedTargetId: isEditProtocol ? protocolMsg?.key?.id || '' : '',
    hasDocument,
    documentFileName: docMsg?.fileName || '',
    documentMimeType: docMsg?.mimetype || '',
    hasImage,
    imageMimeType: imgMsg?.mimetype || '',
    hasSticker,
    stickerMimeType: stickerMsg?.mimetype || 'image/webp',
    stickerIsAnimated: Boolean(stickerMsg?.isAnimated),
    hasStickerAudio,
    stickerAudioMimeType: stickerAudioMsg?.mimetype || 'audio/ogg',
    stickerAudioRawMsg,
    hasVideo,
    videoMimeType: videoMsg?.mimetype || 'video/mp4',
    videoSeconds: toSafeNumber(videoMsg?.seconds),
    videoFileLength: toSafeNumber(videoMsg?.fileLength),
    videoIsGif: Boolean(videoMsg?.gifPlayback),
    hasAudio,
    audioMimeType: audioMsg?.mimetype || 'audio/ogg',
    audioSeconds: toSafeNumber(audioMsg?.seconds),
    audioFileLength: toSafeNumber(audioMsg?.fileLength),
    audioIsPtt: Boolean(audioMsg?.ptt),
    hasQuotedImage,
    quotedImageMimeType: quotedImgMsg?.mimetype || '',
    hasQuotedSticker,
    quotedStickerMimeType: quotedStickerMsg?.mimetype || 'image/webp',
    quotedStickerIsAnimated: Boolean(quotedStickerMsg?.isAnimated),
    hasQuotedStickerAudio,
    quotedStickerAudioMimeType: quotedStickerAudioMsg?.mimetype || 'audio/ogg',
    quotedStickerAudioRawMsg,
    hasQuotedVideo,
    quotedVideoMimeType: quotedVideoMsg?.mimetype || 'video/mp4',
    quotedVideoFileLength: toSafeNumber(quotedVideoMsg?.fileLength),
    hasQuotedAudio,
    quotedAudioMimeType: quotedAudioMsg?.mimetype || 'audio/ogg',
    quotedAudioFileLength: toSafeNumber(quotedAudioMsg?.fileLength),
    quotedRawMsg,
    quotedText,
    quotedParticipant: normalizeJid(contextInfo?.participant || ''),
    quotedId: contextInfo?.stanzaId || '',
    mentionedJids: (contextInfo?.mentionedJid || []).map(normalizeJid),
    rawMessageKeys: Object.keys(msg.message || {}),
    unwrappedKeys: Object.keys(targetContent || {}),
    raw: msg,
  };
}

/**
 * Bersihkan payload quoted untuk media (imageMessage / videoMessage) sebelum dikirim via Baileys.
 * WhatsApp Desktop/Web kadang gagal merender balasan yang meng-quote imageMessage mentah berisi
 * scansSidecar, midQualityFileSha256, interactiveAnnotations, atau nested contextInfo.
 */
export function sanitizeQuotedForSend(quotedRaw) {
  if (!quotedRaw || !quotedRaw.key || !quotedRaw.message) return quotedRaw;
  const { content } = unwrapMessage(quotedRaw.message);
  if (!content) return quotedRaw;

  const img = content.imageMessage;
  if (img) {
    const cleanImg = {};
    for (const field of [
      'url',
      'mimetype',
      'caption',
      'fileSha256',
      'fileLength',
      'height',
      'width',
      'mediaKey',
      'fileEncSha256',
      'directPath',
      'jpegThumbnail',
    ]) {
      if (img[field] !== undefined && img[field] !== null) {
        cleanImg[field] = img[field];
      }
    }
    return {
      key: { ...quotedRaw.key },
      ...(quotedRaw.participant ? { participant: quotedRaw.participant } : {}),
      message: { imageMessage: cleanImg },
    };
  }

  const vidKey = content.videoMessage ? 'videoMessage' : content.ptvMessage ? 'ptvMessage' : null;
  const vid = vidKey ? content[vidKey] : null;
  if (vid) {
    const cleanVid = {};
    for (const field of [
      'url',
      'mimetype',
      'caption',
      'fileSha256',
      'fileLength',
      'seconds',
      'height',
      'width',
      'mediaKey',
      'fileEncSha256',
      'directPath',
      'jpegThumbnail',
      'gifPlayback',
    ]) {
      if (vid[field] !== undefined && vid[field] !== null) {
        cleanVid[field] = vid[field];
      }
    }
    return {
      key: { ...quotedRaw.key },
      ...(quotedRaw.participant ? { participant: quotedRaw.participant } : {}),
      message: { [vidKey]: cleanVid },
    };
  }

  const aud = content.audioMessage;
  if (aud) {
    const cleanAud = {};
    for (const field of [
      'url',
      'mimetype',
      'fileSha256',
      'fileLength',
      'seconds',
      'ptt',
      'mediaKey',
      'fileEncSha256',
      'directPath',
      'waveform',
    ]) {
      if (aud[field] !== undefined && aud[field] !== null) {
        cleanAud[field] = aud[field];
      }
    }
    return {
      key: { ...quotedRaw.key },
      ...(quotedRaw.participant ? { participant: quotedRaw.participant } : {}),
      message: { audioMessage: cleanAud },
    };
  }

  const stkr = content.stickerMessage;
  if (stkr && (stkr.audioMessage || stkr.contextInfo)) {
    const cleanStkr = {};
    for (const field of [
      'url',
      'fileSha256',
      'fileEncSha256',
      'mediaKey',
      'mimetype',
      'height',
      'width',
      'directPath',
      'fileLength',
      'isAnimated',
      'isLottie',
    ]) {
      if (stkr[field] !== undefined && stkr[field] !== null) {
        cleanStkr[field] = stkr[field];
      }
    }
    return {
      key: { ...quotedRaw.key },
      ...(quotedRaw.participant ? { participant: quotedRaw.participant } : {}),
      message: { stickerMessage: cleanStkr },
    };
  }

  return quotedRaw;
}
