/**
 * examRoutes.js
 * 
 * Exam Logic Routes for Desktop CBT Platform.
 * Handles question paper retrieval, background choice autosaving,
 * auto-grading, and exam session locking upon submission.
 */

const express = require('express');
const router = express.Router();
const db = require('./database');
const workstationManager = require('./services/workstationManager');
const questionCache = require('./services/questionCache');
const calculatorPolicyService = require('./services/calculatorPolicyService');
const workstationLockStore = require('./services/workstationLockStore');
const examRetakeService = require('./services/examRetakeService');
const {
    resolveTermContext,
    filterStudentExamSessionsByTerm,
    normalizeSlotAlias
} = require('./services/termContextHelper');

/**
 * Utility helper to run SQL SELECT queries returning multiple rows as a Promise.
 */
function dbAll(sql, params = []) {
    return new Promise((resolve, reject) => {
        db.all(sql, params, (err, rows) => {
            if (err) reject(err);
            else resolve(rows);
        });
    });
}

/**
 * Utility helper to run SQL SELECT queries returning a single row as a Promise.
 */
function dbGet(sql, params = []) {
    return new Promise((resolve, reject) => {
        db.get(sql, params, (err, row) => {
            if (err) reject(err);
            else resolve(row);
        });
    });
}

/**
 * Utility helper to run SQL write queries (INSERT, UPDATE, DELETE) as a Promise.
 */
function dbRun(sql, params = []) {
    return new Promise((resolve, reject) => {
        db.run(sql, params, function (err) {
            if (err) reject(err);
            else resolve(this);
        });
    });
}

// --------------------------------------------------------------------------
/**
 * Normalizes and standardizes subject names across aliases
 */
function normalizeSubjectName(rawSubject) {
    if (!rawSubject || typeof rawSubject !== 'string') return '';
    let trimmed = rawSubject.trim().replace(/\s+/g, ' ');
    if (!trimmed) return '';

    const lower = trimmed.toLowerCase();
    if (lower === 'english' || lower === 'eng' || lower === 'english language') return 'English Language';
    if (lower === 'math' || lower === 'maths' || lower === 'mathematics') return 'Mathematics';
    if (lower === 'comp sci' || lower === 'computer' || lower === 'computer science' || lower === 'computer studies') return 'Computer Studies';
    if (lower === 'civics' || lower === 'civic education') return 'Civic Education';
    if (lower === 'agric' || lower === 'agriculture' || lower === 'agricultural science') return 'Agricultural Science';
    if (lower === 'sos' || lower === 'social studies') return 'Social Studies';
    if (lower === 'crs' || lower === 'christian religious studies' || lower === 'crk' || lower === 'crs/irs') return 'CRS';
    if (lower === 'irs' || lower === 'islamic religious studies' || lower === 'irk') return 'IRS';
    if (lower === 'basic tech' || lower === 'basic technology') return 'Basic Technology';
    if (lower === 'phe' || lower === 'physical and health education' || lower === 'physical & health education') return 'PHE';
    if (lower === 'bus studies' || lower === 'business studies') return 'Business Studies';
    if (lower === 'home ec' || lower === 'home econ' || lower === 'home economics') return 'Home Economics';
    if (lower === 'account' || lower === 'accounting' || lower === 'financial accounting') return 'Financial Accounting';
    if (lower === 'literature' || lower === 'literature in english') return 'Literature in English';
    if (lower === 'history' || lower === 'nigerian history' || lower === 'nigeria history') return 'Nigeria History';
    if (lower === 'citizenship and heritage studies' || lower === 'citizenship and heritage' || lower === 'citizenship & heritage studies' || lower === 'chs' || lower === 'citizenship studies') return 'Citizenship and Heritage Studies';
    if (lower === 'computer hardware and gsm repair' || lower === 'computer hardware & gsm repair' || lower === 'gsm repair' || lower === 'computer hardware and gsm' || lower === 'computer hardware') return 'Computer hardware and GSM repair';

    return trimmed.split(' ')
        .map(w => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase())
        .join(' ');
}

/**
 * Fisher-Yates Shuffle Algorithm
 * Produces an unbiased random permutation of an array.
 */
function fisherYatesShuffle(array) {
    const shuffled = [...array];
    for (let i = shuffled.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
    }
    return shuffled;
}

/**
 * Sanitizes questions delivered to student clients by stripping correct answer keys.
 * Ensures CBT exam integrity by keeping answer keys strictly server-side.
 */
function sanitizeQuestionsForClient(questionsList) {
    if (!Array.isArray(questionsList)) return [];
    return questionsList.map(q => {
        if (!q) return null;
        const copy = { ...q };
        delete copy.correct_answer;
        delete copy.correct_option;
        delete copy.answer;
        delete copy.key;
        return copy;
    }).filter(Boolean);
}

// --------------------------------------------------------------------------
// 1. GET /api/exam/questions/:subject
/**
 * Resolves configured exam duration in minutes for a specific class and subject combination.
 * Checks exam_configs -> subjects table -> default fallback (45 minutes).
 */
async function getExamDurationMinutes(studentClass, subject) {
    try {
        const normSub = String(subject || '').trim();
        if (studentClass) {
            const classCfg = await dbGet(
                `SELECT duration_minutes FROM exam_configs WHERE LOWER(class) = LOWER(?) AND LOWER(subject) = LOWER(?)`,
                [studentClass.trim(), normSub]
            );
            if (classCfg && classCfg.duration_minutes) return Number(classCfg.duration_minutes);

            const baseTier = studentClass.replace(/\s+(Science|Art|Commercial|Gold|Silver|Diamond)$/i, '').trim();
            const tierCfg = await dbGet(
                `SELECT duration_minutes FROM exam_configs WHERE LOWER(class) = LOWER(?) AND LOWER(subject) = LOWER(?)`,
                [baseTier, normSub]
            );
            if (tierCfg && tierCfg.duration_minutes) return Number(tierCfg.duration_minutes);
        }

        const generalCfg = await dbGet(
            `SELECT duration_minutes FROM exam_configs WHERE (class IS NULL OR TRIM(class) = '') AND LOWER(subject) = LOWER(?)`,
            [normSub]
        );
        if (generalCfg && generalCfg.duration_minutes) return Number(generalCfg.duration_minutes);

        const subRec = await dbGet(
            `SELECT duration_minutes FROM subjects WHERE LOWER(name) = LOWER(?)`,
            [normSub]
        );
        if (subRec && subRec.duration_minutes) return Number(subRec.duration_minutes);

        return 15;
    } catch (e) {
        return 15;
    }
}

/**
 * Resolves active status for a specific class and subject combination.
 * Checks exam_configs -> subjects table -> default (1/Active).
 */
async function isExamActive(studentClass, subject) {
    try {
        const normSub = String(subject || '').trim();
        if (studentClass) {
            const classCfg = await dbGet(
                `SELECT is_active FROM exam_configs WHERE LOWER(class) = LOWER(?) AND LOWER(subject) = LOWER(?)`,
                [studentClass.trim(), normSub]
            );
            if (classCfg && classCfg.is_active !== undefined && classCfg.is_active !== null) {
                return classCfg.is_active === 1;
            }

            const baseTier = studentClass.replace(/\s+(Science|Art|Commercial|Gold|Silver|Diamond)$/i, '').trim();
            const tierCfg = await dbGet(
                `SELECT is_active FROM exam_configs WHERE LOWER(class) = LOWER(?) AND LOWER(subject) = LOWER(?)`,
                [baseTier, normSub]
            );
            if (tierCfg && tierCfg.is_active !== undefined && tierCfg.is_active !== null) {
                return tierCfg.is_active === 1;
            }
        }

        const generalCfg = await dbGet(
            `SELECT is_active FROM exam_configs WHERE (class IS NULL OR TRIM(class) = '') AND LOWER(subject) = LOWER(?)`,
            [normSub]
        );
        if (generalCfg && generalCfg.is_active !== undefined && generalCfg.is_active !== null) {
            return generalCfg.is_active === 1;
        }

        const subRec = await dbGet(
            `SELECT is_active FROM subjects WHERE LOWER(name) = LOWER(?)`,
            [normSub]
        );
        if (subRec && subRec.is_active !== undefined && subRec.is_active !== null) {
            return subRec.is_active === 1;
        }

        return true;
    } catch (e) {
        return true;
    }
}

/**
 * Returns class variations for arm stream matching:
 * e.g. "JSS 1 Gold" -> ["JSS 1 Gold", "JSS 1"]
 * e.g. "SS 1 Science" -> ["SS 1 Science", "SS 1"]
 * e.g. "SS 1 Science Gold" -> ["SS 1 Science Gold", "SS 1 Science", "SS 1"]
 */
function getClassVariations(rawClass) {
    if (!rawClass || typeof rawClass !== 'string') return [];
    const exact = rawClass.trim();
    if (!exact) return [];

    const stream = exact.replace(/\s+(Gold|Silver|Diamond|Green|Blue|Red|Yellow|Purple|Bronze|Ruby|Emerald|Pearl|[A-D])$/i, '').trim();
    const base = stream.replace(/\s+(Science|Art|Commercial)$/i, '').trim();

    const set = new Set([exact, stream, base].filter(Boolean));
    return Array.from(set);
}

/**
 * Resolves configured exam duration, assessment mode, delivery question count,
 * and shuffling flags for a specific class, subject, session, term, and assessment slot combination.
 */
async function resolveExamConfig(studentClass, subject, session = '2026/2027', term = '1st Term', slot = 'midterm_ca') {
    try {
        let normSlot = slot ? String(slot).trim().toLowerCase() : 'midterm_ca';
        if (normSlot === 'terminal_exam' || normSlot === 'terminal' || normSlot === 'exam') normSlot = 'examination';
        if (normSlot === 'custom_exam' || normSlot === 'custom') normSlot = 'custom_assessment';

        const canonicalSubject = normalizeSubjectName(subject);
        const rawTrimmed = (subject || '').trim();

        let sql = `
            SELECT id AS config_id, duration_minutes, is_active, preset_mode, custom_count, shuffle_questions, shuffle_options
            FROM assessment_configs
            WHERE session = ? AND term = ? AND (LOWER(assessment_slot) = LOWER(?) OR (LOWER(assessment_slot) = 'terminal_exam' AND ? = 'examination') OR (LOWER(assessment_slot) = 'custom_exam' AND ? = 'custom_assessment')) AND (LOWER(subject) = LOWER(?) OR LOWER(subject) = LOWER(?))
        `;
        const params = [session, term, normSlot, normSlot, normSlot, canonicalSubject, rawTrimmed];
        const classVars = getClassVariations(studentClass);
        if (classVars.length > 0) {
            const placeholders = classVars.map(() => 'LOWER(class) = LOWER(?)').join(' OR ');
            sql += ` AND (${placeholders} OR class IS NULL)`;
            params.push(...classVars);
        }
        sql += ` ORDER BY class DESC LIMIT 1`;

        const row = await dbGet(sql, params);
        if (row) {
            const preset = String(row.preset_mode || 'ca_test').toLowerCase();
            let count = parseInt(row.custom_count, 10);
            if (isNaN(count) || count <= 0) {
                count = (preset === 'terminal_exam' || preset === 'examination') ? 50 : 30;
            }
            const dur = Number(row.duration_minutes);
            return {
                config_id: row.config_id || null,
                duration_minutes: !isNaN(dur) && dur > 0 ? dur : 15,
                is_active: row.is_active === 1,
                assessment_mode: (preset === 'terminal_exam' || preset === 'examination') ? 'EXAM' : (preset === 'custom' ? 'CUSTOM' : 'TEST'),
                preset_mode: preset,
                delivery_count: count,
                shuffle_questions: row.shuffle_questions !== 0,
                shuffle_options: row.shuffle_options !== 0
            };
        }
    } catch (err) {
        console.warn('Notice resolving assessment config:', err.message);
    }

    // Fallback to legacy exam_configs table
    try {
        let legacySql = `
            SELECT duration_minutes, is_active, assessment_mode, delivery_count, shuffle_questions, shuffle_options
            FROM exam_configs
            WHERE LOWER(subject) = LOWER(?)
        `;
        const legacyParams = [subject.trim()];
        const classVars = getClassVariations(studentClass);
        if (classVars.length > 0) {
            const placeholders = classVars.map(() => 'LOWER(class) = LOWER(?)').join(' OR ');
            legacySql += ` AND (${placeholders} OR class IS NULL)`;
            legacyParams.push(...classVars);
        }
        legacySql += ` ORDER BY class DESC LIMIT 1`;

        const legacyRow = await dbGet(legacySql, legacyParams);
        if (legacyRow) {
            const mode = (legacyRow.assessment_mode && ['TEST', 'EXAM', 'CUSTOM'].includes(String(legacyRow.assessment_mode).toUpperCase()))
                ? String(legacyRow.assessment_mode).toUpperCase()
                : 'TEST';
            
            let count = parseInt(legacyRow.delivery_count, 10);
            if (isNaN(count) || count <= 0) {
                count = mode === 'EXAM' ? 50 : 30;
            }

            const legacyDur = Number(legacyRow.duration_minutes);
            return {
                duration_minutes: !isNaN(legacyDur) && legacyDur > 0 ? legacyDur : 15,
                is_active: legacyRow.is_active !== undefined ? legacyRow.is_active === 1 : true,
                assessment_mode: mode,
                preset_mode: mode === 'EXAM' ? 'terminal_exam' : 'ca_test',
                delivery_count: count,
                shuffle_questions: legacyRow.shuffle_questions !== undefined ? legacyRow.shuffle_questions !== 0 : true,
                shuffle_options: legacyRow.shuffle_options !== undefined ? legacyRow.shuffle_options !== 0 : true
            };
        }
    } catch (legacyErr) {}

    return {
        duration_minutes: 15,
        is_active: true,
        assessment_mode: 'TEST',
        preset_mode: 'ca_test',
        delivery_count: 30,
        shuffle_questions: true,
        shuffle_options: true
    };
}

async function getExamDurationMinutes(studentClass, subject, session, term, slot) {
    const cfg = await resolveExamConfig(studentClass, subject, session, term, slot);
    return cfg.duration_minutes;
}

/**
 * Checks whether an exam paper is active for a class, subject, session, term, and assessment slot scope.
 */
async function isExamActive(studentClass, subject, session, term, slot) {
    const cfg = await resolveExamConfig(studentClass, subject, session, term, slot);
    return cfg.is_active;
}

// --------------------------------------------------------------------------
// GET /api/exam/available-assessments
// Fetch all active assessment slots for candidate's class under current session & term
// --------------------------------------------------------------------------
router.get('/available-assessments', async (req, res, next) => {
    try {
        const studentId = req.query.student_id || req.query.studentId;
        let studentClass = req.query.class ? String(req.query.class).trim() : null;

        if (!studentClass && studentId) {
            const studentRec = await dbGet(`SELECT class FROM students WHERE id = ?`, [studentId]);
            if (studentRec && studentRec.class) {
                studentClass = studentRec.class.trim();
            }
        }

        const termCtx = await resolveTermContext(dbGet, {
            session: req.query.session,
            term: req.query.term,
            termId: req.query.term_id || req.query.termId
        });
        const currentSession = termCtx.session;
        const currentTerm = termCtx.term;

        const slots = [
            { slot: 'welcome_test', title: 'Welcome / Platform Mock Test' },
            { slot: 'midterm_ca', title: 'Mid-Term CA Test' },
            { slot: 'terminal_exam', title: 'Terminal Examination' },
            { slot: 'custom_exam', title: 'Custom Assessment Paper' }
        ];

        const classVars = getClassVariations(studentClass);
        let classFilter = '';
        let classParams = [];
        if (classVars.length > 0) {
            const placeholders = classVars.map(() => 'LOWER(ac.class) = LOWER(?)').join(' OR ');
            classFilter = ` AND (${placeholders} OR ac.class IS NULL)`;
            classParams = [...classVars];
        } else if (studentClass) {
            classFilter = ` AND (LOWER(ac.class) = LOWER(?) OR ac.class IS NULL)`;
            classParams = [studentClass];
        }

        // Fetch active configs from DB that have at least 1 uploaded question in the bank
        const activeConfigs = await dbAll(`
            SELECT ac.*, COUNT(q.id) as question_count 
            FROM assessment_configs ac
            JOIN questions q ON (
                (LOWER(TRIM(q.class)) = LOWER(TRIM(ac.class)) OR ac.class IS NULL OR TRIM(ac.class) = '' OR q.class IS NULL OR TRIM(q.class) = '')
                AND LOWER(TRIM(q.subject)) = LOWER(TRIM(ac.subject))
                AND (LOWER(TRIM(q.assessment_slot)) = LOWER(TRIM(ac.assessment_slot)) 
                     OR (LOWER(TRIM(q.assessment_slot)) = 'examination' AND LOWER(TRIM(ac.assessment_slot)) = 'terminal_exam')
                     OR (LOWER(TRIM(q.assessment_slot)) = 'custom_assessment' AND LOWER(TRIM(ac.assessment_slot)) = 'custom_exam'))
                AND LOWER(TRIM(q.session)) = LOWER(TRIM(ac.session))
                AND LOWER(TRIM(q.term)) = LOWER(TRIM(ac.term))
            )
            WHERE ac.session = ? AND ac.term = ? ${classFilter} AND ac.is_active = 1
            GROUP BY ac.id
            HAVING COUNT(q.id) > 0
        `, [currentSession, currentTerm, ...classParams]);

        return res.status(200).json({
            success: true,
            session: currentSession,
            term: currentTerm,
            class: studentClass,
            slots: slots,
            activeAssessments: activeConfigs
        });
    } catch (err) {
        next(err);
    }
});

// --------------------------------------------------------------------------
// 1. GET /api/exam/questions/:subject
// Fetch randomized test paper tailored per student session with persistence & pool sampling
// --------------------------------------------------------------------------
router.get('/questions/:subject', async (req, res, next) => {
    try {
        const { subject } = req.params;
        const studentId = req.query.student_id || req.query.studentId || null;
        const sessionIdParam = req.query.session_id || req.query.sessionId || null;
        const classScope = req.query.class ? req.query.class.trim() : null;

        const termCtx = await resolveTermContext(dbGet, {
            session: req.query.session,
            term: req.query.term,
            termId: req.query.term_id || req.query.termId
        });
        const academicSession = termCtx.session;
        const academicTerm = termCtx.term;
        const academicTermId = termCtx.termId;
        const assessmentSlot = examRetakeService.normalizeSlot(
            req.query.assessment_slot || req.query.assessmentSlot || req.query.slot || 'midterm_ca'
        );

        if (!subject) {
            return res.status(400).json({
                success: false,
                message: "Subject parameter is required."
            });
        }

        const canonicalSubject = normalizeSubjectName(subject);
        const normalizedSubject = canonicalSubject || subject.trim();

        // Look up student class & registration_no dynamically if student_id is provided
        let targetClass = classScope;
        let targetRegNumber = String(req.query.reg_number || req.query.registration_no || req.query.regNo || '').trim().toUpperCase();
        if (studentId && (!targetClass || !targetRegNumber)) {
            const studentRec = await dbGet(`SELECT class, COALESCE(registration_no, reg_number) AS reg_number FROM students WHERE id = ?`, [studentId]);
            if (studentRec) {
                if (!targetClass && studentRec.class) targetClass = studentRec.class.trim();
                if (!targetRegNumber && studentRec.reg_number) targetRegNumber = String(studentRec.reg_number).trim().toUpperCase();
            }
        }

        const examConfig = await resolveExamConfig(targetClass, normalizedSubject, academicSession, academicTerm, assessmentSlot);

        // 0. Check Zero-DB examRetakeService before SQLite session gating
        let retakeRec = targetRegNumber
            ? examRetakeService.getRecord({
                session: academicSession,
                term: academicTerm,
                subject: normalizedSubject,
                assessmentSlot,
                regNumber: targetRegNumber
            })
            : null;
        if (!retakeRec && sessionIdParam && examRetakeService.isRetakeSessionId(sessionIdParam)) {
            retakeRec = examRetakeService.getRecordByRetakeSessionId(sessionIdParam);
        }

        if (retakeRec && retakeRec.activeRetakeSession) {
            const activeRetake = retakeRec.activeRetakeSession;
            const durationMinutes = Number(activeRetake.durationMinutes || examConfig?.duration_minutes || 15);
            const node = workstationManager.resolveNode(req);
            const clientIp = node?.ip || workstationManager.extractClientIp(req);
            try {
                workstationManager.recordHeartbeat(req, {
                    student_id: studentId || retakeRec.studentId,
                    student_reg: retakeRec.regNumber || targetRegNumber,
                    session_id: activeRetake.retakeSessionId,
                    subject: normalizedSubject,
                    slot: assessmentSlot
                });
            } catch (_) {}

            const lockState = workstationLockStore.getLockState({
                nodeId: node?.node_id,
                ip: clientIp,
                studentReg: retakeRec.regNumber || targetRegNumber || node?.student_reg,
                sessionId: activeRetake.retakeSessionId
            });
            const pausedSeconds = Math.floor((Number(lockState.effectivePausedMs) || 0) / 1000);
            const remainingSeconds = Math.max(0, Math.floor((new Date(activeRetake.expiresAt).getTime() + pausedSeconds * 1000 - Date.now()) / 1000));
            const calcPolicy = calculatorPolicyService.getPolicy({
                session: academicSession,
                term: academicTerm,
                className: targetClass || retakeRec.className,
                subject: normalizedSubject,
                assessmentType: assessmentSlot
            });
            const delivered = Array.isArray(activeRetake.deliveredQuestions) ? activeRetake.deliveredQuestions : [];

            return res.status(200).json({
                success: true,
                status: 'RESUMED',
                is_resumed: true,
                is_retake: true,
                sitting_number: activeRetake.sittingNumber || 2,
                subject: normalizedSubject.toLowerCase(),
                session_id: activeRetake.retakeSessionId,
                student_id: studentId || retakeRec.studentId || null,
                assessment_slot: assessmentSlot,
                slot: assessmentSlot,
                session: academicSession,
                term: academicTerm,
                config_id: examConfig.config_id || null,
                is_persisted: true,
                assessment_mode: examConfig.assessment_mode,
                preset_mode: examConfig.preset_mode,
                delivery_count: delivered.length,
                duration_minutes: durationMinutes,
                duration: durationMinutes,
                duration_seconds: remainingSeconds,
                durationSeconds: remainingSeconds,
                calculatorMode: calcPolicy.calculatorMode,
                calculator_mode: calcPolicy.calculatorMode,
                lockState,
                count: delivered.length,
                current_question_index: activeRetake.currentQuestionIndex || 0,
                saved_answers: activeRetake.answers || {},
                answers: activeRetake.answers || {},
                questions: delivered
            });
        }

        const isPendingRetakeStart = Boolean(retakeRec && retakeRec.retakeAllowed);

        // Check if candidate already submitted this specific subject & slot FOR THIS SESSION & TERM (bypassed only when retakeAllowed is true)
        const targetStudentIdCheck = studentId || req.query.student_id;
        if (targetStudentIdCheck && !isPendingRetakeStart) {
            const sesSubmittedCandidates = await dbAll(
                `SELECT * FROM student_exam_sessions
                 WHERE student_id = ? AND LOWER(subject_name) = LOWER(?)
                   AND (assessment_slot IS NULL OR LOWER(assessment_slot) = LOWER(?) OR (LOWER(assessment_slot) = 'terminal_exam' AND ? = 'examination') OR (LOWER(assessment_slot) = 'custom_exam' AND ? = 'custom_assessment'))
                   AND status = 'SUBMITTED'`,
                [targetStudentIdCheck, normalizedSubject.toLowerCase(), assessmentSlot, assessmentSlot, assessmentSlot]
            );
            const termMatchedSubmittedSes = await filterStudentExamSessionsByTerm(dbAll, sesSubmittedCandidates, termCtx);
            let submittedSession = termMatchedSubmittedSes[0] || null;

            if (!submittedSession) {
                submittedSession = await dbGet(
                    `SELECT id FROM exam_sessions
                     WHERE student_id = ? AND LOWER(subject) = LOWER(?)
                       AND (assessment_slot IS NULL OR LOWER(assessment_slot) = LOWER(?) OR (LOWER(assessment_slot) = 'terminal_exam' AND ? = 'examination') OR (LOWER(assessment_slot) = 'custom_exam' AND ? = 'custom_assessment'))
                       AND LOWER(TRIM(COALESCE(NULLIF(TRIM(session), ''), '2026/2027'))) = LOWER(TRIM(?))
                       AND LOWER(TRIM(COALESCE(NULLIF(TRIM(term), ''), '1st Term'))) = LOWER(TRIM(?))
                       AND (status = 'submitted' OR is_locked = 1)`,
                    [targetStudentIdCheck, normalizedSubject.toLowerCase(), assessmentSlot, assessmentSlot, assessmentSlot, academicSession, academicTerm]
                );
            }

            if (submittedSession) {
                return res.status(403).json({
                    success: false,
                    message: `You have already submitted the examination for this specific subject (${normalizedSubject}) [${assessmentSlot}] in ${academicTerm}.`
                });
            }
        }

        // Check if subject is active for this class scope
        if (!examConfig.is_active) {
            return res.status(403).json({
                success: false,
                message: `The examination paper for "${normalizedSubject}" [${assessmentSlot}] is currently inactive / disabled by administrator.`,
                questions: []
            });
        }

        // 1. Check if an active exam session exists for this student for THIS specific subject, slot & term (skip on fresh retake!)
        let targetStudentId = studentId || null;
        let activeSession = null;
        if (!isPendingRetakeStart) {
            if (sessionIdParam && !examRetakeService.isRetakeSessionId(sessionIdParam)) {
                activeSession = await dbGet(
                    `SELECT id, student_id, question_order, option_mapping, status, is_locked, duration_minutes, subject
                     FROM exam_sessions
                     WHERE id = ? AND status = 'active' AND is_locked = 0
                       AND LOWER(TRIM(COALESCE(NULLIF(TRIM(session), ''), '2026/2027'))) = LOWER(TRIM(?))
                       AND LOWER(TRIM(COALESCE(NULLIF(TRIM(term), ''), '1st Term'))) = LOWER(TRIM(?))`,
                    [sessionIdParam, academicSession, academicTerm]
                );
                if (activeSession && activeSession.subject && activeSession.subject.toLowerCase().trim() !== normalizedSubject.toLowerCase().trim()) {
                    activeSession = null;
                }
            }
            if (!activeSession && targetStudentId) {
                activeSession = await dbGet(
                    `SELECT id, student_id, question_order, option_mapping, status, is_locked, duration_minutes, subject FROM exam_sessions 
                     WHERE student_id = ? AND LOWER(TRIM(subject)) = LOWER(TRIM(?))
                       AND (assessment_slot IS NULL OR LOWER(assessment_slot) = LOWER(?) OR (LOWER(assessment_slot) = 'terminal_exam' AND ? = 'examination') OR (LOWER(assessment_slot) = 'custom_exam' AND ? = 'custom_assessment'))
                       AND LOWER(TRIM(COALESCE(NULLIF(TRIM(session), ''), '2026/2027'))) = LOWER(TRIM(?))
                       AND LOWER(TRIM(COALESCE(NULLIF(TRIM(term), ''), '1st Term'))) = LOWER(TRIM(?))
                       AND status = 'active' AND is_locked = 0
                     ORDER BY id DESC LIMIT 1`,
                    [targetStudentId, normalizedSubject, assessmentSlot, assessmentSlot, assessmentSlot, academicSession, academicTerm]
                );
            }
        }

        if (!targetStudentId && activeSession) {
            targetStudentId = activeSession.student_id;
        }

        if (!targetClass && targetStudentId) {
            const studentRec = await dbGet(`SELECT class FROM students WHERE id = ?`, [targetStudentId]);
            if (studentRec && studentRec.class) {
                targetClass = studentRec.class.trim();
            }
        }

        const durationMinutes = Number(
            examConfig?.duration_minutes ||
            (activeSession && activeSession.subject && activeSession.duration_minutes) ||
            15
        );

        // 2. If active session has a persisted question_order, fetch and preserve that exact order
        if (activeSession && activeSession.question_order) {
            try {
                const questionIds = JSON.parse(activeSession.question_order);
                let optionMap = {};
                if (activeSession.option_mapping) {
                    try { optionMap = JSON.parse(activeSession.option_mapping); } catch (_) {}
                }

                if (Array.isArray(questionIds) && questionIds.length > 0) {
                    // Try in-memory questionCache first (0ms disk access)
                    let rows = [];
                    const { questions: cachedRows, allFound } = questionCache.getByIds(questionIds);
                    if (allFound && cachedRows.length === questionIds.length) {
                        rows = cachedRows;
                    } else {
                        const placeholders = questionIds.map(() => '?').join(',');
                        const fetchSql = `
                            SELECT id, class, subject, question_text, option_a, option_b, option_c, option_d, correct_answer, marks, diagram_image_url, instruction, passage
                            FROM questions
                            WHERE id IN (${placeholders})
                        `;
                        rows = await dbAll(fetchSql, questionIds);
                        questionCache.indexQuestions(rows);
                    }
                    const rowMap = new Map(rows.map(q => [q.id, q]));

                    const orderedQuestions = questionIds
                        .map(id => {
                            const q = rowMap.get(id);
                            if (!q) return null;
                            const copy = { ...q };
                            const qIdStr = String(q.id);
                            if (optionMap[qIdStr] && Array.isArray(optionMap[qIdStr].shuffledOptions)) {
                                const opts = optionMap[qIdStr].shuffledOptions;
                                copy.option_a = opts[0] || copy.option_a;
                                copy.option_b = opts[1] || copy.option_b;
                                copy.option_c = opts[2] || copy.option_c;
                                copy.option_d = opts[3] || copy.option_d;
                            }
                            return copy;
                        })
                        .filter(Boolean);

                    if (orderedQuestions.length > 0) {
                        // Hydrate candidate's live autosaved answers scoped strictly to this term's question IDs & student_exam_sessions
                        const qPlaceholders = questionIds.map(() => '?').join(',');
                        const savedAnswerRows = await dbAll(
                            `SELECT question_id, selected_option FROM answers WHERE student_id = ? AND question_id IN (${qPlaceholders})`,
                            [activeSession.student_id, ...questionIds]
                        );
                        const savedAnswersMap = {};
                        for (const r of (savedAnswerRows || [])) {
                            savedAnswersMap[r.question_id] = r.selected_option;
                        }
                        const sesProgressCandidates = await dbAll(
                            `SELECT * FROM student_exam_sessions
                             WHERE student_id = ? AND LOWER(TRIM(subject_name)) = LOWER(TRIM(?))
                               AND (assessment_slot IS NULL OR LOWER(assessment_slot) = LOWER(?) OR (LOWER(assessment_slot) = 'terminal_exam' AND ? = 'examination') OR (LOWER(assessment_slot) = 'custom_exam' AND ? = 'custom_assessment'))
                               AND status = 'IN_PROGRESS'
                             ORDER BY session_id DESC`,
                            [activeSession.student_id, normalizedSubject, assessmentSlot, assessmentSlot, assessmentSlot]
                        );
                        const termMatchedProgress = await filterStudentExamSessionsByTerm(dbAll, sesProgressCandidates, termCtx);
                        if (termMatchedProgress[0]?.selected_answers_json) {
                            try {
                                const parsedSesAns = JSON.parse(termMatchedProgress[0].selected_answers_json || '{}');
                                if (parsedSesAns && typeof parsedSesAns === 'object') {
                                    Object.assign(savedAnswersMap, parsedSesAns);
                                }
                            } catch (_) {}
                        }

                        const calcPolicy = calculatorPolicyService.getPolicy({
                            session: academicSession,
                            term: academicTerm,
                            className: targetClass,
                            subject: normalizedSubject,
                            assessmentType: assessmentSlot
                        });
                        const node = workstationManager.resolveNode(req);
                        const lockState = workstationLockStore.getLockState({
                            nodeId: node?.node_id,
                            ip: node?.ip || workstationManager.extractClientIp(req),
                            studentReg: req.query.reg_number || req.query.registration_no || node?.student_reg,
                            sessionId: activeSession.id
                        });

                        return res.status(200).json({
                            success: true,
                            status: "RESUMED",
                            is_resumed: true,
                            subject: normalizedSubject.toLowerCase(),
                            session_id: activeSession.id,
                            student_id: activeSession.student_id,
                            is_persisted: true,
                            assessment_mode: examConfig.assessment_mode,
                            preset_mode: examConfig.preset_mode,
                            delivery_count: examConfig.delivery_count,
                            duration_minutes: durationMinutes,
                            duration: durationMinutes,
                            duration_seconds: durationMinutes * 60,
                            durationSeconds: durationMinutes * 60,
                            calculatorMode: calcPolicy.calculatorMode,
                            calculator_mode: calcPolicy.calculatorMode,
                            lockState,
                            count: orderedQuestions.length,
                            saved_answers: savedAnswersMap,
                            answers: savedAnswersMap,
                            questions: sanitizeQuestionsForClient(orderedQuestions)
                        });
                    }
                }
            } catch (jsonErr) {
                console.warn('⚠️ [Question Order JSON Parse Error]:', jsonErr.message);
            }
        }

        // 3. Query eligible question pool matching session, term, assessment slot, subject and class
        // Serve directly from Node.js in-memory questionCache if already warmed (0ms disk access)
        const cacheKey = questionCache.buildKey(academicSession, academicTerm, targetClass, normalizedSubject, assessmentSlot);
        let rawQuestions = questionCache.get(cacheKey);

        if (!rawQuestions || rawQuestions.length === 0) {
            const classVars = getClassVariations(targetClass);
            let classFilter = '';
            let classParams = [];
            if (classVars.length > 0) {
                const placeholders = classVars.map(() => 'LOWER(class) = LOWER(?)').join(' OR ');
                classFilter = ` AND (${placeholders} OR class IS NULL OR TRIM(class) = '')`;
                classParams = [...classVars];
            }

            const fetchQuestionsSql = `
                SELECT id, session, term, class, subject, assessment_slot, question_text, option_a, option_b, option_c, option_d, correct_answer, marks, diagram_image_url, instruction, passage
                FROM questions
                WHERE (LOWER(subject) = LOWER(?) OR LOWER(subject) = LOWER(?))
                  ${classFilter}
                  AND session = ?
                  AND term = ?
                  AND (LOWER(assessment_slot) = LOWER(?) OR (LOWER(assessment_slot) = 'terminal_exam' AND ? = 'examination') OR (LOWER(assessment_slot) = 'custom_exam' AND ? = 'custom_assessment'))
                ORDER BY id ASC
            `;
            const params = [normalizedSubject, subject.trim(), ...classParams, academicSession, academicTerm, assessmentSlot, assessmentSlot, assessmentSlot];

            rawQuestions = await dbAll(fetchQuestionsSql, params);
            if (rawQuestions && rawQuestions.length > 0) {
                questionCache.set(cacheKey, rawQuestions);
            }
        }

        if (rawQuestions.length === 0) {
            return res.status(404).json({
                success: false,
                message: `No questions found in question bank for "${normalizedSubject}" [${assessmentSlot}]. Please contact your administrator.`,
                subject: normalizedSubject.toLowerCase(),
                assessment_mode: examConfig.assessment_mode,
                preset_mode: examConfig.preset_mode,
                delivery_count: examConfig.delivery_count,
                duration_minutes: durationMinutes,
                duration_seconds: durationMinutes * 60,
                count: 0,
                questions: []
            });
        }

        // 4. Question Shuffling & Pool Sampling (use shallow copy to prevent master cache mutation)
        let sampledQuestions = examConfig.shuffle_questions ? fisherYatesShuffle(rawQuestions.map(q => ({ ...q }))) : rawQuestions.map(q => ({ ...q }));
        const targetN = Math.min(examConfig.delivery_count, sampledQuestions.length);
        sampledQuestions = sampledQuestions.slice(0, targetN);

        // 5. Option Shuffling per Question & Option Key Mapping
        const optionMappingObj = {};

        sampledQuestions.forEach(q => {
            const rawOpts = [
                { key: 'A', text: q.option_a },
                { key: 'B', text: q.option_b },
                { key: 'C', text: q.option_c },
                { key: 'D', text: q.option_d }
            ];

            const shuffledOpts = examConfig.shuffle_options ? fisherYatesShuffle(rawOpts) : rawOpts;
            q.option_a = shuffledOpts[0].text;
            q.option_b = shuffledOpts[1].text;
            q.option_c = shuffledOpts[2].text;
            q.option_d = shuffledOpts[3].text;

            // Determine which shuffled position holds the original correct answer
            const correctIdx = shuffledOpts.findIndex(o => o.key.toUpperCase() === String(q.correct_answer).toUpperCase());
            const newCorrectKey = ['A', 'B', 'C', 'D'][correctIdx >= 0 ? correctIdx : 0];

            optionMappingObj[String(q.id)] = {
                shuffledOptions: [q.option_a, q.option_b, q.option_c, q.option_d],
                correctKey: newCorrectKey
            };
        });

        const shuffledIds = sampledQuestions.map(q => q.id);
        const sanitizedQuestions = sanitizeQuestionsForClient(sampledQuestions);
        const calcPolicy = calculatorPolicyService.getPolicy({
            session: academicSession,
            term: academicTerm,
            className: targetClass,
            subject: normalizedSubject,
            assessmentType: assessmentSlot
        });

        // 6. Zero-DB Retake Path vs Standard SQLite Path
        if (isPendingRetakeStart && retakeRec) {
            const marksMap = {};
            sampledQuestions.forEach(q => { marksMap[String(q.id)] = q.marks || 1; });

            const clientIp = workstationManager.extractClientIp(req);
            const updatedRetake = examRetakeService.startRetakeSession({
                session: academicSession,
                term: academicTerm,
                subject: normalizedSubject,
                assessmentSlot,
                regNumber: retakeRec.regNumber || targetRegNumber,
                studentId: targetStudentId || retakeRec.studentId || null,
                durationMinutes,
                deliveredQuestions: sanitizedQuestions,
                optionMapping: optionMappingObj,
                marksMap,
                workstationIp: clientIp
            });

            const activeRetake = updatedRetake?.activeRetakeSession;
            const retakeSessionId = activeRetake?.retakeSessionId || `RETAKE-${Date.now()}`;
            try {
                workstationManager.recordHeartbeat(req, {
                    student_id: targetStudentId || retakeRec.studentId,
                    student_reg: retakeRec.regNumber || targetRegNumber,
                    session_id: retakeSessionId,
                    subject: normalizedSubject,
                    slot: assessmentSlot
                });
            } catch (_) {}

            const node = workstationManager.resolveNode(req);
            const lockState = workstationLockStore.getLockState({
                nodeId: node?.node_id,
                ip: node?.ip || clientIp,
                studentReg: retakeRec.regNumber || targetRegNumber || node?.student_reg,
                sessionId: retakeSessionId
            });

            return res.status(200).json({
                success: true,
                is_resumed: false,
                is_retake: true,
                sitting_number: activeRetake?.sittingNumber || 2,
                subject: normalizedSubject.toLowerCase(),
                session_id: retakeSessionId,
                assessment_slot: assessmentSlot,
                slot: assessmentSlot,
                session: academicSession,
                term: academicTerm,
                config_id: examConfig.config_id || null,
                is_persisted: true,
                assessment_mode: examConfig.assessment_mode,
                delivery_count: targetN,
                duration_minutes: durationMinutes,
                duration: durationMinutes,
                duration_seconds: durationMinutes * 60,
                durationSeconds: durationMinutes * 60,
                calculatorMode: calcPolicy.calculatorMode,
                calculator_mode: calcPolicy.calculatorMode,
                lockState,
                count: sanitizedQuestions.length,
                saved_answers: {},
                answers: {},
                questions: sanitizedQuestions
            });
        }

        // Standard Sitting 1: Securely persist sampled question order & option mapping to SQLite
        if (activeSession) {
            await dbRun(
                `UPDATE exam_sessions SET question_order = ?, option_mapping = ?, duration_minutes = ?, subject = ?, assessment_slot = ?, session = ?, term = ?, term_id = COALESCE(term_id, ?) WHERE id = ?`,
                [JSON.stringify(shuffledIds), JSON.stringify(optionMappingObj), durationMinutes, normalizedSubject, assessmentSlot, academicSession, academicTerm, academicTermId, activeSession.id]
            );
        } else if (targetStudentId) {
            const insertResult = await dbRun(
                `INSERT INTO exam_sessions (student_id, workstation_ip, login_time, status, is_locked, subject, assessment_slot, duration_minutes, question_order, option_mapping, session, term, term_id)
                 VALUES (?, ?, CURRENT_TIMESTAMP, 'active', 0, ?, ?, ?, ?, ?, ?, ?, ?)`,
                [targetStudentId, req.ip || '127.0.0.1', normalizedSubject, assessmentSlot, durationMinutes, JSON.stringify(shuffledIds), JSON.stringify(optionMappingObj), academicSession, academicTerm, academicTermId]
            );
            activeSession = { id: insertResult.lastID, student_id: targetStudentId };
        }

        if (targetStudentId) {
            const existingSESList = await dbAll(
                `SELECT * FROM student_exam_sessions
                 WHERE student_id = ? AND LOWER(TRIM(subject_name)) = LOWER(TRIM(?))
                   AND (assessment_slot IS NULL OR LOWER(assessment_slot) = LOWER(?) OR (LOWER(assessment_slot) = 'terminal_exam' AND ? = 'examination') OR (LOWER(assessment_slot) = 'custom_exam' AND ? = 'custom_assessment'))
                   AND status = 'IN_PROGRESS'`,
                [targetStudentId, normalizedSubject, assessmentSlot, assessmentSlot, assessmentSlot]
            );
            const termMatchedExistingSES = await filterStudentExamSessionsByTerm(dbAll, existingSESList, termCtx);
            if (termMatchedExistingSES.length === 0) {
                const now = new Date();
                const expiresAt = new Date(now.getTime() + durationMinutes * 60 * 1000);
                await dbRun(
                    `INSERT INTO student_exam_sessions (student_id, exam_id, subject_name, class_name, assessment_slot, status, started_at, expires_at, duration_minutes, delivered_questions_json, selected_answers_json, workstation_ip)
                     VALUES (?, ?, ?, ?, ?, 'IN_PROGRESS', ?, ?, ?, ?, '{}', ?)`,
                    [targetStudentId, academicTermId, normalizedSubject, targetClass || '', assessmentSlot, now.toISOString(), expiresAt.toISOString(), durationMinutes, JSON.stringify(sanitizedQuestions), req.ip || '127.0.0.1']
                );
            }
        }

        const node = workstationManager.resolveNode(req);
        const lockState = workstationLockStore.getLockState({
            nodeId: node?.node_id,
            ip: node?.ip || workstationManager.extractClientIp(req),
            studentReg: req.query.reg_number || req.query.registration_no || node?.student_reg,
            sessionId: activeSession ? activeSession.id : null
        });

        return res.status(200).json({
            success: true,
            subject: normalizedSubject.toLowerCase(),
            session_id: activeSession ? activeSession.id : null,
            assessment_slot: assessmentSlot,
            slot: assessmentSlot,
            session: academicSession,
            term: academicTerm,
            config_id: examConfig.config_id || null,
            is_persisted: Boolean(activeSession),
            assessment_mode: examConfig.assessment_mode,
            delivery_count: targetN,
            duration_minutes: durationMinutes,
            duration: durationMinutes,
            duration_seconds: durationMinutes * 60,
            durationSeconds: durationMinutes * 60,
            calculatorMode: calcPolicy.calculatorMode,
            calculator_mode: calcPolicy.calculatorMode,
            lockState,
            count: sanitizedQuestions.length,
            questions: sanitizedQuestions
        });

    } catch (error) {
        console.error('❌ [Get Questions Error]:', error);
        next(error);
    }
});

// --------------------------------------------------------------------------
// 2. POST /api/exam/autosave
// High-Throughput Bulk & Delta Autosave with Atomic SQLite Upsert (<10ms)
// --------------------------------------------------------------------------
router.post('/autosave', async (req, res, next) => {
    try {
        const body = req.body || {};
        const regNumber = (body.regNumber || body.reg_number || body.regNo || body.registration_no || '').trim().toUpperCase();
        let studentId = body.studentId || body.student_id || null;
        let subject = (body.subject || body.subject_name || '').trim();
        const singleQId = body.question_id || body.questionId || null;
        const singleOption = body.selected_option !== undefined ? body.selected_option : body.selectedOption;
        const answersPayload = body.answers || body.answers_json || body.user_answers || null;
        const incomingSessionId = body.sessionId || body.session_id || null;
        const incomingSlot = body.assessment_slot || body.assessmentSlot || body.slot || null;

        // Zero-DB Retake Autosave Routing: never overwrite Sitting 1 rows in SQLite `answers`
        const activeRetakeById = incomingSessionId ? examRetakeService.getRecordByRetakeSessionId(incomingSessionId) : null;
        const activeRetakeFallback = (!activeRetakeById && !examRetakeService.isRetakeSessionId(incomingSessionId) && (studentId || regNumber))
            ? examRetakeService.getActiveRetakeSessionForStudent({ studentId, regNumber })
            : null;
        const matchingFallback = activeRetakeFallback && (
            !subject || activeRetakeFallback.subject.toLowerCase() === normalizeSubjectName(subject).toLowerCase()
        ) && (!incomingSlot || activeRetakeFallback.assessmentSlot === examRetakeService.normalizeSlot(incomingSlot))
            ? activeRetakeFallback
            : null;

        if (activeRetakeById || examRetakeService.isRetakeSessionId(incomingSessionId) || matchingFallback) {
            examRetakeService.saveRetakeProgress({
                sessionId: activeRetakeById?.activeRetakeSession?.retakeSessionId || incomingSessionId,
                regNumber,
                studentId,
                subject,
                assessmentSlot: incomingSlot,
                questionId: singleQId,
                selectedOption: singleOption,
                answers: answersPayload
            });
            return res.status(200).json({ success: true, retake: true, message: 'Retake autosave synchronized.' });
        }

        // Resolve student ID strictly
        let effectiveStudentId = studentId ? parseInt(studentId, 10) : null;
        if (!effectiveStudentId && regNumber) {
            const studentRec = await dbGet(`SELECT id FROM students WHERE UPPER(TRIM(reg_number)) = ? OR UPPER(TRIM(registration_no)) = ?`, [regNumber, regNumber]);
            if (studentRec) effectiveStudentId = studentRec.id;
        }

        if (!effectiveStudentId) {
            return res.status(200).json({ success: true, message: 'Autosave ignored: Candidate not found in roster.' });
        }

        // Aggregate and deduplicate all incoming answers into a flat items list
        const itemsToUpsert = [];
        const seenQuestions = new Set();

        // 1. Process single delta item if present
        if (singleQId !== null && singleQId !== undefined && singleOption) {
            const qIdNum = parseInt(singleQId, 10);
            const cleanOpt = String(singleOption).trim().toUpperCase();
            if (!isNaN(qIdNum) && ['A', 'B', 'C', 'D'].includes(cleanOpt)) {
                itemsToUpsert.push({ question_id: qIdNum, selected_option: cleanOpt });
                seenQuestions.add(qIdNum);
            }
        }

        // 2. Process answers batch (supports either object map { [qId]: 'A' } or array [ { question_id, selected_option } ])
        if (answersPayload) {
            if (Array.isArray(answersPayload)) {
                for (const item of answersPayload) {
                    const qIdNum = parseInt(item.question_id || item.questionId, 10);
                    const cleanOpt = String(item.selected_option || item.selectedOption).trim().toUpperCase();
                    if (!isNaN(qIdNum) && ['A', 'B', 'C', 'D'].includes(cleanOpt)) {
                        if (seenQuestions.has(qIdNum)) {
                            const idx = itemsToUpsert.findIndex(x => x.question_id === qIdNum);
                            if (idx !== -1) itemsToUpsert[idx].selected_option = cleanOpt;
                        } else {
                            itemsToUpsert.push({ question_id: qIdNum, selected_option: cleanOpt });
                            seenQuestions.add(qIdNum);
                        }
                    }
                }
            } else if (typeof answersPayload === 'object') {
                for (const [qId, optKey] of Object.entries(answersPayload)) {
                    const qIdNum = parseInt(qId, 10);
                    const cleanOpt = String(optKey).trim().toUpperCase();
                    if (!isNaN(qIdNum) && ['A', 'B', 'C', 'D'].includes(cleanOpt)) {
                        if (seenQuestions.has(qIdNum)) {
                            const idx = itemsToUpsert.findIndex(x => x.question_id === qIdNum);
                            if (idx !== -1) itemsToUpsert[idx].selected_option = cleanOpt;
                        } else {
                            itemsToUpsert.push({ question_id: qIdNum, selected_option: cleanOpt });
                            seenQuestions.add(qIdNum);
                        }
                    }
                }
            }
        }

        const autosaveTermCtx = await resolveTermContext(dbGet, {
            session: body.session || body.academic_session,
            term: body.term || body.academic_term,
            termId: body.term_id || body.termId
        });

        // 3. Execute atomic upsert in a single statement (<5ms total, 1 query recorded by profiler)
        if (itemsToUpsert.length === 1) {
            const item = itemsToUpsert[0];
            await dbRun(
                `INSERT INTO answers (student_id, question_id, selected_option, session_id, updated_at)
                 VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP)
                 ON CONFLICT(student_id, question_id) DO UPDATE SET
                    selected_option = excluded.selected_option,
                    session_id = COALESCE(excluded.session_id, answers.session_id),
                    updated_at = CURRENT_TIMESTAMP`,
                [effectiveStudentId, item.question_id, item.selected_option, incomingSessionId]
            );
        } else if (itemsToUpsert.length > 1) {
            const placeholders = itemsToUpsert.map(() => '(?, ?, ?, ?, CURRENT_TIMESTAMP)').join(',');
            const sql = `
                INSERT INTO answers (student_id, question_id, selected_option, session_id, updated_at)
                VALUES ${placeholders}
                ON CONFLICT(student_id, question_id) DO UPDATE SET
                    selected_option = excluded.selected_option,
                    session_id = COALESCE(excluded.session_id, answers.session_id),
                    updated_at = excluded.updated_at
            `;
            const params = [];
            for (const item of itemsToUpsert) {
                params.push(effectiveStudentId, item.question_id, item.selected_option, incomingSessionId);
            }
            await dbRun(sql, params);
        }

        // Also mirror progress into term-isolated student_exam_sessions.selected_answers_json
        if (itemsToUpsert.length > 0) {
            let targetSesRow = null;
            if (incomingSessionId && !examRetakeService.isRetakeSessionId(incomingSessionId)) {
                const byIdRow = await dbGet(
                    `SELECT * FROM student_exam_sessions WHERE session_id = ? AND student_id = ? AND status = 'IN_PROGRESS'`,
                    [incomingSessionId, effectiveStudentId]
                );
                if (byIdRow) {
                    const matched = await filterStudentExamSessionsByTerm(dbAll, [byIdRow], autosaveTermCtx);
                    if (matched.length > 0) targetSesRow = matched[0];
                }
            }
            if (!targetSesRow && subject) {
                const normSaveSlot = incomingSlot ? examRetakeService.normalizeSlot(incomingSlot) : null;
                const candRows = await dbAll(
                    `SELECT * FROM student_exam_sessions
                     WHERE student_id = ? AND LOWER(TRIM(subject_name)) = LOWER(TRIM(?))
                       ${normSaveSlot ? "AND (assessment_slot IS NULL OR LOWER(assessment_slot) = LOWER(?) OR (LOWER(assessment_slot) = 'terminal_exam' AND ? = 'examination') OR (LOWER(assessment_slot) = 'custom_exam' AND ? = 'custom_assessment'))" : ''}
                       AND status = 'IN_PROGRESS'
                     ORDER BY session_id DESC`,
                    normSaveSlot ? [effectiveStudentId, subject, normSaveSlot, normSaveSlot, normSaveSlot] : [effectiveStudentId, subject]
                );
                const matched = await filterStudentExamSessionsByTerm(dbAll, candRows, autosaveTermCtx);
                targetSesRow = matched[0] || null;
            }
            if (targetSesRow) {
                let mergedMap = {};
                try { mergedMap = JSON.parse(targetSesRow.selected_answers_json || '{}'); } catch (_) {}
                for (const item of itemsToUpsert) {
                    mergedMap[String(item.question_id)] = item.selected_option;
                }
                await dbRun(
                    `UPDATE student_exam_sessions SET selected_answers_json = ?, exam_id = COALESCE(exam_id, ?) WHERE session_id = ?`,
                    [JSON.stringify(mergedMap), autosaveTermCtx.termId, targetSesRow.session_id]
                );
            }
        }

        // Asynchronously update session heartbeat scoped strictly to active term/session without blocking client response
        if (subject) {
            db.run(
                `UPDATE exam_sessions SET last_heartbeat = CURRENT_TIMESTAMP 
                 WHERE student_id = ? AND LOWER(TRIM(subject)) = LOWER(TRIM(?))
                   AND LOWER(TRIM(COALESCE(NULLIF(TRIM(session), ''), '2026/2027'))) = LOWER(TRIM(?))
                   AND LOWER(TRIM(COALESCE(NULLIF(TRIM(term), ''), '1st Term'))) = LOWER(TRIM(?))
                   AND status = 'active'`,
                [effectiveStudentId, subject, autosaveTermCtx.session, autosaveTermCtx.term],
                () => {}
            );
        }

        return res.status(200).json({ success: true, count: itemsToUpsert.length, message: 'Autosave synchronized.' });
    } catch (dbErr) {
        console.error('❌ [Autosave Error]:', dbErr.message);
        return res.status(200).json({ success: true, message: 'Autosave recorded.' });
    }
});

// --------------------------------------------------------------------------
// POST /api/exam/node-heartbeat & POST /api/exam/heartbeat
// Live heartbeat update for active client workstations (92-Seat Registry)
// --------------------------------------------------------------------------
const handleNodeHeartbeat = async (req, res, next) => {
    try {
        const body = req.body || {};
        const node = workstationManager.recordHeartbeat(req, body);
        const { student_id, session_id } = body;
        if (student_id && session_id && !examRetakeService.isRetakeSessionId(session_id)) {
            await dbRun(
                `UPDATE exam_sessions SET last_heartbeat = CURRENT_TIMESTAMP WHERE id = ? AND student_id = ?`,
                [session_id, student_id]
            );
        }
        const effectiveSessionId = session_id || node?.session_id || null;
        const effectiveReg = body.student_reg || body.regNumber || body.registration_no || node?.student_reg || '';
        const lockState = workstationLockStore.getLockState({
            nodeId: node?.node_id,
            ip: node?.ip || workstationManager.extractClientIp(req),
            studentReg: effectiveReg,
            sessionId: effectiveSessionId
        });

        let calcSession = body.session ? String(body.session).trim() : null;
        let calcTerm = body.term ? String(body.term).trim() : null;
        let calcClass = body.class || body.className || body.class_tier || body.classId || node?.class_tier || null;
        let calcSubject = body.subject || body.subjectName || body.subject_name || node?.subject || null;
        let calcSlot = body.assessment_slot || body.assessmentSlot || body.slot || node?.slot || null;

        if (effectiveSessionId && examRetakeService.isRetakeSessionId(effectiveSessionId)) {
            const retakeRec = examRetakeService.getRecordByRetakeSessionId(effectiveSessionId);
            if (retakeRec) {
                calcSession = calcSession || retakeRec.session;
                calcTerm = calcTerm || retakeRec.term;
                calcClass = calcClass || retakeRec.className;
                calcSubject = calcSubject || retakeRec.subject;
                calcSlot = calcSlot || retakeRec.assessmentSlot;
            }
        }

        if ((!calcClass || !calcSubject || !calcSlot) && (student_id || effectiveReg)) {
            const stuRow = student_id
                ? await dbGet(`SELECT id, class, assigned_subject FROM students WHERE id = ?`, [student_id])
                : await dbGet(`SELECT id, class, assigned_subject FROM students WHERE UPPER(TRIM(COALESCE(registration_no, reg_number))) = UPPER(TRIM(?)) OR UPPER(TRIM(reg_number)) = UPPER(TRIM(?))`, [String(effectiveReg).trim(), String(effectiveReg).trim()]);
            if (stuRow) {
                if (!calcClass && stuRow.class) calcClass = stuRow.class;
                if (!calcSubject || !calcSlot) {
                    const activeSesSlot = await dbGet(
                        `SELECT subject_name, class_name, assessment_slot FROM student_exam_sessions WHERE student_id = ? AND status = 'IN_PROGRESS' ORDER BY session_id DESC LIMIT 1`,
                        [stuRow.id]
                    );
                    if (activeSesSlot) {
                        if (!calcClass && activeSesSlot.class_name) calcClass = activeSesSlot.class_name;
                        if (!calcSubject && activeSesSlot.subject_name) calcSubject = activeSesSlot.subject_name;
                        if (!calcSlot && activeSesSlot.assessment_slot) calcSlot = activeSesSlot.assessment_slot;
                    }
                }
                if (!calcSubject && stuRow.assigned_subject) {
                    calcSubject = String(stuRow.assigned_subject).split(/[,;]/)[0]?.trim() || '';
                }
            }
        }

        if (!calcSession || !calcTerm) {
            const activeTermRow = await dbGet(`SELECT session, name FROM academic_terms WHERE is_current = 1 ORDER BY id DESC LIMIT 1`);
            calcSession = calcSession || activeTermRow?.session || '2026/2027';
            calcTerm = calcTerm || activeTermRow?.name || '1st Term';
        }

        const liveCalcPolicy = calculatorPolicyService.getPolicy({
            session: calcSession,
            term: calcTerm,
            className: calcClass || 'ALL',
            subject: calcSubject || '',
            assessmentType: calcSlot || 'midterm_ca'
        });

        return res.status(200).json({
            success: true,
            node_id: node?.node_id,
            seat_number: node?.seat_number,
            status: node?.status,
            lockState,
            calculatorMode: liveCalcPolicy.calculatorMode,
            calculator_mode: liveCalcPolicy.calculatorMode,
            timestamp: new Date().toISOString()
        });
    } catch (error) {
        console.error('❌ [Node Heartbeat Error]:', error);
        return res.status(200).json({ success: true, timestamp: new Date().toISOString() });
    }
};

router.post('/node-heartbeat', handleNodeHeartbeat);
router.post('/heartbeat', handleNodeHeartbeat);

/**
 * GET /api/exam/workstation-events (SSE)
 * Pushes immediate ADMIN_SCREEN_LOCK / ADMIN_SCREEN_UNLOCK events to the target student client.
 */
router.get('/workstation-events', (req, res) => {
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    if (typeof res.flushHeaders === 'function') {
        res.flushHeaders();
    }

    const node = workstationManager.resolveNode(req, req.query.node_id || req.query.nodeId);
    const clientIp = workstationManager.extractClientIp(req);
    const studentReg = req.query.reg_number || req.query.registration_no || req.query.regNumber || node?.student_reg || '';
    const sessionId = req.query.session_id || req.query.sessionId || node?.session_id || null;

    const unsubscribe = workstationLockStore.subscribe({
        res,
        nodeId: node?.node_id || '',
        ip: node?.ip || clientIp,
        studentReg,
        sessionId
    });

    req.on('close', () => {
        unsubscribe();
    });
});

/**
 * GET /api/exam/workstation-status
 * Lightweight HTTP poll fallback for lock state.
 */
router.get('/workstation-status', (req, res) => {
    const node = workstationManager.resolveNode(req, req.query.node_id || req.query.nodeId);
    const clientIp = workstationManager.extractClientIp(req);
    const lockState = workstationLockStore.getLockState({
        nodeId: node?.node_id,
        ip: node?.ip || clientIp,
        studentReg: req.query.reg_number || req.query.registration_no || req.query.regNumber || node?.student_reg,
        sessionId: req.query.session_id || req.query.sessionId || node?.session_id
    });
    return res.status(200).json({
        success: true,
        node_id: node?.node_id || null,
        lockState
    });
});

// --------------------------------------------------------------------------
// 3. POST /api/exam/submit & POST /api/student/exam/submit
// Final submission with SERVER-SIDE AUTO-GRADING and universal persistence
// --------------------------------------------------------------------------
const handleExamSubmit = async (req, res) => {
  console.log('>>> [EXAM SUBMIT] Payload received:', req.body);
  
  const body = req.body || {};
  let regNo = (body.regNumber || body.reg_number || body.regNo || body.registration_no || '').toString().trim().toUpperCase();
  let studentId = body.studentId || body.student_id || null;
  const configId = body.configId || body.config_id || null;
  let subject = (body.subject || body.subject_name || '').toString().trim();
  const rawSlot = (body.assessment_slot || body.assessmentSlot || body.slot || body.slot_name || '').toString().trim();
  let targetSlot = rawSlot || null;

  // Update Workstation Seat Status to SUBMITTED
  const submittedSessionId = body.sessionId || body.session_id || null;
  try {
    workstationManager.recordSubmit(req, {
      student_reg: regNo,
      session_id: submittedSessionId,
      subject: subject,
      slot: targetSlot
    });
  } catch (_) {}
  const answersStr = typeof body.answers === 'string' ? body.answers : JSON.stringify(body.answers || body.answers_json || body.user_answers || {});

  // If candidate details are inside a nested student object
  if (!regNo && !studentId && body.student) {
    if (body.student.reg_number || body.student.registration_no || body.student.regNumber) {
      regNo = (body.student.reg_number || body.student.registration_no || body.student.regNumber).toString().trim().toUpperCase();
    }
    if (body.student.id || body.student.student_id) {
      studentId = body.student.id || body.student.student_id;
    }
  }

  // If subject is missing, default gracefully
  if (!subject && configId) {
    subject = 'Mathematics';
  }

  if (!regNo && !studentId) {
    console.error('>>> [EXAM SUBMIT ERROR] Missing candidate identification:', body);
    return res.status(400).json({ success: false, message: 'Candidate registration number and subject are required.' });
  }

  if (!subject) {
    subject = 'Mathematics';
  }

  // Resolve authoritative term/session context once for all grading, retake, and SQLite sync steps
  const submitTermCtx = await resolveTermContext(dbGet, {
    session: body.session || body.academic_session,
    term: body.term || body.academic_term,
    termId: body.term_id || body.termId
  });
  const submitSessionAcad = submitTermCtx.session;
  const submitTermName = submitTermCtx.term;
  const submitTermId = submitTermCtx.termId;

  // =========================================================================
  // SERVER-SIDE AUTO-GRADING ENGINE
  // Computes score from option_mapping (shuffle-safe) or direct DB comparison.
  // Respects per-question marks weighting (question.marks || 1).
  // =========================================================================
  let serverScore = 0;
  try {
    // Parse the student's submitted answers into an object: { questionId: "A", ... }
    let answersObj = {};
    try {
      answersObj = typeof body.answers === 'object' && body.answers !== null
        ? body.answers
        : (typeof body.user_answers === 'object' && body.user_answers !== null
          ? body.user_answers
          : JSON.parse(answersStr || '{}'));
    } catch (_) { answersObj = {}; }

    const answerEntries = Object.entries(answersObj);

    if (answerEntries.length > 0) {
      // Resolve the student ID if we only have regNo
      let resolvedStudentId = studentId ? parseInt(studentId, 10) : null;
      if (!resolvedStudentId && regNo) {
        const studentRow = await dbGet(
          `SELECT id FROM students WHERE UPPER(TRIM(reg_number)) = ? OR UPPER(TRIM(registration_no)) = ?`,
          [regNo, regNo]
        );
        if (studentRow) resolvedStudentId = studentRow.id;
      }
      if (!studentId && resolvedStudentId) studentId = resolvedStudentId;

      // Try to retrieve the persisted option_mapping from retake sidecar store or term-scoped exam_sessions (shuffle-safe grading)
      let optionMap = null;
      let sessionRow = null;
      let retakeRec = null;

      if (submittedSessionId && examRetakeService.isRetakeSessionId(submittedSessionId)) {
        retakeRec = examRetakeService.getRecordByRetakeSessionId(submittedSessionId);
      }
      if (!retakeRec && (regNo || resolvedStudentId) && subject) {
        if (regNo) {
          const candidateRec = examRetakeService.getRecord({
            session: submitSessionAcad,
            term: submitTermName,
            subject,
            assessmentSlot: targetSlot || 'welcome_test',
            regNumber: regNo
          });
          if (candidateRec && (candidateRec.activeRetakeSession || candidateRec.retakeAllowed)) {
            retakeRec = candidateRec;
          }
        }
        if (!retakeRec && !submittedSessionId) {
          const activeStudentRetake = examRetakeService.getActiveRetakeSessionForStudent({
            studentId: resolvedStudentId || studentId,
            regNumber: regNo
          });
          if (
            activeStudentRetake &&
            activeStudentRetake.subject.toLowerCase() === normalizeSubjectName(subject).toLowerCase() &&
            String(activeStudentRetake.session || '').trim().toLowerCase() === submitSessionAcad.toLowerCase() &&
            String(activeStudentRetake.term || '').trim().toLowerCase() === submitTermName.toLowerCase()
          ) {
            retakeRec = activeStudentRetake;
          }
        }
      }

      if (retakeRec && retakeRec.activeRetakeSession && retakeRec.activeRetakeSession.optionMapping) {
        optionMap = retakeRec.activeRetakeSession.optionMapping;
      }

      if (!optionMap && submittedSessionId && !examRetakeService.isRetakeSessionId(submittedSessionId)) {
        sessionRow = await dbGet(
          `SELECT option_mapping, assessment_slot FROM exam_sessions
           WHERE id = ?
             AND LOWER(TRIM(COALESCE(NULLIF(TRIM(session), ''), '2026/2027'))) = LOWER(TRIM(?))
             AND LOWER(TRIM(COALESCE(NULLIF(TRIM(term), ''), '1st Term'))) = LOWER(TRIM(?))`,
          [submittedSessionId, submitSessionAcad, submitTermName]
        );
      }
      if (!optionMap && !sessionRow && !retakeRec && resolvedStudentId && subject) {
        const normTargetSlot = targetSlot ? normalizeSlotAlias(targetSlot) : null;
        sessionRow = await dbGet(
          `SELECT option_mapping, assessment_slot FROM exam_sessions
           WHERE student_id = ? AND LOWER(TRIM(subject)) = LOWER(TRIM(?))
             AND LOWER(TRIM(COALESCE(NULLIF(TRIM(session), ''), '2026/2027'))) = LOWER(TRIM(?))
             AND LOWER(TRIM(COALESCE(NULLIF(TRIM(term), ''), '1st Term'))) = LOWER(TRIM(?))
             ${normTargetSlot ? "AND (assessment_slot IS NULL OR LOWER(assessment_slot) = LOWER(?) OR (LOWER(assessment_slot) = 'terminal_exam' AND ? = 'examination') OR (LOWER(assessment_slot) = 'custom_exam' AND ? = 'custom_assessment'))" : ''}
           ORDER BY id DESC LIMIT 1`,
          normTargetSlot
            ? [resolvedStudentId, subject, submitSessionAcad, submitTermName, normTargetSlot, normTargetSlot, normTargetSlot]
            : [resolvedStudentId, subject, submitSessionAcad, submitTermName]
        );
      }

      if (!optionMap && sessionRow && sessionRow.option_mapping) {
        try { optionMap = JSON.parse(sessionRow.option_mapping); } catch (_) {}
      }

      // Issue C3: Enforce strict active slot resolution scoped to current term
      if (!targetSlot) {
        if (sessionRow && sessionRow.assessment_slot) {
          targetSlot = sessionRow.assessment_slot;
        } else if (configId) {
          const cfg = await dbGet(`SELECT assessment_slot FROM assessment_configs WHERE id = ?`, [configId]);
          if (cfg && cfg.assessment_slot) targetSlot = cfg.assessment_slot;
        }
        if (!targetSlot && subject) {
          const qSlot = await dbGet(
            `SELECT assessment_slot FROM questions
             WHERE LOWER(TRIM(subject)) = LOWER(TRIM(?))
               AND LOWER(TRIM(COALESCE(NULLIF(TRIM(session), ''), '2026/2027'))) = LOWER(TRIM(?))
               AND LOWER(TRIM(COALESCE(NULLIF(TRIM(term), ''), '1st Term'))) = LOWER(TRIM(?))
               AND assessment_slot IS NOT NULL LIMIT 1`,
            [subject, submitSessionAcad, submitTermName]
          );
          if (qSlot && qSlot.assessment_slot) targetSlot = qSlot.assessment_slot;
        }
        if (!targetSlot) {
          targetSlot = 'welcome_test';
        }
      }

      // GRADING PATH 1: Use option_mapping (shuffle-safe — handles shuffled option order)
      if (optionMap && typeof optionMap === 'object' && Object.keys(optionMap).length > 0) {
        // Batch-fetch marks for all answered questions in one query
        const questionIds = answerEntries.map(([qId]) => parseInt(qId, 10)).filter(id => !isNaN(id));
        let marksMap = {};
        if (questionIds.length > 0) {
          const placeholders = questionIds.map(() => '?').join(',');
          const marksRows = await dbAll(
            `SELECT id, marks FROM questions WHERE id IN (${placeholders})`,
            questionIds
          );
          marksRows.forEach(r => { marksMap[String(r.id)] = r.marks; });
        }

        for (const [qId, selectedKey] of answerEntries) {
          if (!selectedKey) continue;
          const normalizedKey = String(selectedKey).trim().toUpperCase();
          const mapping = optionMap[String(qId)];
          if (mapping && mapping.correctKey) {
            if (normalizedKey === String(mapping.correctKey).trim().toUpperCase()) {
              const questionMarks = marksMap[String(qId)] || 1;
              serverScore += questionMarks;
            }
          }
        }
        console.log(`>>> [SERVER GRADING] Shuffle-safe grading via option_mapping: ${serverScore} marks (${answerEntries.length} answers evaluated)`);

      } else {
        // GRADING PATH 2: Fallback — direct comparison against questions.correct_answer
        // Only valid when shuffle_options was disabled or option_mapping wasn't persisted
        const questionIds = answerEntries.map(([qId]) => parseInt(qId, 10)).filter(id => !isNaN(id));
        if (questionIds.length > 0) {
          const placeholders = questionIds.map(() => '?').join(',');
          const questionRows = await dbAll(
            `SELECT id, correct_answer, marks FROM questions WHERE id IN (${placeholders})`,
            questionIds
          );
          const correctMap = {};
          questionRows.forEach(q => {
            correctMap[String(q.id)] = { answer: q.correct_answer, marks: q.marks || 1 };
          });

          for (const [qId, selectedKey] of answerEntries) {
            if (!selectedKey) continue;
            const normalizedKey = String(selectedKey).trim().toUpperCase();
            const correctEntry = correctMap[String(qId)];
            if (correctEntry && normalizedKey === String(correctEntry.answer).trim().toUpperCase()) {
              serverScore += correctEntry.marks;
            }
          }
          console.log(`>>> [SERVER GRADING] Direct DB fallback grading: ${serverScore} marks (${answerEntries.length} answers evaluated)`);
        }
      }
    } else {
      console.log('>>> [SERVER GRADING] No answers submitted — score is 0');
    }
  } catch (gradingErr) {
    console.error('>>> [SERVER GRADING ERROR] Grading failed, defaulting to 0:', gradingErr.message);
    serverScore = 0;
  }

  const score = serverScore;
  console.log(`>>> [EXAM SUBMIT] Server-computed score: ${score}`);

  // =========================================================================
  // ZERO-DB RETAKE SUBMISSION PATH (Never overwrites Sitting 1 in SQLite)
  // =========================================================================
  try {
    let submitRetakeRec = (submittedSessionId && examRetakeService.isRetakeSessionId(submittedSessionId))
      ? examRetakeService.getRecordByRetakeSessionId(submittedSessionId)
      : null;

    if (!submitRetakeRec) {
      let lookupReg = regNo;
      if (!lookupReg && studentId) {
        const sRow = await dbGet(`SELECT COALESCE(registration_no, reg_number) AS reg_number FROM students WHERE id = ?`, [studentId]);
        if (sRow?.reg_number) lookupReg = String(sRow.reg_number).trim().toUpperCase();
      }
      const lookupSession = submitSessionAcad;
      const lookupTerm = submitTermName;
      const resolvedSlot = examRetakeService.normalizeSlot(targetSlot || 'welcome_test');

      if (lookupReg) {
        const recByKey = examRetakeService.getRecord({
          session: lookupSession,
          term: lookupTerm,
          subject,
          assessmentSlot: resolvedSlot,
          regNumber: lookupReg
        });
        if (recByKey && (recByKey.activeRetakeSession || recByKey.retakeAllowed)) {
          submitRetakeRec = recByKey;
        }
      }
    }

    if (submitRetakeRec || (submittedSessionId && examRetakeService.isRetakeSessionId(submittedSessionId))) {
      let parsedAnswers = {};
      try {
        parsedAnswers = typeof body.answers === 'object' && body.answers !== null
          ? body.answers
          : JSON.parse(answersStr || '{}');
      } catch (_) { parsedAnswers = {}; }

      const activeRetake = submitRetakeRec?.activeRetakeSession;
      const deliveredCount = activeRetake?.deliveredQuestions?.length || 0;
      let obtainableMarks = 0;
      if (activeRetake?.marksMap && activeRetake?.deliveredQuestions) {
        for (const q of activeRetake.deliveredQuestions) {
          const m = Number(activeRetake.marksMap[String(q.id)] ?? 1);
          obtainableMarks += (!isNaN(m) && m > 0) ? m : 1;
        }
      }
      if (obtainableMarks <= 0) obtainableMarks = deliveredCount || undefined;

      const completed = examRetakeService.completeRetakeSitting({
        sessionId: submittedSessionId,
        session: submitRetakeRec?.session || submitSessionAcad,
        term: submitRetakeRec?.term || submitTermName,
        subject,
        assessmentSlot: submitRetakeRec?.assessmentSlot || targetSlot || 'welcome_test',
        regNumber: submitRetakeRec?.regNumber || regNo,
        studentId,
        answers: parsedAnswers,
        score,
        totalQuestions: deliveredCount || undefined,
        obtainableMarks
      });

      if (completed) {
        console.log(`>>> [RETAKE SUBMIT SUCCESS] Recorded Sitting #${completed.sittingNumber} for ${regNo} - ${subject} | Score: ${completed.score}/${completed.obtainableMarks}`);
        return res.status(200).json({
          success: true,
          is_retake: true,
          sitting_number: completed.sittingNumber,
          score: completed.score,
          official_score: completed.official?.officialScore ?? completed.score,
          message: `Sitting #${completed.sittingNumber} examination submitted and recorded successfully.`
        });
      }
    }
  } catch (retakeSubmitErr) {
    console.error('❌ [Retake Submit Error]:', retakeSubmitErr);
    return res.status(500).json({ success: false, error: retakeSubmitErr.message });
  }

  // Resolve term-specific configId if caller omitted configId so student_sessions rows isolate cleanly per term
  let effectiveConfigId = configId || null;
  if (!effectiveConfigId && subject) {
    try {
      let submitClass = body.class || body.className || null;
      if (!submitClass && studentId) {
        const sClassRow = await dbGet(`SELECT class FROM students WHERE id = ?`, [studentId]);
        submitClass = sClassRow?.class || null;
      }
      const resolvedSubmitCfg = await resolveExamConfig(submitClass, subject, submitSessionAcad, submitTermName, targetSlot || 'welcome_test');
      if (resolvedSubmitCfg?.config_id) effectiveConfigId = resolvedSubmitCfg.config_id;
    } catch (_) {}
  }

  // Attempt standard upsert into student_sessions
  const sql = `
    INSERT INTO student_sessions (student_id, reg_number, config_id, subject, answers_json, score, status, submitted_at)
    VALUES (?, ?, ?, ?, ?, ?, 'submitted', CURRENT_TIMESTAMP)
    ON CONFLICT(reg_number, config_id) DO UPDATE SET
      status = 'submitted',
      score = excluded.score,
      answers_json = excluded.answers_json,
      submitted_at = CURRENT_TIMESTAMP;
  `;

  const syncOtherSessions = async (resolvedStudentId, targetRegNo, targetSub, targetScore, answersData, slotVal, sessId) => {
    try {
      const normalizedSlotVal = slotVal ? normalizeSlotAlias(slotVal) : null;
      const slotWhereEs = normalizedSlotVal
        ? ` AND (assessment_slot IS NULL OR LOWER(assessment_slot) = LOWER(?) OR (LOWER(assessment_slot) = 'terminal_exam' AND ? = 'examination') OR (LOWER(assessment_slot) = 'custom_exam' AND ? = 'custom_assessment'))`
        : '';
      const slotParams = normalizedSlotVal ? [normalizedSlotVal, normalizedSlotVal, normalizedSlotVal] : [];

      if (sessId && !examRetakeService.isRetakeSessionId(sessId)) {
        // Verify row belongs to submitTermCtx before updating by direct ID
        const directEs = await dbGet(
          `SELECT id FROM exam_sessions WHERE id = ? AND LOWER(TRIM(COALESCE(NULLIF(TRIM(session), ''), '2026/2027'))) = LOWER(TRIM(?)) AND LOWER(TRIM(COALESCE(NULLIF(TRIM(term), ''), '1st Term'))) = LOWER(TRIM(?))`,
          [sessId, submitSessionAcad, submitTermName]
        );
        if (directEs) {
          await dbRun(
            `UPDATE exam_sessions SET status = 'submitted', is_locked = 1, score = ?, ${slotVal ? 'assessment_slot = ?, ' : ''}session = COALESCE(NULLIF(TRIM(session), ''), ?), term = COALESCE(NULLIF(TRIM(term), ''), ?), term_id = COALESCE(term_id, ?), last_heartbeat = CURRENT_TIMESTAMP WHERE id = ?`,
            slotVal
              ? [targetScore, slotVal, submitSessionAcad, submitTermName, submitTermId, sessId]
              : [targetScore, submitSessionAcad, submitTermName, submitTermId, sessId]
          );
        }
        const directSes = await dbGet(`SELECT * FROM student_exam_sessions WHERE session_id = ?`, [sessId]);
        if (directSes) {
          const matchedDirectSes = await filterStudentExamSessionsByTerm(dbAll, [directSes], submitTermCtx);
          if (matchedDirectSes.length > 0) {
            await dbRun(
              `UPDATE student_exam_sessions SET status = 'SUBMITTED', score = ?, ${slotVal ? 'assessment_slot = ?, ' : ''}exam_id = COALESCE(exam_id, ?), selected_answers_json = ? WHERE session_id = ?`,
              slotVal ? [targetScore, slotVal, submitTermId, answersData, sessId] : [targetScore, submitTermId, answersData, sessId]
            );
          }
        }
      }

      const syncStudentIds = [];
      if (resolvedStudentId) syncStudentIds.push(resolvedStudentId);
      if (targetRegNo) {
        const row = await dbGet(`SELECT id FROM students WHERE UPPER(TRIM(reg_number)) = ? OR UPPER(TRIM(registration_no)) = ?`, [targetRegNo, targetRegNo]);
        if (row && row.id && !syncStudentIds.includes(row.id)) syncStudentIds.push(row.id);
      }

      for (const sid of syncStudentIds) {
        await dbRun(
          `UPDATE exam_sessions SET status = 'submitted', is_locked = 1, score = ?, ${slotVal ? 'assessment_slot = ?, ' : ''}term_id = COALESCE(term_id, ?), last_heartbeat = CURRENT_TIMESTAMP
           WHERE student_id = ? AND LOWER(TRIM(subject)) = LOWER(TRIM(?))${slotWhereEs}
             AND LOWER(TRIM(COALESCE(NULLIF(TRIM(session), ''), '2026/2027'))) = LOWER(TRIM(?))
             AND LOWER(TRIM(COALESCE(NULLIF(TRIM(term), ''), '1st Term'))) = LOWER(TRIM(?))`,
          slotVal
            ? [targetScore, slotVal, submitTermId, sid, targetSub, ...slotParams, submitSessionAcad, submitTermName]
            : [targetScore, submitTermId, sid, targetSub, ...slotParams, submitSessionAcad, submitTermName]
        );

        const sesCandidates = await dbAll(
          `SELECT * FROM student_exam_sessions
           WHERE student_id = ? AND LOWER(TRIM(subject_name)) = LOWER(TRIM(?))${slotWhereEs}`,
          [sid, targetSub, ...slotParams]
        );
        const termMatchedSes = await filterStudentExamSessionsByTerm(dbAll, sesCandidates, submitTermCtx);
        if (termMatchedSes.length > 0) {
          const sesIds = termMatchedSes.map(r => r.session_id);
          const idPh = sesIds.map(() => '?').join(',');
          await dbRun(
            `UPDATE student_exam_sessions SET status = 'SUBMITTED', score = ?, ${slotVal ? 'assessment_slot = ?, ' : ''}exam_id = COALESCE(exam_id, ?), selected_answers_json = ? WHERE session_id IN (${idPh})`,
            slotVal ? [targetScore, slotVal, submitTermId, answersData, ...sesIds] : [targetScore, submitTermId, answersData, ...sesIds]
          );
        }
      }
    } catch (syncErr) {
      console.warn('>>> [EXAM SUBMIT SYNC NOTICE]:', syncErr.message);
    }
  };

  let txStarted = false;
  try {
    try {
      await dbRun('BEGIN IMMEDIATE');
      txStarted = true;
    } catch (beginErr) {
      // If already in transaction context, proceed with sequential writes
    }

    // Primary upsert into student_sessions
    try {
      await dbRun(sql, [studentId, regNo, effectiveConfigId, subject, answersStr, score]);
    } catch (primaryErr) {
      console.warn('>>> [EXAM SUBMIT WARNING] Primary upsert failed, executing dynamic fallback:', primaryErr.message);
      const fallbackSql = effectiveConfigId
        ? `
          INSERT OR REPLACE INTO student_sessions (
            id, student_id, reg_number, config_id, subject, answers_json, score, status, submitted_at
          ) VALUES (
            (SELECT id FROM student_sessions WHERE UPPER(TRIM(reg_number)) = ? AND config_id = ? LIMIT 1),
            ?, ?, ?, ?, ?, ?, 'submitted', CURRENT_TIMESTAMP
          );
        `
        : `
          INSERT INTO student_sessions (
            student_id, reg_number, config_id, subject, answers_json, score, status, submitted_at
          ) VALUES (?, ?, NULL, ?, ?, ?, 'submitted', CURRENT_TIMESTAMP);
        `;
      if (effectiveConfigId) {
        await dbRun(fallbackSql, [regNo, effectiveConfigId, studentId, regNo, effectiveConfigId, subject, answersStr, score]);
      } else {
        await dbRun(fallbackSql, [studentId, regNo, subject, answersStr, score]);
      }
    }

    // Synchronize exam_sessions and student_exam_sessions
    await syncOtherSessions(studentId, regNo, subject, score, answersStr, targetSlot, submittedSessionId);

    if (txStarted) {
      try { await dbRun('COMMIT'); } catch (_) {}
    }
    console.log(`>>> [EXAM SUBMIT SUCCESS] Recorded submission for ${regNo} - ${subject} (${submitSessionAcad} • ${submitTermName}) | Score: ${score}`);
    return res.status(200).json({ success: true, message: 'Exam submitted and recorded successfully.', score: score, session: submitSessionAcad, term: submitTermName });
  } catch (txErr) {
    if (txStarted) {
      try { await dbRun('ROLLBACK'); } catch (_) {}
    }
    console.error('>>> [EXAM SUBMIT DATABASE ERROR]:', txErr);
    return res.status(500).json({ success: false, error: txErr.message });
  }
};

router.post('/submit', handleExamSubmit);
router.post('/student/exam/submit', handleExamSubmit);

// --------------------------------------------------------------------------
// 4. GET /api/student/active-session
// Returns active unexpired exam session for auto-resume upon login / refresh
// --------------------------------------------------------------------------
router.get('/student/active-session', async (req, res, next) => {
    try {
        const studentId = req.query.student_id || req.query.studentId;
        const regNo = req.query.registration_no || req.query.reg_number;

        if (!studentId && !regNo) {
            return res.status(400).json({ success: false, message: "student_id or registration_no required." });
        }

        let student;
        if (studentId) {
            student = await dbGet(`SELECT * FROM students WHERE id = ?`, [studentId]);
        } else {
            student = await dbGet(`SELECT * FROM students WHERE LOWER(registration_no) = LOWER(?) OR LOWER(reg_number) = LOWER(?)`, [regNo.trim(), regNo.trim()]);
        }

        if (!student) {
            return res.status(404).json({ success: false, message: "Student not found." });
        }

        const activeTermCtx = await resolveTermContext(dbGet, {
            session: req.query.session,
            term: req.query.term,
            termId: req.query.term_id || req.query.termId
        });

        // Prioritize active unexpired retake session from examRetakeService matching CURRENT term/session (Zero-DB)
        const studentRegNo = student.registration_no || student.reg_number || '';
        const candidateRetakeRec = examRetakeService.getActiveRetakeSessionForStudent({
            studentId: student.id,
            regNumber: studentRegNo
        });
        const activeRetakeRec = (
            candidateRetakeRec &&
            candidateRetakeRec.activeRetakeSession &&
            String(candidateRetakeRec.session || '').trim().toLowerCase() === activeTermCtx.session.toLowerCase() &&
            String(candidateRetakeRec.term || '').trim().toLowerCase() === activeTermCtx.term.toLowerCase()
        ) ? candidateRetakeRec : null;
        if (activeRetakeRec && activeRetakeRec.activeRetakeSession) {
            const activeRetake = activeRetakeRec.activeRetakeSession;
            const node = workstationManager.resolveNode(req);
            const lockState = workstationLockStore.getLockState({
                nodeId: node?.node_id,
                ip: node?.ip || workstationManager.extractClientIp(req),
                studentReg: studentRegNo || node?.student_reg,
                sessionId: activeRetake.retakeSessionId
            });
            const pausedSeconds = Math.floor((Number(lockState.effectivePausedMs) || 0) / 1000);
            const remainingSeconds = Math.max(0, Math.floor((new Date(activeRetake.expiresAt).getTime() + pausedSeconds * 1000 - Date.now()) / 1000));
            const calcPolicy = calculatorPolicyService.getPolicy({
                session: activeRetakeRec.session,
                term: activeRetakeRec.term,
                className: activeRetakeRec.className || student.class,
                subject: activeRetakeRec.subject,
                assessmentType: activeRetakeRec.assessmentSlot
            });

            const retakeSessionData = {
                id: activeRetake.retakeSessionId,
                session_id: activeRetake.retakeSessionId,
                student_id: student.id,
                subject_name: activeRetakeRec.subject,
                subject: activeRetakeRec.subject,
                class: activeRetakeRec.className || student.class,
                assessment_slot: activeRetakeRec.assessmentSlot,
                session: activeRetakeRec.session,
                term: activeRetakeRec.term,
                status: 'IN_PROGRESS',
                is_retake: true,
                sitting_number: activeRetake.sittingNumber || 2,
                current_question_index: activeRetake.currentQuestionIndex || 0,
                started_at: activeRetake.startedAt,
                expires_at: activeRetake.expiresAt,
                duration_minutes: activeRetake.durationMinutes || 15,
                duration_seconds: remainingSeconds,
                calculatorMode: calcPolicy.calculatorMode,
                calculator_mode: calcPolicy.calculatorMode,
                lockState,
                delivered_questions: activeRetake.deliveredQuestions || [],
                selected_answers: activeRetake.answers || {}
            };

            return res.status(200).json({
                success: true,
                hasActiveSession: true,
                has_active_session: true,
                is_retake: true,
                calculatorMode: calcPolicy.calculatorMode,
                calculator_mode: calcPolicy.calculatorMode,
                session: retakeSessionData,
                active_session: retakeSessionData
            });
        }

        const inProgressCandidates = await dbAll(
            `SELECT * FROM student_exam_sessions WHERE student_id = ? AND status = 'IN_PROGRESS' ORDER BY session_id DESC`,
            [student.id]
        );
        const termMatchedInProgress = await filterStudentExamSessionsByTerm(dbAll, inProgressCandidates, activeTermCtx);
        const activeSes = termMatchedInProgress[0] || null;

        if (!activeSes) {
            return res.status(200).json({
                success: true,
                hasActiveSession: false,
                has_active_session: false,
                session: activeTermCtx.session,
                term: activeTermCtx.term,
                active_session: null
            });
        }

        const now = new Date();
        const sessionDurationMinutes = Number(activeSes.duration_minutes) > 0 ? Number(activeSes.duration_minutes) : 15;
        const expiresAt = new Date(activeSes.expires_at || (new Date(activeSes.started_at).getTime() + sessionDurationMinutes * 60 * 1000));

        const node = workstationManager.resolveNode(req);
        const lockState = workstationLockStore.getLockState({
            nodeId: node?.node_id,
            ip: node?.ip || workstationManager.extractClientIp(req),
            studentReg: student.registration_no || student.reg_number || node?.student_reg,
            sessionId: activeSes.session_id
        });
        const pausedSeconds = Math.floor((Number(lockState.effectivePausedMs) || 0) / 1000);
        const effectiveExpiresAt = new Date(expiresAt.getTime() + pausedSeconds * 1000);

        if (effectiveExpiresAt.getTime() <= now.getTime()) {
            await dbRun(`UPDATE student_exam_sessions SET status = 'EXPIRED' WHERE session_id = ?`, [activeSes.session_id]);
            return res.status(200).json({
                success: true,
                hasActiveSession: false,
                has_active_session: false,
                session: null,
                active_session: null
            });
        }

        const remainingSeconds = Math.max(0, Math.floor((effectiveExpiresAt.getTime() - now.getTime()) / 1000));
        let deliveredQuestions = [];
        try { deliveredQuestions = JSON.parse(activeSes.delivered_questions_json || '[]'); } catch (_) {}

        let selectedAnswers = {};
        try { selectedAnswers = JSON.parse(activeSes.selected_answers_json || '{}'); } catch (_) {}

        const subjRec = await dbGet(`SELECT id FROM subjects WHERE LOWER(name) = LOWER(?)`, [activeSes.subject_name]);
        const calcPolicy = calculatorPolicyService.getPolicy({
            session: activeTermCtx.session,
            term: activeTermCtx.term,
            className: activeSes.class_name || student.class,
            subject: activeSes.subject_name,
            assessmentType: activeSes.assessment_slot || 'midterm_ca'
        });

        const sessionData = {
            id: activeSes.session_id,
            session_id: activeSes.session_id,
            student_id: student.id,
            subject_id: activeSes.subject_id || (subjRec ? subjRec.id : null),
            subject_name: activeSes.subject_name,
            subject: activeSes.subject_name,
            class: activeSes.class_name || student.class,
            assessment_slot: activeSes.assessment_slot || 'midterm_ca',
            slot: activeSes.assessment_slot || 'midterm_ca',
            session: activeTermCtx.session,
            term: activeTermCtx.term,
            status: 'IN_PROGRESS',
            current_question_index: activeSes.current_question_index || 0,
            started_at: activeSes.started_at,
            expires_at: activeSes.expires_at,
            duration_minutes: sessionDurationMinutes,
            duration_seconds: remainingSeconds,
            calculatorMode: calcPolicy.calculatorMode,
            calculator_mode: calcPolicy.calculatorMode,
            lockState,
            delivered_questions: deliveredQuestions,
            selected_answers: selectedAnswers
        };

        return res.status(200).json({
            success: true,
            hasActiveSession: true,
            has_active_session: true,
            calculatorMode: calcPolicy.calculatorMode,
            calculator_mode: calcPolicy.calculatorMode,
            session: sessionData,
            active_session: sessionData
        });
    } catch (error) {
        console.error('❌ [Active Session Check Error]:', error);
        next(error);
    }
});

// --------------------------------------------------------------------------
// 5. POST /api/student/exam/save-progress
// Real-time debounced answer saving for crash recovery & power loss protection
// --------------------------------------------------------------------------
router.post('/student/exam/save-progress', async (req, res, next) => {
    try {
        const { session_id, student_id, selected_answers, question_id, selected_option, current_question_index } = req.body;

        if (!session_id || !student_id) {
            return res.status(400).json({ success: false, message: "session_id and student_id are required." });
        }

        if (examRetakeService.isRetakeSessionId(session_id) || examRetakeService.getRecordByRetakeSessionId(session_id)) {
            const updatedRetake = examRetakeService.saveRetakeProgress({
                sessionId: session_id,
                studentId: student_id,
                questionId: question_id,
                selectedOption: selected_option,
                answers: selected_answers,
                currentQuestionIndex: current_question_index
            });
            if (!updatedRetake) {
                return res.status(404).json({ success: false, message: "Active retake session not found." });
            }
            return res.status(200).json({ success: true, retake: true, timestamp: new Date().toISOString() });
        }

        const activeSes = await dbGet(
            `SELECT * FROM student_exam_sessions WHERE session_id = ? AND student_id = ?`,
            [session_id, student_id]
        );

        if (!activeSes) {
            return res.status(404).json({ success: false, message: "Active exam session not found." });
        }

        if (activeSes.status === 'SUBMITTED') {
            return res.status(403).json({ success: false, message: "Exam session has already been submitted." });
        }

        let updatedAnswers = {};
        try { updatedAnswers = JSON.parse(activeSes.selected_answers_json || '{}'); } catch (_) {}

        if (selected_answers && typeof selected_answers === 'object') {
            Object.assign(updatedAnswers, selected_answers);
        } else if (question_id && selected_option) {
            updatedAnswers[String(question_id)] = String(selected_option).trim().toUpperCase();
        }

        await dbRun(
            `UPDATE student_exam_sessions SET selected_answers_json = ? WHERE session_id = ?`,
            [JSON.stringify(updatedAnswers), session_id]
        );

        if (current_question_index !== undefined && current_question_index !== null) {
            const idx = parseInt(current_question_index, 10);
            if (!isNaN(idx) && idx >= 0) {
                await dbRun(
                    `UPDATE student_exam_sessions SET current_question_index = ? WHERE session_id = ?`,
                    [idx, session_id]
                );
            }
        }

        if (question_id && selected_option) {
            await dbRun(
                `INSERT INTO answers (student_id, question_id, selected_option, session_id, updated_at)
                 VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP)
                 ON CONFLICT(student_id, question_id) DO UPDATE SET
                 selected_option = excluded.selected_option,
                 updated_at = CURRENT_TIMESTAMP`,
                [student_id, parseInt(question_id), String(selected_option).trim().toUpperCase(), session_id]
            );
        }

        return res.status(200).json({ success: true, timestamp: new Date().toISOString() });
    } catch (error) {
        console.error('❌ [Save Progress Error]:', error);
        next(error);
    }
});

// --------------------------------------------------------------------------
// 6. POST /api/student/exam/start & POST /api/exam/start-session
// Initializes or resumes an active exam session with pool sampling
// --------------------------------------------------------------------------
const handleStartExamSession = async (req, res, next) => {
    try {
        const { student_id, subject, class: reqClass, workstation_ip } = req.body;

        if (!student_id || !subject) {
            return res.status(400).json({
                success: false,
                message: "student_id and subject are required."
            });
        }

        const clientIp = workstation_ip || req.ip || '127.0.0.1';
        const normalizedSubject = String(subject).trim();

        // Look up student record
        const studentRec = await dbGet(`SELECT id, class, COALESCE(registration_no, reg_number) AS reg_number FROM students WHERE id = ?`, [student_id]);
        const studentClass = reqClass || (studentRec ? studentRec.class : null);
        const studentRegNo = String(req.body.reg_number || req.body.regNumber || studentRec?.reg_number || '').trim().toUpperCase();

        const startSessionSlot = examRetakeService.normalizeSlot(req.body.assessment_slot || req.body.assessmentSlot || req.body.slot || 'welcome_test');
        const startTermCtx = await resolveTermContext(dbGet, {
            session: req.body.session || req.body.academic_session,
            term: req.body.term || req.body.academic_term,
            termId: req.body.term_id || req.body.termId
        });
        const startSessionAcad = startTermCtx.session;
        const startSessionTerm = startTermCtx.term;
        const startTermId = startTermCtx.termId;

        const examConfig = await resolveExamConfig(studentClass, normalizedSubject, startSessionAcad, startSessionTerm, startSessionSlot);

        // Check if subject is active for this class scope
        if (!examConfig.is_active) {
            return res.status(403).json({
                success: false,
                message: "This subject examination is currently inactive for your class."
            });
        }

        // Check Zero-DB examRetakeService first
        const retakeRec = studentRegNo
            ? examRetakeService.getRecord({
                session: startSessionAcad,
                term: startSessionTerm,
                subject: normalizedSubject,
                assessmentSlot: startSessionSlot,
                regNumber: studentRegNo
            })
            : null;

        const now = new Date();
        const durationMinutes = Number(examConfig.duration_minutes || 15);
        const startCalcPolicy = calculatorPolicyService.getPolicy({
            session: startSessionAcad,
            term: startSessionTerm,
            className: studentClass,
            subject: normalizedSubject,
            assessmentType: startSessionSlot
        });

        if (retakeRec && retakeRec.activeRetakeSession) {
            const activeRetake = retakeRec.activeRetakeSession;
            const node = workstationManager.resolveNode(req);
            const lockState = workstationLockStore.getLockState({
                nodeId: node?.node_id,
                ip: node?.ip || workstationManager.extractClientIp(req),
                studentReg: studentRegNo || node?.student_reg,
                sessionId: activeRetake.retakeSessionId
            });
            const pausedSeconds = Math.floor((Number(lockState.effectivePausedMs) || 0) / 1000);
            const remainingSeconds = Math.max(0, Math.floor((new Date(activeRetake.expiresAt).getTime() + pausedSeconds * 1000 - now.getTime()) / 1000));
            const delivered = Array.isArray(activeRetake.deliveredQuestions) ? activeRetake.deliveredQuestions : [];

            return res.status(200).json({
                success: true,
                is_resumed: true,
                is_retake: true,
                sitting_number: activeRetake.sittingNumber || 2,
                session_id: activeRetake.retakeSessionId,
                subject: normalizedSubject,
                class: studentClass,
                assessment_slot: startSessionSlot,
                slot: startSessionSlot,
                session: startSessionAcad,
                term: startSessionTerm,
                assessment_mode: examConfig.assessment_mode,
                delivery_count: delivered.length,
                duration_minutes: durationMinutes,
                duration_seconds: remainingSeconds,
                calculatorMode: startCalcPolicy.calculatorMode,
                calculator_mode: startCalcPolicy.calculatorMode,
                lockState,
                expires_at: activeRetake.expiresAt,
                current_question_index: activeRetake.currentQuestionIndex || 0,
                questions: delivered,
                question_order: delivered.map(q => q.id),
                selected_answers: activeRetake.answers || {}
            });
        }

        const isPendingRetakeStart = Boolean(retakeRec && retakeRec.retakeAllowed);

        // Check if student already submitted this specific subject & slot IN THIS SESSION & TERM (bypassed when retakeAllowed)
        if (!isPendingRetakeStart) {
            const submittedSesCandidates = await dbAll(
                `SELECT * FROM student_exam_sessions 
                 WHERE student_id = ? AND LOWER(subject_name) = LOWER(?)
                   AND (assessment_slot IS NULL OR LOWER(assessment_slot) = LOWER(?) OR (LOWER(assessment_slot) = 'terminal_exam' AND ? = 'examination') OR (LOWER(assessment_slot) = 'custom_exam' AND ? = 'custom_assessment'))
                   AND status = 'SUBMITTED'`,
                [student_id, normalizedSubject, startSessionSlot, startSessionSlot, startSessionSlot]
            );
            const termMatchedSubmittedSes = await filterStudentExamSessionsByTerm(dbAll, submittedSesCandidates, startTermCtx);
            let alreadySubmitted = termMatchedSubmittedSes[0] || null;
            if (!alreadySubmitted) {
                alreadySubmitted = await dbGet(
                    `SELECT id FROM exam_sessions
                     WHERE student_id = ? AND LOWER(TRIM(subject)) = LOWER(TRIM(?))
                       AND (assessment_slot IS NULL OR LOWER(assessment_slot) = LOWER(?) OR (LOWER(assessment_slot) = 'terminal_exam' AND ? = 'examination') OR (LOWER(assessment_slot) = 'custom_exam' AND ? = 'custom_assessment'))
                       AND LOWER(TRIM(COALESCE(NULLIF(TRIM(session), ''), '2026/2027'))) = LOWER(TRIM(?))
                       AND LOWER(TRIM(COALESCE(NULLIF(TRIM(term), ''), '1st Term'))) = LOWER(TRIM(?))
                       AND (status = 'submitted' OR is_locked = 1)
                     LIMIT 1`,
                    [student_id, normalizedSubject, startSessionSlot, startSessionSlot, startSessionSlot, startSessionAcad, startSessionTerm]
                );
            }

            if (alreadySubmitted) {
                return res.status(403).json({
                    success: false,
                    message: `You have already completed the exam paper for ${normalizedSubject} in ${startSessionTerm}.`
                });
            }
        }

        // Check for an ongoing active unexpired session in student_exam_sessions scoped to this term (only when not starting a fresh retake)
        const activeSesCandidates = !isPendingRetakeStart
            ? await dbAll(
                `SELECT * FROM student_exam_sessions 
                 WHERE student_id = ? AND LOWER(subject_name) = LOWER(?)
                   AND (assessment_slot IS NULL OR LOWER(assessment_slot) = LOWER(?) OR (LOWER(assessment_slot) = 'terminal_exam' AND ? = 'examination') OR (LOWER(assessment_slot) = 'custom_exam' AND ? = 'custom_assessment'))
                   AND status = 'IN_PROGRESS'
                 ORDER BY session_id DESC`,
                [student_id, normalizedSubject, startSessionSlot, startSessionSlot, startSessionSlot]
            )
            : [];
        const termMatchedActiveSes = await filterStudentExamSessionsByTerm(dbAll, activeSesCandidates, startTermCtx);
        const activeSes = termMatchedActiveSes[0] || null;

        if (activeSes) {
            const node = workstationManager.resolveNode(req);
            const lockState = workstationLockStore.getLockState({
                nodeId: node?.node_id,
                ip: node?.ip || workstationManager.extractClientIp(req),
                studentReg: node?.student_reg,
                sessionId: activeSes.session_id
            });
            const pausedSeconds = Math.floor((Number(lockState.effectivePausedMs) || 0) / 1000);
            const expiresAt = new Date(activeSes.expires_at || (new Date(activeSes.started_at).getTime() + durationMinutes * 60 * 1000));
            const effectiveExpiresAt = new Date(expiresAt.getTime() + pausedSeconds * 1000);

            // Check if expired
            if (effectiveExpiresAt.getTime() <= now.getTime()) {
                await dbRun(`UPDATE student_exam_sessions SET status = 'EXPIRED' WHERE session_id = ?`, [activeSes.session_id]);
                return res.status(403).json({
                    success: false,
                    message: `Your examination session for ${normalizedSubject} has expired.`
                });
            }

            const remainingSeconds = Math.max(0, Math.floor((effectiveExpiresAt.getTime() - now.getTime()) / 1000));
            let deliveredQuestions = [];
            try { deliveredQuestions = JSON.parse(activeSes.delivered_questions_json || '[]'); } catch (_) {}

            let selectedAnswers = {};
            try { selectedAnswers = JSON.parse(activeSes.selected_answers_json || '{}'); } catch (_) {}

            return res.status(200).json({
                success: true,
                is_resumed: true,
                session_id: activeSes.session_id,
                subject: normalizedSubject,
                class: studentClass,
                assessment_mode: examConfig.assessment_mode,
                delivery_count: deliveredQuestions.length,
                duration_minutes: durationMinutes,
                duration_seconds: remainingSeconds,
                calculatorMode: startCalcPolicy.calculatorMode,
                calculator_mode: startCalcPolicy.calculatorMode,
                lockState,
                expires_at: activeSes.expires_at,
                current_question_index: activeSes.current_question_index || 0,
                questions: deliveredQuestions,
                question_order: deliveredQuestions.map(q => q.id),
                selected_answers: selectedAnswers
            });
        }

        // If no active session, sample questions (scoped strictly to session, term, and assessment_slot)
        const slotSqlClause = ` AND (LOWER(assessment_slot) = LOWER(?) OR (LOWER(assessment_slot) = 'terminal_exam' AND ? = 'examination') OR (LOWER(assessment_slot) = 'custom_exam' AND ? = 'custom_assessment'))`;
        const baseQuestionSql = `
            SELECT id, question_text, option_a, option_b, option_c, option_d, correct_answer, marks, diagram_image_url, instruction, passage
            FROM questions
            WHERE LOWER(subject) = LOWER(?)
              AND LOWER(TRIM(COALESCE(NULLIF(TRIM(session), ''), '2026/2027'))) = LOWER(TRIM(?))
              AND LOWER(TRIM(COALESCE(NULLIF(TRIM(term), ''), '1st Term'))) = LOWER(TRIM(?))
              ${slotSqlClause}
        `;
        let querySql = baseQuestionSql;
        const queryParams = [normalizedSubject, startSessionAcad, startSessionTerm, startSessionSlot, startSessionSlot, startSessionSlot];

        if (studentClass) {
            const baseTier = studentClass.replace(/\s+(Science|Art|Commercial|Gold|Silver|Diamond)$/i, '').trim();
            querySql += ` AND (class IS NULL OR TRIM(class) = '' OR LOWER(class) = LOWER(?) OR LOWER(class) = LOWER(?))`;
            queryParams.push(studentClass, baseTier);
        }

        let rawQuestions = await dbAll(querySql, queryParams);
        if (rawQuestions.length === 0 && studentClass) {
            rawQuestions = await dbAll(
                baseQuestionSql,
                [normalizedSubject, startSessionAcad, startSessionTerm, startSessionSlot, startSessionSlot, startSessionSlot]
            );
        }

        let sampled = examConfig.shuffle_questions ? fisherYatesShuffle(rawQuestions) : [...rawQuestions];
        const targetN = Math.min(examConfig.delivery_count, sampled.length);
        sampled = sampled.slice(0, targetN);

        const optionMappingObj = {};
        const marksMap = {};
        const deliveredQuestions = sampled.map(q => {
            const rawOpts = [
                { key: 'A', text: q.option_a },
                { key: 'B', text: q.option_b },
                { key: 'C', text: q.option_c },
                { key: 'D', text: q.option_d }
            ];

            const shuffledOpts = examConfig.shuffle_options ? fisherYatesShuffle(rawOpts) : rawOpts;
            const correctIdx = shuffledOpts.findIndex(o => o.key.toUpperCase() === String(q.correct_answer).toUpperCase());
            const newCorrectKey = ['A', 'B', 'C', 'D'][correctIdx >= 0 ? correctIdx : 0];

            optionMappingObj[String(q.id)] = {
                shuffledOptions: [shuffledOpts[0].text, shuffledOpts[1].text, shuffledOpts[2].text, shuffledOpts[3].text],
                correctKey: newCorrectKey
            };
            marksMap[String(q.id)] = q.marks || 1;

            return {
                id: q.id,
                question_text: q.question_text,
                option_a: shuffledOpts[0].text,
                option_b: shuffledOpts[1].text,
                option_c: shuffledOpts[2].text,
                option_d: shuffledOpts[3].text,
                diagram_filename: q.diagram_image_url || null,
                diagram_url: q.diagram_image_url || null,
                instruction: q.instruction || null,
                passage: q.passage || null
            };
        });

        const insertSlot = startSessionSlot;
        const insertSession = startSessionAcad;
        const insertTerm = startSessionTerm;

        if (isPendingRetakeStart && retakeRec) {
            const updatedRetake = examRetakeService.startRetakeSession({
                session: insertSession,
                term: insertTerm,
                subject: normalizedSubject,
                assessmentSlot: insertSlot,
                regNumber: retakeRec.regNumber || studentRegNo,
                studentId: student_id,
                durationMinutes,
                deliveredQuestions,
                optionMapping: optionMappingObj,
                marksMap,
                workstationIp: clientIp
            });
            const activeRetake = updatedRetake?.activeRetakeSession;
            const retakeSessionId = activeRetake?.retakeSessionId || `RETAKE-${Date.now()}`;
            return res.status(200).json({
                success: true,
                is_resumed: false,
                is_retake: true,
                sitting_number: activeRetake?.sittingNumber || 2,
                session_id: retakeSessionId,
                subject: normalizedSubject,
                class: studentClass,
                assessment_slot: insertSlot,
                slot: insertSlot,
                session: insertSession,
                term: insertTerm,
                assessment_mode: examConfig.assessment_mode,
                delivery_count: deliveredQuestions.length,
                duration_minutes: durationMinutes,
                duration_seconds: durationMinutes * 60,
                calculatorMode: startCalcPolicy.calculatorMode,
                calculator_mode: startCalcPolicy.calculatorMode,
                lockState: workstationLockStore.getLockState({ sessionId: retakeSessionId, studentReg: studentRegNo }),
                questions: deliveredQuestions,
                question_order: deliveredQuestions.map(q => q.id),
                selected_answers: {}
            });
        }

        const startedAtStr = now.toISOString();
        const expiresAt = new Date(now.getTime() + durationMinutes * 60 * 1000);
        const expiresAtStr = expiresAt.toISOString();

        const insertSes = await dbRun(
            `INSERT INTO student_exam_sessions (student_id, exam_id, subject_name, class_name, assessment_slot, status, started_at, expires_at, duration_minutes, delivered_questions_json, selected_answers_json, workstation_ip) VALUES (?, ?, ?, ?, ?, 'IN_PROGRESS', ?, ?, ?, ?, '{}', ?)`,
            [student_id, startTermId, normalizedSubject, studentClass, insertSlot, startedAtStr, expiresAtStr, durationMinutes, JSON.stringify(deliveredQuestions), clientIp]
        );
        const newSessionId = insertSes.lastID;

        // Also insert into legacy exam_sessions for backward compatibility
        await dbRun(
            `INSERT INTO exam_sessions (student_id, workstation_ip, login_time, status, is_locked, subject, assessment_slot, duration_minutes, question_order, option_mapping, session, term, term_id) VALUES (?, ?, ?, 'active', 0, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [student_id, clientIp, startedAtStr, normalizedSubject, insertSlot, durationMinutes, JSON.stringify(deliveredQuestions.map(q => q.id)), JSON.stringify(optionMappingObj), insertSession, insertTerm, startTermId]
        );

        return res.status(200).json({
            success: true,
            is_resumed: false,
            session_id: newSessionId,
            subject: normalizedSubject,
            class: studentClass,
            assessment_slot: insertSlot,
            slot: insertSlot,
            session: insertSession,
            term: insertTerm,
            assessment_mode: examConfig.assessment_mode,
            delivery_count: deliveredQuestions.length,
            duration_minutes: durationMinutes,
            duration_seconds: durationMinutes * 60,
            calculatorMode: startCalcPolicy.calculatorMode,
            calculator_mode: startCalcPolicy.calculatorMode,
            lockState: workstationLockStore.getLockState({ sessionId: newSessionId }),
            questions: deliveredQuestions,
            question_order: deliveredQuestions.map(q => q.id),
            selected_answers: {}
        });

    } catch (error) {
        console.error('❌ [Start Session Error]:', error);
        next(error);
    }
};

router.post('/start-session', handleStartExamSession);
router.post('/student/exam/start', handleStartExamSession);

module.exports = router;
module.exports.handleStartExamSession = handleStartExamSession;

