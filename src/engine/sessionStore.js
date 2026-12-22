import fs from 'node:fs';
import path from 'node:path';
import { getListProgressScore } from './listParser.js';

const DEFAULT_STATE_PATH = path.resolve(process.cwd(), 'data', 'state.json');

export class SessionStore {
  constructor(filePath = DEFAULT_STATE_PATH) {
    this.filePath = filePath;
    this.state = {
      activeSession: null,
      history: [],
    };
    this.load();
  }

  load() {
    try {
      if (fs.existsSync(this.filePath)) {
        const parsed = JSON.parse(fs.readFileSync(this.filePath, 'utf-8'));
        if (parsed && typeof parsed === 'object') {
          this.state = {
            activeSession: parsed.activeSession || null,
            history: Array.isArray(parsed.history) ? parsed.history.slice(-50) : [],
          };
        }
      }
    } catch {
      this.state = { activeSession: null, history: [] };
    }
  }

  save() {
    try {
      const dir = path.dirname(this.filePath);
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }
      fs.writeFileSync(this.filePath, JSON.stringify(this.state, null, 2), 'utf-8');
    } catch {
      // Abaikan error tulis sementara agar bot tetap berjalan
    }
  }

  getActiveSession() {
    return this.state.activeSession;
  }

  openSession({ msgId, parsed, timestampMs, senderJid, groupJid = null, mode = null }) {
    if (this.state.activeSession) {
      this.state.history.push({
        id: this.state.activeSession.id,
        groupJid: this.state.activeSession.groupJid || null,
        mode: this.state.activeSession.mode || null,
        status: this.state.activeSession.status,
        openedAt: this.state.activeSession.openedAt,
        submittedAt: this.state.activeSession.submittedAt,
        targetSection: this.state.activeSession.targetSection,
        addedMembers: this.state.activeSession.addedMembers,
      });
      this.state.history = this.state.history.slice(-50);
    }

    const session = {
      id: `${msgId || 'sess'}_${timestampMs}`,
      groupJid,
      mode,
      triggerMsgId: msgId,
      openedBy: senderJid,
      openedAt: timestampMs,
      headerFingerprint: parsed.headerFingerprint,
      latestText: parsed.rawText,
      latestMsgId: msgId,
      latestProgressScore: getListProgressScore(parsed),
      status: 'OPEN', // OPEN | QUEUED | SUBMITTED | VERIFIED | OVERWRITTEN | FILTERED_OUT | CLOSED
      hardCapQuota: null,
      submittedAt: null,
      submittedMsgId: null,
      targetSection: null,
      addedMembers: [],
      optOutMembers: [],
      autoCorrectCount: 0,
      lastSenderWasSelf: false,
      updatedAt: Date.now(),
    };

    this.state.activeSession = session;
    this.save();
    return session;
  }

  updateSnapshot({ msgId, text, parsed, fromSelf = false, force = false }) {
    const session = this.state.activeSession;
    if (!session) return null;

    const newScore = getListProgressScore(parsed);
    const shouldReplace =
      force ||
      newScore >= session.latestProgressScore ||
      text.includes('FULL') ||
      /\bstop\b/i.test(text);

    if (shouldReplace) {
      session.latestText = text;
      session.latestMsgId = msgId;
      session.latestProgressScore = newScore;
      session.lastSenderWasSelf = fromSelf;
      session.updatedAt = Date.now();
      this.save();
    }

    return session;
  }

  setStatus(status, extra = {}) {
    const session = this.state.activeSession;
    if (!session) return null;
    session.status = status;
    Object.assign(session, extra, { updatedAt: Date.now() });
    this.save();
    return session;
  }

  addOptOutMembers(names = []) {
    const session = this.state.activeSession;
    if (!session || !Array.isArray(names) || names.length === 0) return session;
    const current = new Set(session.optOutMembers || []);
    for (const n of names) {
      if (n) current.add(n);
    }
    session.optOutMembers = Array.from(current);
    session.updatedAt = Date.now();
    this.save();
    return session;
  }

  closeSession(reason = 'CLOSED') {
    const session = this.state.activeSession;
    if (!session) return null;
    session.status = 'CLOSED';
    session.closeReason = reason;
    session.updatedAt = Date.now();
    this.save();
    return session;
  }
}
