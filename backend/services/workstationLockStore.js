/**
 * workstationLockStore.js
 *
 * Zero-Database-Touch Admin Screen Lock & Pause Duration Store.
 * Maintains authoritative per-workstation screen lock state in memory,
 * persists atomically to backend/data/workstation_locks.json, and broadcasts
 * immediate Server-Sent Events (SSE) lock/unlock notifications to student clients.
 */

const fs = require('fs');
const path = require('path');

const DATA_DIR = path.join(__dirname, '../data');
const DEFAULT_STORE_PATH = path.join(DATA_DIR, 'workstation_locks.json');

function normalizeIp(rawIp) {
    if (!rawIp) return '';
    return String(rawIp).replace(/^::ffff:/, '').trim();
}

function normalizeReg(rawReg) {
    if (!rawReg) return '';
    return String(rawReg).trim().toUpperCase();
}

function formatPausedDuration(ms) {
    const secs = Math.max(0, Math.round(ms / 1000));
    if (secs < 60) return `${secs}s`;
    const mins = Math.floor(secs / 60);
    const rem = secs % 60;
    return rem > 0 ? `${mins}m ${rem}s` : `${mins}m`;
}

class WorkstationLockStore {
    constructor(storePath = DEFAULT_STORE_PATH) {
        this.storePath = storePath;
        this.locks = new Map(); // keyed by nodeId
        this.subscribers = new Set();
        this._keepAliveTimer = null;
        this.loadFromDisk();
        this._startKeepAlive();
    }

    _startKeepAlive() {
        if (this._keepAliveTimer) return;
        this._keepAliveTimer = setInterval(() => {
            for (const sub of this.subscribers) {
                try {
                    sub.res.write(': keepalive\n\n');
                } catch (_) {
                    this.subscribers.delete(sub);
                }
            }
        }, 25000);
        if (typeof this._keepAliveTimer.unref === 'function') {
            this._keepAliveTimer.unref();
        }
    }

    loadFromDisk() {
        this.locks.clear();
        try {
            if (!fs.existsSync(this.storePath)) return;
            const raw = fs.readFileSync(this.storePath, 'utf8');
            if (!raw || !raw.trim()) return;
            const parsed = JSON.parse(raw);
            const entries = parsed && typeof parsed === 'object' ? (parsed.locks || parsed) : {};
            if (entries && typeof entries === 'object') {
                for (const [key, rec] of Object.entries(entries)) {
                    if (!rec || typeof rec !== 'object') continue;
                    const nodeId = rec.nodeId || key;
                    this.locks.set(nodeId, {
                        nodeId,
                        ip: normalizeIp(rec.ip),
                        studentReg: normalizeReg(rec.studentReg),
                        sessionId: rec.sessionId ?? null,
                        isLocked: Boolean(rec.isLocked),
                        lockedAt: typeof rec.lockedAt === 'number' ? rec.lockedAt : null,
                        totalPausedMs: Number(rec.totalPausedMs) || 0,
                        lastPauseOffsetMs: Number(rec.lastPauseOffsetMs) || 0,
                        lockSeq: Number(rec.lockSeq) || 0,
                        reason: rec.reason || 'Exam screen locked by invigilator',
                        lockedBy: rec.lockedBy || null,
                        unlockedBy: rec.unlockedBy || null,
                        unlockedAt: typeof rec.unlockedAt === 'number' ? rec.unlockedAt : null,
                        events: Array.isArray(rec.events) ? rec.events.slice(0, 25) : []
                    });
                }
            }
        } catch (err) {
            console.warn('⚠️ [WorkstationLockStore] Safe fallback on unreadable lock file:', err.message);
        }
    }

    saveToDisk() {
        try {
            const dir = path.dirname(this.storePath);
            if (!fs.existsSync(dir)) {
                fs.mkdirSync(dir, { recursive: true });
            }
            const serialized = {};
            for (const [nodeId, rec] of this.locks.entries()) {
                serialized[nodeId] = rec;
            }
            const payload = JSON.stringify({ updatedAt: new Date().toISOString(), locks: serialized }, null, 2);
            const tmpPath = `${this.storePath}.${process.pid}.${Date.now()}.tmp`;
            fs.writeFileSync(tmpPath, payload, 'utf8');
            try {
                fs.renameSync(tmpPath, this.storePath);
            } catch (_) {
                fs.writeFileSync(this.storePath, payload, 'utf8');
                try { fs.unlinkSync(tmpPath); } catch (__) {}
            }
        } catch (err) {
            console.warn('⚠️ [WorkstationLockStore] Could not persist lock file:', err.message);
        }
    }

    _pushEvent(rec, type, message, performedBy) {
        if (!Array.isArray(rec.events)) rec.events = [];
        const now = new Date();
        const eventObj = {
            id: `lockevt-${now.getTime()}-${Math.floor(Math.random() * 1000)}`,
            timestamp: now.toISOString(),
            time: now.toLocaleTimeString('en-US', { hour12: false }),
            type,
            message,
            performed_by: performedBy || 'ADMIN_INVIGILATOR',
            source: 'JSON_LOCK_STORE'
        };
        rec.events.unshift(eventObj);
        if (rec.events.length > 25) {
            rec.events = rec.events.slice(0, 25);
        }
        return eventObj;
    }

    /**
     * Locates an existing lock record by nodeId, studentReg, sessionId, or IP.
     */
    findRecord({ nodeId, ip, studentReg, sessionId } = {}) {
        if (nodeId && this.locks.has(nodeId)) {
            return this.locks.get(nodeId);
        }
        const normReg = normalizeReg(studentReg);
        if (normReg) {
            for (const rec of this.locks.values()) {
                if (rec.studentReg && rec.studentReg === normReg) return rec;
            }
        }
        if (sessionId !== undefined && sessionId !== null && String(sessionId).trim() !== '') {
            const targetSes = String(sessionId).trim();
            for (const rec of this.locks.values()) {
                if (rec.sessionId !== null && rec.sessionId !== undefined && String(rec.sessionId) === targetSes) {
                    return rec;
                }
            }
        }
        const normIp = normalizeIp(ip);
        if (normIp && normIp !== '127.0.0.1' && normIp !== '::1' && normIp !== 'localhost') {
            for (const rec of this.locks.values()) {
                if (rec.ip && rec.ip === normIp) return rec;
            }
        }
        return null;
    }

    computePauseSummary(rec, now = Date.now()) {
        if (!rec) {
            return {
                isLocked: false,
                lockedAt: null,
                totalPausedMs: 0,
                currentPausedMs: 0,
                effectivePausedMs: 0,
                lastPauseOffsetMs: 0,
                lockSeq: 0,
                reason: null,
                serverTime: now
            };
        }
        const currentPausedMs = rec.isLocked && rec.lockedAt ? Math.max(0, now - rec.lockedAt) : 0;
        const totalPausedMs = Number(rec.totalPausedMs) || 0;
        return {
            nodeId: rec.nodeId,
            isLocked: Boolean(rec.isLocked),
            lockedAt: rec.isLocked ? rec.lockedAt : null,
            totalPausedMs,
            currentPausedMs,
            effectivePausedMs: totalPausedMs + currentPausedMs,
            lastPauseOffsetMs: Number(rec.lastPauseOffsetMs) || 0,
            lockSeq: Number(rec.lockSeq) || 0,
            reason: rec.isLocked ? (rec.reason || 'Exam screen locked by invigilator') : null,
            serverTime: now
        };
    }

    getLockState(identifiers = {}) {
        const rec = this.findRecord(identifiers);
        return this.computePauseSummary(rec);
    }

    getAllRecords() {
        return Array.from(this.locks.values());
    }

    getNodeLockEvents(nodeId) {
        const rec = this.locks.get(nodeId);
        return rec && Array.isArray(rec.events) ? [...rec.events] : [];
    }

    lockWorkstation({ nodeId, ip = '', studentReg = '', sessionId = null, performedBy = 'CHIEF_INVIGILATOR', reason = 'Exam screen locked by invigilator' }) {
        if (!nodeId) {
            throw new Error('nodeId is required to lock workstation');
        }
        const now = Date.now();
        let rec = this.locks.get(nodeId);
        if (!rec) {
            rec = {
                nodeId,
                ip: normalizeIp(ip),
                studentReg: normalizeReg(studentReg),
                sessionId: sessionId ?? null,
                isLocked: false,
                lockedAt: null,
                totalPausedMs: 0,
                lastPauseOffsetMs: 0,
                lockSeq: 0,
                reason,
                lockedBy: null,
                unlockedBy: null,
                unlockedAt: null,
                events: []
            };
            this.locks.set(nodeId, rec);
        } else {
            if (ip) rec.ip = normalizeIp(ip);
            if (studentReg) rec.studentReg = normalizeReg(studentReg);
            if (sessionId !== undefined && sessionId !== null) rec.sessionId = sessionId;
        }

        // Idempotent: never reset lockedAt if already locked
        if (rec.isLocked) {
            this.saveToDisk();
            const state = this.computePauseSummary(rec, now);
            this._broadcastToTarget(rec, state);
            return { alreadyLocked: true, record: rec, state, event: null };
        }

        rec.isLocked = true;
        rec.lockedAt = now;
        rec.lockSeq = (Number(rec.lockSeq) || 0) + 1;
        rec.reason = reason || 'Exam screen locked by invigilator';
        rec.lockedBy = performedBy;
        rec.unlockedAt = null;

        const event = this._pushEvent(
            rec,
            'ADMIN_SCREEN_LOCK',
            `Exam screen locked by invigilator (${performedBy}) — timer and input frozen`,
            performedBy
        );

        this.saveToDisk();
        const state = this.computePauseSummary(rec, now);
        this._broadcastToTarget(rec, state);
        return { alreadyLocked: false, record: rec, state, event };
    }

    unlockWorkstation({ nodeId, ip = '', studentReg = '', sessionId = null, performedBy = 'CHIEF_INVIGILATOR' }) {
        const now = Date.now();
        const rec = this.findRecord({ nodeId, ip, studentReg, sessionId });
        if (!rec || !rec.isLocked) {
            return { wasLocked: false, pausedMs: 0, record: rec || null, state: this.computePauseSummary(rec, now), event: null };
        }

        const pausedMs = rec.lockedAt ? Math.max(0, now - rec.lockedAt) : 0;
        rec.totalPausedMs = (Number(rec.totalPausedMs) || 0) + pausedMs;
        rec.lastPauseOffsetMs = pausedMs;
        rec.isLocked = false;
        rec.lockedAt = null;
        rec.unlockedAt = now;
        rec.unlockedBy = performedBy;
        rec.lockSeq = (Number(rec.lockSeq) || 0) + 1;

        const event = this._pushEvent(
            rec,
            'ADMIN_SCREEN_UNLOCK',
            `Exam screen unlocked by invigilator (${performedBy}) — paused ${formatPausedDuration(pausedMs)} restored`,
            performedBy
        );

        this.saveToDisk();
        const state = this.computePauseSummary(rec, now);
        this._broadcastToTarget(rec, state);
        return { wasLocked: true, pausedMs, record: rec, state, event };
    }

    /**
     * Syncs candidate identity to an existing lock record or clears stale locks when
     * a new candidate takes over the workstation.
     */
    syncCandidateIdentity({ nodeId, ip = '', studentReg = '', sessionId = null }) {
        const rec = this.locks.get(nodeId);
        if (!rec) return null;

        const incomingReg = normalizeReg(studentReg);
        const sameCandidate = !incomingReg || !rec.studentReg || rec.studentReg === incomingReg;

        if (!sameCandidate) {
            this.clearSessionLock({ nodeId });
            return null;
        }

        let changed = false;
        if (ip && rec.ip !== normalizeIp(ip)) {
            rec.ip = normalizeIp(ip);
            changed = true;
        }
        if (incomingReg && rec.studentReg !== incomingReg) {
            rec.studentReg = incomingReg;
            changed = true;
        }
        if (sessionId !== undefined && sessionId !== null && rec.sessionId !== sessionId) {
            rec.sessionId = sessionId;
            changed = true;
        }
        if (changed) this.saveToDisk();
        return rec;
    }

    /**
     * Clears lock and accumulated pause counters once a candidate submits or logs out.
     */
    clearSessionLock({ nodeId, ip = '', studentReg = '', sessionId = null } = {}) {
        const rec = this.findRecord({ nodeId, ip, studentReg, sessionId });
        if (!rec) return false;

        const wasActive = rec.isLocked || rec.totalPausedMs > 0 || rec.lastPauseOffsetMs > 0;
        rec.isLocked = false;
        rec.lockedAt = null;
        rec.totalPausedMs = 0;
        rec.lastPauseOffsetMs = 0;
        rec.studentReg = '';
        rec.sessionId = null;
        rec.lockSeq = (Number(rec.lockSeq) || 0) + 1;

        if (wasActive) {
            this.saveToDisk();
            this._broadcastToTarget(rec, this.computePauseSummary(rec));
        }
        return true;
    }

    subscribe({ res, nodeId = '', ip = '', studentReg = '', sessionId = null }) {
        const sub = {
            id: `sse-${Date.now()}-${Math.floor(Math.random() * 100000)}`,
            res,
            nodeId: nodeId || '',
            ip: normalizeIp(ip),
            studentReg: normalizeReg(studentReg),
            sessionId: sessionId !== undefined && sessionId !== null ? String(sessionId) : ''
        };
        this.subscribers.add(sub);

        // Immediately send current lock state upon connection
        const current = this.getLockState({ nodeId: sub.nodeId, ip: sub.ip, studentReg: sub.studentReg, sessionId: sub.sessionId });
        this._writeSseEvent(sub, current);

        return () => {
            this.subscribers.delete(sub);
        };
    }

    _matchesSubscriber(rec, sub) {
        if (rec.studentReg && sub.studentReg && rec.studentReg === sub.studentReg) return true;
        if (rec.sessionId !== null && rec.sessionId !== undefined && sub.sessionId && String(rec.sessionId) === sub.sessionId) return true;
        if (rec.nodeId && sub.nodeId && rec.nodeId === sub.nodeId) return true;
        if (rec.ip && sub.ip && rec.ip === sub.ip && rec.ip !== '127.0.0.1' && rec.ip !== '::1') return true;
        return false;
    }

    _writeSseEvent(sub, payload) {
        try {
            sub.res.write(`event: lock_state\ndata: ${JSON.stringify(payload)}\n\n`);
            return true;
        } catch (_) {
            this.subscribers.delete(sub);
            return false;
        }
    }

    _broadcastToTarget(rec, state) {
        for (const sub of this.subscribers) {
            if (this._matchesSubscriber(rec, sub)) {
                this._writeSseEvent(sub, state);
            }
        }
    }

    /**
     * Broadcasts a live calculator policy change event across active SSE connections.
     */
    broadcastCalculatorPolicyUpdate(policyEntry) {
        if (!policyEntry || typeof policyEntry !== 'object') return 0;
        const payload = {
            type: 'CALCULATOR_POLICY_UPDATED',
            session: policyEntry.session || '2026/2027',
            term: policyEntry.term || '1st Term',
            className: policyEntry.class || policyEntry.className || 'ALL',
            class: policyEntry.class || policyEntry.className || 'ALL',
            subject: policyEntry.subject || '',
            assessmentSlot: policyEntry.assessmentType || policyEntry.assessmentSlot || 'midterm_ca',
            calculatorMode: policyEntry.calculatorMode || 'basic',
            updatedAt: policyEntry.updatedAt || new Date().toISOString()
        };
        let sentCount = 0;
        for (const sub of this.subscribers) {
            try {
                sub.res.write(`event: CALCULATOR_POLICY_UPDATED\ndata: ${JSON.stringify(payload)}\n\n`);
                sentCount++;
            } catch (_) {
                this.subscribers.delete(sub);
            }
        }
        return sentCount;
    }
}

module.exports = new WorkstationLockStore();
module.exports.WorkstationLockStore = WorkstationLockStore;
