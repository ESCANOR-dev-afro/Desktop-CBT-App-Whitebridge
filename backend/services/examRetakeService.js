/**
 * examRetakeService.js
 *
 * Zero-Database-Touch Per-Student Retake / 2nd Sitting State & Archive Store.
 * Stores retake grants, chronological sitting archives (1st, 2nd, Nth),
 * official score-selection policies ("best" | "latest" | "first"), and
 * isolated in-progress retake sessions in standalone JSON
 * (backend/data/exam_retakes.json), leaving backend/cbt_database.db untouched.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { normalizeSubjectName } = require('./calculatorPolicyService');
const workstationLockStore = require('./workstationLockStore');

const DATA_DIR = path.join(__dirname, '../data');
const DEFAULT_STORE_PATH = path.join(DATA_DIR, 'exam_retakes.json');
const VALID_POLICIES = ['best', 'latest', 'first'];
const DEFAULT_POLICY = 'best';

function normalizeRegNumber(rawReg) {
    if (!rawReg) return '';
    return String(rawReg).trim().toUpperCase();
}

function normalizeSlot(rawSlot, allowNull = false) {
    if (rawSlot === null || rawSlot === undefined || rawSlot === '') {
        return allowNull ? null : 'welcome_test';
    }
    const clean = String(rawSlot).trim().toLowerCase();
    if (!clean || clean === 'all' || clean === 'all slots') {
        return allowNull ? null : 'welcome_test';
    }
    if (clean.includes('welcome') || clean.includes('mock') || clean === '1' || clean.startsWith('1.') || clean.startsWith('1 -') || clean.startsWith('1:')) {
        return 'welcome_test';
    }
    if (clean.includes('mid-term') || clean.includes('midterm') || clean.includes('mid_term') || clean === 'ca' || clean === 'ca_test' || clean.includes('mid-term ca') || clean === '2' || clean.startsWith('2.') || clean.startsWith('2 -') || clean.startsWith('2:')) {
        return 'midterm_ca';
    }
    if (clean.includes('custom') || clean === '4' || clean.startsWith('4.') || clean.startsWith('4 -') || clean.startsWith('4:')) {
        return 'custom_assessment';
    }
    if (clean.includes('terminal') || clean.includes('examination') || clean.includes('exam') || clean === '3' || clean.startsWith('3.') || clean.startsWith('3 -') || clean.startsWith('3:')) {
        return 'examination';
    }
    return clean;
}

function normalizePolicy(rawPolicy, strict = false) {
    const clean = String(rawPolicy || '').trim().toLowerCase();
    if (VALID_POLICIES.includes(clean)) return clean;
    if (strict) {
        throw new Error(`Invalid retake policy "${rawPolicy}". Expected one of: ${VALID_POLICIES.join(', ')}.`);
    }
    return DEFAULT_POLICY;
}

function getClassVariations(rawClass) {
    if (!rawClass || typeof rawClass !== 'string') return [];
    const exact = rawClass.trim();
    if (!exact) return [];

    const stream = exact.replace(/\s+(Gold|Silver|Diamond|Green|Blue|Red|Yellow|Purple|Bronze|Ruby|Emerald|Pearl|[A-D])$/i, '').trim();
    const base = stream.replace(/\s+(Science|Art|Commercial)$/i, '').trim();

    return Array.from(new Set([exact, stream, base].filter(Boolean)));
}

function buildStudentKey({
    session = '2026/2027',
    term = '1st Term',
    subject = '',
    assessmentSlot = 'welcome_test',
    regNumber = ''
} = {}) {
    const normSession = String(session || '2026/2027').trim().toLowerCase() || '2026/2027';
    const normTerm = String(term || '1st Term').trim().toLowerCase() || '1st term';
    const normSub = normalizeSubjectName(String(subject || '')).toLowerCase();
    const normSlot = normalizeSlot(assessmentSlot);
    const normReg = normalizeRegNumber(regNumber);
    return `${normSession}|${normTerm}|${normSub}|${normSlot}|${normReg}`;
}

function buildScopePolicyKey({
    session = '2026/2027',
    term = '1st Term',
    className = 'ALL',
    subject = '',
    assessmentSlot = 'welcome_test'
} = {}) {
    const normSession = String(session || '2026/2027').trim().toLowerCase() || '2026/2027';
    const normTerm = String(term || '1st Term').trim().toLowerCase() || '1st term';
    const normClass = String(className || 'ALL').trim().toLowerCase() || 'all';
    const normSub = normalizeSubjectName(String(subject || '')).toLowerCase();
    const normSlot = normalizeSlot(assessmentSlot);
    return `${normSession}|${normTerm}|${normClass}|${normSub}|${normSlot}`;
}

function generateRetakeSessionId() {
    return `RETAKE-${crypto.randomBytes(6).toString('hex').toUpperCase()}`;
}

function isRetakeSessionId(sessionId) {
    return typeof sessionId === 'string' && sessionId.trim().toUpperCase().startsWith('RETAKE-');
}

function computeOfficialResult(sittings = [], policy = DEFAULT_POLICY) {
    if (!Array.isArray(sittings) || sittings.length === 0) return null;

    const cleanPolicy = normalizePolicy(policy, false);
    const normalizeSitting = (s) => {
        const score = Number(s?.score ?? 0);
        const totalQuestions = Math.max(1, Number(s?.obtainableMarks || s?.totalQuestions || 1));
        const pct = typeof s?.percentage === 'number'
            ? Number(s.percentage.toFixed(1))
            : Number(((score / totalQuestions) * 100).toFixed(1));
        return {
            sittingNumber: Number(s?.sittingNumber || 1),
            score,
            totalQuestions: Number(s?.totalQuestions || totalQuestions),
            obtainableMarks: totalQuestions,
            percentage: pct,
            submittedAt: s?.submittedAt || null,
            source: s?.source || 'archive',
            sessionId: s?.sessionId ?? null
        };
    };

    const list = sittings.map(normalizeSitting);
    let chosen = list[0];

    if (cleanPolicy === 'first') {
        chosen = list[0];
    } else if (cleanPolicy === 'latest') {
        chosen = list[list.length - 1];
    } else {
        // 'best': highest score when question count matches; otherwise highest normalized percentage
        chosen = list[0];
        for (let i = 1; i < list.length; i++) {
            const candidate = list[i];
            if (candidate.totalQuestions === chosen.totalQuestions) {
                if (candidate.score >= chosen.score) {
                    chosen = candidate;
                }
            } else if (
                candidate.percentage > chosen.percentage ||
                (candidate.percentage === chosen.percentage && candidate.score >= chosen.score)
            ) {
                chosen = candidate;
            }
        }
    }

    return {
        policy: cleanPolicy,
        officialScore: chosen.score,
        officialTotal: chosen.obtainableMarks || chosen.totalQuestions,
        officialTotalQuestions: chosen.totalQuestions,
        officialPercentage: chosen.percentage,
        selectedSittingNumber: chosen.sittingNumber,
        selectedSource: chosen.source
    };
}

function gradeRetakeAnswersFromSession(activeRetakeSession) {
    if (!activeRetakeSession) {
        return { score: 0, totalQuestions: 0, obtainableMarks: 0, percentage: 0 };
    }
    const answers = activeRetakeSession.answers && typeof activeRetakeSession.answers === 'object'
        ? activeRetakeSession.answers
        : {};
    const optionMap = activeRetakeSession.optionMapping && typeof activeRetakeSession.optionMapping === 'object'
        ? activeRetakeSession.optionMapping
        : {};
    const marksMap = activeRetakeSession.marksMap && typeof activeRetakeSession.marksMap === 'object'
        ? activeRetakeSession.marksMap
        : {};
    const delivered = Array.isArray(activeRetakeSession.deliveredQuestions)
        ? activeRetakeSession.deliveredQuestions
        : [];

    let totalObtainable = 0;
    for (const q of delivered) {
        const m = Number(marksMap[String(q.id)] ?? 1);
        totalObtainable += (!isNaN(m) && m > 0) ? m : 1;
    }
    if (totalObtainable <= 0) {
        totalObtainable = delivered.length || Number(activeRetakeSession.obtainableMarks || 1);
    }

    let score = 0;
    for (const [qId, selectedKey] of Object.entries(answers)) {
        if (!selectedKey) continue;
        const normalizedKey = String(selectedKey).trim().toUpperCase();
        const mapping = optionMap[String(qId)];
        if (mapping && mapping.correctKey && normalizedKey === String(mapping.correctKey).trim().toUpperCase()) {
            const qMarks = Number(marksMap[String(qId)] ?? 1);
            score += (!isNaN(qMarks) && qMarks > 0) ? qMarks : 1;
        }
    }

    const percentage = totalObtainable > 0
        ? Number(((score / totalObtainable) * 100).toFixed(1))
        : 0;

    return {
        score,
        totalQuestions: delivered.length || totalObtainable,
        obtainableMarks: totalObtainable,
        percentage
    };
}

class ExamRetakeService {
    constructor(storePath = DEFAULT_STORE_PATH) {
        this.storePath = storePath;
        this.records = new Map();
        this.scopePolicies = new Map();
        this.activeSessionIndex = new Map(); // retakeSessionId -> recordKey
        this.loadFromDisk();
    }

    loadFromDisk() {
        this.records.clear();
        this.scopePolicies.clear();
        this.activeSessionIndex.clear();

        try {
            if (!fs.existsSync(this.storePath)) return;
            const raw = fs.readFileSync(this.storePath, 'utf8');
            if (!raw || !raw.trim()) return;
            const parsed = JSON.parse(raw);
            if (!parsed || typeof parsed !== 'object') return;

            const loadedPolicies = parsed.scopePolicies && typeof parsed.scopePolicies === 'object' ? parsed.scopePolicies : {};
            for (const [k, entry] of Object.entries(loadedPolicies)) {
                if (!entry || typeof entry !== 'object') continue;
                this.scopePolicies.set(k, {
                    key: k,
                    session: entry.session || '2026/2027',
                    term: entry.term || '1st Term',
                    className: entry.className || 'ALL',
                    subject: entry.subject || '',
                    assessmentSlot: normalizeSlot(entry.assessmentSlot),
                    policy: normalizePolicy(entry.policy, false),
                    updatedAt: entry.updatedAt || null,
                    updatedBy: entry.updatedBy || 'ADMIN'
                });
            }

            const loadedRecords = parsed.records && typeof parsed.records === 'object' ? parsed.records : {};
            for (const [k, rec] of Object.entries(loadedRecords)) {
                if (!rec || typeof rec !== 'object') continue;
                const cleanRec = {
                    key: k,
                    regNumber: normalizeRegNumber(rec.regNumber),
                    studentId: rec.studentId ?? null,
                    className: rec.className || '',
                    subject: normalizeSubjectName(rec.subject || '') || rec.subject || '',
                    assessmentSlot: normalizeSlot(rec.assessmentSlot),
                    session: rec.session || '2026/2027',
                    term: rec.term || '1st Term',
                    retakeAllowed: Boolean(rec.retakeAllowed),
                    grantedBy: rec.grantedBy || null,
                    grantedAt: rec.grantedAt || null,
                    reason: rec.reason || '',
                    policyOverride: rec.policyOverride ? normalizePolicy(rec.policyOverride, false) : null,
                    activeRetakeSession: rec.activeRetakeSession || null,
                    sittings: Array.isArray(rec.sittings) ? rec.sittings : [],
                    updatedAt: rec.updatedAt || null
                };
                this.records.set(k, cleanRec);
                if (cleanRec.activeRetakeSession && cleanRec.activeRetakeSession.retakeSessionId) {
                    this.activeSessionIndex.set(cleanRec.activeRetakeSession.retakeSessionId, k);
                }
            }
        } catch (err) {
            console.warn('⚠️ [ExamRetakeService] Safe fallback on unreadable retake store:', err.message);
        }
    }

    saveToDisk() {
        try {
            const dir = path.dirname(this.storePath);
            if (!fs.existsSync(dir)) {
                fs.mkdirSync(dir, { recursive: true });
            }

            const serializedRecords = {};
            for (const [k, val] of this.records.entries()) {
                serializedRecords[k] = val;
            }

            const serializedPolicies = {};
            for (const [k, val] of this.scopePolicies.entries()) {
                serializedPolicies[k] = val;
            }

            const payload = JSON.stringify({
                version: 1,
                defaultPolicy: DEFAULT_POLICY,
                updatedAt: new Date().toISOString(),
                scopePolicies: serializedPolicies,
                records: serializedRecords
            }, null, 2);

            const tmpPath = `${this.storePath}.${process.pid}.${Date.now()}.tmp`;
            fs.writeFileSync(tmpPath, payload, 'utf8');
            try {
                fs.renameSync(tmpPath, this.storePath);
            } catch (_) {
                fs.writeFileSync(this.storePath, payload, 'utf8');
                try { fs.unlinkSync(tmpPath); } catch (__) {}
            }
        } catch (err) {
            console.error('❌ [ExamRetakeService] Error saving retake store:', err.message);
        }
    }

    getScopePolicy({
        session = '2026/2027',
        term = '1st Term',
        className = 'ALL',
        subject = '',
        assessmentSlot = 'welcome_test'
    } = {}) {
        const canonicalSubject = normalizeSubjectName(String(subject || ''));
        const normSlot = normalizeSlot(assessmentSlot);
        if (!canonicalSubject) {
            return { policy: DEFAULT_POLICY, isDefault: true };
        }

        const candidateClasses = [...getClassVariations(className), 'ALL', ''];
        for (const cls of candidateClasses) {
            const key = buildScopePolicyKey({
                session,
                term,
                className: cls || 'ALL',
                subject: canonicalSubject,
                assessmentSlot: normSlot
            });
            if (this.scopePolicies.has(key)) {
                return {
                    ...this.scopePolicies.get(key),
                    isDefault: false
                };
            }
        }
        return {
            session,
            term,
            className: className || 'ALL',
            subject: canonicalSubject,
            assessmentSlot: normSlot,
            policy: DEFAULT_POLICY,
            isDefault: true
        };
    }

    resolveEffectivePolicy(record, classNameOverride = null) {
        if (record && record.policyOverride) {
            return normalizePolicy(record.policyOverride, false);
        }
        if (record) {
            const scopeEntry = this.getScopePolicy({
                session: record.session,
                term: record.term,
                className: classNameOverride || record.className || 'ALL',
                subject: record.subject,
                assessmentSlot: record.assessmentSlot
            });
            return scopeEntry.policy || DEFAULT_POLICY;
        }
        return DEFAULT_POLICY;
    }

    /**
     * Checks whether an activeRetakeSession has expired (respecting active workstation lock pauses).
     * If expired, auto-grades and finalizes it cleanly into sittings so no session hangs.
     */
    finalizeExpiredActiveSessionIfNeeded(record) {
        if (!record || !record.activeRetakeSession) return false;
        const active = record.activeRetakeSession;
        const expiresAtMs = new Date(active.expiresAt).getTime();
        if (!Number.isFinite(expiresAtMs)) return false;

        const lockState = workstationLockStore.getLockState({
            ip: active.workstationIp || '',
            studentReg: record.regNumber,
            sessionId: active.retakeSessionId
        });

        // While exam screen is locked by an invigilator, timer is frozen — never expire
        if (lockState && lockState.isLocked) {
            return false;
        }

        const pausedMs = Number(lockState?.effectivePausedMs) || 0;
        if (Date.now() < expiresAtMs + pausedMs) {
            return false;
        }

        const graded = gradeRetakeAnswersFromSession(active);
        const nextSittingNum = Number(active.sittingNumber || (record.sittings.length + 1));
        record.sittings.push({
            sittingNumber: nextSittingNum,
            score: graded.score,
            totalQuestions: graded.totalQuestions,
            obtainableMarks: graded.obtainableMarks,
            percentage: graded.percentage,
            submittedAt: new Date().toISOString(),
            source: 'retake_expired',
            sessionId: active.retakeSessionId
        });
        this.activeSessionIndex.delete(active.retakeSessionId);
        record.activeRetakeSession = null;
        record.retakeAllowed = false;
        record.updatedAt = new Date().toISOString();
        this.saveToDisk();
        return true;
    }

    getRecord({
        session = '2026/2027',
        term = '1st Term',
        subject = '',
        assessmentSlot = 'welcome_test',
        regNumber = ''
    } = {}) {
        const normReg = normalizeRegNumber(regNumber);
        const canonicalSubject = normalizeSubjectName(String(subject || ''));
        if (!normReg || !canonicalSubject) return null;

        const key = buildStudentKey({
            session,
            term,
            subject: canonicalSubject,
            assessmentSlot,
            regNumber: normReg
        });
        const rec = this.records.get(key) || null;
        if (rec) {
            this.finalizeExpiredActiveSessionIfNeeded(rec);
        }
        return rec;
    }

    getRecordByRetakeSessionId(sessionId) {
        if (!sessionId) return null;
        const key = this.activeSessionIndex.get(String(sessionId).trim());
        if (!key) return null;
        const rec = this.records.get(key) || null;
        if (rec) {
            this.finalizeExpiredActiveSessionIfNeeded(rec);
        }
        return rec && rec.activeRetakeSession && rec.activeRetakeSession.retakeSessionId === String(sessionId).trim()
            ? rec
            : null;
    }

    getActiveRetakeSessionForStudent({ studentId = null, regNumber = '' } = {}) {
        const normReg = normalizeRegNumber(regNumber);
        const numericId = studentId ? parseInt(studentId, 10) : null;

        for (const rec of this.records.values()) {
            if (!rec || !rec.activeRetakeSession) continue;
            const regMatches = normReg && rec.regNumber === normReg;
            const idMatches = numericId && rec.studentId && parseInt(rec.studentId, 10) === numericId;
            if (!regMatches && !idMatches) continue;

            const expired = this.finalizeExpiredActiveSessionIfNeeded(rec);
            if (!expired && rec.activeRetakeSession) {
                return rec;
            }
        }
        return null;
    }

    /**
     * Grants a retake (2nd/next sitting) to a specific student + subject + slot.
     * Archives Sitting 1 snapshot if not yet archived. Idempotent on double-click.
     */
    grantRetake({
        session = '2026/2027',
        term = '1st Term',
        className = '',
        subject = '',
        assessmentSlot = 'welcome_test',
        regNumber = '',
        studentId = null,
        firstSitting = null,
        grantedBy = 'ADMIN',
        reason = ''
    } = {}) {
        const normReg = normalizeRegNumber(regNumber);
        const canonicalSubject = normalizeSubjectName(String(subject || ''));
        const normSlot = normalizeSlot(assessmentSlot);
        if (!normReg || !canonicalSubject) {
            throw new Error('regNumber and subject are required to grant a retake.');
        }

        const key = buildStudentKey({
            session,
            term,
            subject: canonicalSubject,
            assessmentSlot: normSlot,
            regNumber: normReg
        });

        let rec = this.records.get(key);
        const nowIso = new Date().toISOString();

        if (!rec) {
            rec = {
                key,
                regNumber: normReg,
                studentId: studentId ?? null,
                className: String(className || '').trim(),
                subject: canonicalSubject,
                assessmentSlot: normSlot,
                session: String(session || '2026/2027').trim(),
                term: String(term || '1st Term').trim(),
                retakeAllowed: false,
                grantedBy,
                grantedAt: nowIso,
                reason: String(reason || '').trim(),
                policyOverride: null,
                activeRetakeSession: null,
                sittings: [],
                updatedAt: nowIso
            };
            this.records.set(key, rec);
        } else {
            this.finalizeExpiredActiveSessionIfNeeded(rec);
            if (studentId && !rec.studentId) rec.studentId = studentId;
            if (className && !rec.className) rec.className = String(className).trim();
        }

        // Archive 1st sitting snapshot once if sittings array is empty
        if (rec.sittings.length === 0 && firstSitting && firstSitting.score !== null && firstSitting.score !== undefined) {
            const sScore = Number(firstSitting.score);
            const sTotalQ = Math.max(1, Number(firstSitting.totalQuestions || firstSitting.obtainableMarks || 10));
            const sObtainable = Math.max(1, Number(firstSitting.obtainableMarks || sTotalQ));
            const sPct = Number(((sScore / sObtainable) * 100).toFixed(1));
            rec.sittings.push({
                sittingNumber: 1,
                score: sScore,
                totalQuestions: sTotalQ,
                obtainableMarks: sObtainable,
                percentage: sPct,
                submittedAt: firstSitting.submittedAt || nowIso,
                source: 'archive',
                sessionId: firstSitting.sessionId ?? null
            });
        }

        // Idempotency guard: if already allowed or active retake is running, keep current pending state cleanly
        if (rec.retakeAllowed || rec.activeRetakeSession) {
            this.saveToDisk();
            return { record: rec, alreadyPending: true };
        }

        rec.retakeAllowed = true;
        rec.grantedBy = grantedBy || 'ADMIN';
        rec.grantedAt = nowIso;
        if (reason) rec.reason = String(reason).trim();
        rec.updatedAt = nowIso;

        this.saveToDisk();
        return { record: rec, alreadyPending: false };
    }

    /**
     * Revokes a pending or active unsubmitted retake, keeping Sitting 1 untouched.
     */
    revokeRetake({
        session = '2026/2027',
        term = '1st Term',
        subject = '',
        assessmentSlot = 'welcome_test',
        regNumber = ''
    } = {}) {
        const rec = this.getRecord({ session, term, subject, assessmentSlot, regNumber });
        if (!rec) return null;

        if (rec.activeRetakeSession && rec.activeRetakeSession.retakeSessionId) {
            this.activeSessionIndex.delete(rec.activeRetakeSession.retakeSessionId);
        }
        rec.activeRetakeSession = null;
        rec.retakeAllowed = false;
        rec.updatedAt = new Date().toISOString();
        this.saveToDisk();
        return rec;
    }

    /**
     * Sets official score policy ("best" | "latest" | "first") per student or per class/subject/slot scope.
     */
    setPolicy({
        session = '2026/2027',
        term = '1st Term',
        className = 'ALL',
        subject = '',
        assessmentSlot = 'welcome_test',
        regNumber = null,
        policy,
        updatedBy = 'ADMIN'
    } = {}) {
        const validatedPolicy = normalizePolicy(policy, true);
        const canonicalSubject = normalizeSubjectName(String(subject || ''));
        if (!canonicalSubject) {
            throw new Error('subject is required to update official retake score policy.');
        }
        const normSlot = normalizeSlot(assessmentSlot);
        const nowIso = new Date().toISOString();

        if (regNumber) {
            const rec = this.getRecord({ session, term, subject: canonicalSubject, assessmentSlot: normSlot, regNumber });
            if (!rec) {
                throw new Error(`No retake record found for student "${regNumber}" in ${canonicalSubject} [${normSlot}].`);
            }
            rec.policyOverride = validatedPolicy;
            rec.updatedAt = nowIso;
            this.saveToDisk();
            return { scope: 'student', policy: validatedPolicy, record: rec };
        }

        const normSession = String(session || '2026/2027').trim() || '2026/2027';
        const normTerm = String(term || '1st Term').trim() || '1st Term';
        const normClass = className ? String(className).trim() : 'ALL';
        const scopeKey = buildScopePolicyKey({
            session: normSession,
            term: normTerm,
            className: normClass,
            subject: canonicalSubject,
            assessmentSlot: normSlot
        });

        this.scopePolicies.set(scopeKey, {
            key: scopeKey,
            session: normSession,
            term: normTerm,
            className: normClass,
            subject: canonicalSubject,
            assessmentSlot: normSlot,
            policy: validatedPolicy,
            updatedAt: nowIso,
            updatedBy
        });

        // Clear matching per-student overrides so the scope-wide selector updates the entire broadsheet consistently
        const clsLower = normClass.toLowerCase();
        for (const rec of this.records.values()) {
            const matchesScope =
                rec.session.toLowerCase() === normSession.toLowerCase() &&
                rec.term.toLowerCase() === normTerm.toLowerCase() &&
                rec.subject.toLowerCase() === canonicalSubject.toLowerCase() &&
                rec.assessmentSlot === normSlot &&
                (clsLower === 'all' ||
                    (rec.className && (
                        rec.className.toLowerCase() === clsLower ||
                        rec.className.toLowerCase().startsWith(`${clsLower} `)
                    )));
            if (matchesScope) {
                rec.policyOverride = null;
                rec.updatedAt = nowIso;
            }
        }

        this.saveToDisk();
        return { scope: 'group', key: scopeKey, policy: validatedPolicy };
    }

    /**
     * Initializes a new in-progress retake sitting inside exam_retakes.json (Zero SQL writes).
     */
    startRetakeSession({
        session = '2026/2027',
        term = '1st Term',
        subject = '',
        assessmentSlot = 'welcome_test',
        regNumber = '',
        studentId = null,
        durationMinutes = 15,
        deliveredQuestions = [],
        optionMapping = {},
        marksMap = {},
        workstationIp = '127.0.0.1'
    } = {}) {
        const rec = this.getRecord({ session, term, subject, assessmentSlot, regNumber });
        if (!rec || !rec.retakeAllowed) {
            return null;
        }
        if (studentId && !rec.studentId) rec.studentId = studentId;

        if (rec.activeRetakeSession) {
            return rec;
        }

        const retakeSessionId = generateRetakeSessionId();
        const now = new Date();
        const durMins = Math.max(1, Number(durationMinutes) || 15);
        const expiresAt = new Date(now.getTime() + durMins * 60 * 1000);
        const sittingNumber = (rec.sittings?.length || 0) + 1;

        rec.activeRetakeSession = {
            retakeSessionId,
            sittingNumber,
            startedAt: now.toISOString(),
            expiresAt: expiresAt.toISOString(),
            durationMinutes: durMins,
            currentQuestionIndex: 0,
            deliveredQuestions,
            optionMapping,
            marksMap,
            answers: {},
            workstationIp: String(workstationIp || '').replace(/^::ffff:/, '').trim()
        };
        rec.updatedAt = now.toISOString();
        this.activeSessionIndex.set(retakeSessionId, rec.key);
        this.saveToDisk();
        return rec;
    }

    saveRetakeProgress({
        sessionId = null,
        regNumber = '',
        studentId = null,
        subject = '',
        assessmentSlot = null,
        questionId = null,
        selectedOption = undefined,
        answers = null,
        currentQuestionIndex = undefined
    } = {}) {
        let rec = sessionId ? this.getRecordByRetakeSessionId(sessionId) : null;
        if (!rec && (regNumber || studentId)) {
            const candidate = this.getActiveRetakeSessionForStudent({ studentId, regNumber });
            if (candidate && (!subject || candidate.subject.toLowerCase() === normalizeSubjectName(subject).toLowerCase())) {
                if (!assessmentSlot || candidate.assessmentSlot === normalizeSlot(assessmentSlot)) {
                    rec = candidate;
                }
            }
        }
        if (!rec || !rec.activeRetakeSession) return null;

        const active = rec.activeRetakeSession;
        if (!active.answers || typeof active.answers !== 'object') {
            active.answers = {};
        }

        if (answers) {
            if (Array.isArray(answers)) {
                for (const item of answers) {
                    const qid = item.question_id ?? item.questionId;
                    const opt = item.selected_option ?? item.selectedOption;
                    if (qid === undefined || qid === null) continue;
                    if (opt === null || opt === '') {
                        delete active.answers[String(qid)];
                    } else if (opt) {
                        const cleanOpt = String(opt).trim().toUpperCase();
                        if (['A', 'B', 'C', 'D'].includes(cleanOpt)) {
                            active.answers[String(qid)] = cleanOpt;
                        }
                    }
                }
            } else if (typeof answers === 'object') {
                for (const [qid, opt] of Object.entries(answers)) {
                    if (opt === null || opt === '') {
                        delete active.answers[String(qid)];
                    } else if (opt) {
                        const cleanOpt = String(opt).trim().toUpperCase();
                        if (['A', 'B', 'C', 'D'].includes(cleanOpt)) {
                            active.answers[String(qid)] = cleanOpt;
                        }
                    }
                }
            }
        }

        if (questionId !== null && questionId !== undefined && selectedOption !== undefined) {
            if (selectedOption === null || selectedOption === '') {
                delete active.answers[String(questionId)];
            } else {
                const cleanOpt = String(selectedOption).trim().toUpperCase();
                if (['A', 'B', 'C', 'D'].includes(cleanOpt)) {
                    active.answers[String(questionId)] = cleanOpt;
                }
            }
        }

        if (currentQuestionIndex !== undefined && currentQuestionIndex !== null) {
            const idx = parseInt(currentQuestionIndex, 10);
            if (!isNaN(idx) && idx >= 0) {
                active.currentQuestionIndex = idx;
            }
        }

        rec.updatedAt = new Date().toISOString();
        this.saveToDisk();
        return rec;
    }

    /**
     * Finalizes a submitted retake sitting and clears retakeAllowed/activeRetakeSession.
     */
    completeRetakeSitting({
        sessionId = null,
        session = '2026/2027',
        term = '1st Term',
        subject = '',
        assessmentSlot = 'welcome_test',
        regNumber = '',
        studentId = null,
        answers = null,
        score = null,
        totalQuestions = null,
        obtainableMarks = null
    } = {}) {
        let rec = sessionId ? this.getRecordByRetakeSessionId(sessionId) : null;
        if (!rec && regNumber && subject) {
            rec = this.getRecord({ session, term, subject, assessmentSlot, regNumber });
        }
        if (!rec && (regNumber || studentId)) {
            const active = this.getActiveRetakeSessionForStudent({ studentId, regNumber });
            if (active && (!subject || active.subject.toLowerCase() === normalizeSubjectName(subject).toLowerCase())) {
                rec = active;
            }
        }
        if (!rec) return null;

        if (rec.activeRetakeSession && answers && typeof answers === 'object') {
            rec.activeRetakeSession.answers = { ...rec.activeRetakeSession.answers, ...answers };
        }

        let finalScore = score;
        let finalTotalQ = totalQuestions;
        let finalObtainable = obtainableMarks;

        if (finalScore === null || finalScore === undefined) {
            if (rec.activeRetakeSession) {
                const graded = gradeRetakeAnswersFromSession(rec.activeRetakeSession);
                finalScore = graded.score;
                finalTotalQ = finalTotalQ || graded.totalQuestions;
                finalObtainable = finalObtainable || graded.obtainableMarks;
            } else {
                finalScore = 0;
            }
        }

        finalTotalQ = Math.max(1, Number(finalTotalQ || rec.activeRetakeSession?.deliveredQuestions?.length || 10));
        finalObtainable = Math.max(1, Number(finalObtainable || finalTotalQ));
        const pct = Number(((Number(finalScore) / finalObtainable) * 100).toFixed(1));
        const nextSittingNum = (rec.sittings?.length || 0) + 1;
        const usedSessionId = rec.activeRetakeSession?.retakeSessionId || sessionId || generateRetakeSessionId();

        if (rec.activeRetakeSession?.retakeSessionId) {
            this.activeSessionIndex.delete(rec.activeRetakeSession.retakeSessionId);
        }

        rec.sittings.push({
            sittingNumber: nextSittingNum,
            score: Number(finalScore),
            totalQuestions: finalTotalQ,
            obtainableMarks: finalObtainable,
            percentage: pct,
            submittedAt: new Date().toISOString(),
            source: 'retake',
            sessionId: usedSessionId
        });

        rec.retakeAllowed = false;
        rec.activeRetakeSession = null;
        rec.updatedAt = new Date().toISOString();
        this.saveToDisk();

        const policy = this.resolveEffectivePolicy(rec);
        const official = computeOfficialResult(rec.sittings, policy);
        return {
            record: rec,
            sittingNumber: nextSittingNum,
            score: Number(finalScore),
            totalQuestions: finalTotalQ,
            obtainableMarks: finalObtainable,
            percentage: pct,
            official
        };
    }

    /**
     * Enriches a student broadsheet / export / print row cleanly from sidecar JSON (0 DB writes).
     */
    enrichBroadsheetRow({
        session = '2026/2027',
        term = '1st Term',
        className = '',
        subject = '',
        assessmentSlot = null,
        regNumber = '',
        dbScore = null,
        dbObtainable = 10,
        dbStatus = 'not_taken',
        dbSubmittedAt = null
    } = {}) {
        const cleanSlot = normalizeSlot(assessmentSlot, true);
        const scopeEntry = this.getScopePolicy({
            session,
            term,
            className: className || 'ALL',
            subject,
            assessmentSlot: cleanSlot || 'welcome_test'
        });

        const rec = (cleanSlot && regNumber && subject)
            ? this.getRecord({ session, term, subject, assessmentSlot: cleanSlot, regNumber })
            : null;

        const baseTotal = Number(dbObtainable) || 10;
        const baseScore = (dbScore !== null && dbScore !== undefined) ? Number(dbScore) : null;
        const basePct = baseScore !== null ? Number(((baseScore / baseTotal) * 100).toFixed(1)) : null;

        if (!rec) {
            return {
                sittings: baseScore !== null ? [{
                    sittingNumber: 1,
                    score: baseScore,
                    totalQuestions: baseTotal,
                    obtainableMarks: baseTotal,
                    percentage: basePct,
                    submittedAt: dbSubmittedAt,
                    source: 'live_db'
                }] : [],
                retakeAllowed: false,
                retakeInProgress: false,
                hasRetake: false,
                retakeCount: 0,
                activePolicy: scopeEntry.policy || DEFAULT_POLICY,
                scopePolicy: scopeEntry.policy || DEFAULT_POLICY,
                officialScore: baseScore,
                officialTotal: baseTotal,
                officialPercentage: basePct,
                firstSittingScore: baseScore,
                score: baseScore,
                raw_score: baseScore,
                obtainable_score: baseTotal,
                status: dbStatus
            };
        }

        // Guarantee Sitting 1 exists in memory view even if sittings was empty and DB has score
        let effectiveSittings = Array.isArray(rec.sittings) ? [...rec.sittings] : [];
        if (effectiveSittings.length === 0 && baseScore !== null) {
            effectiveSittings.push({
                sittingNumber: 1,
                score: baseScore,
                totalQuestions: baseTotal,
                obtainableMarks: baseTotal,
                percentage: basePct,
                submittedAt: dbSubmittedAt,
                source: 'live_db'
            });
        }

        const effectivePolicy = this.resolveEffectivePolicy(rec, className);
        const official = computeOfficialResult(effectiveSittings, effectivePolicy);
        const retakeInProgress = Boolean(rec.activeRetakeSession);
        const hasRetake = effectiveSittings.length > 1;
        const officialScore = official ? official.officialScore : baseScore;
        const officialTotal = official ? official.officialTotal : baseTotal;
        const officialPct = official ? official.officialPercentage : basePct;

        let resolvedStatus = dbStatus;
        if (retakeInProgress) {
            resolvedStatus = 'retake_in_progress';
        } else if (officialScore !== null) {
            resolvedStatus = 'submitted';
        }

        return {
            sittings: effectiveSittings,
            retakeAllowed: Boolean(rec.retakeAllowed),
            retakeInProgress,
            hasRetake,
            retakeCount: Math.max(0, effectiveSittings.length - 1),
            activePolicy: effectivePolicy,
            scopePolicy: scopeEntry.policy || DEFAULT_POLICY,
            officialScore,
            officialTotal,
            officialPercentage: officialPct,
            firstSittingScore: effectiveSittings.length > 0 ? effectiveSittings[0].score : baseScore,
            selectedSittingNumber: official ? official.selectedSittingNumber : 1,
            score: officialScore,
            raw_score: officialScore,
            obtainable_score: officialTotal,
            status: resolvedStatus,
            grantedAt: rec.grantedAt || null,
            grantedBy: rec.grantedBy || null,
            reason: rec.reason || ''
        };
    }
}

module.exports = new ExamRetakeService();
module.exports.ExamRetakeService = ExamRetakeService;
module.exports.VALID_POLICIES = VALID_POLICIES;
module.exports.DEFAULT_POLICY = DEFAULT_POLICY;
module.exports.normalizeSlot = normalizeSlot;
module.exports.normalizeRegNumber = normalizeRegNumber;
module.exports.normalizePolicy = normalizePolicy;
module.exports.isRetakeSessionId = isRetakeSessionId;
module.exports.computeOfficialResult = computeOfficialResult;
module.exports.gradeRetakeAnswersFromSession = gradeRetakeAnswersFromSession;
module.exports.buildStudentKey = buildStudentKey;
module.exports.buildScopePolicyKey = buildScopePolicyKey;
